import Cocoa
import CFNetwork
import Darwin
import Security

protocol ProxyCredentialStoring: AnyObject {
    func read(account: String) -> String?
    func write(_ secret: String, account: String) throws
    func delete(account: String)
}

final class KeychainProxyCredentialStore: ProxyCredentialStoring {
    static let service = "com.gravitybox.antigravity.proxy"
    private let cacheLock = NSLock()
    private var readCache: [String: String] = [:]

    func invalidateCache() {
        cacheLock.lock()
        readCache.removeAll()
        cacheLock.unlock()
    }

    func read(account: String) -> String? {
        let trimmed = account.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        cacheLock.lock()
        if let cached = readCache[trimmed] {
            cacheLock.unlock()
            return cached
        }
        cacheLock.unlock()
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: trimmed,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else { return nil }
        guard let decoded = String(data: data, encoding: .utf8), !decoded.isEmpty else { return nil }
        cacheLock.lock()
        readCache[trimmed] = decoded
        cacheLock.unlock()
        return decoded
    }

    func write(_ secret: String, account: String) throws {
        let trimmed = account.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let data = secret.data(using: .utf8) else {
            throw BackendFailure(message: L10n.t("proxy.error.invalid_url", fallback: "代理地址格式无效，请使用 http://host:port 格式"))
        }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: trimmed,
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess {
            cacheLock.lock()
            if secret.isEmpty { readCache.removeValue(forKey: trimmed) } else { readCache[trimmed] = secret }
            cacheLock.unlock()
            return
        }
        if updateStatus == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            if addStatus == errSecSuccess {
                cacheLock.lock()
                if secret.isEmpty { readCache.removeValue(forKey: trimmed) } else { readCache[trimmed] = secret }
                cacheLock.unlock()
                return
            }
            throw BackendFailure(message: L10n.t(
                "settings.proxy.keychain_save_failed",
                ["status": "\(addStatus)"],
                fallback: "无法将代理凭据保存至钥匙串（OSStatus \(addStatus)）"
            ))
        }
        throw BackendFailure(message: L10n.t(
            "settings.proxy.keychain_update_failed",
            ["status": "\(updateStatus)"],
            fallback: "无法更新钥匙串中的代理凭据（OSStatus \(updateStatus)）"
        ))
    }

    func delete(account: String) {
        let trimmed = account.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        cacheLock.lock()
        readCache.removeValue(forKey: trimmed)
        cacheLock.unlock()
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: trimmed,
        ]
        _ = SecItemDelete(query as CFDictionary)
    }
}

final class InMemoryProxyCredentialStore: ProxyCredentialStoring {
    var entries: [String: String] = [:]
    var failNextWriteError: Error?

    func read(account: String) -> String? {
        entries[account]
    }

    func write(_ secret: String, account: String) throws {
        if let err = failNextWriteError {
            failNextWriteError = nil
            throw err
        }
        entries[account] = secret
    }

    func delete(account: String) {
        entries.removeValue(forKey: account)
    }

    func allKeys() -> [String] {
        Array(entries.keys).sorted()
    }
}

enum AntigravityProxyMode: String, CaseIterable, Codable {
    case off
    case system
    case manual
}

enum UnsupportedSystemProxyKind: Equatable {
    case pac(String)
    case socksOnly(String)
}

struct SystemProxySnapshot: Equatable {
    let httpUrl: String?
    let httpsUrl: String?
    let socksUrl: String?
    let pacUrl: String?
    let exceptions: [String]

    init(
        httpUrl: String? = nil,
        httpsUrl: String? = nil,
        socksUrl: String? = nil,
        pacUrl: String? = nil,
        exceptions: [String] = []
    ) {
        self.httpUrl = httpUrl
        self.httpsUrl = httpsUrl
        self.socksUrl = socksUrl
        self.pacUrl = pacUrl
        self.exceptions = exceptions
    }
}

enum ProxyResolution: Equatable {
    case disabled
    case active(httpUrl: String, httpsUrl: String, noProxy: String, displayUrl: String)
    case systemNotConfigured
    case systemUnsupported(UnsupportedSystemProxyKind)
    case invalidManual(String)
}

enum RunningAntigravityProxyState: Equatable {
    case notRunning
    case matched(activeUrl: String)
    case missing
    case mismatch(actualUrl: String, expectedUrl: String)
    case overriddenByShell(lsActualUrl: String, appInjectedUrl: String, expectedUrl: String)
    case unknown
}

enum SystemProxyResolver {
    static var testSystemProxySettingsOverride: [String: Any]? = nil
    static var testRunningProxyStateOverride: RunningAntigravityProxyState? = nil

    static let mandatoryNoProxyEntries = ["127.0.0.1", "localhost", "::1"]

    static func readSystemProxySnapshot(rawSettings: [String: Any]? = nil) -> SystemProxySnapshot {
        let settings: [String: Any]
        if let rawSettings {
            settings = rawSettings
        } else if let override = testSystemProxySettingsOverride {
            settings = override
        } else {
            settings = (CFNetworkCopySystemProxySettings()?.takeRetainedValue() as? [String: Any]) ?? [:]
        }

        let httpUrl: String? = {
            guard isEnabled(settings[kCFNetworkProxiesHTTPEnable as String]) else { return nil }
            return formatProxyEndpoint(
                rawHost: settings[kCFNetworkProxiesHTTPProxy as String] as? String,
                rawPort: settings[kCFNetworkProxiesHTTPPort as String],
                defaultScheme: "http",
                requirePort: true
            )
        }()

        let httpsUrl: String? = {
            guard isEnabled(settings[kCFNetworkProxiesHTTPSEnable as String]) else { return nil }
            return formatProxyEndpoint(
                rawHost: settings[kCFNetworkProxiesHTTPSProxy as String] as? String,
                rawPort: settings[kCFNetworkProxiesHTTPSPort as String],
                defaultScheme: "http",
                requirePort: true
            )
        }()

        let socksUrl: String? = {
            guard isEnabled(settings[kCFNetworkProxiesSOCKSEnable as String]) else { return nil }
            return formatProxyEndpoint(
                rawHost: settings[kCFNetworkProxiesSOCKSProxy as String] as? String,
                rawPort: settings[kCFNetworkProxiesSOCKSPort as String],
                defaultScheme: "socks5",
                requirePort: false
            )
        }()

        let pacUrl: String? = {
            guard isEnabled(settings[kCFNetworkProxiesProxyAutoConfigEnable as String]) else { return nil }
            let raw = (settings[kCFNetworkProxiesProxyAutoConfigURLString as String] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return raw.isEmpty ? nil : raw
        }()

        let exceptions: [String] = {
            guard let rawList = settings[kCFNetworkProxiesExceptionsList as String] as? [Any] else { return [] }
            return rawList.compactMap { item in
                let trimmed = (item as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return trimmed.isEmpty ? nil : trimmed
            }
        }()

        return SystemProxySnapshot(
            httpUrl: httpUrl,
            httpsUrl: httpsUrl,
            socksUrl: socksUrl,
            pacUrl: pacUrl,
            exceptions: exceptions
        )
    }

    static func normalizeManualProxyUrl(_ raw: String) -> Result<String, BackendFailure> {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .failure(BackendFailure(
                message: L10n.t("proxy.error.empty_url", fallback: "请输入代理地址，例如 http://127.0.0.1:7890")
            ))
        }
        let hasInvalidControlOrSpace = trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) != nil
            || trimmed.unicodeScalars.contains { $0.value <= 0x1F || $0.value == 0x7F }
        guard !hasInvalidControlOrSpace else {
            return .failure(BackendFailure(
                message: L10n.t("proxy.error.invalid_url", fallback: "代理地址格式无效，请使用 http://host:port 格式")
            ))
        }

        let scheme: String
        let hadScheme: Bool
        var remainder: String
        if let schemeRange = trimmed.range(of: "://") {
            hadScheme = true
            scheme = String(trimmed[..<schemeRange.lowerBound]).lowercased()
            guard scheme == "http" || scheme == "https" else {
                return .failure(BackendFailure(
                    message: L10n.t("proxy.error.unsupported_scheme", fallback: "仅支持 http:// 或 https:// 代理地址")
                ))
            }
            remainder = String(trimmed[schemeRange.upperBound...])
        } else {
            let disallowedBareSchemes = [
                "javascript:", "vbscript:", "data:", "file:", "ftp:", "mailto:",
                "socks:", "socks4:", "socks4a:", "socks5:", "socks5h:",
                "ws:", "wss:", "about:", "blob:", "http:", "https:",
            ]
            let lowerTrimmed = trimmed.lowercased()
            if disallowedBareSchemes.contains(where: { lowerTrimmed.hasPrefix($0) }) {
                return .failure(BackendFailure(
                    message: L10n.t("proxy.error.unsupported_scheme", fallback: "仅支持 http:// 或 https:// 代理地址")
                ))
            }
            hadScheme = false
            scheme = "http"
            remainder = trimmed
        }

        if remainder.hasSuffix("/") {
            remainder.removeLast()
        }
        guard !remainder.isEmpty,
              !remainder.contains("/"),
              !remainder.contains("?"),
              !remainder.contains("#") else {
            return .failure(BackendFailure(
                message: L10n.t("proxy.error.invalid_url", fallback: "代理地址格式无效，请使用 http://host:port 格式")
            ))
        }

        let userInfoPrefix: String
        let hostPort: String
        if let atIndex = remainder.lastIndex(of: "@") {
            let rawUserInfo = String(remainder[..<atIndex])
            guard !rawUserInfo.isEmpty else {
                return .failure(BackendFailure(
                    message: L10n.t("proxy.error.invalid_url", fallback: "代理地址格式无效，请使用 http://host:port 格式")
                ))
            }
            let decodedUserInfo = rawUserInfo.removingPercentEncoding ?? rawUserInfo
            if rawUserInfo.localizedCaseInsensitiveContains("[REDACTED]")
                || rawUserInfo.localizedCaseInsensitiveContains("%5BREDACTED%5D")
                || decodedUserInfo.localizedCaseInsensitiveContains("[REDACTED]") {
                return .failure(BackendFailure(
                    message: L10n.t(
                        "proxy.error.redacted_credentials",
                        fallback: "代理地址包含脱敏占位符，请重新输入完整的代理认证信息"
                    )
                ))
            }
            userInfoPrefix = rawUserInfo + "@"
            hostPort = String(remainder[remainder.index(after: atIndex)...])
        } else {
            userInfoPrefix = ""
            hostPort = remainder
        }

        let host: String
        let portString: String
        if hostPort.hasPrefix("[") {
            guard let closeBracket = hostPort.firstIndex(of: "]") else {
                return .failure(BackendFailure(
                    message: L10n.t("proxy.error.invalid_url", fallback: "代理地址格式无效，请使用 http://host:port 格式")
                ))
            }
            host = String(hostPort[...closeBracket])
            let afterBracket = hostPort[hostPort.index(after: closeBracket)...]
            guard afterBracket.hasPrefix(":") else {
                return .failure(BackendFailure(
                    message: L10n.t("proxy.error.missing_port", fallback: "代理地址缺少端口号，请使用 host:port 格式")
                ))
            }
            portString = String(afterBracket.dropFirst())
        } else if let colonIndex = hostPort.lastIndex(of: ":") {
            host = String(hostPort[..<colonIndex])
            portString = String(hostPort[hostPort.index(after: colonIndex)...])
            if host.contains(":") {
                return .failure(BackendFailure(
                    message: L10n.t("proxy.error.invalid_url", fallback: "代理地址格式无效，请使用 http://host:port 格式")
                ))
            }
        } else {
            return .failure(BackendFailure(
                message: L10n.t("proxy.error.missing_port", fallback: "代理地址缺少端口号，请使用 host:port 格式")
            ))
        }

        guard isValidProxyHost(host) else {
            return .failure(BackendFailure(
                message: L10n.t("proxy.error.invalid_url", fallback: "代理地址格式无效，请使用 http://host:port 格式")
            ))
        }

        guard !portString.isEmpty else {
            return .failure(BackendFailure(
                message: L10n.t("proxy.error.missing_port", fallback: "代理地址缺少端口号，请使用 host:port 格式")
            ))
        }

        let isAllAsciiDigits = portString.unicodeScalars.allSatisfy { $0.value >= 48 && $0.value <= 57 }
        guard isAllAsciiDigits else {
            let key = hadScheme ? "proxy.error.invalid_port" : "proxy.error.invalid_url"
            let fallback = hadScheme ? "代理端口无效，需为 1–65535 之间的整数" : "代理地址格式无效，请使用 http://host:port 格式"
            return .failure(BackendFailure(message: L10n.t(key, fallback: fallback)))
        }

        guard let port = Int(portString), (1...65535).contains(port) else {
            return .failure(BackendFailure(
                message: L10n.t("proxy.error.invalid_port", fallback: "代理端口无效，需为 1–65535 之间的整数")
            ))
        }

        return .success("\(scheme)://\(userInfoPrefix)\(host.lowercased()):\(port)")
    }

    private static func splitProxyScheme(_ trimmed: String, lowercaseScheme: Bool = false) -> (schemePrefix: String, rest: Substring) {
        if let schemeRange = trimmed.range(of: "://") {
            let rawScheme = trimmed[..<schemeRange.lowerBound]
            if let first = rawScheme.unicodeScalars.first,
               (first.value >= 65 && first.value <= 90) || (first.value >= 97 && first.value <= 122),
               rawScheme.unicodeScalars.allSatisfy({
                   ($0.value >= 65 && $0.value <= 90)
                       || ($0.value >= 97 && $0.value <= 122)
                       || ($0.value >= 48 && $0.value <= 57)
                       || $0 == "+" || $0 == "-" || $0 == "."
               }) {
                let prefix = String(trimmed[..<schemeRange.upperBound])
                return (lowercaseScheme ? prefix.lowercased() : prefix, trimmed[schemeRange.upperBound...])
            }
        }
        return ("", trimmed[...])
    }

    private static func isProxyHostPort(_ candidate: Substring) -> Bool {
        guard !candidate.isEmpty else { return false }
        let hostPart: Substring
        let portPart: Substring
        if candidate.hasPrefix("[") {
            guard let closeBracket = candidate.firstIndex(of: "]") else { return false }
            let afterBracket = candidate[candidate.index(after: closeBracket)...]
            guard afterBracket.hasPrefix(":") else { return false }
            hostPart = candidate[candidate.index(after: candidate.startIndex)..<closeBracket]
            portPart = afterBracket.dropFirst()
        } else {
            guard let colonIdx = candidate.firstIndex(of: ":") else { return false }
            hostPart = candidate[..<colonIdx]
            portPart = candidate[candidate.index(after: colonIdx)...]
            if hostPart.contains(":") || hostPart.contains("@") { return false }
        }
        guard !hostPart.isEmpty,
              !portPart.isEmpty,
              portPart.count <= 5,
              portPart.unicodeScalars.allSatisfy({ $0.value >= 48 && $0.value <= 57 }) else {
            return false
        }
        return !hostPart.contains(where: { $0 == "/" || $0 == "?" || $0 == "#" || $0 == "@" })
    }

    private static func isLikelyProxyHost(_ host: Substring) -> Bool {
        if host.isEmpty { return false }
        if host.hasPrefix("[") && host.hasSuffix("]") && host.count >= 3 {
            return !host.dropFirst().dropLast().contains("]")
        }
        if host.lowercased() == "localhost" { return true }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        if parts.count == 4, parts.allSatisfy({ !$0.isEmpty && $0.count <= 3 && $0.unicodeScalars.allSatisfy({ $0.value >= 48 && $0.value <= 57 }) }) {
            return true
        }
        if parts.count >= 2 {
            return parts.allSatisfy { label in
                guard !label.isEmpty,
                      let first = label.unicodeScalars.first,
                      let last = label.unicodeScalars.last else { return false }
                let isAlnum: (UnicodeScalar) -> Bool = { s in
                    (s.value >= 48 && s.value <= 57) || (s.value >= 65 && s.value <= 90) || (s.value >= 97 && s.value <= 122)
                }
                guard isAlnum(first) && isAlnum(last) else { return false }
                return label.unicodeScalars.allSatisfy { isAlnum($0) || $0.value == 45 }
            }
        }
        return false
    }

    private static func isLikelyProxyHostPort(_ candidate: Substring) -> Bool {
        guard isProxyHostPort(candidate), let colonIdx = candidate.lastIndex(of: ":") else {
            return false
        }
        let hostPart = candidate[..<colonIdx]
        let portPart = candidate[candidate.index(after: colonIdx)...]
        guard let port = Int(portPart), port >= 1 && port <= 65535 else { return false }
        return isLikelyProxyHost(hostPart)
    }

    private static func splitProxyAuthority(_ rest: Substring) -> (authority: Substring, authorityEnd: Substring.Index, atIndex: Substring.Index?) {
        let delimIdx = rest.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? rest.endIndex
        let beforeDelim = rest[..<delimIdx]
        let atInBefore = beforeDelim.lastIndex(of: "@")
        if let atInBefore {
            let candidateHost = beforeDelim[beforeDelim.index(after: atInBefore)...]
            if isProxyHostPort(candidateHost) {
                return (beforeDelim, delimIdx, atInBefore)
            }
        }
        if delimIdx < rest.endIndex, let lastAt = rest.lastIndex(of: "@"), lastAt > delimIdx {
            let afterAt = rest[rest.index(after: lastAt)...]
            let afterDelim = afterAt.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? afterAt.endIndex
            let candidateHostPort = afterAt[..<afterDelim]
            let beforeIsRealEndpoint =
                isLikelyProxyHostPort(beforeDelim)
                || (beforeDelim.hasPrefix("[") && beforeDelim.hasSuffix("]") && beforeDelim.count >= 3)
            let between = rest[delimIdx..<lastAt]
            let beforeIsPortlessPathHost =
                !beforeDelim.contains(":")
                && isLikelyProxyHost(beforeDelim)
                && (between.contains("=") || (between.hasPrefix("/") && between.dropFirst().contains(where: { $0 == "/" || $0 == "?" || $0 == "#" })))
            if isProxyHostPort(candidateHostPort) || (!candidateHostPort.isEmpty && !beforeIsRealEndpoint && !beforeIsPortlessPathHost) {
                return (rest[..<afterDelim], afterDelim, lastAt)
            }
        }
        return (beforeDelim, delimIdx, atInBefore)
    }

    /// 脱敏代理 URL 中的认证凭据与敏感查询/片段，仅供 UI 副标题与日志展示。
    static func redactProxyUrl(_ raw: String, preservePath: Bool = false) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return trimmed }

        let (schemePrefix, rest) = splitProxyScheme(trimmed)
        let (authority, authorityEnd, atIndex) = splitProxyAuthority(rest)
        let pathOnly: Substring
        if preservePath && authorityEnd < rest.endIndex && rest[authorityEnd] == "/" {
            let suffix = rest[authorityEnd...]
            let queryOrFrag = suffix.firstIndex(where: { $0 == "?" || $0 == "#" }) ?? suffix.endIndex
            pathOnly = suffix[..<queryOrFrag]
        } else {
            pathOnly = ""
        }

        guard let atIndex else {
            if authorityEnd < rest.endIndex,
               rest[authorityEnd...].contains("@"),
               !isLikelyProxyHostPort(authority),
               !(authority.hasPrefix("[") && authority.hasSuffix("]") && authority.count >= 3),
               !isLikelyProxyHost(authority) {
                return "\(schemePrefix)[REDACTED]"
            }
            return "\(schemePrefix)\(authority)\(pathOnly)"
        }
        let userInfo = authority[..<atIndex]
        let hostPart = authority[authority.index(after: atIndex)...]
        guard !userInfo.isEmpty else {
            return "\(schemePrefix)\(authority)\(pathOnly)"
        }

        // P1-8: Drop full userinfo (including username or percent-encoded email) so no identity leaks into UI/diagnostics.
        return "\(schemePrefix)[REDACTED]@\(hostPart)\(pathOnly)"
    }

    static func hasEmbeddedCredentials(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let (_, rest) = splitProxyScheme(trimmed)
        let (authority, _, atIndex) = splitProxyAuthority(rest)
        guard let atIndex else { return false }
        return atIndex > authority.startIndex
    }

    /// 剥离手动代理 URL 中的认证凭据，仅回填协议、主机与端口供输入框展示。
    static func manualDisplayEndpoint(_ raw: String) -> String {
        splitManualProxyCredentials(raw).endpoint
    }

    /// 01: 将规范化或原始手动代理 URL 拆分为不含认证段的端点与可选 userInfo（如 `user:pass`）。
    static func splitManualProxyCredentials(_ raw: String) -> (endpoint: String, userInfo: String?) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return ("", nil) }
        let (schemePrefix, rest) = splitProxyScheme(trimmed, lowercaseScheme: true)
        let (authority, _, atIndex) = splitProxyAuthority(rest)
        guard let atIndex else {
            return ("\(schemePrefix)\(authority)", nil)
        }
        let userInfo = String(authority[..<atIndex])
        let hostPart = authority[authority.index(after: atIndex)...]
        return ("\(schemePrefix)\(hostPart)", userInfo.isEmpty ? nil : userInfo)
    }

    /// 01: 仅在内存中把干净端点与 Keychain 读出的 userInfo 组合为完整代理 URL，供运行期进程注入与后端同步。
    static func assembleManualProxyUrl(endpoint: String, userInfo: String?) -> String {
        let cleanEndpoint = manualDisplayEndpoint(endpoint)
        guard !cleanEndpoint.isEmpty,
              let userInfo,
              !userInfo.isEmpty,
              let schemeRange = cleanEndpoint.range(of: "://") else {
            return cleanEndpoint
        }
        let schemePrefix = cleanEndpoint[..<schemeRange.upperBound]
        let hostPart = cleanEndpoint[schemeRange.upperBound...]
        return "\(schemePrefix)\(userInfo)@\(hostPart)"
    }

    static var credentialStore: ProxyCredentialStoring = KeychainProxyCredentialStore()

    static func resolve(
        mode: AntigravityProxyMode,
        manualUrl: String,
        snapshot: SystemProxySnapshot? = nil
    ) -> ProxyResolution {
        switch mode {
        case .off:
            return .disabled
        case .manual:
            switch normalizeManualProxyUrl(manualUrl) {
            case .failure(let failure):
                return .invalidManual(failure.message)
            case .success(let normalized):
                let snap = snapshot ?? readSystemProxySnapshot()
                let noProxy = buildNoProxy(exceptions: snap.exceptions)
                return .active(
                    httpUrl: normalized,
                    httpsUrl: normalized,
                    noProxy: noProxy,
                    displayUrl: redactProxyUrl(normalized)
                )
            }
        case .system:
            let snap = snapshot ?? readSystemProxySnapshot()
            if let fallbackUrl = snap.httpUrl ?? snap.httpsUrl {
                let httpUrl = snap.httpUrl ?? fallbackUrl
                let httpsUrl = snap.httpsUrl ?? fallbackUrl
                let noProxy = buildNoProxy(exceptions: snap.exceptions)
                return .active(
                    httpUrl: httpUrl,
                    httpsUrl: httpsUrl,
                    noProxy: noProxy,
                    displayUrl: redactProxyUrl(httpsUrl)
                )
            }
            if let pac = snap.pacUrl, !pac.isEmpty {
                return .systemUnsupported(.pac(redactProxyUrl(pac, preservePath: true)))
            }
            if let socks = snap.socksUrl, !socks.isEmpty {
                return .systemUnsupported(.socksOnly(redactProxyUrl(socks)))
            }
            return .systemNotConfigured
        }
    }

    static func launchEnvironment(for resolution: ProxyResolution) -> [String: String] {
        guard case let .active(httpUrl, httpsUrl, noProxy, _) = resolution else {
            return [:]
        }
        return [
            "HTTP_PROXY": httpUrl,
            "http_proxy": httpUrl,
            "HTTPS_PROXY": httpsUrl,
            "https_proxy": httpsUrl,
            "NO_PROXY": noProxy,
            "no_proxy": noProxy,
            "NODE_USE_ENV_PROXY": "1"
        ]
    }
}
