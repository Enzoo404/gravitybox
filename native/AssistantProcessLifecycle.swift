import Cocoa
import OSLog

private let lifecycleLogger = Logger(subsystem: "local.gravitybox.app", category: "Lifecycle")
private var safeRelaunchInFlightIds = Set<ObjectIdentifier>()
private var openAntigravityProbeInFlightIds = Set<ObjectIdentifier>()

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
private var isAntigravityRunningTestingOverride: (() -> Bool)? = nil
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
private var safeRelaunchTestingHooksById: [ObjectIdentifier: SafeRelaunchTestingHooks] = [:]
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

    private func currentAntigravityLaunchEnvironment() -> [String: String] {
        SystemProxyResolver.launchEnvironment(for: currentProxyResolution())
    }

    private func needsProxyRelaunch(resolution: ProxyResolution) -> Bool {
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

    private static func isLocalTcpPortListening(_ port: UInt16) -> Bool {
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

    private static func isChromiumHelperArgs(_ args: String) -> Bool {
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

    private static func isCrashpadHandlerArgs(_ args: String) -> Bool {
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

    private static func isLanguageServerArgs(_ args: String, appPaths: [String]) -> Bool {
        let trimmed = args.trimmingCharacters(in: .whitespacesAndNewlines)
        return appPaths.contains { appPath in
            let lsPath = appPath + "/Contents/Resources/bin/language_server"
            return trimmed.hasPrefix(lsPath)
        }
    }

    private static func isSidecarHostArgs(_ args: String, appPaths: [String]) -> Bool {
        let trimmed = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard appPaths.contains(where: { trimmed.hasPrefix($0 + "/Contents/Frameworks/") }) else {
            return false
        }
        if isChromiumHelperArgs(trimmed) || isCrashpadHandlerArgs(trimmed) {
            return false
        }
        return trimmed.contains("sidecar_sdk/register_loader") || trimmed.contains("sidecar_sdk")
    }

    private static func classifyUiRole(_ args: String, appPaths: [String]) -> String {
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

    static func inspectAntigravityProcessesDetailed(
        psPidPpidArgsOutput: String,
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path)
    ) -> DetailedAntigravityProcessInspection {
        let entries = parsePsPidPpidArgs(psPidPpidArgsOutput)
        var childrenByParent: [Int32: [ProcessTreeEntry]] = [:]
        var daemonKindByPid: [Int32: DetachedDaemonKind] = [:]
        var queue: [Int32] = []

        for entry in entries {
            childrenByParent[entry.ppid, default: []].append(entry)
            let trimmed = entry.args.trimmingCharacters(in: .whitespacesAndNewlines)
            if isLanguageServerArgs(trimmed, appPaths: appPaths) {
                if daemonKindByPid[entry.pid] == nil {
                    daemonKindByPid[entry.pid] = .languageServer
                    queue.append(entry.pid)
                }
            } else if isSidecarHostArgs(trimmed, appPaths: appPaths) {
                if daemonKindByPid[entry.pid] == nil {
                    daemonKindByPid[entry.pid] = .sidecar
                    queue.append(entry.pid)
                }
            }
        }

        var cursor = 0
        while cursor < queue.count {
            let parentPid = queue[cursor]
            cursor += 1
            let parentKind = daemonKindByPid[parentPid] ?? .languageServer
            for child in childrenByParent[parentPid] ?? [] {
                if daemonKindByPid[child.pid] != nil { continue }
                let childArgs = child.args.trimmingCharacters(in: .whitespacesAndNewlines)
                guard appPaths.contains(where: { childArgs.hasPrefix($0 + "/Contents/") }) else { continue }
                if appPaths.contains(where: { childArgs.hasPrefix($0 + "/Contents/MacOS/") }) { continue }
                if isChromiumHelperArgs(childArgs) || isCrashpadHandlerArgs(childArgs) { continue }
                let childKind: DetachedDaemonKind
                if isSidecarHostArgs(childArgs, appPaths: appPaths)
                    || appPaths.contains(where: { childArgs.hasPrefix($0 + "/Contents/Frameworks/Antigravity Helper") }) {
                    childKind = .sidecar
                } else {
                    childKind = parentKind
                }
                daemonKindByPid[child.pid] = childKind
                queue.append(child.pid)
            }
        }

        var uiRoles: [String] = []
        var seenUiRoles = Set<String>()
        var uiProcesses: [UiProcessCandidate] = []
        var detachedDaemons: [DetachedDaemonProcess] = []

        for entry in entries {
            let trimmed = entry.args.trimmingCharacters(in: .whitespacesAndNewlines)
            let matchesContents = appPaths.contains { trimmed.hasPrefix($0 + "/Contents/") }
            guard matchesContents || isLanguageServerArgs(trimmed, appPaths: appPaths) else {
                continue
            }
            if isCrashpadHandlerArgs(trimmed) {
                continue
            }
            if let daemonKind = daemonKindByPid[entry.pid] {
                detachedDaemons.append(DetachedDaemonProcess(
                    pid: entry.pid,
                    ppid: entry.ppid,
                    kind: daemonKind,
                    args: trimmed
                ))
                continue
            }
            let role = classifyUiRole(trimmed, appPaths: appPaths)
            uiProcesses.append(UiProcessCandidate(pid: entry.pid, role: role, args: trimmed))
            if seenUiRoles.insert(role).inserted {
                uiRoles.append(role)
            }
        }

        return DetailedAntigravityProcessInspection(
            inspection: AntigravityProcessInspection(uiRoles: uiRoles, detachedDaemons: detachedDaemons),
            uiProcesses: uiProcesses
        )
    }

    static func inspectLiveAntigravityProcesses(
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path)
    ) -> AntigravityProcessInspection {
        inspectLiveAntigravityProcessesDetailed(appPaths: appPaths).inspection
    }

    static func inspectLiveAntigravityProcessesDetailed(
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path)
    ) -> DetailedAntigravityProcessInspection {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/ps")
        task.arguments = ["-ax", "-ww", "-o", "pid=,ppid=,args="]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = FileHandle.nullDevice
        do {
            defer { try? pipe.fileHandleForReading.close() }
            try task.run()
            let data = (try? pipe.fileHandleForReading.readToEnd()) ?? Data()
            task.waitUntilExit()
            let output = String(data: data, encoding: .utf8) ?? ""
            return inspectAntigravityProcessesDetailed(psPidPpidArgsOutput: output, appPaths: appPaths)
        } catch {
            return DetailedAntigravityProcessInspection(
                inspection: AntigravityProcessInspection(uiRoles: [], detachedDaemons: []),
                uiProcesses: []
            )
        }
    }

    static func isDetachedChildCandidateArgs(
        _ args: String,
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path)
    ) -> Bool {
        let trimmed = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if appPaths.contains(where: { trimmed.hasPrefix($0 + "/Contents/MacOS/") }) {
            return false
        }
        if isChromiumHelperArgs(trimmed) || isCrashpadHandlerArgs(trimmed) {
            return false
        }
        return appPaths.contains(where: { trimmed.hasPrefix($0 + "/Contents/") })
    }

    static func evaluateDetachedPollStep(
        registeredRunning: Bool,
        detailed: DetailedAntigravityProcessInspection,
        trackedKindsByPid: inout [Int32: DetachedDaemonKind],
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path)
    ) -> DetachedPollStepEvaluation {
        for daemon in detailed.inspection.detachedDaemons {
            trackedKindsByPid[daemon.pid] = daemon.kind
        }

        var remainingDaemons = detailed.inspection.detachedDaemons
        var remainingUiRoles: [String] = []
        var seenUiRoles = Set<String>()

        for candidate in detailed.uiProcesses {
            if let trackedKind = trackedKindsByPid[candidate.pid],
               isDetachedChildCandidateArgs(candidate.args, appPaths: appPaths) {
                remainingDaemons.append(DetachedDaemonProcess(
                    pid: candidate.pid,
                    ppid: 1,
                    kind: trackedKind,
                    args: candidate.args
                ))
                continue
            }
            if seenUiRoles.insert(candidate.role).inserted {
                remainingUiRoles.append(candidate.role)
            }
        }

        if registeredRunning || !remainingUiRoles.isEmpty {
            let roles = remainingUiRoles.isEmpty ? ["registered-app"] : remainingUiRoles
            return .uiStillRunning(roles: roles)
        }
        if remainingDaemons.isEmpty {
            return .exited
        }
        return .stillExiting(remainingDaemons: remainingDaemons)
    }

    static func isEligibleDetachedDaemonForTermination(
        uid: Int32,
        currentUid: Int32 = Int32(getuid()),
        pid: Int32,
        args: String,
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path)
    ) -> Bool {
        guard pid > 1, uid == currentUid else { return false }
        let trimmed = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if trimmed.hasPrefix("/Applications/Antigravity - Insiders.app/Contents/") {
            return false
        }
        if appPaths.contains(where: { trimmed.hasPrefix($0 + "/Contents/MacOS/") }) {
            return false
        }
        if isChromiumHelperArgs(trimmed) || isCrashpadHandlerArgs(trimmed) {
            return false
        }
        return isLanguageServerArgs(trimmed, appPaths: appPaths) || isSidecarHostArgs(trimmed, appPaths: appPaths)
    }

    static func formatDetachedDaemonKinds(_ kinds: [String]) -> String {
        let sep = L10n.shared.isEnglish ? ", " : "、"
        let mapped = kinds.map { kind in
            switch kind {
            case DetachedDaemonKind.languageServer.rawValue:
                return L10n.t("process.daemon_kind.language_server", fallback: "language_server")
            case DetachedDaemonKind.sidecar.rawValue:
                return L10n.t("process.daemon_kind.sidecar", fallback: "sidecar 宿主")
            default:
                return kind
            }
        }
        return mapped.isEmpty ? "language_server / sidecar" : mapped.joined(separator: sep)
    }

    static func formatDetachedDaemonPids(_ pids: [Int32]) -> String {
        pids.map(String.init).joined(separator: ", ")
    }

    private static func readSingleProcessUidAndArgs(pid: Int32) -> (uid: Int32, args: String)? {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/ps")
        task.arguments = ["-p", String(pid), "-ww", "-o", "uid=,args="]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = FileHandle.nullDevice
        do {
            defer { try? pipe.fileHandleForReading.close() }
            try task.run()
            let data = (try? pipe.fileHandleForReading.readToEnd()) ?? Data()
            task.waitUntilExit()
            guard task.terminationStatus == 0 else { return nil }
            let output = String(data: data, encoding: .utf8) ?? ""
            for rawLine in output.split(separator: "\n") {
                let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { continue }
                let scanner = Substring(trimmed)
                guard let uidEnd = scanner.firstIndex(where: { $0 == " " || $0 == "\t" }) else { continue }
                guard let uid = Int32(scanner[..<uidEnd]) else { continue }
                let args = scanner[uidEnd...].drop(while: { $0 == " " || $0 == "\t" })
                guard !args.isEmpty else { continue }
                return (uid, String(args))
            }
            return nil
        } catch {
            return nil
        }
    }

    private static func isBlockingAntigravityArgs(
        _ args: String,
        appPaths: [String],
        includeLanguageServer: Bool
    ) -> Bool {
        let trimmed = args.trimmingCharacters(in: .whitespacesAndNewlines)
        if isCrashpadHandlerArgs(trimmed) {
            return false
        }
        return appPaths.contains { appPath in
            if isLanguageServerArgs(trimmed, appPaths: [appPath]) || isSidecarHostArgs(trimmed, appPaths: [appPath]) {
                return includeLanguageServer
            }
            if includeLanguageServer {
                return trimmed.hasPrefix(appPath + "/Contents/")
            }
            guard trimmed.hasPrefix(appPath + "/Contents/") else { return false }
            if trimmed.hasPrefix(appPath + "/Contents/Frameworks/") {
                return isChromiumHelperArgs(trimmed)
            }
            return true
        }
    }

    private static func languageServerTreeExcludedPids(
        entries: [ProcessTreeEntry],
        appPaths: [String]
    ) -> Set<Int32> {
        var childrenByParent: [Int32: [Int32]] = [:]
        var queue: [Int32] = []
        var excluded = Set<Int32>()
        for entry in entries {
            childrenByParent[entry.ppid, default: []].append(entry.pid)
            let isLs = appPaths.contains { appPath in
                let lsPath = appPath + "/Contents/Resources/bin/language_server"
                return entry.args.hasPrefix(lsPath) || entry.args.contains(lsPath)
            }
            if isLs && excluded.insert(entry.pid).inserted {
                queue.append(entry.pid)
            }
        }
        var cursor = 0
        while cursor < queue.count {
            let current = queue[cursor]
            cursor += 1
            for childPid in childrenByParent[current] ?? [] {
                if excluded.insert(childPid).inserted {
                    queue.append(childPid)
                }
            }
        }
        return excluded
    }

    static func hasRunningAntigravityProcess(
        psOutput: String,
        appPaths: [String],
        includeLanguageServer: Bool = true
    ) -> Bool {
        psOutput.split(separator: "\n").contains { line in
            isBlockingAntigravityArgs(
                String(line),
                appPaths: appPaths,
                includeLanguageServer: includeLanguageServer
            )
        }
    }

    static func hasRunningAntigravityProcess(
        psPidPpidArgsOutput: String,
        appPaths: [String],
        includeLanguageServer: Bool = true
    ) -> Bool {
        let entries = parsePsPidPpidArgs(psPidPpidArgsOutput)
        let excludedPids = includeLanguageServer
            ? Set<Int32>()
            : languageServerTreeExcludedPids(entries: entries, appPaths: appPaths)
        return entries.contains { entry in
            if !includeLanguageServer && excludedPids.contains(entry.pid) {
                return false
            }
            return isBlockingAntigravityArgs(
                entry.args,
                appPaths: appPaths,
                includeLanguageServer: includeLanguageServer
            )
        }
    }

    static func describeBlockingAntigravityProcesses(
        psPidPpidArgsOutput: String,
        appPaths: [String],
        includeLanguageServer: Bool = false
    ) -> [String] {
        let entries = parsePsPidPpidArgs(psPidPpidArgsOutput)
        let excludedPids = includeLanguageServer
            ? Set<Int32>()
            : languageServerTreeExcludedPids(entries: entries, appPaths: appPaths)
        var roles: [String] = []
        var seen = Set<String>()
        for entry in entries {
            if !includeLanguageServer && excludedPids.contains(entry.pid) { continue }
            guard isBlockingAntigravityArgs(entry.args, appPaths: appPaths, includeLanguageServer: includeLanguageServer) else {
                continue
            }
            let role: String
            if appPaths.contains(where: { entry.args.hasPrefix($0 + "/Contents/MacOS/") }) {
                role = "main"
            } else if entry.args.contains("--type=renderer") {
                role = "renderer"
            } else if entry.args.contains("--type=gpu-process") {
                role = "gpu-process"
            } else if entry.args.contains("--type=utility") {
                role = "utility"
            } else if entry.args.contains("/Contents/Resources/bin/language_server") {
                role = "language_server"
            } else {
                role = "helper"
            }
            if seen.insert(role).inserted {
                roles.append(role)
            }
        }
        return roles
    }

    static func hasLiveAntigravitySubprocesses(
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path),
        includeLanguageServer: Bool = true
    ) -> Bool {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/ps")
        task.arguments = ["-ax", "-ww", "-o", "pid=,ppid=,args="]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = FileHandle.nullDevice
        do {
            defer { try? pipe.fileHandleForReading.close() }
            try task.run()
            let data = (try? pipe.fileHandleForReading.readToEnd()) ?? Data()
            task.waitUntilExit()
            let output = String(data: data, encoding: .utf8) ?? ""
            return hasRunningAntigravityProcess(
                psPidPpidArgsOutput: output,
                appPaths: appPaths,
                includeLanguageServer: includeLanguageServer
            )
        } catch {
            return false
        }
    }

    private static func liveBlockingProcessRoles(
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path),
        includeLanguageServer: Bool = false
    ) -> [String] {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/ps")
        task.arguments = ["-ax", "-ww", "-o", "pid=,ppid=,args="]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = FileHandle.nullDevice
        do {
            defer { try? pipe.fileHandleForReading.close() }
            try task.run()
            let data = (try? pipe.fileHandleForReading.readToEnd()) ?? Data()
            task.waitUntilExit()
            let output = String(data: data, encoding: .utf8) ?? ""
            return describeBlockingAntigravityProcesses(
                psPidPpidArgsOutput: output,
                appPaths: appPaths,
                includeLanguageServer: includeLanguageServer
            )
        } catch {
            return []
        }
    }

    static func reopenLaunchAction(
        launchAntigravityOnStart: Bool,
        hasVisibleMainWindow: Bool,
        isAntigravityRunning: Bool
    ) -> ReopenLaunchAction {
        if launchAntigravityOnStart && !hasVisibleMainWindow && !isAntigravityRunning {
            return .launchAntigravityInBackground
        }
        return .showMainPanel
    }

    func terminateDetachedDaemonsGracefully(
        appPaths: [String] = DesktopApplicationTarget.allTargets.map(\.path),
        timeoutSeconds: TimeInterval = 8.0,
        pollIntervalMilliseconds: Int = 150,
        completion: @escaping (QuitAntigravityResult) -> Void
    ) {
        suppressLifecycleAutoQuit(seconds: 30.0)
        let queue = DispatchQueue(label: "local.gravitybox.daemon-cleanup", qos: .userInitiated)
        let currentUid = Int32(getuid())

        func finish(_ result: QuitAntigravityResult) {
            DispatchQueue.main.async { [weak self] in
                self?.suppressLifecycleAutoQuit(seconds: 20.0)
                completion(result)
            }
        }

        queue.async {
            let registeredRunning = DesktopApplicationTarget.isRegisteredRunning()
            let initial = Self.inspectLiveAntigravityProcesses(appPaths: appPaths)
            if registeredRunning || initial.hasUiProcesses {
                let roles = initial.uiRoles.isEmpty ? ["registered-app"] : initial.uiRoles
                finish(.uiStillRunning(roles: roles))
                return
            }
            if initial.detachedDaemons.isEmpty {
                queue.asyncAfter(deadline: .now() + .milliseconds(250)) {
                    finish(.exited)
                }
                return
            }

            let eligiblePids = Set(initial.detachedDaemons.map(\.pid))
            var trackedKindsByPid: [Int32: DetachedDaemonKind] = Dictionary(
                uniqueKeysWithValues: initial.detachedDaemons.map { ($0.pid, $0.kind) }
            )
            let parentPidsInBatch = Set(initial.detachedDaemons.map(\.ppid))
            // Send SIGTERM to leaf children before parent daemons so exiting parents do not reparent children mid-poll.
            let orderedDaemons = initial.detachedDaemons.sorted { lhs, rhs in
                let lhsIsParent = parentPidsInBatch.contains(lhs.pid)
                let rhsIsParent = parentPidsInBatch.contains(rhs.pid)
                if lhsIsParent != rhsIsParent {
                    return !lhsIsParent
                }
                return lhs.pid > rhs.pid
            }

            var signaledCount = 0
            for daemon in orderedDaemons {
                guard let liveProc = Self.readSingleProcessUidAndArgs(pid: daemon.pid) else { continue }
                let allowedDescendant = eligiblePids.contains(daemon.pid)
                    && liveProc.uid == currentUid
                    && daemon.pid > 1
                    && !liveProc.args.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/Applications/Antigravity - Insiders.app/Contents/")
                    && Self.isDetachedChildCandidateArgs(liveProc.args, appPaths: appPaths)
                guard Self.isEligibleDetachedDaemonForTermination(
                    uid: liveProc.uid,
                    currentUid: currentUid,
                    pid: daemon.pid,
                    args: liveProc.args,
                    appPaths: appPaths
                ) || allowedDescendant else {
                    continue
                }
                if Darwin.kill(daemon.pid, SIGTERM) == 0 {
                    signaledCount += 1
                }
            }
            lifecycleLogger.info("已向 \(signaledCount, privacy: .public) 个脱管守护进程发送 SIGTERM 温和收尾请求。")

            let start = Date()
            func pollStep() {
                let nowRegistered = DesktopApplicationTarget.isRegisteredRunning()
                let detailed = Self.inspectLiveAntigravityProcessesDetailed(appPaths: appPaths)
                switch Self.evaluateDetachedPollStep(
                    registeredRunning: nowRegistered,
                    detailed: detailed,
                    trackedKindsByPid: &trackedKindsByPid,
                    appPaths: appPaths
                ) {
                case .uiStillRunning(let roles):
                    finish(.uiStillRunning(roles: roles))
                    return
                case .exited:
                    queue.asyncAfter(deadline: .now() + .milliseconds(250)) {
                        finish(.exited)
                    }
                    return
                case .stillExiting(let remainingDaemons):
                    if Date().timeIntervalSince(start) >= timeoutSeconds {
                        let remainingInspection = AntigravityProcessInspection(uiRoles: [], detachedDaemons: remainingDaemons)
                        let kinds = remainingInspection.detachedDaemonKinds
                        let pids = remainingDaemons.map(\.pid)
                        lifecycleLogger.warning("脱管守护进程温和退出超时，保留阻塞并由用户介入: kinds=\(kinds.joined(separator: ","), privacy: .public)")
                        finish(.detachedDaemonsRemaining(kinds: kinds, pids: pids))
                        return
                    }
                    queue.asyncAfter(deadline: .now() + .milliseconds(pollIntervalMilliseconds)) {
                        pollStep()
                    }
                }
            }

            queue.asyncAfter(deadline: .now() + .milliseconds(min(80, pollIntervalMilliseconds))) {
                pollStep()
            }
        }
    }

    func quitAntigravityAndWaitDetailed(completion: @escaping (QuitAntigravityResult) -> Void) {
        suppressLifecycleAutoQuit(seconds: 30.0)
        let appPaths = DesktopApplicationTarget.allTargets.map(\.path)
        let queue = DispatchQueue(label: "local.gravitybox.quit-wait", qos: .userInitiated)
        let start = Date()
        var observedDetachedKindsByPid: [Int32: DetachedDaemonKind] = [:]

        func terminateRunningTargets() {
            let matchingApps = NSRunningApplication.runningApplications(withBundleIdentifier: DesktopApplicationTarget().bundleIdentifier)
                .filter { DesktopApplicationTarget.matchesAny($0) && !$0.isTerminated }
            for app in matchingApps { _ = app.terminate() }
        }

        func finish(_ result: QuitAntigravityResult) {
            DispatchQueue.main.async { [weak self] in
                self?.suppressLifecycleAutoQuit(seconds: 20.0)
                completion(result)
            }
        }

        func pollStep(retriedTerminate: Bool, uiExitedAt: Date?) {
            let stillRegistered = DesktopApplicationTarget.isRegisteredRunning()
            let detailed = Self.inspectLiveAntigravityProcessesDetailed(appPaths: appPaths)
            let eval = Self.evaluateDetachedPollStep(
                registeredRunning: stillRegistered,
                detailed: detailed,
                trackedKindsByPid: &observedDetachedKindsByPid,
                appPaths: appPaths
            )

            switch eval {
            case .uiStillRunning(let roles):
                let elapsed = Date().timeIntervalSince(start)
                if elapsed >= 15.0 {
                    finish(.uiStillRunning(roles: roles))
                    return
                }
                let nextRetried: Bool
                if !retriedTerminate && elapsed >= 2.0 {
                    nextRetried = true
                    DispatchQueue.main.async { terminateRunningTargets() }
                } else {
                    nextRetried = retriedTerminate
                }
                queue.asyncAfter(deadline: .now() + .milliseconds(150)) {
                    pollStep(retriedTerminate: nextRetried, uiExitedAt: nil)
                }
                return
            case .exited:
                // Allow LaunchServices / runningboardd to finish unregistering the terminated app job before relaunch.
                queue.asyncAfter(deadline: .now() + .milliseconds(300)) { finish(.exited) }
                return
            case .stillExiting:
                // Give detached language_server / sidecar daemons a 2.0s natural drain grace window after UI exit.
                let exitedAnchor = uiExitedAt ?? Date()
                if Date().timeIntervalSince(exitedAnchor) >= 2.0 {
                    self.terminateDetachedDaemonsGracefully(appPaths: appPaths, timeoutSeconds: 8.0, completion: completion)
                    return
                }
                queue.asyncAfter(deadline: .now() + .milliseconds(150)) {
                    pollStep(retriedTerminate: retriedTerminate, uiExitedAt: exitedAnchor)
                }
            }
        }

        DispatchQueue.main.async { terminateRunningTargets() }
        queue.asyncAfter(deadline: .now() + .milliseconds(50)) {
            pollStep(retriedTerminate: false, uiExitedAt: nil)
        }
    }

    func quitAntigravityAndWait(completion: @escaping (Bool) -> Void) {
        quitAntigravityAndWaitDetailed { result in
            completion(result == .exited)
        }
    }

    func effectiveConfiguredLanguage() -> String {
        if let pendingLanguageTarget { return pendingLanguageTarget }
        if let configured = configuration?.value.appLanguage?.trimmingCharacters(in: .whitespacesAndNewlines),
           !configured.isEmpty {
            return configured
        }
        return L10n.shared.configuredLanguage
    }

    func setGlobalLanguage(_ configured: String) {
        let trimmed = configured.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetLanguage = trimmed.isEmpty ? "system" : trimmed
        let previousConfigured = effectiveConfiguredLanguage()
        let previousStatus = statusValue
        let previousLocale = bridge?.preferredLocale

        languageCommandGeneration += 1
        let commandGen = languageCommandGeneration
        pendingLanguageTarget = targetLanguage
        configuration.value.appLanguage = targetLanguage
        try? configuration.save()
        bridge?.preferredLocale = targetLanguage

        let resolved = L10n.shared.setLanguage(targetLanguage, notify: true)
        let explicitDisabled = configuration.value.translationEnabled == false
        let wantsTranslation = resolved != "en" && !explicitDisabled
        statusValue.configuredLanguage = targetLanguage
        statusValue.locale = resolved
        statusValue.translationEnabled = wantsTranslation
        if statusValue.mode == "debug-port-missing" {
            if !wantsTranslation && !effectiveHudEnabled() {
                statusValue.mode = "paused"
            }
        } else if wantsTranslation {
            if statusValue.mode == "paused" || statusValue.mode == "error" || statusValue.mode == "starting" {
                statusValue.mode = "waiting"
            }
        } else {
            statusValue.mode = "paused"
        }
        applyLocalizedChrome()

        let sendCommand = { [weak self] in
            guard let self, commandGen == self.languageCommandGeneration else { return }
            self.bridge.send([
                "command": "language_set",
                "language": targetLanguage,
                "systemLocales": Locale.preferredLanguages
            ]) { [weak self] result in
                DispatchQueue.main.async {
                    guard let self, commandGen == self.languageCommandGeneration else { return }
                    self.pendingLanguageTarget = nil
                    switch result {
                    case .success(let value):
                        if let raw = value["status"] as? [String: Any] {
                            self.reachable = true
                            self.recoveryAttempts = 0
                            self.statusValue = self.mergeStatusSnapshot(raw, previous: self.statusValue)
                            self.updateViews()
                        }
                        self.refresh()
                    case .failure(let error):
                        self.configuration.value.appLanguage = previousConfigured
                        try? self.configuration.save()
                        self.bridge?.preferredLocale = previousLocale
                        _ = L10n.shared.setLanguage(previousConfigured, notify: true)
                        self.statusValue.configuredLanguage = previousStatus.configuredLanguage
                        self.statusValue.locale = previousStatus.locale
                        self.statusValue.translationEnabled = previousStatus.translationEnabled
                        self.statusValue.mode = previousStatus.mode
                        self.applyLocalizedChrome()
                        self.showMessage(error.localizedDescription, error: true)
                        self.refresh()
                    }
                }
            }
        }
        if !reachable && !bridge.isOwnedProcessRunning {
            recoveryAttempts = 0
            nextRecoveryAt = .distantPast
            bridge.launch { _ in sendCommand() }
        } else {
            sendCommand()
        }
    }

    @objc func selectGlobalLanguageFromMenu(_ sender: NSMenuItem) {
        guard let code = sender.representedObject as? String else { return }
        setGlobalLanguage(code)
    }

    func effectiveTranslationEnabled() -> Bool {
        if let pending = pendingTranslationTarget { return pending }
        if L10n.shared.currentLocale == "en" || statusValue.locale == "en" { return false }
        if let live = statusValue.translationEnabled { return live }
        if let configured = configuration?.value.translationEnabled { return configured }
        return true
    }

    func setTranslationEnabled(_ enable: Bool) {
        let previousStatus = statusValue
        let previousConfig = configuration.value.translationEnabled
        translationCommandGeneration += 1
        let commandGen = translationCommandGeneration
        pendingTranslationTarget = enable
        statusValue.translationEnabled = enable
        configuration.value.translationEnabled = enable
        try? configuration.save()
        if !enable {
            if statusValue.mode != "debug-port-missing" {
                statusValue.mode = "paused"
            }
            if statusValue.localizationState != "native_upstream" {
                statusValue.localizationState = "paused"
            }
        } else if statusValue.mode == "paused" {
            statusValue.mode = "waiting"
        }
        updateViews()
        let cmd = enable ? "resume" : "pause"
        bridge.send(["command": cmd]) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, commandGen == self.translationCommandGeneration else { return }
                self.pendingTranslationTarget = nil
                switch result {
                case .success(let value):
                    if let raw = value["status"] as? [String: Any] {
                        self.reachable = true
                        self.recoveryAttempts = 0
                        self.statusValue = self.mergeStatusSnapshot(raw, previous: self.statusValue)
                    }
                    self.updateViews()
                case .failure(let error):
                    self.statusValue.translationEnabled = previousStatus.translationEnabled
                    self.statusValue.mode = previousStatus.mode
                    self.statusValue.localizationState = previousStatus.localizationState
                    self.configuration.value.translationEnabled = previousConfig
                    try? self.configuration.save()
                    self.updateViews()
                    self.showMessage(error.localizedDescription, error: true)
                }
            }
        }
    }

    func effectiveHudEnabled() -> Bool {
        if let pending = pendingHudTarget { return pending }
        if let live = statusValue.hudEnabled { return live }
        return configuration?.value.hudEnabled ?? true
    }
    func setHudEnabled(_ enable: Bool) {
        let previousStatus = statusValue
        let previousConfig = configuration.value.hudEnabled
        hudCommandGeneration += 1
        let commandGen = hudCommandGeneration
        pendingHudTarget = enable
        statusValue.hudEnabled = enable
        configuration.value.hudEnabled = enable
        try? configuration.save()
        updateViews()
        bridge.send(["command": "hud_set", "enabled": enable]) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, commandGen == self.hudCommandGeneration else { return }
                self.pendingHudTarget = nil
                switch result {
                case .success(let value):
                    if let raw = value["status"] as? [String: Any] {
                        self.reachable = true
                        self.recoveryAttempts = 0
                        self.statusValue = self.mergeStatusSnapshot(raw, previous: self.statusValue)
                    }
                    self.updateViews()
                case .failure(let error):
                    self.statusValue.hudEnabled = previousStatus.hudEnabled
                    self.configuration.value.hudEnabled = previousConfig
                    try? self.configuration.save()
                    self.updateViews()
                    self.showMessage(error.localizedDescription, error: true)
                }
            }
        }
    }
    @objc func toggleHud() {
        setHudEnabled(!effectiveHudEnabled())
    }
    var isSafeRelaunchInFlight: Bool {
        safeRelaunchInFlightIds.contains(ObjectIdentifier(self))
    }

    @objc func handleAppIconReopen() {
        let hasVisibleMainWindow = window?.isVisible == true && window?.isMiniaturized != true
        let action = Self.reopenLaunchAction(
            launchAntigravityOnStart: configuration?.value.launchAntigravityOnStart == true,
            hasVisibleMainWindow: hasVisibleMainWindow,
            isAntigravityRunning: Self.isAntigravityRunning()
        )
        switch action {
        case .launchAntigravityInBackground:
            launchAntigravityDirectly()
        case .showMainPanel:
            showPanel()
        }
    }

    func launchAntigravityDirectly() {
        #if NATIVE_UI_TEST
        openedApplications += 1
        #else
        suppressLifecycleAutoQuit(seconds: 30.0)
        let launchPath = DesktopApplicationTarget.preferredLaunchPath(fallbackChannel: Self.applicationChannel)
        let config = Self.makeOpenConfiguration(environment: currentAntigravityLaunchEnvironment())
        NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: launchPath), configuration: config) { [weak self] _, error in
            if let error {
                DispatchQueue.main.async { self?.showMessage(error.localizedDescription, error: true) }
            }
        }
        #endif
    }

    @objc func openAntigravity() {
        let proxyResolution = currentProxyResolution()
        #if NATIVE_UI_TEST
        let key = ObjectIdentifier(self)
        let running = safeRelaunchTestingHooksById[key]?.isRunning?() ?? true
        if running && (statusValue.mode == "debug-port-missing" || needsProxyRelaunch(resolution: proxyResolution)) {
            safeRelaunchAntigravityForDebug()
            return
        }
        launchAntigravityDirectly()
        #else
        let running = Self.isAntigravityRunning()
        guard running else {
            launchAntigravityDirectly()
            return
        }
        let key = ObjectIdentifier(self)
        guard !openAntigravityProbeInFlightIds.contains(key) else { return }
        openAntigravityProbeInFlightIds.insert(key)
        let wantsTranslation = effectiveTranslationEnabled()
        let wantsConnection = effectiveHudEnabled() || wantsTranslation
        let isDebugPortMissingMode = statusValue.mode == "debug-port-missing"
        let appPath = targetApplication.path
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let needsDebugPortRelaunch: Bool
            if isDebugPortMissingMode {
                needsDebugPortRelaunch = true
            } else if wantsConnection {
                needsDebugPortRelaunch = !(Self.hasLiveDevToolsPort() || Self.hasLiveAntigravityWithDebugPort())
            } else {
                needsDebugPortRelaunch = false
            }
            let needsProxy: Bool
            if needsDebugPortRelaunch {
                needsProxy = false
            } else if case .active = proxyResolution {
                switch SystemProxyResolver.inspectRunningAntigravity(expected: proxyResolution, appPath: appPath) {
                case .missing, .mismatch:
                    needsProxy = true
                case .notRunning, .matched, .overriddenByShell, .unknown:
                    needsProxy = false
                }
            } else {
                needsProxy = false
            }
            DispatchQueue.main.async {
                openAntigravityProbeInFlightIds.remove(key)
                guard let self, !self.quitting else { return }
                if Self.isAntigravityRunning() && (needsDebugPortRelaunch || needsProxy) {
                    self.safeRelaunchAntigravityForDebug()
                } else {
                    self.launchAntigravityDirectly()
                }
            }
        }
        #endif
    }

    @objc func safeRelaunchAntigravityForDebug() {
        let key = ObjectIdentifier(self)
        guard !safeRelaunchInFlightIds.contains(key) else { return }
        safeRelaunchInFlightIds.insert(key)
        updateViews()

        #if NATIVE_UI_TEST
        guard safeRelaunchTestingHooksById[key] != nil else {
            safeRelaunchInFlightIds.remove(key)
            updateViews()
            return
        }
        performSafeRelaunchAfterConfirm(key: key)
        #else
        if statusValue.sshWindowsCount > 0 {
            let hostsSummary = statusValue.activeSshHosts.isEmpty
                ? "SSH"
                : statusValue.activeSshHosts.joined(separator: L10n.shared.isEnglish ? ", " : "、")
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = L10n.t("ssh.relaunch.confirm_title", fallback: "确认安全重启 Antigravity？")
            alert.informativeText = L10n.t("ssh.relaunch.active_windows_warning", ["count": statusValue.sshWindowsCount, "hosts": hostsSummary])
            alert.addButton(withTitle: L10n.t("ssh.relaunch.confirm_btn", fallback: "继续安全重启"))
            alert.addButton(withTitle: L10n.t("common.cancel"))
            presentSheetAlert(alert) { [weak self] resp in
                guard resp == .alertFirstButtonReturn else {
                    safeRelaunchInFlightIds.remove(key)
                    self?.updateViews()
                    return
                }
                self?.performSafeRelaunchAfterConfirm(key: key)
            }
            return
        }
        performSafeRelaunchAfterConfirm(key: key)
        #endif
    }

    private func performSafeRelaunchAfterConfirm(key: ObjectIdentifier) {
        suppressLifecycleAutoQuit(seconds: 30.0)

        let terminateTargets: (Bool) -> Void = { activateFirst in
            #if NATIVE_UI_TEST
            if let hook = safeRelaunchTestingHooksById[key]?.terminate {
                hook()
                return
            }
            #endif
            let matchingApps = NSRunningApplication.runningApplications(withBundleIdentifier: DesktopApplicationTarget().bundleIdentifier)
                .filter { DesktopApplicationTarget.matchesAny($0) && !$0.isTerminated }
            for app in matchingApps {
                if activateFirst {
                    _ = app.activate(options: [])
                }
                _ = app.terminate()
            }
        }

        let start = Date()
        terminateTargets(false)

        #if NATIVE_UI_TEST
        let hooks = safeRelaunchTestingHooksById[key]
        let maxWaitSeconds = hooks?.timeoutSeconds ?? 15.0
        let pollIntervalMs = hooks?.pollIntervalMilliseconds ?? 150
        let settleDelayMs = 20

        func isStillRunningForTest() -> Bool {
            let currentHooks = safeRelaunchTestingHooksById[key]
            let mainRunning = currentHooks?.isRunning?() ?? Self.isAntigravityRunning()
            let subRunning = currentHooks?.hasSubprocesses?() ?? false
            return mainRunning || subRunning
        }

        func pollStepTest() {
            if !isStillRunningForTest() {
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(settleDelayMs)) { [weak self] in
                    guard let self else {
                        safeRelaunchInFlightIds.remove(key)
                        return
                    }
                    self.suppressLifecycleAutoQuit(seconds: 20.0)
                    self.relaunchAntigravityForSafeDebug(
                        attemptsRemaining: 3,
                        attemptNumber: 1,
                        key: key
                    )
                }
                return
            }
            if Date().timeIntervalSince(start) >= maxWaitSeconds {
                safeRelaunchInFlightIds.remove(key)
                updateViews()
                showMessage(
                    L10n.t("assistant.safe_relaunch_timeout", fallback: "Antigravity 在 15 秒内未能退出，未强制关闭。请先保存工作并手动退出 Antigravity，再通过「打开 Antigravity」重新启动。"),
                    error: true
                )
                refresh()
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(pollIntervalMs)) { [weak self] in
                guard self != nil else {
                    safeRelaunchInFlightIds.remove(key)
                    return
                }
                pollStepTest()
            }
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(min(50, pollIntervalMs))) { [weak self] in
            guard self != nil else {
                safeRelaunchInFlightIds.remove(key)
                return
            }
            pollStepTest()
        }
        #else
        let appPaths = DesktopApplicationTarget.allTargets.map(\.path)
        let queue = DispatchQueue(label: "local.gravitybox.safe-relaunch", qos: .userInitiated)
        let maxWaitSeconds: TimeInterval = 15.0
        let pollIntervalMs = 150
        let settleDelayMs = 300
        var retriedTerminate = false

        func pollStep() {
            // Safe relaunch only resets the Electron UI shell for --remote-debugging-port; ignore detached language_server / sidecar_sdk trees.
            let registeredRunning = DesktopApplicationTarget.isRegisteredRunning()
            let stillRunning = registeredRunning
                || Self.hasLiveAntigravitySubprocesses(appPaths: appPaths, includeLanguageServer: false)
            if !stillRunning {
                queue.asyncAfter(deadline: .now() + .milliseconds(settleDelayMs)) { [weak self] in
                    DispatchQueue.main.async {
                        guard let self else {
                            safeRelaunchInFlightIds.remove(key)
                            return
                        }
                        self.suppressLifecycleAutoQuit(seconds: 20.0)
                        self.relaunchAntigravityForSafeDebug(
                            attemptsRemaining: 3,
                            attemptNumber: 1,
                            key: key
                        )
                    }
                }
                return
            }
            let elapsed = Date().timeIntervalSince(start)
            if elapsed >= maxWaitSeconds {
                let roles = Self.liveBlockingProcessRoles(appPaths: appPaths, includeLanguageServer: false)
                let roleSummary = roles.isEmpty ? (registeredRunning ? "registered-app" : "unknown") : roles.joined(separator: ",")
                lifecycleLogger.warning("安全重启等待 Antigravity 退出超时 (15s)，未强制关闭；阻塞进程角色: \(roleSummary, privacy: .public)")
                DispatchQueue.main.async { [weak self] in
                    safeRelaunchInFlightIds.remove(key)
                    guard let self else { return }
                    self.updateViews()
                    self.showMessage(
                        L10n.t("assistant.safe_relaunch_timeout", fallback: "Antigravity 在 15 秒内未能退出，未强制关闭。请先保存工作并手动退出 Antigravity，再通过「打开 Antigravity」重新启动。"),
                        error: true
                    )
                    self.refresh()
                }
                return
            }
            if !retriedTerminate && elapsed >= 2.0 && registeredRunning {
                retriedTerminate = true
                DispatchQueue.main.async {
                    terminateTargets(true)
                }
            }
            queue.asyncAfter(deadline: .now() + .milliseconds(pollIntervalMs)) { [weak self] in
                guard self != nil else {
                    DispatchQueue.main.async { safeRelaunchInFlightIds.remove(key) }
                    return
                }
                pollStep()
            }
        }

        queue.asyncAfter(deadline: .now() + .milliseconds(50)) { [weak self] in
            guard self != nil else {
                DispatchQueue.main.async { safeRelaunchInFlightIds.remove(key) }
                return
            }
            pollStep()
        }
        #endif
    }

    private func relaunchAntigravityForSafeDebug(
        attemptsRemaining: Int = 3,
        attemptNumber: Int = 1,
        key: ObjectIdentifier
    ) {
        #if NATIVE_UI_TEST
        let hooks = safeRelaunchTestingHooksById[key]
        let retryDelayMs = hooks?.relaunchRetryDelayMilliseconds ?? 20
        if let attemptHook = hooks?.relaunchAttempt {
            attemptHook(attemptNumber) { [weak self] launched in
                DispatchQueue.main.async {
                    guard let self else {
                        safeRelaunchInFlightIds.remove(key)
                        return
                    }
                    if launched {
                        safeRelaunchInFlightIds.remove(key)
                        self.openedApplications += 1
                        self.updateViews()
                        self.refresh()
                    } else if attemptsRemaining > 1 {
                        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(retryDelayMs)) { [weak self] in
                            guard let self else {
                                safeRelaunchInFlightIds.remove(key)
                                return
                            }
                            self.relaunchAntigravityForSafeDebug(
                                attemptsRemaining: attemptsRemaining - 1,
                                attemptNumber: attemptNumber + 1,
                                key: key
                            )
                        }
                    } else {
                        safeRelaunchInFlightIds.remove(key)
                        self.updateViews()
                        self.showMessage(
                            L10n.t("assistant.safe_relaunch_failed", ["detail": L10n.t("assistant.relaunch_manual")]),
                            error: true
                        )
                        self.refresh()
                    }
                }
            }
            return
        }
        safeRelaunchInFlightIds.remove(key)
        launchAntigravityDirectly()
        updateViews()
        refresh()
        return
        #else
        suppressLifecycleAutoQuit(seconds: 30.0)
        let launchPath = DesktopApplicationTarget.preferredLaunchPath(fallbackChannel: Self.applicationChannel)
        let launchEnv = currentAntigravityLaunchEnvironment()
        if attemptsRemaining <= 1 {
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
                proc.arguments = Self.makeOpenCommandArguments(launchPath: launchPath, environment: launchEnv)
                proc.standardOutput = FileHandle.nullDevice
                proc.standardError = FileHandle.nullDevice
                let launchError: Error? = {
                    do {
                        try proc.run()
                        proc.waitUntilExit()
                        return proc.terminationStatus == 0 ? nil : BackendFailure(message: "open exited with \(proc.terminationStatus)")
                    } catch {
                        return error
                    }
                }()
                let result = Self.waitForDebugReadyLaunch(maxWaitSeconds: 6.0)
                guard let self else {
                    DispatchQueue.main.async { safeRelaunchInFlightIds.remove(key) }
                    return
                }
                self.handleSafeDebugLaunchVerification(
                    result: result,
                    launchError: launchError,
                    attemptsRemaining: attemptsRemaining,
                    attemptNumber: attemptNumber,
                    key: key
                )
            }
            return
        }

        let config = Self.makeOpenConfiguration(environment: launchEnv)
        NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: launchPath), configuration: config) { [weak self] _, openError in
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let result = Self.waitForDebugReadyLaunch(maxWaitSeconds: 5.0)
                guard let self else {
                    DispatchQueue.main.async { safeRelaunchInFlightIds.remove(key) }
                    return
                }
                self.handleSafeDebugLaunchVerification(
                    result: result,
                    launchError: openError,
                    attemptsRemaining: attemptsRemaining,
                    attemptNumber: attemptNumber,
                    key: key
                )
            }
        }
        #endif
    }

    #if !NATIVE_UI_TEST
    private static func waitForDebugReadyLaunch(maxWaitSeconds: TimeInterval = 5.0) -> (running: Bool, debugReady: Bool) {
        let deadline = Date().addingTimeInterval(maxWaitSeconds)
        while Date() < deadline {
            let running = isAntigravityRunning()
            let debugReady = running && (hasLiveDevToolsPort() || hasLiveAntigravityWithDebugPort())
            if debugReady {
                return (true, true)
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
        let running = isAntigravityRunning()
        let debugReady = running && (hasLiveDevToolsPort() || hasLiveAntigravityWithDebugPort())
        return (running, debugReady)
    }

    private func handleSafeDebugLaunchVerification(
        result: (running: Bool, debugReady: Bool),
        launchError: Error?,
        attemptsRemaining: Int,
        attemptNumber: Int,
        key: ObjectIdentifier
    ) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                safeRelaunchInFlightIds.remove(key)
                return
            }
            if result.debugReady {
                safeRelaunchInFlightIds.remove(key)
                self.updateViews()
                self.refresh()
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
                    self?.refresh()
                }
                return
            }
            if !result.running && attemptsRemaining > 1 {
                self.relaunchAntigravityForSafeDebug(
                    attemptsRemaining: attemptsRemaining - 1,
                    attemptNumber: attemptNumber + 1,
                    key: key
                )
                return
            }
            safeRelaunchInFlightIds.remove(key)
            self.updateViews()
            let detail = launchError?.localizedDescription ?? L10n.t("assistant.relaunch_manual")
            self.showMessage(L10n.t("assistant.safe_relaunch_failed", ["detail": detail]), error: true)
            self.refresh()
        }
    }
    #endif

    func relaunchAntigravityAfterSwitch(attemptsRemaining: Int = 3) {
        #if NATIVE_UI_TEST
        openedApplications += 1
        return
        #else
        suppressLifecycleAutoQuit(seconds: 30.0)
        let launchPath = DesktopApplicationTarget.preferredLaunchPath(fallbackChannel: Self.applicationChannel)
        let launchEnv = currentAntigravityLaunchEnvironment()
        if attemptsRemaining <= 1 {
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
                proc.arguments = Self.makeOpenCommandArguments(launchPath: launchPath, environment: launchEnv)
                proc.standardOutput = FileHandle.nullDevice
                proc.standardError = FileHandle.nullDevice
                let launchError: Error? = {
                    do {
                        try proc.run()
                        proc.waitUntilExit()
                        return proc.terminationStatus == 0 ? nil : BackendFailure(message: "open exited with \(proc.terminationStatus)")
                    } catch {
                        return error
                    }
                }()
                DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 1.2) { [weak self] in
                    guard let self else { return }
                    let running = Self.isAntigravityRunning()
                    if !running {
                        DispatchQueue.main.async {
                            let detail = launchError?.localizedDescription ?? L10n.t("assistant.relaunch_manual")
                            self.showMessage(L10n.t("assistant.relaunch_failed", ["detail": detail]), error: true)
                        }
                    }
                }
            }
            return
        }

        let config = Self.makeOpenConfiguration(environment: launchEnv)
        NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: launchPath), configuration: config) { [weak self] app, error in
            guard let self else { return }
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 1.2) { [weak self] in
                guard let self else { return }
                let running = Self.isAntigravityRunning() || (app != nil && app?.isTerminated == false)
                if running {
                    return
                }
                if attemptsRemaining > 1 {
                    DispatchQueue.main.async {
                        self.relaunchAntigravityAfterSwitch(attemptsRemaining: attemptsRemaining - 1)
                    }
                } else if let error {
                    DispatchQueue.main.async {
                        self.showMessage(L10n.t("assistant.relaunch_failed", ["detail": error.localizedDescription]), error: true)
                    }
                }
            }
        }
        #endif
    }
    static var antigravityBundlePath: String { DesktopApplicationTarget.preferredLaunchPath(fallbackChannel: applicationChannel) }
    static let lifecycleAgentLabel = "local.gravitybox.lifecycle"

    static func isAntigravityApp(_ app: NSRunningApplication) -> Bool {
        DesktopApplicationTarget.matchesAny(app)
    }

    #if NATIVE_UI_TEST
    static var isAntigravityRunningOverrideForTesting: (() -> Bool)? {
        get { isAntigravityRunningTestingOverride }
        set { isAntigravityRunningTestingOverride = newValue }
    }
    #endif

    static func isAntigravityRunning() -> Bool {
        #if NATIVE_UI_TEST
        if let override = isAntigravityRunningTestingOverride {
            return override()
        }
        #endif
        return DesktopApplicationTarget.isRegisteredRunning()
    }

    func cleanupLegacyLifecycleAgent() {
        #if !NATIVE_UI_TEST
        DispatchQueue.global(qos: .utility).async {
            AntigravityLifecycleAgent.cleanupPlistAndBootout()
        }
        #endif
    }

    func scheduleSelfHealingRestart(reason: String) {
        guard !quitting, !bridge.isRestarting, !selfHealingPending else { return }
        let now = Date()
        if now.timeIntervalSince(lastAutoRestartAt) > 60.0 {
            autoRestartAttempts = 0
        }
        guard autoRestartAttempts < 3 else {
            lifecycleLogger.error("后台子进程短时间内连续异常退出 3 次，停止自动拉起并保留报错: \(reason, privacy: .private)")
            return
        }
        autoRestartAttempts += 1
        lastAutoRestartAt = now
        selfHealingPending = true
        let attempt = autoRestartAttempts
        lifecycleLogger.warning("后台子进程异常退出 (\(reason, privacy: .private))，将在 1 秒后尝试自动自愈重启 (第 \(attempt, privacy: .public)/3 次)...")
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
            guard let self else { return }
            self.selfHealingPending = false
            guard !self.quitting, !self.reachable, !self.bridge.isOwnedProcessRunning else { return }
            self.bridge.launch { [weak self] result in
                guard let self else { return }
                switch result {
                case .success:
                    lifecycleLogger.info("后台子进程自愈重启成功，重新同步状态与用量。")
                    self.syncBackendProxyConfiguration()
                    self.refresh()
                    if self.contentVisible && self.currentPage == 2 {
                        self.usagePage?.fetch()
                    }
                    if self.isMenuPanelShown, let panel = self.menuPanelController {
                        let periodKey = MenuPanelController.periods[max(0, min(MenuPanelController.periods.count - 1, panel.selectedPeriod))]
                        self.fetchUsageSummary(period: periodKey, environmentId: panel.selectedEnvironmentId, force: true, allowCached: false)
                    }
                case .failure(let error):
                    lifecycleLogger.error("后台子进程自愈重启失败: \(error.localizedDescription, privacy: .private)")
                }
            }
        }
    }
    func syncUpdatePromptControls() {
        aboutPage?.refreshUpdateState()
        updateSheetController?.refreshState()
        if updateManager.availableRelease != nil {
            installUpdateButton?.badgeText = ""
            installUpdateButton?.toolTip = nil
            installUpdateButton?.isHidden = false
        } else {
            installUpdateButton?.badgeText = ""
            installUpdateButton?.toolTip = nil
            installUpdateButton?.isHidden = true
        }
    }

    func presentUpdateSheet() {
        guard configuration != nil, bridge != nil else { return }
        guard updateManager.availableRelease != nil else {
            checkForUpdatesFromMenu()
            return
        }
        showPanel()
        guard let hostWindow = window else { return }
        if let active = hostWindow.activeSheetWindow, active !== updateSheetController?.sheet {
            dismissAllSheetsAndPopovers()
        }
        let controller = updateSheetController ?? UpdateSheetController(app: self)
        updateSheetController = controller
        controller.show(in: hostWindow)
    }

    func recordStarPromptClicked() {
        if configuration.value.markStarPromptDismissed() {
            try? configuration.save()
        }
        aboutPage?.refreshStarButtonAppearance()
        updateSheetController?.refreshState(animatedResize: false)
    }

    @objc func installUpdateFromSidebar() {
        guard updateManager.availableRelease != nil else {
            checkForUpdatesFromMenu()
            return
        }
        presentUpdateSheet()
    }
    func configureAutoUpdateTimer() {
        autoUpdateTimer?.invalidate()
        autoUpdateTimer = nil
        #if !NATIVE_UI_TEST
        guard configuration?.value.autoUpdateEnabled == true else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
            guard let self, !self.quitting, self.configuration?.value.autoUpdateEnabled == true else { return }
            self.updateManager.checkForUpdates(silent: true)
        }
        let t = Timer(timeInterval: 6 * 3600.0, repeats: true) { [weak self] _ in
            guard let self, !self.quitting, self.configuration?.value.autoUpdateEnabled == true else { return }
            self.updateManager.checkForUpdates(silent: true)
        }
        t.tolerance = 300.0
        RunLoop.main.add(t, forMode: .common)
        autoUpdateTimer = t
        #endif
    }
    func suppressLifecycleAutoQuit(seconds: TimeInterval) {
        let candidate = Date().addingTimeInterval(seconds)
        extendLifecycleAutoQuitSuppression(until: candidate)
    }
    @objc func checkForUpdatesFromMenu() {
        if case .installing = updateManager.state {
            #if !NATIVE_UI_TEST
            NSSound.beep()
            Design.activateApplicationForcingFront()
            #endif
            window?.makeKeyAndOrderFront(nil)
            return
        }
        if window?.activeSheetWindow != nil {
            dismissAllSheetsAndPopovers()
        }
        showAbout()
        updateManager.checkForUpdates(silent: false)
    }
    @objc func quit() {
        performQuit()
    }

    func dismissAllSheetsAndPopovers(forceForUpdateQuit: Bool = false) {
        insightsPage?.annualSheet?.dismissSheet()
        cachePage?.dismissDetailPopover()
        closeMenuPopover()
        guard let window else { return }
        let isInstallingUpdate: Bool = {
            if case .installing = updateManager.state { return true }
            return false
        }()
        var safetyCounter = 0
        while let rootSheet = window.activeSheetWindow, safetyCounter < 8 {
            safetyCounter += 1
            var leaf = rootSheet
            var depth = 0
            while let child = leaf.activeSheetWindow, depth < 8 {
                leaf = child
                depth += 1
            }
            // 8-03: 安装期间通用收起流程必须尊重安装 Sheet 不可关闭契约，仅退出更新专用路径允许强制收尾。
            if !forceForUpdateQuit && isInstallingUpdate && leaf === updateSheetController?.sheet {
                break
            }
            let parent = leaf.sheetParent ?? window
            parent.endSheet(leaf)
            leaf.orderOut(nil)
        }
    }

    func quitForUpdate() {
        quitting = true
        suppressLifecycleAutoQuit(seconds: 60)
        timer?.invalidate(); timer = nil
        quotaRefreshTimer?.invalidate(); quotaRefreshTimer = nil
        quotaRefreshPollTimer?.invalidate(); quotaRefreshPollTimer = nil
        autoUpdateTimer?.invalidate(); autoUpdateTimer = nil
        removeQuotaScheduleObservers()
        if configSaveWorkItem != nil {
            configSaveWorkItem?.cancel()
            configSaveWorkItem = nil
            try? configuration?.save()
        }
        dismissAllSheetsAndPopovers(forceForUpdateQuit: true)
        window?.orderOut(nil)
        #if NATIVE_UI_TEST
        return
        #else
        bridge.forceStop(timeout: 2.0) { [weak self] in
            self?.backendStopCompleted = true
            self?.stateWatchWorkItem?.cancel()
            self?.stateWatchWorkItem = nil
            self?.directorySource?.cancel()
            self?.directorySource = nil
            NSApp.terminate(nil)
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.35) {
                Darwin._exit(0)
            }
        }
        #endif
    }

    private func finishTerminate(allow: Bool) {
        if allow {
            backendStopCompleted = true
            stateWatchWorkItem?.cancel()
            stateWatchWorkItem = nil
            directorySource?.cancel()
            directorySource = nil
        } else {
            backendStopCompleted = false
            quitting = false
        }
        if pendingTerminateReply {
            pendingTerminateReply = false
            NSApp.reply(toApplicationShouldTerminate: allow)
        } else if allow {
            NSApp.terminate(nil)
        }
    }

    private func performQuit() {
        guard !quitting else { return }
        stopBackendAndQuit()
    }
    private func stopBackendAndQuit() {
        guard !quitting else { return }
        quitting = true
        backendStopCompleted = false
        timer?.invalidate(); timer = nil
        quotaRefreshTimer?.invalidate(); quotaRefreshTimer = nil
        quotaRefreshPollTimer?.invalidate(); quotaRefreshPollTimer = nil
        autoUpdateTimer?.invalidate(); autoUpdateTimer = nil
        removeQuotaScheduleObservers()
        if configSaveWorkItem != nil {
            configSaveWorkItem?.cancel()
            configSaveWorkItem = nil
            try? configuration?.save()
        }
        dismissAllSheetsAndPopovers()
        guard bridge != nil else {
            finishTerminate(allow: true)
            return
        }
        bridge.send(["command":"stop"]) { [weak self] result in
            guard let self else { return }
            if case .success = result {
                self.finishTerminate(allow: true)
            } else if !self.bridge.isOwnedProcessRunning {
                self.finishTerminate(allow: true)
            } else {
                self.backendStopCompleted = false
                self.quitting = false
                self.installQuotaScheduleObservers()
                self.configureRefreshTimer()
                self.configureQuotaRefreshTimer()
                self.configureAutoUpdateTimer()
                self.showPanel()
                self.showMessage(L10n.t("assistant.quit_pending_restore"), error: true)
                self.finishTerminate(allow: false)
            }
        }
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if backendStopCompleted { return .terminateNow }
        if quitting {
            pendingTerminateReply = true
            return .terminateLater
        }
        pendingTerminateReply = true
        stopBackendAndQuit()
        return .terminateLater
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
            try? task.run()
            task.waitUntilExit()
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
