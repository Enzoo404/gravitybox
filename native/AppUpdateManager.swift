import Cocoa
import CFNetwork
import CryptoKit

struct AppReleaseInfo {
    let version: String
    let tagName: String
    let title: String
    let changelog: String
    let publishedDate: String
    let htmlURL: URL
    let dmgURL: URL?
    let sha256URL: URL?
}

final class AppUpdateManager {
    enum State {
        case idle
        case checking
        case upToDate
        case updateAvailable(AppReleaseInfo)
        case downloading(AppReleaseInfo)
        case readyToInstall(AppReleaseInfo, URL)
        case installing(AppReleaseInfo)
        case failed(String)
    }

    static let latestReleaseEndpoint = URL(string: "https://api.github.com/repos/Enzoo404/gravitybox/releases/latest")!
    static let releasesPageURL = URL(string: "https://github.com/Enzoo404/gravitybox/releases")!

    private static func httpsURL(from raw: String?) -> URL? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              let url = URL(string: trimmed),
              url.scheme?.lowercased() == "https",
              let host = url.host,
              !host.isEmpty else {
            return nil
        }
        return url
    }

    unowned let app: Assistant
    private(set) var state: State = .idle
    private(set) var availableRelease: AppReleaseInfo?
    private(set) var downloadedDMGURL: URL?
    private(set) var downloadProgressPercent: Int? = nil
    private(set) var downloadCompletedBytes: Int64 = 0
    private(set) var downloadTotalBytes: Int64 = 0
    private(set) var downloadIsSilent: Bool = false
    private(set) var downloadVerifying: Bool = false
    var onStateChanged: (() -> Void)?
    #if NATIVE_UI_TEST
    var checkTransport: CheckTransport?
    #endif
    private struct VerifiedCacheRecord {
        let version: String
        let tagName: String
        let dmgURL: String
        let sha256URL: String
        let expectedHash: String
        let filePath: String
    }

    private var verifiedCacheRecord: VerifiedCacheRecord?
    private var checkGeneration = 0
    private var checkInFlight = false
    private var downloadInFlight = false
    private var downloadTask: Task<Void, Never>?
    private var installationInFlight = false
    private var pendingInstallAfterDownload = false
    private var cleanupInFlight = false
    private var launchCleanupCompleted = false
    private var launchAcknowledgeAttempted = false

    init(app: Assistant) {
        self.app = app
    }

    var currentVersion: String {
        if let bundleVer = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !bundleVer.isEmpty {
            return bundleVer
        }
        let candidateURLs: [URL?] = [
            app.resources.appendingPathComponent("build-info.json"),
            Bundle.main.resourceURL?.appendingPathComponent("build-info.json"),
            URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("package.json")
        ]
        for url in candidateURLs.compactMap({ $0 }) {
            if let data = try? Data(contentsOf: url),
               let info = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let ver = (info["version"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !ver.isEmpty {
                return Self.normalizeVersion(ver)
            }
        }
        return "1.4.0"
    }

    var currentBuildDisplay: String {
        var buildStr = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if buildStr.lowercased().hasPrefix("build ") {
            buildStr = String(buildStr.dropFirst(6)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let infoURLs = [
            app.resources.appendingPathComponent("build-info.json"),
            Bundle.main.resourceURL?.appendingPathComponent("build-info.json")
        ].compactMap { $0 }
        for infoURL in infoURLs {
            if let data = try? Data(contentsOf: infoURL),
               let info = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if buildStr.isEmpty, let buildNum = info["build"] ?? info["buildNumber"] {
                    buildStr = "\(buildNum)"
                }
                if let rev = (info["revision"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !rev.isEmpty, !buildStr.contains(rev) {
                    buildStr = buildStr.isEmpty ? rev : "\(buildStr) · \(rev)"
                }
                break
            }
        }
        return buildStr.isEmpty ? "10302" : buildStr
    }

    static func normalizeVersion(_ raw: String) -> String {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.lowercased().hasPrefix("v") {
            cleaned = String(cleaned.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let dash = cleaned.firstIndex(of: "-") {
            cleaned = String(cleaned[..<dash])
        }
        return cleaned
    }

    static func isNewerVersion(_ remoteRaw: String, than currentRaw: String) -> Bool {
        let remoteParts = normalizeVersion(remoteRaw).split(separator: ".").map { Int($0) ?? 0 }
        let currentParts = normalizeVersion(currentRaw).split(separator: ".").map { Int($0) ?? 0 }
        let count = max(remoteParts.count, currentParts.count, 3)
        for i in 0..<count {
            let r = i < remoteParts.count ? remoteParts[i] : 0
            let c = i < currentParts.count ? currentParts[i] : 0
            if r != c { return r > c }
        }
        return false
    }

    private func transition(_ next: State) {
        let apply = { [weak self] in
            guard let self else { return }
            if case .failed = next {} else { self.checkFailureKind = nil }
            self.state = next
            self.app.syncUpdatePromptControls()
            self.onStateChanged?()
        }
        if Thread.isMainThread {
            apply()
        } else {
            DispatchQueue.main.async(execute: apply)
        }
    }

    #if NATIVE_UI_TEST
    func simulateRelease(_ release: AppReleaseInfo?) {
        availableRelease = release
        downloadedDMGURL = nil
        downloadProgressPercent = nil
        downloadIsSilent = false
        downloadVerifying = false
        if let release {
            state = .updateAvailable(release)
        } else {
            state = .upToDate
        }
        app.syncUpdatePromptControls()
        onStateChanged?()
    }

    func simulateDownloading(_ release: AppReleaseInfo, progressPercent: Int? = nil, completedBytes: Int64 = 0, totalBytes: Int64 = 0, silent: Bool = false, verifying: Bool = false) {
        availableRelease = release
        downloadedDMGURL = nil
        downloadProgressPercent = progressPercent
        downloadCompletedBytes = completedBytes
        downloadTotalBytes = totalBytes
        downloadIsSilent = silent
        downloadVerifying = verifying
        state = .downloading(release)
        app.syncUpdatePromptControls()
        onStateChanged?()
    }

    func simulateReadyToInstall(_ release: AppReleaseInfo, dmgURL: URL) {
        availableRelease = release
        downloadedDMGURL = dmgURL
        downloadProgressPercent = nil
        downloadCompletedBytes = 0
        downloadTotalBytes = 0
        downloadIsSilent = false
        downloadVerifying = false
        state = .readyToInstall(release, dmgURL)
        app.syncUpdatePromptControls()
        onStateChanged?()
    }

    func simulateFailed(_ message: String) {
        downloadProgressPercent = nil
        downloadIsSilent = false
        downloadVerifying = false
        checkFailureKind = nil
        state = .failed(message)
        app.syncUpdatePromptControls()
        onStateChanged?()
    }

    func simulateCheckFailure(_ message: String, kind: CheckFailureKind?, rateLimitedUntil until: Date?) {
        downloadProgressPercent = nil
        downloadIsSilent = false
        downloadVerifying = false
        checkFailureKind = kind
        rateLimitedUntil = until
        state = .failed(message)
        app.syncUpdatePromptControls()
        onStateChanged?()
    }

    func simulateInstalling(_ release: AppReleaseInfo) {
        availableRelease = release
        downloadedDMGURL = nil
        downloadProgressPercent = nil
        downloadIsSilent = false
        downloadVerifying = false
        state = .installing(release)
        app.syncUpdatePromptControls()
        onStateChanged?()
    }
    #endif

    func checkForUpdates(silent: Bool = false) {
        guard Thread.isMainThread else { DispatchQueue.main.async { [weak self] in self?.checkForUpdates(silent: silent) }; return }
        if downloadInFlight {
            if !silent && availableRelease != nil {
                app.presentUpdateSheet()
            }
            return
        }
        guard !checkInFlight, !installationInFlight else { return }
        // GitHub 限流期间跳过后台静默检查，避免越查越触发限流；用户主动检查不受影响（网页通道不占 API 限额）。
        if silent, let until = rateLimitedUntil, until > Date() { return }
        #if NATIVE_UI_TEST
        if checkTransport == nil {
            transition(availableRelease.map { .updateAvailable($0) } ?? .upToDate)
            if !silent && availableRelease != nil {
                app.presentUpdateSheet()
            }
            return
        }
        #endif
        let preservedReady: (AppReleaseInfo, URL)?
        if case .readyToInstall(let rel, let dmg) = state, FileManager.default.fileExists(atPath: dmg.path) {
            preservedReady = (rel, dmg)
        } else {
            preservedReady = nil
        }
        checkInFlight = true
        checkGeneration += 1
        let generation = checkGeneration
        if !(silent && preservedReady != nil) {
            transition(.checking)
        }
        let proxyResolution = app.currentProxyResolution()
        let defaultTransport: CheckTransport = { request, completion in
            let session: URLSession
            if request.url == Self.latestReleaseWebURL {
                // 不跟随跳转：只读取 302 Location 解析最新正式版标签，不计入 REST API 匿名限额。
                session = Self.makeUpdateSession(
                    resolution: proxyResolution,
                    requestTimeout: 6,
                    resourceTimeout: 8,
                    allowedHosts: Self.allowedWebHosts,
                    followRedirects: false
                )
            } else if let url = request.url, Self.isAllowedApiURL(url) {
                session = Self.makeUpdateSession(
                    resolution: proxyResolution,
                    requestTimeout: 10,
                    resourceTimeout: 20,
                    allowedHosts: Self.allowedApiHosts
                )
            } else {
                session = Self.makeUpdateSession(
                    resolution: proxyResolution,
                    requestTimeout: 10,
                    resourceTimeout: 20,
                    allowedHosts: Self.allowedReleaseDownloadHosts
                )
            }
            session.dataTask(with: request) { data, response, error in
                defer { session.finishTasksAndInvalidate() }
                completion(data, response, error)
            }.resume()
        }
        let transport: CheckTransport
        #if NATIVE_UI_TEST
        transport = checkTransport ?? defaultTransport
        #else
        transport = defaultTransport
        #endif
        let ctx = CheckContext(generation: generation, silent: silent, preservedReady: preservedReady, transport: transport)
        var webReq = URLRequest(url: Self.latestReleaseWebURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6)
        webReq.httpMethod = "HEAD"
        webReq.setValue("text/html", forHTTPHeaderField: "Accept")
        webReq.setValue("GravityBox/\(currentVersion)", forHTTPHeaderField: "User-Agent")
        transport(webReq) { [weak self] _, response, error in
            DispatchQueue.main.async {
                guard let self, self.isCurrentCheck(ctx) else { return }
                let web = error == nil ? Self.parseLatestReleaseRedirect(response) : nil
                if let web, !Self.isNewerVersion(web.version, than: self.currentVersion) {
                    // 已是最新：零 REST API 调用。
                    self.finishCheckUpToDate(ctx)
                    return
                }
                self.runApiReleaseCheck(ctx, web: web)
            }
        }
    }

    // MARK: - Update check pipeline (web-first, API on demand)

    typealias CheckTransport = (URLRequest, @escaping (Data?, URLResponse?, Error?) -> Void) -> Void

    enum CheckFailureKind: Equatable {
        case rateLimited
        case accessDenied
    }

    struct WebLatestRelease: Equatable {
        let version: String
        let tagName: String
        let htmlURL: URL
    }

    private struct CheckContext {
        let generation: Int
        let silent: Bool
        let preservedReady: (AppReleaseInfo, URL)?
        let transport: CheckTransport
    }

    /// GitHub 限流解除时间：限流期间后台静默检查直接跳过，关于页以「前往下载页」替代「检查更新」。
    private(set) var rateLimitedUntil: Date?
    /// 最近一次检查失败的分类（仅限流 / 拒绝访问），其文案自成一句，不再套「检查更新未完成：」前缀。
    private(set) var checkFailureKind: CheckFailureKind?

    var isCheckRateLimitActive: Bool {
        guard checkFailureKind == .rateLimited, let until = rateLimitedUntil else { return false }
        return until > Date()
    }

    private func isCurrentCheck(_ ctx: CheckContext) -> Bool {
        ctx.generation == checkGeneration && checkInFlight
    }

    private func finishCheckUpToDate(_ ctx: CheckContext) {
        defer { checkInFlight = false }
        rateLimitedUntil = nil
        availableRelease = nil
        downloadedDMGURL = nil
        transition(.upToDate)
    }

    private func finishCheckFailure(
        _ ctx: CheckContext,
        message: String,
        kind: CheckFailureKind? = nil,
        rateLimitedUntil until: Date? = nil
    ) {
        defer { checkInFlight = false }
        rateLimitedUntil = until
        if !ctx.silent {
            checkFailureKind = kind
            transition(.failed(message))
        } else if let (rel, dmg) = ctx.preservedReady, FileManager.default.fileExists(atPath: dmg.path) {
            downloadedDMGURL = dmg
            transition(.readyToInstall(rel, dmg))
        } else {
            transition(availableRelease.map { .updateAvailable($0) } ?? .idle)
        }
    }

    private func runApiReleaseCheck(_ ctx: CheckContext, web: WebLatestRelease?) {
        var req = URLRequest(url: Self.latestReleaseEndpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        req.setValue("GravityBox/\(currentVersion)", forHTTPHeaderField: "User-Agent")
        req.setValue("2022-11-28", forHTTPHeaderField: "X-GitHub-Api-Version")
        ctx.transport(req) { [weak self] data, response, error in
            DispatchQueue.main.async {
                guard let self, self.isCurrentCheck(ctx) else { return }
                if let error {
                    if let web {
                        self.runWebFallback(ctx, web: web)
                    } else {
                        self.finishCheckFailure(ctx, message: L10n.t("update.error.github_connect", ["error": error.localizedDescription], fallback: "无法连接 GitHub Releases：\(error.localizedDescription)"))
                    }
                    return
                }
                let httpResp = response as? HTTPURLResponse
                let statusCode = httpResp?.statusCode ?? 0
                if let finalRespURL = httpResp?.url, !Self.isAllowedApiURL(finalRespURL) {
                    self.finishCheckFailure(ctx, message: L10n.t("update.error.github_http", ["status": statusCode], fallback: "获取 GitHub 版本信息失败（来源不受信任）"))
                    return
                }
                if statusCode == 404 {
                    self.finishCheckUpToDate(ctx)
                    return
                }
                guard statusCode == 200, let data,
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    if let web {
                        // API 受限或异常，但网页已确认存在新版本：按命名规则拼装资产继续应用内更新。
                        self.runWebFallback(ctx, web: web)
                        return
                    }
                    let failure = Self.classifyCheckHTTPFailure(statusCode: statusCode, response: httpResp, body: data, now: Date())
                    self.finishCheckFailure(ctx, message: failure.message, kind: failure.kind, rateLimitedUntil: failure.rateLimitedUntil)
                    return
                }
                if (json["draft"] as? Bool) == true || (json["prerelease"] as? Bool) == true {
                    self.finishCheckUpToDate(ctx)
                    return
                }
                let tagName = (json["tag_name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let remoteVersion = Self.normalizeVersion(tagName)
                guard !remoteVersion.isEmpty, Self.isNewerVersion(remoteVersion, than: self.currentVersion) else {
                    self.finishCheckUpToDate(ctx)
                    return
                }

                let name = (json["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "GravityBox v\(remoteVersion)"
                let body = (json["body"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let publishedRaw = (json["published_at"] as? String) ?? ""
                let publishedDate = publishedRaw.count >= 10 ? String(publishedRaw.prefix(10)) : L10n.t("update.latest_build", fallback: "最新构建")
                let parsedHtmlURL = Self.httpsURL(from: json["html_url"] as? String)
                let htmlURL = parsedHtmlURL?.host?.lowercased() == "github.com" ? parsedHtmlURL! : Self.releasesPageURL

                let effectiveTag = tagName.isEmpty ? "v\(remoteVersion)" : tagName
                let assetList = (json["assets"] as? [[String: Any]]) ?? []
                let assetNames = assetList.compactMap { $0["name"] as? String }
                func assetURL(named name: String) -> URL? {
                    let asset = assetList.first { $0["name"] as? String == name }
                    guard let url = Self.httpsURL(from: asset?["browser_download_url"] as? String),
                          Self.isAllowedInitialReleaseAssetURL(url, expectedTag: effectiveTag, expectedAssetName: name) else {
                        return nil
                    }
                    return url
                }
                guard let assetChoice = Self.selectReleaseAssetNames(version: remoteVersion, assetNames: assetNames),
                      let dmgURL = assetURL(named: assetChoice.dmg),
                      let sha256URL = assetURL(named: assetChoice.sha256) else {
                    self.finishCheckUpToDate(ctx)
                    return
                }

                let info = AppReleaseInfo(
                    version: remoteVersion,
                    tagName: tagName.isEmpty ? "v\(remoteVersion)" : tagName,
                    title: name,
                    changelog: body,
                    publishedDate: publishedDate,
                    htmlURL: htmlURL,
                    dmgURL: dmgURL,
                    sha256URL: sha256URL
                )
                self.applyDiscoveredRelease(ctx, info)
            }
        }
    }

    /// API 不可用时的降级：DMG 与 `.sha256` 按固定命名拼装到同一标签下；先探测校验文件，404 表示该版本无本架构 macOS 安装包。
    /// 安全链不变：下载阶段仍强制 SHA-256 + hdiutil + 代码签名 + 应用身份校验，不依赖 API JSON。
    private func runWebFallback(_ ctx: CheckContext, web: WebLatestRelease) {
        let dmgName = Self.releaseDMGName(forVersion: web.version)
        guard let dmgURL = Self.fallbackReleaseAssetURL(tag: web.tagName, assetName: dmgName),
              let sha256URL = Self.fallbackReleaseAssetURL(tag: web.tagName, assetName: dmgName + ".sha256") else {
            finishCheckUpToDate(ctx)
            return
        }
        let info = AppReleaseInfo(
            version: web.version,
            tagName: web.tagName,
            title: "GravityBox \(web.tagName)",
            changelog: "",
            publishedDate: L10n.t("update.latest_build", fallback: "最新构建"),
            htmlURL: web.htmlURL,
            dmgURL: dmgURL,
            sha256URL: sha256URL
        )
        var req = URLRequest(url: sha256URL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.setValue("GravityBox/\(currentVersion)", forHTTPHeaderField: "User-Agent")
        ctx.transport(req) { [weak self] _, response, error in
            DispatchQueue.main.async {
                guard let self, self.isCurrentCheck(ctx) else { return }
                if error == nil, (response as? HTTPURLResponse)?.statusCode == 404 {
                    self.finishCheckUpToDate(ctx)
                    return
                }
                // 其余情况仍提示更新：下载阶段会重新读取并严格校验 SHA-256，失败时给出明确错误。
                self.applyDiscoveredRelease(ctx, info)
            }
        }
    }

    private func applyDiscoveredRelease(_ ctx: CheckContext, _ info: AppReleaseInfo) {
        defer { checkInFlight = false }
        rateLimitedUntil = nil
        availableRelease = info
        if let (prevRel, dmg) = ctx.preservedReady,
           info.version == prevRel.version,
           info.tagName == prevRel.tagName,
           info.dmgURL == prevRel.dmgURL,
           info.sha256URL == prevRel.sha256URL,
           FileManager.default.fileExists(atPath: dmg.path),
           matchesVerifiedCacheRecord(for: info, file: dmg) {
            downloadedDMGURL = dmg
            transition(.readyToInstall(info, dmg))
            if !ctx.silent {
                app.presentUpdateSheet()
            }
            return
        }
        let cached = cachedDMGPath(for: info.version)
        downloadedDMGURL = nil
        transition(.updateAvailable(info))
        if FileManager.default.fileExists(atPath: cached.path) || app.configuration.value.autoUpdateEnabled {
            preDownloadRelease(info, silent: true)
        }
        if !ctx.silent {
            app.presentUpdateSheet()
        }
    }

    static let latestReleaseWebURL = URL(string: "https://github.com/Enzoo404/gravitybox/releases/latest")!
    static let allowedWebHosts: Set<String> = ["github.com"]

    private static let releaseTagPattern = #"^[A-Za-z0-9._-]+$"#
    private static let strictSemverPattern = #"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$"#

    /// 解析 `github.com/<repo>/releases/latest` 的 3xx Location；任何非预期来源、路径或标签均返回 nil 并回退 REST API。
    static func parseLatestReleaseRedirect(_ response: URLResponse?) -> WebLatestRelease? {
        guard let httpResp = response as? HTTPURLResponse,
              [301, 302, 303, 307, 308].contains(httpResp.statusCode) else {
            return nil
        }
        if let responseURL = httpResp.url, !hasAllowedHttpsOrigin(responseURL, allowedHosts: allowedWebHosts) {
            return nil
        }
        guard let location = httpResp.value(forHTTPHeaderField: "Location")?.trimmingCharacters(in: .whitespacesAndNewlines),
              !location.isEmpty,
              let target = URL(string: location, relativeTo: latestReleaseWebURL)?.absoluteURL,
              hasAllowedHttpsOrigin(target, allowedHosts: allowedWebHosts) else {
            return nil
        }
        let comps = target.pathComponents
        guard comps.count == 6,
              comps[0] == "/",
              comps[1].lowercased() == "enzoo404",
              comps[2].lowercased() == "gravitybox",
              comps[3] == "releases",
              comps[4] == "tag" else {
            return nil
        }
        let tag = comps[5]
        guard tag != ".", tag != "..", tag.range(of: releaseTagPattern, options: .regularExpression) != nil else {
            return nil
        }
        let version = normalizeVersion(tag)
        guard version.range(of: strictSemverPattern, options: .regularExpression) != nil else { return nil }
        return WebLatestRelease(version: version, tagName: tag, htmlURL: target)
    }

    static func fallbackReleaseAssetURL(tag: String, assetName: String) -> URL? {
        guard tag != ".", tag != "..",
              tag.range(of: releaseTagPattern, options: .regularExpression) != nil,
              let url = URL(string: "https://github.com/Enzoo404/gravitybox/releases/download/\(tag)/\(assetName)"),
              isAllowedInitialReleaseAssetURL(url, expectedTag: tag, expectedAssetName: assetName) else {
            return nil
        }
        return url
    }

    static func formatRetryTime(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    /// 按 GitHub 限流约定识别 403/429：x-ratelimit-remaining=0、retry-after 或正文含 rate limit；其余 403 归为拒绝访问。
    static func classifyCheckHTTPFailure(
        statusCode: Int,
        response: HTTPURLResponse?,
        body: Data?,
        now: Date
    ) -> (message: String, kind: CheckFailureKind?, rateLimitedUntil: Date?) {
        guard statusCode == 403 || statusCode == 429 else {
            return (L10n.t("update.error.github_http", ["status": statusCode], fallback: "获取 GitHub 版本信息失败（HTTP \(statusCode)）"), nil, nil)
        }
        func header(_ name: String) -> String {
            response?.value(forHTTPHeaderField: name)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        }
        let remaining = header("x-ratelimit-remaining")
        let retryAfter = header("retry-after")
        let reset = header("x-ratelimit-reset")
        var retryAt: Date?
        if let seconds = Int(retryAfter), (0...86_400).contains(seconds) {
            retryAt = now.addingTimeInterval(TimeInterval(seconds))
        } else if let epoch = TimeInterval(reset) {
            let candidate = Date(timeIntervalSince1970: epoch)
            // 仅接受未来 24 小时内的重置时间，防止异常头导致长期禁用重试。
            if candidate > now, candidate.timeIntervalSince(now) <= 86_400 { retryAt = candidate }
        }
        let bodyText: String = {
            guard let body, body.count <= 16_384 else { return "" }
            return String(data: body, encoding: .utf8) ?? ""
        }()
        let limited = statusCode == 429
            || remaining == "0"
            || !retryAfter.isEmpty
            || bodyText.range(of: "rate limit", options: .caseInsensitive) != nil
        guard limited else {
            return (L10n.t("about.status.access_denied", fallback: "GitHub 拒绝访问，请检查网络或代理"), .accessDenied, nil)
        }
        let message: String
        if let retryAt {
            let time = formatRetryTime(retryAt)
            message = L10n.t("about.status.rate_limited", ["time": time], fallback: "GitHub 访问受限，\(time) 后可重试")
        } else {
            message = L10n.t("about.status.rate_limited_later", fallback: "GitHub 访问受限，请稍后重试")
        }
        // 未知解除时间时保守退避 15 分钟，到点后恢复「检查更新」。
        return (message, .rateLimited, retryAt ?? now.addingTimeInterval(15 * 60))
    }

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
            var s = source
            while let openMatch = openRe.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)),
                  let openRange = Range(openMatch.range, in: s) {
                if let (_, closeEnd) = findMatchingCloseTagEnd(s, tag: tag, from: openRange.upperBound) {
                    s.replaceSubrange(openRange.lowerBound..<closeEnd, with: "\n")
                } else {
                    break
                }
            }
            return s
        }

        func extractChineseDetailsBody(_ source: String) -> String? {
            let openPattern = #"<details[^>]*>\s*<summary[^>]*>[^<]*(?:简体中文|中文)[^<]*</summary>"#
            guard let regex = try? NSRegularExpression(pattern: openPattern, options: [.caseInsensitive]),
                  let match = regex.firstMatch(in: source, range: NSRange(source.startIndex..., in: source)),
                  let openRange = Range(match.range, in: source),
                  let (contentEnd, _) = findMatchingCloseTagEnd(source, tag: "details", from: openRange.upperBound) else {
                return nil
            }
            return String(source[openRange.upperBound..<contentEnd])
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

    private func cachedDMGPath(for version: String) -> URL {
        app.state.appendingPathComponent("updates/v\(version)/\(Self.releaseDMGName(forVersion: version))")
    }

    private static func configureSilentProcess(_ proc: Process) {
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
    }

    static func verifyCachedDownload(_ file: URL) throws {
        let text = try String(contentsOf: file.appendingPathExtension("sha256"), encoding: .utf8)
        let expected = try UpdatePackageIntegrity.expectedHash(text, fileName: file.lastPathComponent)
        try UpdatePackageIntegrity.verify(file, expected: expected)
    }

    private static func verifiedMetadataURL(for dmgFile: URL) -> URL {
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
        let attrs = try fm.attributesOfItem(atPath: sourceDMG.path)
        if (attrs[.type] as? FileAttributeType) == .typeSymbolicLink {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.save_failed", fallback: "安装包路径无效（符号链接），已停止更新。"))
        }
        try fm.createDirectory(at: workDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: workDir.path)

        let stagedDMG = workDir.appendingPathComponent("package.dmg")
        if fm.fileExists(atPath: stagedDMG.path) {
            try fm.removeItem(at: stagedDMG)
        }
        try fm.copyItem(at: sourceDMG, to: stagedDMG)
        try UpdatePackageIntegrity.verify(stagedDMG, expected: cleanExpected)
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

    private static func hasAllowedHttpsOrigin(_ url: URL, allowedHosts: Set<String>) -> Bool {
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

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            // followRedirects=false：把 3xx 原样交给调用方解析 Location，绝不跟随。
            guard followRedirects else {
                completionHandler(nil)
                return
            }
            guard let targetURL = request.url,
                  AppUpdateManager.hasAllowedHttpsOrigin(targetURL, allowedHosts: allowedHosts) else {
                completionHandler(nil)
                return
            }
            completionHandler(request)
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            let space = challenge.protectionSpace
            let method = space.authenticationMethod
            let allowedMethod = method == NSURLAuthenticationMethodHTTPBasic
                || method == NSURLAuthenticationMethodHTTPDigest
                || method == NSURLAuthenticationMethodDefault
            guard space.isProxy(),
                  challenge.previousFailureCount == 0,
                  allowedMethod,
                  !proxyCredentials.isEmpty else {
                completionHandler(.performDefaultHandling, nil)
                return
            }
            let host = space.host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard let matched = proxyCredentials.first(where: { $0.host == host && $0.port == space.port }) else {
                completionHandler(.performDefaultHandling, nil)
                return
            }
            let credential = URLCredential(user: matched.user, password: matched.password, persistence: .forSession)
            completionHandler(.useCredential, credential)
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

    private final class LockedDownloadHandle: @unchecked Sendable {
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

    private static func downloadFileWithProgress(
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

    func preDownloadRelease(_ release: AppReleaseInfo, silent: Bool, completion: ((Result<URL, Error>) -> Void)? = nil) {
        guard !downloadInFlight else { return }
        downloadInFlight = true
        downloadIsSilent = silent
        downloadVerifying = false
        downloadedDMGURL = nil
        downloadProgressPercent = nil
        downloadCompletedBytes = 0
        downloadTotalBytes = 0
        transition(.downloading(release))
        let targetFile = cachedDMGPath(for: release.version)
        let proxyResolution = app.currentProxyResolution()
        downloadTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let reportProgress: @Sendable (Int, Int64, Int64) -> Void = { [weak self] pct, completed, total in
                Task { @MainActor [weak self] in
                    guard let self, self.downloadInFlight else { return }
                    if case .downloading = self.state {
                        self.downloadVerifying = false
                        self.downloadProgressPercent = pct
                        self.downloadCompletedBytes = max(0, completed)
                        self.downloadTotalBytes = max(0, total)
                        self.app.syncUpdatePromptControls()
                        self.onStateChanged?()
                    }
                }
            }
            let reportVerifying: @Sendable () -> Void = { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.downloadInFlight else { return }
                    if case .downloading = self.state {
                        self.downloadVerifying = true
                        self.app.syncUpdatePromptControls()
                        self.onStateChanged?()
                    }
                }
            }
            let preparation = Task.detached(priority: .utility) { () -> Result<(URL, String?), Error> in
            let result: Result<(URL, String?), Error>
            do {
            let outcome = try await { () async throws -> (URL, String?) in
                guard release.version.range(of: #"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$"#, options: .regularExpression) != nil else {
                    throw UpdatePackageIntegrity.failure(L10n.t("update.error.invalid_version", fallback: "更新版本号无效，已停止更新。"))
                }
                let fm = FileManager.default
                let expectedDMGName = targetFile.lastPathComponent
                let expectedSHAName = expectedDMGName + ".sha256"
                // P1-12: If remote asset URLs are attached, validate their provenance before ever reusing cache.
                if release.dmgURL != nil || release.sha256URL != nil {
                    guard let dmgURL = release.dmgURL,
                          let shaURL = release.sha256URL,
                          Self.isAllowedInitialReleaseAssetURL(dmgURL, expectedTag: release.tagName, expectedAssetName: expectedDMGName),
                          Self.isAllowedInitialReleaseAssetURL(shaURL, expectedTag: release.tagName, expectedAssetName: expectedSHAName) else {
                        throw UpdatePackageIntegrity.failure(L10n.t("update.error.missing_assets", fallback: "该版本缺少安装包或 SHA-256 校验文件，已停止更新；当前版本仍可继续使用。"))
                    }
                    let session = Self.makeUpdateSession(
                        resolution: proxyResolution,
                        requestTimeout: 30,
                        resourceTimeout: 300,
                        allowedHosts: Self.allowedReleaseDownloadHosts
                    )
                    defer { session.invalidateAndCancel() }
                    let shaText: String
                    do {
                        let (data, response) = try await session.data(from: shaURL)
                        guard let httpResp = response as? HTTPURLResponse,
                              httpResp.statusCode == 200,
                              let finalURL = httpResp.url,
                              Self.isAllowedUpdateDownloadURL(finalURL),
                              data.count < 65536,
                              let decoded = String(data: data, encoding: .utf8) else {
                            throw URLError(.badServerResponse)
                        }
                        shaText = decoded
                    } catch {
                        throw UpdatePackageIntegrity.failure(L10n.t("update.error.sha_read_failed", fallback: "无法读取 SHA-256 校验文件，已停止更新，请稍后重试。"))
                    }
                    let expected = try UpdatePackageIntegrity.expectedHash(shaText, fileName: expectedDMGName)
                    if fm.fileExists(atPath: targetFile.path),
                       (try? Self.verifyCachedDownload(targetFile)) != nil,
                       (try? UpdatePackageIntegrity.fileHash(targetFile)) == expected {
                        try Self.writeVerifiedMetadata(
                            for: targetFile,
                            version: release.version,
                            tagName: release.tagName,
                            sha256: expected,
                            dmgURL: dmgURL,
                            sha256URL: shaURL
                        )
                        return (targetFile, expected)
                    }
                    let dir = targetFile.deletingLastPathComponent()
                    try fm.createDirectory(at: dir, withIntermediateDirectories: true)
                    let tempDMG = dir.appendingPathComponent("download-\(UUID().uuidString).dmg.part")
                    defer { try? fm.removeItem(at: tempDMG) }
                    try await Self.downloadFileWithProgress(session: session, url: dmgURL, destination: tempDMG, onProgress: reportProgress)
                    try Task.checkCancellation()
                    reportVerifying()
                    try UpdatePackageIntegrity.verify(tempDMG, expected: expected)
                    let verify = Process()
                    verify.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
                    verify.arguments = ["verify", "-quiet", tempDMG.path]
                    Self.configureSilentProcess(verify)
                    try verify.run(); verify.waitUntilExit()
                    guard verify.terminationStatus == 0 else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.dmg_verify_failed", fallback: "DMG 磁盘映像完整性校验未通过。")) }
                    try Task.checkCancellation()
                    guard rename(tempDMG.path, targetFile.path) == 0 else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.save_failed", fallback: "无法保存已校验安装包，请稍后重试。")) }
                    // A crash between these writes leaves an unusable cache, never an unchecked ready state.
                    try Data("\(expected)  \(expectedDMGName)\n".utf8).write(to: targetFile.appendingPathExtension("sha256"), options: .atomic)
                    try Self.verifyCachedDownload(targetFile)
                    try Self.writeVerifiedMetadata(
                        for: targetFile,
                        version: release.version,
                        tagName: release.tagName,
                        sha256: expected,
                        dmgURL: dmgURL,
                        sha256URL: shaURL
                    )
                    return (targetFile, expected)
                }
                // Offline/local cached release without remote URLs: require verified metadata or valid sidecar alongside DMG.
                if fm.fileExists(atPath: targetFile.path), (try? Self.verifyCachedDownload(targetFile)) != nil {
                    let metaHash = Self.readVerifiedMetadataHash(
                        for: targetFile,
                        expectedVersion: release.version,
                        expectedTagName: release.tagName
                    )
                    let sidecarText = try? String(contentsOf: targetFile.appendingPathExtension("sha256"), encoding: .utf8)
                    let sidecarHash = sidecarText.flatMap { try? UpdatePackageIntegrity.expectedHash($0, fileName: expectedDMGName) }
                    if let resolvedOffline = metaHash ?? sidecarHash {
                        if let m = metaHash, let s = sidecarHash, m != s {
                            throw UpdatePackageIntegrity.failure(L10n.t("update.error.sha_read_failed", fallback: "本地安装包校验记录不一致，请重新下载更新。"))
                        }
                        return (targetFile, resolvedOffline)
                    }
                }
                throw UpdatePackageIntegrity.failure(L10n.t("update.error.missing_assets", fallback: "该版本缺少安装包或 SHA-256 校验文件，已停止更新；当前版本仍可继续使用。"))
            }()
            result = .success(outcome)
            } catch { result = .failure(error) }
            return result
            }
            let result = await withTaskCancellationHandler { await preparation.value } onCancel: { preparation.cancel() }
                let wasSilent = self.downloadIsSilent
                self.downloadInFlight = false
                self.downloadIsSilent = false
                self.downloadVerifying = false
                self.downloadProgressPercent = nil
                self.downloadCompletedBytes = 0
                self.downloadTotalBytes = 0
                let shouldAutoInstall = self.pendingInstallAfterDownload
                self.pendingInstallAfterDownload = false
                switch result {
                case .success(let (file, expectedHash)):
                    if let expectedHash, let dmgURL = release.dmgURL, let shaURL = release.sha256URL {
                        self.verifiedCacheRecord = VerifiedCacheRecord(
                            version: release.version,
                            tagName: release.tagName,
                            dmgURL: dmgURL.absoluteString,
                            sha256URL: shaURL.absoluteString,
                            expectedHash: expectedHash,
                            filePath: file.path
                        )
                    } else {
                        self.verifiedCacheRecord = nil
                    }
                    self.downloadedDMGURL = file
                    self.transition(.readyToInstall(release, file))
                    if shouldAutoInstall && !self.installationInFlight {
                        self.installationInFlight = true
                        self.executeInstall(release: release, dmgFile: file, expectedHash: expectedHash)
                    }
                    completion?(.success(file))
                case .failure(let error):
                    if error is CancellationError || (error as? URLError)?.code == .cancelled { self.transition(.updateAvailable(release)) }
                    else { self.transition((wasSilent && !shouldAutoInstall) ? .updateAvailable(release) : .failed(error.localizedDescription)) }
                    completion?(.failure(error))
                }
        }
    }

    private func matchesVerifiedCacheRecord(for release: AppReleaseInfo, file: URL) -> Bool {
        guard let dmgURL = release.dmgURL, let shaURL = release.sha256URL else {
            return release.dmgURL == nil && release.sha256URL == nil
        }
        guard let record = verifiedCacheRecord,
              record.version == release.version,
              record.tagName == release.tagName,
              record.dmgURL == dmgURL.absoluteString,
              record.sha256URL == shaURL.absoluteString,
              record.filePath == file.path else {
            return false
        }
        return (try? UpdatePackageIntegrity.fileHash(file)) == record.expectedHash
    }

    func cancelDownload() {
        pendingInstallAfterDownload = false
        downloadIsSilent = false
        downloadVerifying = false
        downloadProgressPercent = nil
        downloadCompletedBytes = 0
        downloadTotalBytes = 0
        downloadTask?.cancel()
    }

    func demoteDownloadToBackground() {
        guard downloadInFlight else { return }
        downloadIsSilent = true
        app.syncUpdatePromptControls()
        onStateChanged?()
    }

    /// 显式下载并校验更新包，完成后停留在 .readyToInstall 由用户确认「重启并安装」。
    /// 命中本地缓存时亦交由 preDownloadRelease 后台实用队列完成 SHA-256 校验，避免阻塞主线程。
    func downloadRelease(_ release: AppReleaseInfo) {
        guard !installationInFlight else { return }
        if downloadInFlight {
            downloadIsSilent = false
            transition(.downloading(release))
            return
        }
        pendingInstallAfterDownload = false
        preDownloadRelease(release, silent: false)
    }

    func installRelease(_ release: AppReleaseInfo) {
        guard !installationInFlight else { return }
        if downloadInFlight {
            downloadIsSilent = false
            pendingInstallAfterDownload = true
            transition(.downloading(release))
            return
        }
        installationInFlight = true
        let cached = cachedDMGPath(for: release.version)
        if FileManager.default.fileExists(atPath: cached.path),
           FileManager.default.fileExists(atPath: cached.appendingPathExtension("sha256").path),
           matchesVerifiedCacheRecord(for: release, file: cached) {
            let confirmedHash = verifiedCacheRecord?.expectedHash ?? Self.readVerifiedMetadataHash(
                for: cached,
                expectedVersion: release.version,
                expectedTagName: release.tagName
            )
            executeInstall(release: release, dmgFile: cached, expectedHash: confirmedHash)
            return
        }
        // The cached path must pass the same validation as a newly downloaded package.
        preDownloadRelease(release, silent: false) { [weak self] result in
            switch result {
            case .success(let file):
                guard let self else { return }
                let confirmedHash = self.verifiedCacheRecord?.expectedHash ?? Self.readVerifiedMetadataHash(
                    for: file,
                    expectedVersion: release.version,
                    expectedTagName: release.tagName
                )
                self.executeInstall(release: release, dmgFile: file, expectedHash: confirmedHash)
            case .failure: self?.installationInFlight = false
            }
        }
    }

    static func resolveInstallTargetAppPath(bundleURL: URL = Bundle.main.bundleURL) -> String {
        let bundlePath = bundleURL.standardizedFileURL.path
        if bundlePath.hasSuffix(".app"),
           !bundlePath.hasPrefix("/Volumes/"),
           !bundlePath.contains("/build/dmg-stage/"),
           FileManager.default.isWritableFile(atPath: (bundlePath as NSString).deletingLastPathComponent) {
            return bundlePath
        }
        return "/Applications/GravityBox.app"
    }

    private static let dmgFilenameRegex = try! NSRegularExpression(
        pattern: #"^GravityBox[-_ ]v?(\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?)(?:-(?:arm64|universal|x86_64|mac))?\.dmg(?:\.sha256)?$"#,
        options: [.caseInsensitive]
    )

    /// 当前编译架构对应的发行包后缀（arm64 / x86_64）。
    static var releaseArchSuffix: String {
        #if arch(x86_64)
        return "x86_64"
        #else
        return "arm64"
        #endif
    }

    private static func releaseDMGName(forVersion version: String) -> String {
        "GravityBox-\(version)-\(releaseArchSuffix).dmg"
    }

    static func selectReleaseAssetNames(version: String, assetNames: [String]) -> (dmg: String, sha256: String)? {
        let dmg = releaseDMGName(forVersion: version)
        let sha256 = dmg + ".sha256"
        guard assetNames.contains(dmg), assetNames.contains(sha256) else { return nil }
        return (dmg, sha256)
    }

    static func extractGravityBoxDMGVersion(from fileName: String) -> String? {
        let ns = fileName as NSString
        let range = NSRange(location: 0, length: ns.length)
        guard let match = dmgFilenameRegex.firstMatch(in: fileName, options: [], range: range),
              match.numberOfRanges >= 2 else {
            return nil
        }
        let rawVer = ns.substring(with: match.range(at: 1))
        let normalized = normalizeVersion(rawVer)
        return normalized.isEmpty ? nil : normalized
    }

    func validateCachedDMGState() {
        if let url = downloadedDMGURL, !FileManager.default.fileExists(atPath: url.path) {
            downloadedDMGURL = nil
            if case .readyToInstall(let release, _) = state {
                state = .updateAvailable(release)
            }
        }
    }

    private struct CleanupRuntimeSnapshot {
        let stateDir: URL
        let currentVer: String
        let isInstalling: Bool
        let isDownloading: Bool
        let lastCleanedVersion: String
    }

    private func captureCleanupSnapshot(currentVersionOverride: String?) -> CleanupRuntimeSnapshot {
        let build = { () -> CleanupRuntimeSnapshot in
            let ver = Self.normalizeVersion(currentVersionOverride ?? self.currentVersion)
            let installing: Bool
            if case .installing = self.state { installing = true } else { installing = false }
            return CleanupRuntimeSnapshot(
                stateDir: self.app.state,
                currentVer: ver,
                isInstalling: installing,
                isDownloading: self.downloadInFlight,
                lastCleanedVersion: self.app.configuration?.value.lastCleanedVersion ?? ""
            )
        }
        if Thread.isMainThread {
            return build()
        }
        return DispatchQueue.main.sync(execute: build)
    }

    static func hasPendingOrUnresolvedUpdateTransactions(stateDir: URL, fileManager: FileManager = .default) -> Bool {
        let txRoot = stateDir.appendingPathComponent("updates/transactions", isDirectory: true)
        guard let txEntries = try? fileManager.contentsOfDirectory(
            at: txRoot,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        ) else {
            return false
        }
        var confirmedCount = 0
        for txURL in txEntries {
            let txValues = try? txURL.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
            guard txValues?.isSymbolicLink != true,
                  txValues?.isDirectory == true,
                  txURL.lastPathComponent.hasPrefix("install-") else {
                continue
            }
            let receiptURL = txURL.appendingPathComponent(UpdateInstaller.receiptName)
            guard fileManager.fileExists(atPath: receiptURL.path) else {
                return true
            }
            guard let rData = try? Data(contentsOf: receiptURL),
                  let receipt = try? JSONDecoder().decode(UpdateInstallReceipt.self, from: rData) else {
                continue
            }
            if receipt.phase == "prepared" || receipt.phase == "rolled-back" {
                return true
            }
            if receipt.phase == "confirmed" {
                confirmedCount += 1
                if confirmedCount > 1 { return true }
                for stagedName in ["GravityBox.app", "installer", "mount", "i18n"] {
                    if fileManager.fileExists(atPath: txURL.appendingPathComponent(stagedName).path) {
                        return true
                    }
                }
            }
        }
        return false
    }

    /// Invoked only after a successful backend status reply, never merely because the app started.
    func cleanupAfterSuccessfulLaunch() {
        #if !NATIVE_UI_TEST
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in self?.cleanupAfterSuccessfulLaunch() }
            return
        }
        guard !cleanupInFlight, !launchCleanupCompleted, !installationInFlight else { return }
        let arguments = CommandLine.arguments, version = currentVersion, bundle = Bundle.main.bundleURL, stateDir = app.state
        let hasReceipt = arguments.contains("--update-receipt")
        if !hasReceipt
            && app.configuration.value.lastCleanedVersion == version
            && !Self.hasPendingOrUnresolvedUpdateTransactions(stateDir: stateDir) {
            launchCleanupCompleted = true
            return
        }
        let needAck = hasReceipt && !launchAcknowledgeAttempted
        launchAcknowledgeAttempted = true
        cleanupInFlight = true
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self else { return }
            if needAck {
                _ = UpdateInstaller.acknowledge(arguments: arguments, state: stateDir, bundle: bundle)
            }
            var confirmed = false
            if hasReceipt {
                // Ready is only the new app's acknowledgement; wait briefly for the helper's committed confirmation.
                for _ in 0..<15 {
                    if UpdateInstaller.isConfirmed(arguments: arguments, state: stateDir, bundle: bundle) {
                        confirmed = true
                        break
                    }
                    Thread.sleep(forTimeInterval: 0.1)
                }
            } else {
                // Manual drag-and-drop upgrades have no helper receipt: validate the running app after backend readiness.
                confirmed = (try? UpdateInstaller.validateApp(bundle, version: version, appHash: UpdatePackageIntegrity.appHash(bundle))) != nil
            }
            if confirmed {
                _ = self.cleanupObsoleteUpdateArtifacts(successfulLaunchConfirmed: true,
                    restartedAfterUpdate: arguments.contains("--restarted-after-update"), detachMountedVolumes: true)
            }
            DispatchQueue.main.async {
                self.cleanupInFlight = false
                self.launchCleanupCompleted = confirmed || !hasReceipt
            }
        }
        #endif
    }

    @discardableResult
    func cleanupObsoleteUpdateArtifacts(
        successfulLaunchConfirmed: Bool = false,
        restartedAfterUpdate: Bool = false,
        currentVersionOverride: String? = nil,
        downloadsDirectory: URL? = nil,
        detachMountedVolumes: Bool = false,
        currentAppBundleOverride: URL? = nil
    ) -> Int {
        guard successfulLaunchConfirmed else { return 0 }
        let snapshot = captureCleanupSnapshot(currentVersionOverride: currentVersionOverride)
        let fm = FileManager.default
        let currentVer = snapshot.currentVer
        var cleanedCount = 0

        let updatesDir = snapshot.stateDir.appendingPathComponent("updates", isDirectory: true)
        if let entries = try? fm.contentsOfDirectory(at: updatesDir, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey], options: [.skipsHiddenFiles]) {
            for entryURL in entries {
                let name = entryURL.lastPathComponent
                let values = try? entryURL.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
                if values?.isSymbolicLink == true { continue }
                let isDir = values?.isDirectory == true

                if isDir && name.hasPrefix("install-") {
                    if snapshot.isInstalling { continue }
                    if fm.fileExists(atPath: entryURL.appendingPathComponent(UpdateInstaller.receiptName).path) { continue }
                    if (try? fm.removeItem(at: entryURL)) != nil {
                        cleanedCount += 1
                    }
                    continue
                }

                if isDir && name == "transactions" {
                    if snapshot.isInstalling { continue }
                    if let txEntries = try? fm.contentsOfDirectory(at: entryURL, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey, .contentModificationDateKey], options: [.skipsHiddenFiles]) {
                        let currentBundleURL = currentAppBundleOverride ?? Bundle.main.bundleURL
                        let currentBundlePath = currentBundleURL.resolvingSymlinksInPath().standardizedFileURL.path
                        var confirmedTransactions: [(txURL: URL, receipt: UpdateInstallReceipt, modifiedAt: Date)] = []
                        for txURL in txEntries {
                            let txValues = try? txURL.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey, .contentModificationDateKey])
                            guard txValues?.isSymbolicLink != true, txValues?.isDirectory == true, txURL.lastPathComponent.hasPrefix("install-") else { continue }
                            let receiptURL = txURL.appendingPathComponent(UpdateInstaller.receiptName)
                            if !fm.fileExists(atPath: receiptURL.path) {
                                if (try? fm.removeItem(at: txURL)) != nil { cleanedCount += 1 }
                                continue
                            }
                            if let rData = try? Data(contentsOf: receiptURL),
                               let receipt = try? JSONDecoder().decode(UpdateInstallReceipt.self, from: rData) {
                                if receipt.phase == "confirmed" {
                                    for stagedName in ["GravityBox.app", "installer", "mount", "i18n"] {
                                        let stagedItem = txURL.appendingPathComponent(stagedName)
                                        if fm.fileExists(atPath: stagedItem.path), (try? fm.removeItem(at: stagedItem)) != nil {
                                            cleanedCount += 1
                                        }
                                    }
                                    let receiptMtime = (try? receiptURL.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
                                        ?? txValues?.contentModificationDate
                                        ?? .distantPast
                                    confirmedTransactions.append((txURL: txURL, receipt: receipt, modifiedAt: receiptMtime))
                                } else if receipt.phase == "rolled-back" {
                                    // Rolled-back transactions leave the broken new bundle at `backupPath` and keep no valid recovery point.
                                    let backupURL = URL(fileURLWithPath: receipt.backupPath)
                                    let targetURL = URL(fileURLWithPath: receipt.targetPath)
                                    let backupResolved = backupURL.resolvingSymlinksInPath().standardizedFileURL.path
                                    let backupIsSymlink = (try? backupURL.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
                                    var backupRemovalFailed = false
                                    if !backupIsSymlink,
                                       backupURL != targetURL,
                                       backupResolved != currentBundlePath,
                                       backupURL.deletingLastPathComponent() == targetURL.deletingLastPathComponent(),
                                       backupURL.lastPathComponent.hasPrefix(".GravityBox-backup-"),
                                       fm.fileExists(atPath: backupURL.path) {
                                        if (try? fm.removeItem(at: backupURL)) != nil {
                                            cleanedCount += 1
                                        } else {
                                            backupRemovalFailed = true
                                        }
                                    }
                                    if !backupRemovalFailed, (try? fm.removeItem(at: txURL)) != nil {
                                        cleanedCount += 1
                                    }
                                } else if receipt.phase == "prepared" {
                                    // Pre-swap failed / aborted install: only evict when both running app & target still match oldAppHash.
                                    let backupURL = URL(fileURLWithPath: receipt.backupPath)
                                    let targetURL = URL(fileURLWithPath: receipt.targetPath)
                                    let backupResolved = backupURL.resolvingSymlinksInPath().standardizedFileURL.path
                                    let backupIsSymlink = (try? backupURL.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
                                    let matchesOldApp: Bool = {
                                        guard let oldHash = receipt.oldAppHash, !oldHash.isEmpty else { return false }
                                        let runningHash = try? UpdatePackageIntegrity.appHash(currentBundleURL)
                                        let targetHash = try? UpdatePackageIntegrity.appHash(targetURL)
                                        return runningHash == oldHash && targetHash == oldHash
                                    }()
                                    guard matchesOldApp else { continue }
                                    var backupRemovalFailed = false
                                    if !backupIsSymlink,
                                       backupURL != targetURL,
                                       backupResolved != currentBundlePath,
                                       backupURL.deletingLastPathComponent() == targetURL.deletingLastPathComponent(),
                                       backupURL.lastPathComponent.hasPrefix(".GravityBox-backup-"),
                                       fm.fileExists(atPath: backupURL.path) {
                                        if (try? fm.removeItem(at: backupURL)) != nil {
                                            cleanedCount += 1
                                        } else {
                                            backupRemovalFailed = true
                                        }
                                    }
                                    if !backupRemovalFailed, (try? fm.removeItem(at: txURL)) != nil {
                                        cleanedCount += 1
                                    }
                                }
                            }
                        }
                        if confirmedTransactions.count > 1 {
                            let sortedConfirmed = confirmedTransactions.sorted { lhs, rhs in
                                if lhs.modifiedAt != rhs.modifiedAt { return lhs.modifiedAt > rhs.modifiedAt }
                                return lhs.txURL.lastPathComponent > rhs.txURL.lastPathComponent
                            }
                            for obsolete in sortedConfirmed.dropFirst(1) {
                                let backupURL = URL(fileURLWithPath: obsolete.receipt.backupPath)
                                let targetURL = URL(fileURLWithPath: obsolete.receipt.targetPath)
                                let backupResolved = backupURL.resolvingSymlinksInPath().standardizedFileURL.path
                                if backupURL != targetURL,
                                   backupResolved != currentBundlePath,
                                   backupURL.deletingLastPathComponent() == targetURL.deletingLastPathComponent(),
                                   backupURL.lastPathComponent.hasPrefix(".GravityBox-backup-"),
                                   fm.fileExists(atPath: backupURL.path),
                                   (try? fm.removeItem(at: backupURL)) != nil {
                                    cleanedCount += 1
                                }
                                if (try? fm.removeItem(at: obsolete.txURL)) != nil {
                                    cleanedCount += 1
                                }
                            }
                        }
                    }
                    continue
                }

                if isDir && name.lowercased().hasPrefix("v") {
                    let folderVer = Self.normalizeVersion(name)
                    if !folderVer.isEmpty && !Self.isNewerVersion(folderVer, than: currentVer) {
                        if (try? fm.removeItem(at: entryURL)) != nil {
                            cleanedCount += 1
                        }
                    } else if !snapshot.isDownloading,
                              let children = try? fm.contentsOfDirectory(at: entryURL, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
                        for child in children where child.lastPathComponent.hasSuffix(".dmg.part") {
                            if (try? fm.removeItem(at: child)) != nil {
                                cleanedCount += 1
                            }
                        }
                    }
                    continue
                }

                if !isDir {
                    if !snapshot.isDownloading && name.hasSuffix(".dmg.part") {
                        if (try? fm.removeItem(at: entryURL)) != nil {
                            cleanedCount += 1
                        }
                    } else if let pkgVer = Self.extractGravityBoxDMGVersion(from: name),
                              !Self.isNewerVersion(pkgVer, than: currentVer) {
                        if (try? fm.removeItem(at: entryURL)) != nil {
                            cleanedCount += 1
                        }
                    }
                }
            }
        }

        let lastCleaned = snapshot.lastCleanedVersion
        let isVersionUpgrade = !currentVer.isEmpty && lastCleaned != currentVer

        if detachMountedVolumes && (restartedAfterUpdate || isVersionUpgrade) {
            let bundlePath = Bundle.main.bundleURL.standardizedFileURL.path
            if !bundlePath.hasPrefix("/Volumes/") {
                let volumesDir = URL(fileURLWithPath: "/Volumes", isDirectory: true)
                if let mounts = try? fm.contentsOfDirectory(at: volumesDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
                    for mountURL in mounts {
                        let mountName = mountURL.lastPathComponent
                        guard mountName.lowercased().hasPrefix("gravitybox"),
                              fm.fileExists(atPath: mountURL.appendingPathComponent("GravityBox.app/Contents/Info.plist").path) else {
                            continue
                        }
                        let detach = Process()
                        detach.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
                        detach.arguments = ["detach", mountURL.path, "-force", "-quiet"]
                        Self.configureSilentProcess(detach)
                        try? detach.run()
                        detach.waitUntilExit()
                    }
                }
            }
        }

        // 仅在显式传入指定目录（如单元测试隔离环境）时清理，严禁默认扫描用户 ~/Downloads，杜绝 TCC 权限弹窗与隐私越界
        if let downloadsURL = downloadsDirectory,
           let files = try? fm.contentsOfDirectory(at: downloadsURL, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey], options: [.skipsHiddenFiles]) {
            for fileURL in files {
                let values = try? fileURL.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                guard values?.isSymbolicLink != true, values?.isRegularFile == true else { continue }
                let fileName = fileURL.lastPathComponent
                guard let pkgVer = Self.extractGravityBoxDMGVersion(from: fileName),
                      !Self.isNewerVersion(pkgVer, than: currentVer) else {
                    continue
                }
                if (try? fm.trashItem(at: fileURL, resultingItemURL: nil)) != nil {
                    cleanedCount += 1
                } else if (try? fm.removeItem(at: fileURL)) != nil {
                    cleanedCount += 1
                }
            }
        }

        let syncMemoryState = { [weak self] in
            guard let self else { return }
            if let dmg = self.downloadedDMGURL, !fm.fileExists(atPath: dmg.path) {
                self.downloadedDMGURL = nil
            }
            if let rel = self.availableRelease, !Self.isNewerVersion(rel.version, than: currentVer) {
                self.availableRelease = nil
                self.downloadedDMGURL = nil
                self.state = .upToDate
                self.app.syncUpdatePromptControls()
                self.onStateChanged?()
            } else {
                self.validateCachedDMGState()
                self.app.syncUpdatePromptControls()
            }
            if self.app.configuration != nil && self.app.configuration.value.lastCleanedVersion != currentVer {
                self.app.configuration.value.lastCleanedVersion = currentVer
                try? self.app.configuration.save()
            }
        }
        if Thread.isMainThread {
            syncMemoryState()
        } else {
            DispatchQueue.main.async(execute: syncMemoryState)
        }

        return cleanedCount
    }

    static func shellQuote(_ value: String) -> String { "'" + value.replacingOccurrences(of: "'", with: "'\"'\"'") + "'" }

    static func buildDetachedUpdaterScript(
        myPid: Int32,
        stagedAppPath _: String = "",
        targetAppPath _: String = "",
        workDirPath: String,
        dmgFilePath _: String = "",
        i18nDirPath: String? = nil,
        appLanguage: String? = nil,
        expectedTeamID: String? = UpdateInstaller.configuredExpectedTeamID()
    ) -> String {
        let helper = URL(fileURLWithPath: workDirPath).appendingPathComponent("installer").path
        let receipt = URL(fileURLWithPath: workDirPath).appendingPathComponent(UpdateInstaller.receiptName).path
        let resolvedI18n = (i18nDirPath?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? URL(fileURLWithPath: workDirPath).appendingPathComponent("i18n").path
        var envAssignments = ["GRAVITYBOX_I18N_DIR=" + shellQuote(resolvedI18n)]
        if let lang = appLanguage?.trimmingCharacters(in: .whitespacesAndNewlines), !lang.isEmpty {
            envAssignments.append("GRAVITYBOX_LANGUAGE=" + shellQuote(lang))
        }
        if let teamID = expectedTeamID?.trimmingCharacters(in: .whitespacesAndNewlines), !teamID.isEmpty {
            envAssignments.append("GRAVITYBOX_EXPECTED_TEAM_ID=" + shellQuote(teamID))
        }
        let body = """
        trap "" HUP TERM INT QUIT PIPE
        i=0
        while kill -0 \(myPid) 2>/dev/null && [ $i -lt 50 ]; do
          sleep 0.2
          i=$((i + 1))
        done
        if kill -0 \(myPid) 2>/dev/null; then
          kill -9 \(myPid) 2>/dev/null || true
          sleep 0.2
        fi
        export \(envAssignments.joined(separator: " "))
        exec \(shellQuote(helper)) --install-update \(shellQuote(receipt))
        """
        return "nohup /bin/sh -c " + shellQuote(body) + " >/dev/null 2>&1 &"
    }

    private static func findBundledI18nDirectory(fileManager: FileManager = .default) -> URL? {
        var candidates: [URL] = []
        if let envI18n = ProcessInfo.processInfo.environment["GRAVITYBOX_I18N_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envI18n.isEmpty {
            candidates.append(URL(fileURLWithPath: envI18n, isDirectory: true))
        }
        if let res = Bundle.main.resourceURL {
            candidates.append(res.appendingPathComponent("i18n", isDirectory: true))
        }
        if let exeDir = Bundle.main.executableURL?.deletingLastPathComponent() {
            candidates.append(exeDir.appendingPathComponent("i18n", isDirectory: true))
        }
        candidates.append(
            URL(fileURLWithPath: fileManager.currentDirectoryPath, isDirectory: true)
                .appendingPathComponent("assets/i18n", isDirectory: true)
        )
        return candidates.first { dir in
            fileManager.fileExists(atPath: dir.appendingPathComponent("en.json").path)
        }
    }

    static func cleanupPreparedInstallArtifactsIfUnexchanged(workDir: URL, fileManager: FileManager = .default) {
        let receiptURL = workDir.appendingPathComponent(UpdateInstaller.receiptName)
        if !fileManager.fileExists(atPath: receiptURL.path) {
            try? fileManager.removeItem(at: workDir)
            return
        }
        guard let rData = try? Data(contentsOf: receiptURL),
              let receipt = try? JSONDecoder().decode(UpdateInstallReceipt.self, from: rData),
              receipt.phase == "prepared" else {
            return
        }
        let backupURL = URL(fileURLWithPath: receipt.backupPath)
        let targetURL = URL(fileURLWithPath: receipt.targetPath)
        if backupURL != targetURL,
           backupURL.deletingLastPathComponent() == targetURL.deletingLastPathComponent(),
           backupURL.lastPathComponent.hasPrefix(".GravityBox-backup-") {
            try? fileManager.removeItem(at: backupURL)
        }
        try? fileManager.removeItem(at: workDir)
    }

    private func executeInstall(release: AppReleaseInfo, dmgFile: URL, expectedHash: String?) {
        let configuredLang = app.effectiveConfiguredLanguage()
        let stateDir = app.state
        let resolvedExpectedHash: String? = {
            if let dmgURL = release.dmgURL, let shaURL = release.sha256URL {
                guard let record = verifiedCacheRecord,
                      record.version == release.version,
                      record.tagName == release.tagName,
                      record.dmgURL == dmgURL.absoluteString,
                      record.sha256URL == shaURL.absoluteString,
                      record.filePath == dmgFile.path else {
                    return nil
                }
                if let explicit = expectedHash?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                   !explicit.isEmpty,
                   explicit != record.expectedHash.lowercased() {
                    return nil
                }
                return record.expectedHash.lowercased()
            }
            if release.dmgURL != nil || release.sha256URL != nil {
                return nil
            }
            let explicit = expectedHash?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if let explicit, explicit.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil {
                return explicit
            }
            return Self.readVerifiedMetadataHash(
                for: dmgFile,
                expectedVersion: release.version,
                expectedTagName: release.tagName
            )
        }()
        guard let confirmedHash = resolvedExpectedHash else {
            installationInFlight = false
            transition(.failed(L10n.t("update.error.sha_read_failed", fallback: "未能绑定已确认的安装包远端摘要，已中止挂载，请重新下载更新。")))
            return
        }
        transition(.installing(release))
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            let fm = FileManager.default
            let workDir = stateDir.appendingPathComponent("updates/transactions/install-\(UUID().uuidString)")
            let mountDir = workDir.appendingPathComponent("mount")
            let stagedApp = workDir.appendingPathComponent("GravityBox.app")
            do {
                let sidecarURL = dmgFile.appendingPathExtension("sha256")
                if fm.fileExists(atPath: sidecarURL.path) {
                    let sidecarText = try String(contentsOf: sidecarURL, encoding: .utf8)
                    let sidecarHash = try UpdatePackageIntegrity.expectedHash(sidecarText, fileName: dmgFile.lastPathComponent)
                    guard sidecarHash.lowercased() == confirmedHash else {
                        throw UpdatePackageIntegrity.failure(L10n.t("update.error.sha_mismatch", fallback: "安装包本地校验文件与远端已确认摘要不一致，已停止安装。"))
                    }
                }
                let stagedDMG = try Self.stageAndVerifyDMGForMount(
                    sourceDMG: dmgFile,
                    workDir: workDir,
                    expectedHash: confirmedHash,
                    fileManager: fm
                )
                try fm.createDirectory(at: mountDir, withIntermediateDirectories: true)
                let attach = Process()
                attach.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
                attach.arguments = ["attach", "-nobrowse", "-readonly", "-quiet", "-mountpoint", mountDir.path, stagedDMG.path]
                Self.configureSilentProcess(attach)
                try attach.run()
                attach.waitUntilExit()
                guard attach.terminationStatus == 0 else {
                    throw NSError(domain: "GravityBoxUpdate", code: 4, userInfo: [NSLocalizedDescriptionKey: L10n.t("update.error.mount_failed", fallback: "无法挂载更新镜像，安装包已保留，请重试或重新下载。")])
                }
                defer {
                    let detach = Process()
                    detach.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
                    detach.arguments = ["detach", mountDir.path, "-force", "-quiet"]
                    Self.configureSilentProcess(detach)
                    try? detach.run()
                    detach.waitUntilExit()
                }

                let mountedApp = mountDir.appendingPathComponent("GravityBox.app")
                guard fm.fileExists(atPath: mountedApp.appendingPathComponent("Contents/MacOS/GravityBox").path) else {
                    throw NSError(domain: "GravityBoxUpdate", code: 5, userInfo: [NSLocalizedDescriptionKey: L10n.t("update.error.app_not_found", fallback: "更新镜像内未找到有效的 GravityBox.app。")])
                }
                try fm.copyItem(at: mountedApp, to: stagedApp)

                let xattrProc = Process()
                xattrProc.executableURL = URL(fileURLWithPath: "/usr/bin/xattr")
                xattrProc.arguments = ["-dr", "com.apple.quarantine", stagedApp.path]
                Self.configureSilentProcess(xattrProc)
                try? xattrProc.run()
                xattrProc.waitUntilExit()

                try UpdateInstaller.verifyCodeSignature(
                    stagedApp,
                    failureMessage: L10n.t("update.error.codesign_failed", fallback: "新版本应用包代码签名校验未通过。")
                )

                let targetAppPath = Self.resolveInstallTargetAppPath()
                let receipt = try UpdateInstaller.prepare(stagedApp: stagedApp, target: URL(fileURLWithPath: targetAppPath),
                    work: workDir, version: release.version, dmg: dmgFile)
                let helper = workDir.appendingPathComponent("installer")
                guard let executableURL = Bundle.main.executableURL else {
                    throw UpdatePackageIntegrity.failure(L10n.t("update.error.helper_missing", fallback: "未能定位当前应用可执行文件。"))
                }
                try fm.copyItem(at: executableURL, to: helper)
                try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
                let stagedI18n = workDir.appendingPathComponent("i18n", isDirectory: true)
                if let srcI18n = Self.findBundledI18nDirectory(fileManager: fm) {
                    if fm.fileExists(atPath: stagedI18n.path) {
                        try? fm.removeItem(at: stagedI18n)
                    }
                    try? fm.copyItem(at: srcI18n, to: stagedI18n)
                }
                // The signed helper is the currently running binary, independent of the app being exchanged.
                guard fm.fileExists(atPath: receipt.path) else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.receipt_save_failed", fallback: "更新恢复记录未能保存。")) }
                DispatchQueue.main.async {
                    self.app.suppressLifecycleAutoQuit(seconds: 60)
                    let myPid = getpid()
                    let script = Self.buildDetachedUpdaterScript(
                        myPid: myPid,
                        stagedAppPath: stagedApp.path,
                        targetAppPath: targetAppPath,
                        workDirPath: workDir.path,
                        dmgFilePath: dmgFile.path,
                        i18nDirPath: stagedI18n.path,
                        appLanguage: configuredLang
                    )
                    let updater = Process()
                    updater.executableURL = URL(fileURLWithPath: "/bin/sh")
                    updater.arguments = ["-c", script]
                    Self.configureSilentProcess(updater)
                    do {
                        try updater.run()
                        updater.waitUntilExit()
                        guard updater.terminationStatus == 0 else {
                            Self.cleanupPreparedInstallArtifactsIfUnexchanged(workDir: workDir)
                            self.installationInFlight = false
                            self.transition(.failed(L10n.t(
                                "update.error.helper_launch_failed",
                                ["error": "exit \(updater.terminationStatus)"],
                                fallback: "无法启动安装辅助脚本，旧版本和恢复材料已保留（退出码 \(updater.terminationStatus)）"
                            )))
                            return
                        }
                        self.app.quitForUpdate()
                    } catch {
                        Self.cleanupPreparedInstallArtifactsIfUnexchanged(workDir: workDir)
                        self.installationInFlight = false
                        self.transition(.failed(L10n.t("update.error.helper_launch_failed", ["error": error.localizedDescription], fallback: "无法启动安装辅助脚本，旧版本和恢复材料已保留：\(error.localizedDescription)")))
                    }
                }
            } catch {
                Self.cleanupPreparedInstallArtifactsIfUnexchanged(workDir: workDir, fileManager: fm)
                DispatchQueue.main.async {
                    self.installationInFlight = false
                    if !fm.fileExists(atPath: dmgFile.path) {
                        self.downloadedDMGURL = nil
                    }
                    self.transition(.failed(error.localizedDescription))
                }
            }
        }
    }
}
