import Cocoa
import OSLog

let lifecycleLogger = Logger(subsystem: "local.gravitybox.app", category: "Lifecycle")
var safeRelaunchInFlightIds = Set<ObjectIdentifier>()
var openAntigravityProbeInFlightIds = Set<ObjectIdentifier>()

enum StartupLaunchAction: Equatable {
    case showMainPanel
    case stayInMenuBar
    case launchAntigravityInBackground
}

enum ReopenLaunchAction: Equatable {
    case showMainPanel
    case launchAntigravityInBackground
}

struct ProcessTreeEntry: Equatable {
    let pid: Int32
    let ppid: Int32
    let args: String
}

enum DetachedDaemonKind: String, Equatable {
    case languageServer = "language_server"
    case sidecar = "sidecar"
}

struct DetachedDaemonProcess: Equatable {
    let pid: Int32
    let ppid: Int32
    let kind: DetachedDaemonKind
    let args: String
}

struct AntigravityProcessInspection: Equatable {
    let uiRoles: [String]
    let detachedDaemons: [DetachedDaemonProcess]

    var hasUiProcesses: Bool { !uiRoles.isEmpty }
    var detachedDaemonKinds: [String] {
        var kinds: [String] = []
        if detachedDaemons.contains(where: { $0.kind == .languageServer }) {
            kinds.append(DetachedDaemonKind.languageServer.rawValue)
        }
        if detachedDaemons.contains(where: { $0.kind == .sidecar }) {
            kinds.append(DetachedDaemonKind.sidecar.rawValue)
        }
        return kinds
    }
}

enum QuitAntigravityResult: Equatable {
    case exited
    case uiStillRunning(roles: [String])
    case detachedDaemonsRemaining(kinds: [String], pids: [Int32])
}

struct UiProcessCandidate: Equatable {
    let pid: Int32
    let role: String
    let args: String
}

struct DetailedAntigravityProcessInspection: Equatable {
    let inspection: AntigravityProcessInspection
    let uiProcesses: [UiProcessCandidate]
}

enum DetachedPollStepEvaluation: Equatable {
    case exited
    case uiStillRunning(roles: [String])
    case stillExiting(remainingDaemons: [DetachedDaemonProcess])
}

#if NATIVE_UI_TEST
var isAntigravityRunningTestingOverride: (() -> Bool)? = nil
struct SafeRelaunchTestingHooks {
    var confirm: ((NSAlert, @escaping (Bool) -> Void) -> Void)? = nil
    var isRunning: (() -> Bool)? = nil
    var hasSubprocesses: (() -> Bool)? = nil
    var terminate: (() -> Void)? = nil
    var relaunchAttempt: ((Int, @escaping (Bool) -> Void) -> Void)? = nil
    var timeoutSeconds: TimeInterval? = nil
    var pollIntervalMilliseconds: Int? = nil
    var relaunchRetryDelayMilliseconds: Int? = nil
}
var safeRelaunchTestingHooksById: [ObjectIdentifier: SafeRelaunchTestingHooks] = [:]
#endif

extension Assistant {
    static let remoteDebuggingArguments = ["--remote-debugging-port=0"]

    static func makeOpenConfiguration(environment: [String: String] = [:]) -> NSWorkspace.OpenConfiguration {
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        config.createsNewApplicationInstance = false
        config.arguments = remoteDebuggingArguments
        if !environment.isEmpty {
            config.environment = environment
        }
        return config
    }

    static func makeOpenCommandArguments(launchPath: String, environment: [String: String] = [:]) -> [String] {
        var args = ["-a", launchPath]
        for key in environment.keys.sorted() {
            if let value = environment[key] {
                // 严禁把含明文账密的代理 URL 暴露在 /usr/bin/open 进程 argv 中（ps aux / KERN_PROCARGS2 可读）。
                let upper = key.uppercased()
                if (upper == "HTTP_PROXY" || upper == "HTTPS_PROXY" || upper == "ALL_PROXY"),
                   SystemProxyResolver.hasEmbeddedCredentials(value) {
                    continue
                }
                args.append(contentsOf: ["--env", "\(key)=\(value)"])
            }
        }
        args.append("--args")
        args.append(contentsOf: remoteDebuggingArguments)
        return args
    }

    func effectiveProxyMode() -> AntigravityProxyMode {
        let raw = configuration?.value.antigravityProxyMode ?? "off"
        return AntigravityProxyMode(rawValue: raw) ?? .off
    }

    /// 01: 仅在内存中组合完整手动代理 URL（端点来自配置，认证段来自 macOS Keychain；旧配置未迁移成功时兼容回退）。
    func effectiveManualProxyUrl() -> String {
        guard let config = configuration?.value else { return "" }
        let rawStored = config.antigravityProxyManualUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawStored.isEmpty else { return "" }
        if SystemProxyResolver.hasEmbeddedCredentials(rawStored) {
            return rawStored
        }
        if let ref = config.antigravityProxyAuthRef?.trimmingCharacters(in: .whitespacesAndNewlines),
           !ref.isEmpty,
           let userInfo = SystemProxyResolver.credentialStore.read(account: ref) {
            return SystemProxyResolver.assembleManualProxyUrl(endpoint: rawStored, userInfo: userInfo)
        }
        return rawStored
    }

    func hasStoredManualProxyCredentials() -> Bool {
        guard let config = configuration?.value else { return false }
        if SystemProxyResolver.hasEmbeddedCredentials(config.antigravityProxyManualUrl) {
            return true
        }
        guard let ref = config.antigravityProxyAuthRef?.trimmingCharacters(in: .whitespacesAndNewlines),
              !ref.isEmpty else {
            return false
        }
        return SystemProxyResolver.credentialStore.read(account: ref) != nil
    }

    /// 01: 启动时无损迁移旧配置中的明文代理认证段至 macOS Keychain；若 Keychain 或配置落盘失败则保留原值供下次重试。
    @discardableResult
    func migrateLegacyProxyCredentialsIfNeeded() -> Bool {
        guard let configuration else { return false }
        let rawStored = configuration.value.antigravityProxyManualUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard SystemProxyResolver.hasEmbeddedCredentials(rawStored) else { return false }
        guard case .success(let normalized) = SystemProxyResolver.normalizeManualProxyUrl(rawStored) else { return false }
        let parts = SystemProxyResolver.splitManualProxyCredentials(normalized)
        guard let userInfo = parts.userInfo, !userInfo.isEmpty else { return false }
        let previousUrl = configuration.value.antigravityProxyManualUrl
        let previousRef = configuration.value.antigravityProxyAuthRef
        let newRef = "manual-proxy-\(UUID().uuidString.lowercased())"
        do {
            try SystemProxyResolver.credentialStore.write(userInfo, account: newRef)
        } catch {
            // Preserve legacy inline URL intact so proxy authentication keeps working until Keychain succeeds.
            return false
        }
        configuration.value.antigravityProxyManualUrl = parts.endpoint
        configuration.value.antigravityProxyAuthRef = newRef
        do {
            try configuration.save()
            if let previousRef, !previousRef.isEmpty, previousRef != newRef {
                SystemProxyResolver.credentialStore.delete(account: previousRef)
            }
            return true
        } catch {
            configuration.value.antigravityProxyManualUrl = previousUrl
            configuration.value.antigravityProxyAuthRef = previousRef
            SystemProxyResolver.credentialStore.delete(account: newRef)
            return false
        }
    }

    func currentProxyResolution() -> ProxyResolution {
        SystemProxyResolver.resolve(
            mode: effectiveProxyMode(),
            manualUrl: effectiveManualProxyUrl()
        )
    }

    func currentRunningProxyState(resolution: ProxyResolution? = nil) -> RunningAntigravityProxyState {
        let resolved = resolution ?? currentProxyResolution()
        return SystemProxyResolver.inspectRunningAntigravity(expected: resolved, appPath: targetApplication.path)
    }

    func syncBackendProxyConfiguration() {
        guard let bridge else { return }
        let mode = effectiveProxyMode()
        let manualUrl = effectiveManualProxyUrl()
        bridge.send([
            "command": "proxy_set",
            "mode": mode.rawValue,
            "manualUrl": manualUrl
        ]) { _ in }
    }

    func applyProxyConfiguration(
        mode: AntigravityProxyMode,
        manualUrl: String,
        preserveCredentials: Bool = false
    ) throws {
        guard let configuration else { return }
        let trimmedManual = manualUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let previousMode = configuration.value.antigravityProxyMode
        let previousUrl = configuration.value.antigravityProxyManualUrl
        let previousRef = configuration.value.antigravityProxyAuthRef
        let existingFullUrl = effectiveManualProxyUrl()

        var nextEndpoint = SystemProxyResolver.manualDisplayEndpoint(previousUrl)
        var nextRef = previousRef
        var newlyWrittenRef: String? = nil
        var obsoleteRefToDelete: String? = nil

        switch mode {
        case .manual:
            switch SystemProxyResolver.normalizeManualProxyUrl(trimmedManual) {
            case .failure(let error):
                throw error
            case .success(let normalized):
                let parts = SystemProxyResolver.splitManualProxyCredentials(normalized)
                nextEndpoint = parts.endpoint
                if let incomingUserInfo = parts.userInfo, !incomingUserInfo.isEmpty {
                    let candidateRef = "manual-proxy-\(UUID().uuidString.lowercased())"
                    try SystemProxyResolver.credentialStore.write(incomingUserInfo, account: candidateRef)
                    newlyWrittenRef = candidateRef
                    nextRef = candidateRef
                    if let previousRef, !previousRef.isEmpty, previousRef != candidateRef {
                        obsoleteRefToDelete = previousRef
                    }
                } else if preserveCredentials {
                    // Keep existing Keychain reference (or migrate legacy inline credentials if still present).
                    if previousRef == nil,
                       let legacyUserInfo = SystemProxyResolver.splitManualProxyCredentials(existingFullUrl).userInfo,
                       !legacyUserInfo.isEmpty {
                        let candidateRef = "manual-proxy-\(UUID().uuidString.lowercased())"
                        try SystemProxyResolver.credentialStore.write(legacyUserInfo, account: candidateRef)
                        newlyWrittenRef = candidateRef
                        nextRef = candidateRef
                    } else {
                        nextRef = previousRef
                    }
                } else {
                    nextRef = nil
                    if let previousRef, !previousRef.isEmpty {
                        obsoleteRefToDelete = previousRef
                    }
                }
            }
        case .off, .system:
            if !trimmedManual.isEmpty,
               case .success(let normalized) = SystemProxyResolver.normalizeManualProxyUrl(trimmedManual) {
                let parts = SystemProxyResolver.splitManualProxyCredentials(normalized)
                nextEndpoint = parts.endpoint
                if let incomingUserInfo = parts.userInfo, !incomingUserInfo.isEmpty {
                    let candidateRef = "manual-proxy-\(UUID().uuidString.lowercased())"
                    try SystemProxyResolver.credentialStore.write(incomingUserInfo, account: candidateRef)
                    newlyWrittenRef = candidateRef
                    nextRef = candidateRef
                    if let previousRef, !previousRef.isEmpty, previousRef != candidateRef {
                        obsoleteRefToDelete = previousRef
                    }
                }
            } else if SystemProxyResolver.hasEmbeddedCredentials(previousUrl),
                      case .success(let normalized) = SystemProxyResolver.normalizeManualProxyUrl(previousUrl) {
                let parts = SystemProxyResolver.splitManualProxyCredentials(normalized)
                if let legacyUserInfo = parts.userInfo, !legacyUserInfo.isEmpty {
                    let candidateRef = "manual-proxy-\(UUID().uuidString.lowercased())"
                    try SystemProxyResolver.credentialStore.write(legacyUserInfo, account: candidateRef)
                    newlyWrittenRef = candidateRef
                    nextEndpoint = parts.endpoint
                    nextRef = candidateRef
                    if let previousRef, !previousRef.isEmpty, previousRef != candidateRef {
                        obsoleteRefToDelete = previousRef
                    }
                }
            }
        }

        configuration.value.antigravityProxyMode = mode.rawValue
        configuration.value.antigravityProxyManualUrl = nextEndpoint
        configuration.value.antigravityProxyAuthRef = nextRef
        do {
            try configuration.save()
        } catch {
            configuration.value.antigravityProxyMode = previousMode
            configuration.value.antigravityProxyManualUrl = previousUrl
            configuration.value.antigravityProxyAuthRef = previousRef
            if let newlyWrittenRef {
                SystemProxyResolver.credentialStore.delete(account: newlyWrittenRef)
            }
            throw error
        }
        if let obsoleteRefToDelete {
            SystemProxyResolver.credentialStore.delete(account: obsoleteRefToDelete)
        }
        syncBackendProxyConfiguration()
        updateViews()
    }

    @objc func safeRelaunchAntigravityForProxy() {
        safeRelaunchAntigravityForDebug()
    }

    func currentAntigravityLaunchEnvironment() -> [String: String] {
        SystemProxyResolver.launchEnvironment(for: currentProxyResolution())
    }

    func needsProxyRelaunch(resolution: ProxyResolution) -> Bool {
        guard case .active = resolution else { return false }
        switch currentRunningProxyState(resolution: resolution) {
        case .missing, .mismatch:
            return true
        case .notRunning, .matched, .overriddenByShell, .unknown:
            return false
        }
    }

    static func devToolsActivePortFilePath() -> String {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Antigravity/DevToolsActivePort")
            .path
    }

    static func parseDevToolsActivePort(_ contents: String) -> UInt16? {
        guard let firstLine = contents.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).first else {
            return nil
        }
        let trimmed = firstLine.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let port = UInt16(trimmed), port > 0 else { return nil }
        return port
    }

    static func hasDebugPortArgument(
        inPsOutput psOutput: String,
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path)
    ) -> Bool {
        psOutput.split(separator: "\n").contains { line in
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard appPaths.contains(where: { trimmed.hasPrefix($0 + "/Contents/MacOS/") }) else {
                return false
            }
            return trimmed.range(
                of: #"(?:^|\s)--remote-debugging-port(?:=\d+|\s+\d+)(?=\s|$)"#,
                options: .regularExpression
            ) != nil
        }
    }

    static func isLocalTcpPortListening(_ port: UInt16) -> Bool {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { _ = Darwin.close(fd) }

        let currentFlags = Darwin.fcntl(fd, F_GETFL, 0)
        if currentFlags >= 0 {
            _ = Darwin.fcntl(fd, F_SETFL, currentFlags | O_NONBLOCK)
        }

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        guard Darwin.inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr) == 1 else { return false }

        let connectRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if connectRes == 0 { return true }
        guard errno == EINPROGRESS else { return false }

        var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
        let pollRes = Darwin.poll(&pfd, 1, 200)
        guard pollRes > 0, (pfd.revents & Int16(POLLOUT)) != 0 else { return false }

        var sockErr: Int32 = 0
        var errLen = socklen_t(MemoryLayout<Int32>.size)
        guard Darwin.getsockopt(fd, SOL_SOCKET, SO_ERROR, &sockErr, &errLen) == 0 else { return false }
        return sockErr == 0
    }

    static func hasLiveDevToolsPort(filePath: String = devToolsActivePortFilePath()) -> Bool {
        guard let contents = try? String(contentsOfFile: filePath, encoding: .utf8),
              let port = parseDevToolsActivePort(contents) else {
            return false
        }
        return isLocalTcpPortListening(port)
    }

    static func hasLiveAntigravityWithDebugPort(
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path)
    ) -> Bool {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/ps")
        task.arguments = ["-ax", "-ww", "-o", "args="]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = FileHandle.nullDevice
        do {
            defer { try? pipe.fileHandleForReading.close() }
            try task.run()
            let data = (try? pipe.fileHandleForReading.readToEnd()) ?? Data()
            task.waitUntilExit()
            let output = String(data: data, encoding: .utf8) ?? ""
            return hasDebugPortArgument(inPsOutput: output, appPaths: appPaths)
        } catch {
            return false
        }
    }

    #if NATIVE_UI_TEST
    func setSafeRelaunchTestingHooks(_ hooks: SafeRelaunchTestingHooks?) {
        let key = ObjectIdentifier(self)
        if let hooks {
            safeRelaunchTestingHooksById[key] = hooks
        } else {
            safeRelaunchTestingHooksById.removeValue(forKey: key)
        }
        safeRelaunchInFlightIds.remove(key)
    }
    #endif
    static func startupLaunchAction(
        launchAntigravityOnStart: Bool,
        loginLaunch: Bool,
        restartedAfterUpdate: Bool,
        launchedByAntigravity: Bool
    ) -> StartupLaunchAction {
        if loginLaunch || launchedByAntigravity {
            return .stayInMenuBar
        }
        if restartedAfterUpdate {
            return .showMainPanel
        }
        return launchAntigravityOnStart ? .launchAntigravityInBackground : .showMainPanel
    }

    static func parsePsPidPpidArgs(_ output: String) -> [ProcessTreeEntry] {
        var entries: [ProcessTreeEntry] = []
        for rawLine in output.split(separator: "\n") {
            let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            var scanner = Substring(trimmed)
            guard let pidEnd = scanner.firstIndex(where: { $0 == " " || $0 == "\t" }) else { continue }
            guard let pid = Int32(scanner[..<pidEnd]) else { continue }
            scanner = scanner[pidEnd...].drop(while: { $0 == " " || $0 == "\t" })
            guard let ppidEnd = scanner.firstIndex(where: { $0 == " " || $0 == "\t" }) else { continue }
            guard let ppid = Int32(scanner[..<ppidEnd]) else { continue }
            let args = scanner[ppidEnd...].drop(while: { $0 == " " || $0 == "\t" })
            guard !args.isEmpty else { continue }
            entries.append(ProcessTreeEntry(pid: pid, ppid: ppid, args: String(args)))
        }
        return entries
    }

    static func isChromiumHelperArgs(_ args: String) -> Bool {
        let chromiumTypes = [
            "--type=renderer",
            "--type=gpu-process",
            "--type=utility",
            "--type=zygote",
            "--type=broker",
            "--type=ppapi"
        ]
        return chromiumTypes.contains { args.contains($0) }
    }

    static func isCrashpadHandlerArgs(_ args: String) -> Bool {
        let trimmed = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let exeName: String
        if let range = trimmed.range(of: "/Contents/MacOS/") {
            let after = trimmed[range.upperBound...]
            exeName = String(after.split(whereSeparator: { $0.isWhitespace }).first ?? "").lowercased()
        } else {
            let firstToken = String(trimmed.split(whereSeparator: { $0.isWhitespace }).first ?? "")
            exeName = URL(fileURLWithPath: firstToken).lastPathComponent.lowercased()
        }
        return exeName == "chrome_crashpad_handler" || exeName == "chrome_crashpad_handler.exe"
    }

    static func isLanguageServerArgs(_ args: String, appPaths: [String]) -> Bool {
        let trimmed = args.trimmingCharacters(in: .whitespacesAndNewlines)
        return appPaths.contains { appPath in
            let lsPath = appPath + "/Contents/Resources/bin/language_server"
            return trimmed.hasPrefix(lsPath)
        }
    }

    static func isSidecarHostArgs(_ args: String, appPaths: [String]) -> Bool {
        let trimmed = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard appPaths.contains(where: { trimmed.hasPrefix($0 + "/Contents/Frameworks/") }) else {
            return false
        }
        if isChromiumHelperArgs(trimmed) || isCrashpadHandlerArgs(trimmed) {
            return false
        }
        return trimmed.contains("sidecar_sdk/register_loader") || trimmed.contains("sidecar_sdk")
    }

    static func classifyUiRole(_ args: String, appPaths: [String]) -> String {
        if appPaths.contains(where: { args.hasPrefix($0 + "/Contents/MacOS/") }) {
            return "main"
        }
        if args.contains("--type=renderer") {
            return "renderer"
        }
        if args.contains("--type=gpu-process") {
            return "gpu-process"
        }
        if args.contains("--type=utility") {
            return "utility"
        }
        if isLanguageServerArgs(args, appPaths: appPaths) {
            return "language_server"
        }
        return "helper"
    }

    static func inspectAntigravityProcesses(
        psPidPpidArgsOutput: String,
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path)
    ) -> AntigravityProcessInspection {
        inspectAntigravityProcessesDetailed(psPidPpidArgsOutput: psPidPpidArgsOutput, appPaths: appPaths).inspection
    }
}

#if !NATIVE_UI_TEST
enum AntigravityLifecycleAgent {
    static func cleanupPlistAndBootout() {
        let fm = FileManager.default
        let plistURL = fm.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(Assistant.lifecycleAgentLabel).plist")
        let hadPlist = fm.fileExists(atPath: plistURL.path)
        let uid = getuid()
        func runLaunchctl(_ args: [String]) {
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/bin/launchctl")
            task.arguments = args
            task.standardOutput = FileHandle.nullDevice
            task.standardError = FileHandle.nullDevice
            if (try? task.run()) != nil {
                task.waitUntilExit()
            }
        }
        if hadPlist {
            runLaunchctl(["bootout", "gui/\(uid)", plistURL.path])
            try? fm.removeItem(at: plistURL)
        }
        runLaunchctl(["bootout", "gui/\(uid)/\(Assistant.lifecycleAgentLabel)"])
    }

    static func run() -> Never {
        cleanupPlistAndBootout()
        exit(0)
    }
}
#endif
