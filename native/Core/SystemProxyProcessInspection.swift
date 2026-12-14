import Cocoa
import CFNetwork
import Darwin
import Security

extension SystemProxyResolver {
    static func processEnvironment(for pid: pid_t) -> [String: String]? {
        guard pid > 0 else { return nil }
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        var size: Int = 0
        guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size else {
            return nil
        }
        guard size <= 4 * 1024 * 1024 else { return nil }
        var buffer = [UInt8](repeating: 0, count: size)
        guard sysctl(&mib, 3, &buffer, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size else {
            return nil
        }
        return parseProcArgs2Environment(buffer, length: size)
    }

    static func parseProcArgs2Environment(_ buffer: [UInt8], length: Int? = nil) -> [String: String]? {
        let size = min(length ?? buffer.count, buffer.count)
        guard size > MemoryLayout<Int32>.size else { return nil }
        let argc: Int32 = buffer.withUnsafeBytes { raw in
            guard raw.count >= MemoryLayout<Int32>.size else { return -1 }
            return raw.loadUnaligned(as: Int32.self)
        }
        guard argc >= 0, argc < 65_536 else { return nil }

        var index = MemoryLayout<Int32>.size
        while index < size && buffer[index] != 0 { index += 1 }
        while index < size && buffer[index] == 0 { index += 1 }

        for _ in 0..<Int(argc) {
            guard index < size else { return nil }
            while index < size && buffer[index] != 0 { index += 1 }
            index += 1
        }

        while index < size && buffer[index] == 0 { index += 1 }

        var env: [String: String] = [:]
        while index < size {
            if buffer[index] == 0 { break }
            let start = index
            while index < size && buffer[index] != 0 { index += 1 }
            if index > start,
               let entry = String(bytes: buffer[start..<index], encoding: .utf8),
               let eqIndex = entry.firstIndex(of: "=") {
                let key = String(entry[..<eqIndex])
                if !key.isEmpty {
                    let value = String(entry[entry.index(after: eqIndex)...])
                    env[key] = value
                }
            }
            index += 1
        }
        return env
    }

    static func inspectRunningAntigravity(
        expected: ProxyResolution,
        appPath: String = DesktopApplicationTarget().path
    ) -> RunningAntigravityProxyState {
        if let override = testRunningProxyStateOverride {
            return override
        }
        guard case let .active(expectedHttp, expectedHttps, _, _) = expected else {
            return .notRunning
        }

        guard let psOutput = readPsPidAndArgs() else {
            return .unknown
        }
        let pids = findAntigravityPids(inPsOutput: psOutput, appPath: appPath)
        guard pids.mainPid != nil || !pids.languageServerPids.isEmpty else {
            return .notRunning
        }

        let appEnv = pids.mainPid.flatMap { processEnvironment(for: $0) }
        let lsEnvs = pids.languageServerPids.map { processEnvironment(for: $0) }
        return classifyRunningProxyState(
            expectedHttp: expectedHttp,
            expectedHttps: expectedHttps,
            appEnv: appEnv,
            languageServerEnvs: lsEnvs,
            hasMainProcess: pids.mainPid != nil
        )
    }

    // MARK: - Internal Helpers

    static func buildNoProxy(exceptions: [String]) -> String {
        var result: [String] = []
        var seen = Set<String>()
        for entry in mandatoryNoProxyEntries + exceptions {
            let trimmed = entry.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let lowered = trimmed.lowercased()
            if seen.insert(lowered).inserted {
                result.append(trimmed)
            }
        }
        return result.joined(separator: ",")
    }

    enum EnvProxyEvaluation {
        case matched(observedUrl: String)
        case mismatch(actualUrl: String)
        case missing
        case unreadable
    }

    static func evaluateEnvProxy(
        _ env: [String: String]?,
        expectedHttp: String,
        expectedHttps: String
    ) -> EnvProxyEvaluation {
        guard let env else {
            return .unreadable
        }
        let actualHttps = firstNonEmpty(env, keys: ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"])
        let actualHttp = firstNonEmpty(env, keys: ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"])
        let normExpHttps = normalizeForComparison(expectedHttps)
        let normExpHttp = normalizeForComparison(expectedHttp)
        let splitProtocols = !normExpHttp.isEmpty && !normExpHttps.isEmpty && normExpHttp != normExpHttps

        if actualHttps == nil && actualHttp == nil {
            return .missing
        }

        if splitProtocols {
            guard let httpsVal = actualHttps, let httpVal = actualHttp else {
                if let httpsVal = actualHttps, normalizeForComparison(httpsVal) != normExpHttps {
                    return .mismatch(actualUrl: httpsVal)
                }
                if let httpVal = actualHttp, normalizeForComparison(httpVal) != normExpHttp {
                    return .mismatch(actualUrl: httpVal)
                }
                return .missing
            }
            if normalizeForComparison(httpsVal) != normExpHttps {
                return .mismatch(actualUrl: httpsVal)
            }
            if normalizeForComparison(httpVal) != normExpHttp {
                return .mismatch(actualUrl: httpVal)
            }
            return .matched(observedUrl: httpsVal)
        }

        let targetNorm = !normExpHttps.isEmpty ? normExpHttps : normExpHttp
        if let httpsVal = actualHttps, normalizeForComparison(httpsVal) != targetNorm {
            return .mismatch(actualUrl: httpsVal)
        }
        if let httpVal = actualHttp, normalizeForComparison(httpVal) != targetNorm {
            return .mismatch(actualUrl: httpVal)
        }
        if let observed = actualHttps ?? actualHttp {
            return .matched(observedUrl: observed)
        }
        return .missing
    }

    static func firstNonEmpty(_ env: [String: String], keys: [String]) -> String? {
        for key in keys {
            if let raw = env[key]?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
                return raw
            }
        }
        return nil
    }

    static func classifyRunningProxyState(
        expectedHttp: String,
        expectedHttps: String,
        appEnv: [String: String]?,
        languageServerEnvs: [[String: String]?],
        hasMainProcess: Bool = true
    ) -> RunningAntigravityProxyState {
        guard hasMainProcess || !languageServerEnvs.isEmpty else {
            return .notRunning
        }

        let appEval: EnvProxyEvaluation? = hasMainProcess
            ? evaluateEnvProxy(appEnv, expectedHttp: expectedHttp, expectedHttps: expectedHttps)
            : nil
        var appObservedMatch: String?
        var appMismatch: String?
        var appMissing = false
        var appUnreadable = false
        if let appEval {
            switch appEval {
            case .matched(let url):
                appObservedMatch = url
            case .mismatch(let actualUrl):
                appMismatch = actualUrl
            case .missing:
                appMissing = true
            case .unreadable:
                appUnreadable = true
            }
        }

        if !languageServerEnvs.isEmpty {
            var firstMismatch: String?
            var firstMatched: String?
            var hasMissing = false
            var hasUnreadable = false
            for lsEnv in languageServerEnvs {
                switch evaluateEnvProxy(lsEnv, expectedHttp: expectedHttp, expectedHttps: expectedHttps) {
                case .matched(let url):
                    if firstMatched == nil { firstMatched = url }
                case .mismatch(let actualUrl):
                    if firstMismatch == nil { firstMismatch = actualUrl }
                case .missing:
                    hasMissing = true
                case .unreadable:
                    hasUnreadable = true
                }
            }
            if let lsMismatch = firstMismatch {
                if let appInjected = appObservedMatch {
                    return .overriddenByShell(
                        lsActualUrl: redactProxyUrl(lsMismatch),
                        appInjectedUrl: redactProxyUrl(appInjected),
                        expectedUrl: redactProxyUrl(expectedHttps)
                    )
                }
                return .mismatch(actualUrl: redactProxyUrl(lsMismatch), expectedUrl: redactProxyUrl(expectedHttps))
            }
            if let appMismatch {
                return .mismatch(actualUrl: redactProxyUrl(appMismatch), expectedUrl: redactProxyUrl(expectedHttps))
            }
            if hasMissing || appMissing {
                return .missing
            }
            if hasUnreadable || appUnreadable {
                return .unknown
            }
            if let observed = firstMatched ?? appObservedMatch {
                return .matched(activeUrl: redactProxyUrl(observed))
            }
            return .unknown
        }

        guard let appEval else {
            return .unknown
        }
        switch appEval {
        case .matched(let observedUrl):
            return .matched(activeUrl: redactProxyUrl(observedUrl))
        case .mismatch(let actualUrl):
            return .mismatch(actualUrl: redactProxyUrl(actualUrl), expectedUrl: redactProxyUrl(expectedHttps))
        case .missing:
            return .missing
        case .unreadable:
            return .unknown
        }
    }

    static func findAntigravityPids(
        inPsOutput psOutput: String,
        appPath: String
    ) -> (mainPid: pid_t?, languageServerPids: [pid_t]) {
        let standardizedAppPath = URL(fileURLWithPath: appPath).standardizedFileURL.path
        let macOSPrefix = standardizedAppPath + "/Contents/MacOS/"
        let contentsPrefix = standardizedAppPath + "/Contents/"

        var preferredMainPid: pid_t?
        var fallbackMainPid: pid_t?
        var languageServerPids: [pid_t] = []

        for rawLine in psOutput.split(separator: "\n") {
            let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            guard let firstSpace = trimmed.firstIndex(where: { $0 == " " || $0 == "\t" }) else { continue }
            let pidPart = String(trimmed[..<firstSpace])
            guard let pid = pid_t(pidPart), pid > 0 else { continue }
            let args = trimmed[firstSpace...].trimmingCharacters(in: .whitespacesAndNewlines)
            guard !args.isEmpty else { continue }

            if args.hasPrefix(macOSPrefix) {
                if !args.contains("--type=") {
                    if preferredMainPid == nil { preferredMainPid = pid }
                } else if fallbackMainPid == nil {
                    fallbackMainPid = pid
                }
            } else if args.contains(contentsPrefix) && args.contains("language_server") {
                languageServerPids.append(pid)
            }
        }

        return (preferredMainPid ?? fallbackMainPid, languageServerPids)
    }

    static func readPsPidAndArgs() -> String? {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/ps")
        task.arguments = ["-ax", "-ww", "-o", "pid=,args="]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = FileHandle.nullDevice
        do {
            defer { try? pipe.fileHandleForReading.close() }
            try task.run()
            let data = (try? pipe.fileHandleForReading.readToEnd()) ?? Data()
            task.waitUntilExit()
            guard task.terminationStatus == 0 else {
                return nil
            }
            return String(data: data, encoding: .utf8)
        } catch {
            return nil
        }
    }

    static func effectiveProxyValue(from env: [String: String]) -> String? {
        for key in ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] {
            if let raw = env[key]?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
                return raw
            }
        }
        return nil
    }

    static func normalizeForComparison(_ url: String) -> String {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        if case .success(let normalized) = normalizeManualProxyUrl(trimmed) {
            return normalized
        }
        var lowered = trimmed.lowercased()
        while lowered.hasSuffix("/") { lowered.removeLast() }
        return lowered
    }

    static func matchesExpected(_ actual: String, expectedHttp: String, expectedHttps: String) -> Bool {
        let normalizedActual = normalizeForComparison(actual)
        return normalizedActual == normalizeForComparison(expectedHttps)
            || normalizedActual == normalizeForComparison(expectedHttp)
    }

    static func isEnabled(_ value: Any?) -> Bool {
        if let boolVal = value as? Bool { return boolVal }
        if let intVal = value as? Int { return intVal != 0 }
        if let numVal = value as? NSNumber { return numVal.intValue != 0 }
        if let strVal = value as? String {
            return ["1", "true", "yes"].contains(strVal.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
        }
        return false
    }

    static func parsePort(_ value: Any?) -> Int? {
        let port: Int?
        if let intVal = value as? Int {
            port = intVal
        } else if let numVal = value as? NSNumber {
            port = numVal.intValue
        } else if let strVal = value as? String {
            port = Int(strVal.trimmingCharacters(in: .whitespacesAndNewlines))
        } else {
            port = nil
        }
        guard let port, (1...65535).contains(port) else { return nil }
        return port
    }

    static func formatProxyEndpoint(
        rawHost: String?,
        rawPort: Any?,
        defaultScheme: String,
        requirePort: Bool
    ) -> String? {
        guard let hostTrimmed = rawHost?.trimmingCharacters(in: .whitespacesAndNewlines),
              !hostTrimmed.isEmpty else {
            return nil
        }
        if hostTrimmed.contains("://") {
            var cleaned = hostTrimmed
            while cleaned.hasSuffix("/") { cleaned.removeLast() }
            if var comps = URLComponents(string: cleaned), comps.host?.isEmpty == false {
                if comps.port == nil, let port = parsePort(rawPort) {
                    comps.port = port
                }
                return comps.string ?? cleaned
            }
            return cleaned
        }
        let formattedHost: String
        if hostTrimmed.contains(":") && !hostTrimmed.hasPrefix("[") {
            formattedHost = "[\(hostTrimmed)]"
        } else {
            formattedHost = hostTrimmed
        }
        if let port = parsePort(rawPort) {
            return "\(defaultScheme)://\(formattedHost):\(port)"
        }
        return requirePort ? nil : "\(defaultScheme)://\(formattedHost)"
    }

    static func isValidProxyHost(_ host: String) -> Bool {
        guard !host.isEmpty else { return false }
        if host.hasPrefix("[") && host.hasSuffix("]") {
            let inner = String(host.dropFirst().dropLast())
            guard !inner.isEmpty else { return false }
            return inner.unicodeScalars.allSatisfy { scalar in
                let v = scalar.value
                return (v >= 48 && v <= 57) // 0-9
                    || (v >= 65 && v <= 70) // A-F
                    || (v >= 97 && v <= 102) // a-f
                    || v == 58 // :
                    || v == 46 // .
            }
        }
        guard !host.hasPrefix("."), !host.hasSuffix("."),
              !host.hasPrefix("-"), !host.hasSuffix("-"),
              !host.contains("..") else {
            return false
        }
        return host.unicodeScalars.allSatisfy { scalar in
            let v = scalar.value
            return (v >= 48 && v <= 57) // 0-9
                || (v >= 65 && v <= 90) // A-Z
                || (v >= 97 && v <= 122) // a-z
                || v == 46 // .
                || v == 45 // -
        }
    }
}
