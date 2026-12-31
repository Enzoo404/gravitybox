import Cocoa
import CFNetwork
import CryptoKit

extension AppUpdateManager {

    /// 清洗并按当前应用语言提取适合应用内更新弹窗展示的极简小圆点短句列表（最多 12 条）。
    /// 优先级：
    /// 1) 不可见 HTML 注释块 `<!-- app-update-en -->` / `<!-- app-update-zh -->`（英文绝不回退读中文）；
    /// 2) 无注释块时，中文优先抽取 `<details>` 内的简体中文折叠区，再统一剥离 HTML/代码块/引用/安装校验章节与分组小标题，仅保留纯短句要点。
    static func formatReleaseNotes(_ raw: String, isEnglish: Bool = L10n.shared.isEnglish) -> String {
        let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")

        func cleanInlineMarkdown(_ text: String) -> String {
            var s = text
            // 将 [label](url) 转为纯 label
            if let linkRe = try? NSRegularExpression(pattern: #"\[([^\]]+)\]\((?:https?://|mailto:)[^)\s]+\)"#) {
                s = linkRe.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "$1")
            }
            // 移除残留内联 HTML 标签
            if let tagRe = try? NSRegularExpression(pattern: #"</?[A-Za-z][^>]*>"#) {
                s = tagRe.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "")
            }
            s = s.replacingOccurrences(of: "**", with: "")
                .replacingOccurrences(of: "__", with: "")
                .replacingOccurrences(of: "`", with: "")
                .replacingOccurrences(of: "&amp;", with: "&")
                .replacingOccurrences(of: "&nbsp;", with: " ")
                .replacingOccurrences(of: "&lt;", with: "<")
                .replacingOccurrences(of: "&gt;", with: ">")
            return s.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        func extractCommentBlock(_ source: String, tag: String) -> [String]? {
            let escaped = NSRegularExpression.escapedPattern(for: tag)
            let pattern = #"<!--\s*"# + escaped + #"[ \t]*\n([\s\S]*?)-->"#
            guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
                  let match = regex.firstMatch(in: source, range: NSRange(source.startIndex..., in: source)),
                  let contentRange = Range(match.range(at: 1), in: source) else {
                return nil
            }
            var items: [String] = []
            for rawLine in source[contentRange].components(separatedBy: "\n") {
                let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                var body = trimmed
                if body.hasPrefix("- ") || body.hasPrefix("* ") || body.hasPrefix("• ") {
                    body = String(body.dropFirst(2))
                }
                let cleaned = cleanInlineMarkdown(body)
                if !cleaned.isEmpty {
                    items.append("• " + cleaned)
                    if items.count >= 12 { break }
                }
            }
            return items.isEmpty ? nil : items
        }

        func findMatchingCloseTagEnd(_ source: String, tag: String, from searchStart: String.Index) -> (contentEnd: String.Index, closeEnd: String.Index)? {
            let tokenPattern = "</?\(tag)\\b[^>]*>"
            guard let tokenRe = try? NSRegularExpression(pattern: tokenPattern, options: [.caseInsensitive]) else { return nil }
            let ns = source as NSString
            let startLoc = NSRange(searchStart..<source.endIndex, in: source).location
            let matches = tokenRe.matches(in: source, range: NSRange(location: startLoc, length: ns.length - startLoc))
            var depth = 1
            for m in matches {
                guard let r = Range(m.range, in: source) else { continue }
                let token = source[r]
                if token.hasPrefix("</") {
                    depth -= 1
                    if depth == 0 {
                        return (r.lowerBound, r.upperBound)
                    }
                } else if !token.hasSuffix("/>") {
                    depth += 1
                }
            }
            return nil
        }

        func stripBalancedHtmlBlocks(_ source: String, tag: String) -> String {
            let openPattern = "<\(tag)\\b[^>]*>"
            guard let openRe = try? NSRegularExpression(pattern: openPattern, options: [.caseInsensitive]) else { return source }
            var out = ""
            var cursor = source.startIndex
            while cursor < source.endIndex,
                  let openMatch = openRe.firstMatch(in: source, range: NSRange(cursor..<source.endIndex, in: source)),
                  let openRange = Range(openMatch.range, in: source) {
                out.append(contentsOf: source[cursor..<openRange.lowerBound])
                out.append("\n")
                if source[openRange].hasSuffix("/>") {
                    cursor = openRange.upperBound
                    continue
                }
                if let (_, closeEnd) = findMatchingCloseTagEnd(source, tag: tag, from: openRange.upperBound) {
                    cursor = closeEnd
                } else {
                    cursor = source.endIndex
                    break
                }
            }
            if cursor < source.endIndex {
                out.append(contentsOf: source[cursor..<source.endIndex])
            }
            return out
        }

        func extractChineseDetailsBody(_ source: String) -> String? {
            let openPattern = #"<details[^>]*>\s*<summary[^>]*>[^<]*(?:简体中文|中文)[^<]*</summary>"#
            guard let regex = try? NSRegularExpression(pattern: openPattern, options: [.caseInsensitive]),
                  let match = regex.firstMatch(in: source, range: NSRange(source.startIndex..., in: source)),
                  let openRange = Range(match.range, in: source) else {
                return nil
            }
            if let (contentEnd, _) = findMatchingCloseTagEnd(source, tag: "details", from: openRange.upperBound) {
                return String(source[openRange.upperBound..<contentEnd])
            }
            return String(source[openRange.upperBound...])
        }

        func stripHtmlBlocks(_ source: String, stripDetails: Bool) -> String {
            var s = source
            var tags = ["table", "picture", "div"]
            if stripDetails { tags.append("details") }
            for tag in tags {
                s = stripBalancedHtmlBlocks(s, tag: tag)
            }
            if let commentRe = try? NSRegularExpression(pattern: #"<!--[\s\S]*?-->"#) {
                s = commentRe.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "\n")
            }
            return s
        }

        func isBoilerplateHeading(_ heading: String) -> Bool {
            let lower = heading.lowercased()
            return lower.contains("sha-256") ||
                lower.contains("sha256") ||
                lower.contains("checksum") ||
                lower.contains("verification") ||
                lower == "installation" ||
                lower == "install" ||
                lower.hasPrefix("installation ") ||
                lower.hasPrefix("install ") ||
                lower.contains("installation &") ||
                lower.contains("installation and") ||
                lower.contains("manual installation") ||
                lower.contains("manual install") ||
                lower.contains("first launch") ||
                heading.contains("附件校验") ||
                heading.contains("安装与校验") ||
                heading.contains("安装与首次打开") ||
                heading.contains("安装说明") ||
                heading.contains("手动安装") ||
                heading == "安装"
        }

        func isBoilerplateLine(_ line: String) -> Bool {
            let lower = line.lowercased()
            if lower.hasPrefix("full changelog") || lower.contains("com.apple.quarantine") || lower.hasPrefix("sudo xattr") || lower.hasPrefix("xattr ") {
                return true
            }
            let parts = line.split(whereSeparator: { $0.isWhitespace })
            if let first = parts.first, first.count == 64, first.allSatisfy({ $0.isHexDigit }) {
                return true
            }
            return false
        }

        func extractGenericBullets(_ source: String, stripDetails: Bool) -> [String] {
            let stripped = stripHtmlBlocks(source, stripDetails: stripDetails)
            var bullets: [String] = []
            var fallbackParagraphs: [String] = []
            var inCodeBlock = false
            var skipSectionLevel: Int? = nil

            for rawLine in stripped.components(separatedBy: "\n") {
                let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.hasPrefix("```") {
                    inCodeBlock.toggle()
                    continue
                }
                if inCodeBlock || trimmed.isEmpty { continue }

                var headingLevel: Int?
                var headingTitle: String?
                if trimmed.hasPrefix("### ") {
                    headingLevel = 3
                    headingTitle = String(trimmed.dropFirst(4)).trimmingCharacters(in: .whitespaces)
                } else if trimmed.hasPrefix("## ") {
                    headingLevel = 2
                    headingTitle = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                } else if trimmed.hasPrefix("# ") {
                    headingLevel = 1
                    headingTitle = String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespaces)
                }
                if let level = headingLevel, let title = headingTitle {
                    if let activeSkipLevel = skipSectionLevel {
                        if level > activeSkipLevel {
                            continue
                        }
                        skipSectionLevel = nil
                    }
                    if isBoilerplateHeading(title) {
                        skipSectionLevel = level
                    }
                    continue
                }
                if skipSectionLevel != nil { continue }

                // 跳过引用行、分隔线与纯 HTML 标签行
                if trimmed.hasPrefix(">") || trimmed == "---" || trimmed == "***" || trimmed == "___" {
                    continue
                }
                if trimmed.hasPrefix("<") && trimmed.hasSuffix(">") {
                    continue
                }

                let isListItem = trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("• ")
                let bodyRaw = isListItem ? String(trimmed.dropFirst(2)) : trimmed
                let cleaned = cleanInlineMarkdown(bodyRaw)
                if cleaned.isEmpty || isBoilerplateLine(cleaned) { continue }

                if isListItem {
                    bullets.append("• " + cleaned)
                    if bullets.count >= 12 { break }
                } else if fallbackParagraphs.count < 12 {
                    fallbackParagraphs.append("• " + cleaned)
                }
            }
            return bullets.isEmpty ? fallbackParagraphs : bullets
        }

        // 1) 优先按当前语言提取不可见 HTML 注释协议块
        if isEnglish {
            if let enItems = extractCommentBlock(normalized, tag: "app-update-en") {
                return enItems.joined(separator: "\n")
            }
            let genericEn = extractGenericBullets(normalized, stripDetails: true)
            if !genericEn.isEmpty {
                return genericEn.joined(separator: "\n")
            }
        } else {
            if let zhItems = extractCommentBlock(normalized, tag: "app-update-zh") {
                return zhItems.joined(separator: "\n")
            }
            if let zhDetails = extractChineseDetailsBody(normalized) {
                let zhBullets = extractGenericBullets(zhDetails, stripDetails: false)
                if !zhBullets.isEmpty {
                    return zhBullets.joined(separator: "\n")
                }
            }
            if let enFallback = extractCommentBlock(normalized, tag: "app-update-en") {
                return enFallback.joined(separator: "\n")
            }
            let generic = extractGenericBullets(normalized, stripDetails: true)
            if !generic.isEmpty {
                return generic.joined(separator: "\n")
            }
        }

        return isEnglish
            ? "• Includes stability improvements and refinements."
            : L10n.t("update.default_changelog", fallback: "• 包含稳定性提升与细节体验优化。")
    }

    func cachedDMGPath(for version: String) -> URL {
        app.state.appendingPathComponent("updates/v\(version)/\(Self.releaseDMGName(forVersion: version))")
    }

    static func configureSilentProcess(_ proc: Process) {
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
    }

    static func verifyCachedDownload(_ file: URL) throws {
        let text = try String(contentsOf: file.appendingPathExtension("sha256"), encoding: .utf8)
        let expected = try UpdatePackageIntegrity.expectedHash(text, fileName: file.lastPathComponent)
        try UpdatePackageIntegrity.verify(file, expected: expected)
    }

    static func verifiedMetadataURL(for dmgFile: URL) -> URL {
        dmgFile.deletingLastPathComponent().appendingPathComponent("verified-cache.json")
    }

    static func writeVerifiedMetadata(
        for dmgFile: URL,
        version: String,
        tagName: String,
        sha256: String,
        dmgURL: URL?,
        sha256URL: URL?
    ) throws {
        let iso = ISO8601DateFormatter()
        let obj: [String: Any] = [
            "schema": 1,
            "version": version,
            "tagName": tagName,
            "fileName": dmgFile.lastPathComponent,
            "sha256": sha256.lowercased(),
            "dmgURL": dmgURL?.absoluteString ?? "",
            "sha256URL": sha256URL?.absoluteString ?? "",
            "verifiedAt": iso.string(from: Date())
        ]
        let data = try JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: verifiedMetadataURL(for: dmgFile), options: .atomic)
    }

    static func readVerifiedMetadataHash(
        for dmgFile: URL,
        expectedVersion: String,
        expectedTagName: String
    ) -> String? {
        let metaURL = verifiedMetadataURL(for: dmgFile)
        guard let data = try? Data(contentsOf: metaURL),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (dict["schema"] as? Int) == 1,
              (dict["version"] as? String) == expectedVersion,
              (dict["tagName"] as? String) == expectedTagName,
              (dict["fileName"] as? String) == dmgFile.lastPathComponent,
              let hash = (dict["sha256"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              hash.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
            return nil
        }
        return hash
    }

    /// B05-03: Stage DMG into a private `0700` transaction work directory, verify its content against
    /// the previously confirmed expected SHA-256 on that exact staged copy, and mount only that copy.
    static func stageAndVerifyDMGForMount(
        sourceDMG: URL,
        workDir: URL,
        expectedHash: String,
        fileManager fm: FileManager = .default
    ) throws -> URL {
        let cleanExpected = expectedHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard cleanExpected.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.sha_read_failed", fallback: "更新校验摘要缺失或无效，已停止安装。"))
        }
        let srcFd = open(sourceDMG.path, O_RDONLY | O_NOFOLLOW)
        guard srcFd >= 0 else {
            let err = errno
            if err == ELOOP {
                throw UpdatePackageIntegrity.failure(L10n.t("update.error.save_failed", fallback: "安装包路径无效（符号链接），已停止更新。"))
            }
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.save_failed", fallback: "无法读取待安装更新包，已停止更新。"))
        }
        defer { close(srcFd) }

        var srcStat = stat()
        guard fstat(srcFd, &srcStat) == 0, (srcStat.st_mode & S_IFMT) == S_IFREG else {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.save_failed", fallback: "安装包路径无效（非常规文件），已停止更新。"))
        }

        try fm.createDirectory(at: workDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: workDir.path)

        let stagedDMG = workDir.appendingPathComponent("package.dmg")
        if fm.fileExists(atPath: stagedDMG.path) {
            try fm.removeItem(at: stagedDMG)
        }
        let dstFd = open(stagedDMG.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard dstFd >= 0 else {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.save_failed", fallback: "无法创建安装包暂存副本，已停止更新。"))
        }
        var copySucceeded = false
        defer {
            close(dstFd)
            if !copySucceeded {
                try? fm.removeItem(at: stagedDMG)
            }
        }

        var hasher = SHA256()
        var buffer = [UInt8](repeating: 0, count: 65_536)
        while true {
            let bytesRead = read(srcFd, &buffer, buffer.count)
            if bytesRead < 0 {
                if errno == EINTR { continue }
                throw UpdatePackageIntegrity.failure(L10n.t("update.error.save_failed", fallback: "读取待安装更新包失败，已停止更新。"))
            }
            if bytesRead == 0 { break }
            hasher.update(data: buffer[..<bytesRead])
            var written = 0
            while written < bytesRead {
                let n = buffer.withUnsafeBytes { rawBuf -> Int in
                    guard let base = rawBuf.baseAddress else { return -1 }
                    return write(dstFd, base.advanced(by: written), bytesRead - written)
                }
                if n < 0 {
                    if errno == EINTR { continue }
                    throw UpdatePackageIntegrity.failure(L10n.t("update.error.save_failed", fallback: "写入安装包暂存副本失败，已停止更新。"))
                }
                guard n > 0 else {
                    throw UpdatePackageIntegrity.failure(L10n.t("update.error.save_failed", fallback: "写入安装包暂存副本失败，已停止更新。"))
                }
                written += n
            }
        }

        let actualHash = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        guard actualHash == cleanExpected else {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.sha_mismatch", fallback: "安装包 SHA-256 校验失败，已停止安装。"))
        }
        copySucceeded = true
        return stagedDMG
    }

    static let allowedApiHosts: Set<String> = [
        "api.github.com",
    ]

    static let allowedReleaseDownloadHosts: Set<String> = [
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com",
        "codeload.github.com",
    ]

    static func hasAllowedHttpsOrigin(_ url: URL, allowedHosts: Set<String>) -> Bool {
        guard url.scheme?.lowercased() == "https",
              url.user == nil,
              url.password == nil,
              url.port == nil || url.port == 443,
              let host = url.host?.lowercased(),
              allowedHosts.contains(host) else {
            return false
        }
        return true
    }

    static func isAllowedApiURL(_ url: URL) -> Bool {
        guard hasAllowedHttpsOrigin(url, allowedHosts: allowedApiHosts) else { return false }
        let lowerPath = url.path.lowercased()
        return lowerPath == "/repos/enzoo404/gravitybox/releases/latest" && !url.pathComponents.contains("..")
    }

    static func isAllowedInitialReleaseAssetURL(
        _ url: URL,
        expectedTag: String? = nil,
        expectedAssetName: String? = nil
    ) -> Bool {
        guard hasAllowedHttpsOrigin(url, allowedHosts: ["github.com"]) else {
            return false
        }
        let comps = url.pathComponents
        // Expected exact structure: ["/", "Enzoo404", "gravitybox", "releases", "download", <tag>, <assetName>]
        guard comps.count == 7,
              comps[0] == "/",
              comps[1].lowercased() == "enzoo404",
              comps[2].lowercased() == "gravitybox",
              comps[3].lowercased() == "releases",
              comps[4].lowercased() == "download",
              !comps.contains(".."),
              !comps.contains("."),
              !comps[5].isEmpty,
              !comps[6].isEmpty else {
            return false
        }
        if let expectedTag, !expectedTag.isEmpty, comps[5] != expectedTag {
            return false
        }
        if let expectedAssetName, !expectedAssetName.isEmpty, comps[6] != expectedAssetName {
            return false
        }
        return true
    }

    static func isAllowedUpdateDownloadURL(_ url: URL) -> Bool {
        hasAllowedHttpsOrigin(url, allowedHosts: allowedReleaseDownloadHosts)
    }

    final class HttpsOnlyRedirectDelegate: NSObject, URLSessionTaskDelegate {
        private struct ProxyCredentialEntry {
            let host: String
            let port: Int
            let user: String
            let password: String
        }

        private let proxyCredentials: [ProxyCredentialEntry]
        private let allowedHosts: Set<String>
        private let followRedirects: Bool

        init(
            proxyResolution: ProxyResolution? = nil,
            allowedHosts: Set<String> = AppUpdateManager.allowedReleaseDownloadHosts,
            followRedirects: Bool = true
        ) {
            self.allowedHosts = allowedHosts
            self.followRedirects = followRedirects
            var entries: [ProxyCredentialEntry] = []
            if case let .active(httpUrl, httpsUrl, _, _) = proxyResolution {
                for raw in [httpUrl, httpsUrl] {
                    if let components = URLComponents(string: raw),
                       let host = components.host?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                       !host.isEmpty,
                       let port = components.port,
                       let user = components.user,
                       !user.isEmpty {
                        entries.append(ProxyCredentialEntry(
                            host: host,
                            port: port,
                            user: user,
                            password: components.password ?? ""
                        ))
                    }
                }
            }
            self.proxyCredentials = entries
            super.init()
        }

        func resolveRedirect(_ request: URLRequest) -> URLRequest? {
            // followRedirects=false：把 3xx 原样交给调用方解析 Location，绝不跟随。
            guard followRedirects else {
                return nil
            }
            guard let targetURL = request.url,
                  AppUpdateManager.hasAllowedHttpsOrigin(targetURL, allowedHosts: allowedHosts) else {
                return nil
            }
            return request
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest
        ) async -> URLRequest? {
            resolveRedirect(request)
        }

        func resolveAuthChallenge(
            _ challenge: URLAuthenticationChallenge
        ) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
            let space = challenge.protectionSpace
            let method = space.authenticationMethod
            let allowedMethod = method == NSURLAuthenticationMethodHTTPBasic
                || method == NSURLAuthenticationMethodHTTPDigest
                || method == NSURLAuthenticationMethodDefault
            guard space.isProxy(),
                  challenge.previousFailureCount == 0,
                  allowedMethod,
                  !proxyCredentials.isEmpty else {
                return (.performDefaultHandling, nil)
            }
            let host = space.host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard let matched = proxyCredentials.first(where: { $0.host == host && $0.port == space.port }) else {
                return (.performDefaultHandling, nil)
            }
            let credential = URLCredential(user: matched.user, password: matched.password, persistence: .forSession)
            return (.useCredential, credential)
        }

        // 使用 Swift async 委托签名以规避 Xcode 16 / macOS 15 SDK 与 macOS 26+ SDK 在
        // completionHandler (@MainActor @Sendable vs @Sendable) 上的声明差异，运行时自动桥接至同名 Obj-C selector。
        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            didReceive challenge: URLAuthenticationChallenge
        ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
            resolveAuthChallenge(challenge)
        }
    }

    static func applyProxy(_ resolution: ProxyResolution, to config: URLSessionConfiguration) {
        guard case let .active(httpUrl, httpsUrl, noProxy, _) = resolution else { return }
        var dict: [AnyHashable: Any] = [:]
        if let u = URL(string: httpUrl), let host = u.host, let port = u.port {
            dict[kCFNetworkProxiesHTTPEnable as String] = 1
            dict[kCFNetworkProxiesHTTPProxy as String] = host
            dict[kCFNetworkProxiesHTTPPort as String] = port
        }
        if let u = URL(string: httpsUrl), let host = u.host, let port = u.port {
            dict[kCFNetworkProxiesHTTPSEnable as String] = 1
            dict[kCFNetworkProxiesHTTPSProxy as String] = host
            dict[kCFNetworkProxiesHTTPSPort as String] = port
        }
        let exceptions = noProxy
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if !exceptions.isEmpty {
            dict[kCFNetworkProxiesExceptionsList as String] = exceptions
        }
        if !dict.isEmpty {
            config.connectionProxyDictionary = dict
        }
    }

    static func makeUpdateSession(
        resolution: ProxyResolution,
        requestTimeout: TimeInterval,
        resourceTimeout: TimeInterval,
        allowedHosts: Set<String> = AppUpdateManager.allowedReleaseDownloadHosts,
        followRedirects: Bool = true
    ) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = requestTimeout
        config.timeoutIntervalForResource = resourceTimeout
        config.waitsForConnectivity = false
        applyProxy(resolution, to: config)
        return URLSession(
            configuration: config,
            delegate: HttpsOnlyRedirectDelegate(proxyResolution: resolution, allowedHosts: allowedHosts, followRedirects: followRedirects),
            delegateQueue: nil
        )
    }

    final class LockedDownloadHandle: @unchecked Sendable {
        private let lock = NSLock()
        private var task: URLSessionDownloadTask?
        private var observation: NSKeyValueObservation?
        private var isCancelled = false
        private var lastReportedPercent = -1

        func bind(task: URLSessionDownloadTask, observation: NSKeyValueObservation) {
            var shouldCancelNow = false
            lock.lock()
            if isCancelled {
                shouldCancelNow = true
            } else {
                self.task = task
                self.observation = observation
            }
            lock.unlock()
            if shouldCancelNow {
                observation.invalidate()
                task.cancel()
            }
        }

        func shouldReport(percent: Int) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard !isCancelled, percent != lastReportedPercent else { return false }
            lastReportedPercent = percent
            return true
        }

        func finish() {
            lock.lock()
            let obs = observation
            observation = nil
            task = nil
            lock.unlock()
            obs?.invalidate()
        }

        func cancel() {
            lock.lock()
            isCancelled = true
            let activeTask = task
            let obs = observation
            observation = nil
            task = nil
            lock.unlock()
            obs?.invalidate()
            activeTask?.cancel()
        }
    }

    static func downloadFileWithProgress(
        session: URLSession,
        url: URL,
        destination: URL,
        onProgress: @escaping @Sendable (Int, Int64, Int64) -> Void
    ) async throws {
        let handle = LockedDownloadHandle()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                let task = session.downloadTask(with: url) { tempURL, response, error in
                    handle.finish()
                    if let error {
                        continuation.resume(throwing: error)
                        return
                    }
                    guard let httpResp = response as? HTTPURLResponse,
                          httpResp.statusCode == 200,
                          let finalURL = httpResp.url,
                          Self.isAllowedUpdateDownloadURL(finalURL),
                          let tempURL else {
                        continuation.resume(throwing: URLError(.badServerResponse))
                        return
                    }
                    do {
                        let fm = FileManager.default
                        if fm.fileExists(atPath: destination.path) {
                            try? fm.removeItem(at: destination)
                        }
                        try fm.moveItem(at: tempURL, to: destination)
                        continuation.resume(returning: ())
                    } catch {
                        continuation.resume(throwing: error)
                    }
                }
                let observation = task.progress.observe(\.fractionCompleted, options: [.new]) { progress, _ in
                    guard progress.totalUnitCount > 0 else { return }
                    let pct = max(0, min(100, Int((progress.fractionCompleted * 100.0).rounded(.down))))
                    if handle.shouldReport(percent: pct) {
                        onProgress(pct, progress.completedUnitCount, progress.totalUnitCount)
                    }
                }
                handle.bind(task: task, observation: observation)
                task.resume()
            }
        } onCancel: {
            handle.cancel()
        }
    }
}
