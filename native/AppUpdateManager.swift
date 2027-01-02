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

    static func httpsURL(from raw: String?) -> URL? {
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
    var state: State = .idle
    var availableRelease: AppReleaseInfo?
    var downloadedDMGURL: URL?
    var downloadProgressPercent: Int? = nil
    var downloadCompletedBytes: Int64 = 0
    var downloadTotalBytes: Int64 = 0
    var downloadIsSilent: Bool = false
    var downloadVerifying: Bool = false
    var downloadCancelling: Bool = false
    var onStateChanged: (() -> Void)?
    #if NATIVE_UI_TEST
    var checkTransport: CheckTransport?
    #endif
    struct VerifiedCacheRecord {
        let version: String
        let tagName: String
        let dmgURL: String
        let sha256URL: String
        let expectedHash: String
        let filePath: String
    }

    var verifiedCacheRecord: VerifiedCacheRecord?
    var checkGeneration = 0
    var checkInFlight = false
    var downloadInFlight = false
    var downloadTask: Task<Void, Never>?
    var installationInFlight = false
    var pendingInstallAfterDownload = false
    var isInstallLocked: Bool {
        if installationInFlight { return true }
        if case .installing = state { return true }
        return false
    }
    var cleanupInFlight = false
    var launchCleanupCompleted = false
    var launchAcknowledgeAttempted = false
    private var didLoadBuildInfo = false
    private var cachedBuildInfo: [String: Any]?
    private var didLoadPackageVersion = false
    private var cachedPackageVersion: String?

    init(app: Assistant) {
        self.app = app
    }

    private func loadBuildInfo() -> [String: Any]? {
        if didLoadBuildInfo { return cachedBuildInfo }
        didLoadBuildInfo = true
        let infoURLs = [
            app.resources.appendingPathComponent("build-info.json"),
            Bundle.main.resourceURL?.appendingPathComponent("build-info.json")
        ].compactMap { $0 }
        for infoURL in infoURLs {
            if let data = try? Data(contentsOf: infoURL),
               let info = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                cachedBuildInfo = info
                return info
            }
        }
        return nil
    }

    private func loadPackageVersionFallback() -> String? {
        if didLoadPackageVersion { return cachedPackageVersion }
        didLoadPackageVersion = true
        let pkgURL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("package.json")
        if let data = try? Data(contentsOf: pkgURL),
           let info = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let ver = (info["version"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !ver.isEmpty {
            cachedPackageVersion = Self.normalizeVersion(ver)
            return cachedPackageVersion
        }
        return nil
    }

    var currentVersion: String {
        if let bundleVer = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !bundleVer.isEmpty {
            return bundleVer
        }
        if let info = loadBuildInfo(),
           let ver = (info["version"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !ver.isEmpty {
            return Self.normalizeVersion(ver)
        }
        if let pkgVer = loadPackageVersionFallback() {
            return pkgVer
        }
        return "1.4.5"
    }

    var currentBuildDisplay: String {
        var buildStr = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if buildStr.lowercased().hasPrefix("build ") {
            buildStr = String(buildStr.dropFirst(6)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let info = loadBuildInfo() {
            if buildStr.isEmpty, let buildNum = info["build"] ?? info["buildNumber"] {
                buildStr = "\(buildNum)"
            }
            if let rev = (info["revision"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rev.isEmpty, !buildStr.contains(rev) {
                buildStr = buildStr.isEmpty ? rev : "\(buildStr) · \(rev)"
            }
        }
        return buildStr.isEmpty ? "10405" : buildStr
    }

    static func normalizeVersion(_ raw: String) -> String {
        UpdateInstaller.normalizeSemver(raw)
    }

    static func isNewerVersion(_ remoteRaw: String, than currentRaw: String) -> Bool {
        UpdateInstaller.isNewerVersion(remoteRaw, than: currentRaw)
    }

    func transition(_ next: State) {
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
        downloadCancelling = false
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
        downloadCancelling = false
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
        downloadCancelling = false
        state = .readyToInstall(release, dmgURL)
        app.syncUpdatePromptControls()
        onStateChanged?()
    }

    func simulateFailed(_ message: String) {
        downloadProgressPercent = nil
        downloadIsSilent = false
        downloadVerifying = false
        downloadCancelling = false
        checkFailureKind = nil
        state = .failed(message)
        app.syncUpdatePromptControls()
        onStateChanged?()
    }

    func simulateCheckFailure(_ message: String, kind: CheckFailureKind?, rateLimitedUntil until: Date?) {
        downloadProgressPercent = nil
        downloadIsSilent = false
        downloadVerifying = false
        downloadCancelling = false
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
        downloadCancelling = false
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
        if !silent {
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

    struct CheckContext {
        let generation: Int
        let silent: Bool
        let preservedReady: (AppReleaseInfo, URL)?
        let transport: CheckTransport
    }

    /// GitHub 限流解除时间：限流期间后台静默检查直接跳过，关于页以「前往下载页」替代「检查更新」。
    var rateLimitedUntil: Date?
    /// 最近一次检查失败的分类（仅限流 / 拒绝访问），其文案自成一句，不再套「检查更新未完成：」前缀。
    var checkFailureKind: CheckFailureKind?

    var isCheckRateLimitActive: Bool {
        guard checkFailureKind == .rateLimited, let until = rateLimitedUntil else { return false }
        return until > Date()
    }

    func isCurrentCheck(_ ctx: CheckContext) -> Bool {
        ctx.generation == checkGeneration && checkInFlight
    }

    func finishCheckUpToDate(_ ctx: CheckContext) {
        defer { checkInFlight = false }
        rateLimitedUntil = nil
        availableRelease = nil
        downloadedDMGURL = nil
        transition(.upToDate)
    }

    func finishCheckFailure(
        _ ctx: CheckContext,
        message: String,
        kind: CheckFailureKind? = nil,
        rateLimitedUntil until: Date? = nil
    ) {
        defer { checkInFlight = false }
        if !ctx.silent {
            rateLimitedUntil = until
            checkFailureKind = kind
            transition(.failed(message))
        } else {
            if let until {
                rateLimitedUntil = until
            }
            if let (rel, dmg) = ctx.preservedReady, FileManager.default.fileExists(atPath: dmg.path) {
                downloadedDMGURL = dmg
                if case .checking = state {
                    transition(.readyToInstall(rel, dmg))
                }
            }
        }
    }

    func runApiReleaseCheck(_ ctx: CheckContext, web: WebLatestRelease?) {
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
                    self.finishCheckFailure(ctx, message: L10n.t("update.error.untrusted_source", fallback: "无法验证更新来源，请检查网络或代理设置后重试。"))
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
                let htmlURL = (parsedHtmlURL?.host?.lowercased() == "github.com" ? parsedHtmlURL : nil) ?? Self.releasesPageURL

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
    func runWebFallback(_ ctx: CheckContext, web: WebLatestRelease) {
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

    func applyDiscoveredRelease(_ ctx: CheckContext, _ info: AppReleaseInfo) {
        rateLimitedUntil = nil
        availableRelease = info
        let finishAsAvailable: () -> Void = { [weak self] in
            guard let self else { return }
            self.checkInFlight = false
            let cached = self.cachedDMGPath(for: info.version)
            self.downloadedDMGURL = nil
            self.transition(.updateAvailable(info))
            if FileManager.default.fileExists(atPath: cached.path) || self.app.configuration.value.autoUpdateEnabled {
                self.preDownloadRelease(info, silent: true)
            }
            if !ctx.silent {
                self.app.presentUpdateSheet()
            }
        }
        if let (prevRel, dmg) = ctx.preservedReady,
           info.version == prevRel.version,
           info.tagName == prevRel.tagName,
           info.dmgURL == prevRel.dmgURL,
           info.sha256URL == prevRel.sha256URL,
           FileManager.default.fileExists(atPath: dmg.path),
           matchesVerifiedCacheMetadata(for: info, file: dmg) {
            matchesVerifiedCacheRecordAsync(for: info, file: dmg) { [weak self] matched in
                guard let self, self.isCurrentCheck(ctx) else { return }
                if matched {
                    self.checkInFlight = false
                    self.downloadedDMGURL = dmg
                    self.transition(.readyToInstall(info, dmg))
                    if !ctx.silent {
                        self.app.presentUpdateSheet()
                    }
                } else {
                    finishAsAvailable()
                }
            }
            return
        }
        finishAsAvailable()
    }

    static let latestReleaseWebURL = URL(string: "https://github.com/Enzoo404/gravitybox/releases/latest")!
    static let allowedWebHosts: Set<String> = ["github.com"]

    static let releaseTagPattern = #"^[A-Za-z0-9._-]+$"#
    static let strictSemverPattern = #"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$"#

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
}
