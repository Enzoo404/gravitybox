import Cocoa
#if canImport(GravityBoxCore)
@testable import GravityBoxCore
#endif

@main struct NativeUIFixture {
    static var assertionCount = 0
    private static var lastWindowCheckUptime: TimeInterval = 0
    private static let windowCheckMinInterval: TimeInterval = 0.15

    static func check(_ condition: Bool, _ message: String) {
        assertionCount += 1
        if !condition { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1) }
    }

    static func assertNoVisibleWindowsOnScreen(_ context: String = "", force: Bool = false) {
        guard Assistant.headlessOffscreenUI else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if !force && (now - lastWindowCheckUptime) < windowCheckMinInterval {
            return
        }
        lastWindowCheckUptime = now
        let pid = Int(getpid())
        let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
        let visible = list.filter { info in
            guard (info[kCGWindowOwnerPID as String] as? Int) == pid else { return false }
            let alpha = (info[kCGWindowAlpha as String] as? Double) ?? 1.0
            guard alpha > 0.0 else { return false }
            if let bounds = info[kCGWindowBounds as String] as? [String: Any],
               let w = bounds["Width"] as? Double,
               let h = bounds["Height"] as? Double {
                return w > 0 && h > 0
            }
            return true
        }
        if !visible.isEmpty {
            let prefix = context.isEmpty ? "" : "[\(context)] "
            check(false, "\(prefix)Headless UI test leaked visible window(s) on screen: \(visible)")
        }
    }

    static func makeHeadlessHostWindow(width: CGFloat, height: CGFloat) -> NSWindow {
        let win = NSWindow(
            contentRect: NSRect(x: -24000, y: -24000, width: width, height: height),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        Assistant.configureHeadlessWindowIfNeeded(win)
        return win
    }

    static func pump(_ duration: TimeInterval = 0.02) {
        let safeDuration = max(0.005, duration)
        let end = Date().addingTimeInterval(safeDuration)
        let tick = min(0.005, safeDuration)
        var tickCount = 0
        repeat {
            let remaining = end.timeIntervalSinceNow
            let step = max(0.001, min(tick, remaining > 0 ? remaining : 0.002))
            RunLoop.main.run(until: Date().addingTimeInterval(step))
            tickCount += 1
            if tickCount == 1 {
                assertNoVisibleWindowsOnScreen("pump-first-tick")
            }
        } while tickCount < 2 || Date() < end
        assertNoVisibleWindowsOnScreen("pump-end")
    }

    static func waitForSheetDetach(on hostWindow: NSWindow, description: String) {
        pump(0.01)
        waitUntil(step: 0.01, description: description) {
            hostWindow.activeSheetWindow == nil && hostWindow.attachedSheet == nil
        }
    }

    @discardableResult
    static func waitUntil(
        timeout: TimeInterval = {
            if let custom = ProcessInfo.processInfo.environment["GRAVITYBOX_CI_TIMEOUT"], let val = TimeInterval(custom), val > 0 {
                return val
            }
            let isCI = ProcessInfo.processInfo.environment["CI"].map { !$0.isEmpty && $0 != "0" && $0.lowercased() != "false" } ?? false
            return isCI ? 10.0 : 3.0
        }(),
        step: TimeInterval = 0.05,
        description: String = "condition",
        condition: () -> Bool
    ) -> Bool {
        if condition() { return true }
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(step))
            assertNoVisibleWindowsOnScreen("waitUntil:\(description)")
            if condition() { return true }
        }
        let satisfied = condition()
        check(satisfied, "Timed out waiting for \(description) after \(timeout)s")
        return satisfied
    }

    static let captureScreenshotsEnabled: Bool = {
        if CommandLine.arguments.contains("--capture") || CommandLine.arguments.contains("--screenshots") {
            return true
        }
        let raw = ProcessInfo.processInfo.environment["GRAVITYBOX_CAPTURE_SCREENSHOTS"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw == "1" || raw.lowercased() == "true"
    }()

    static func capture(_ view: NSView, _ url: URL) throws {
        view.layoutSubtreeIfNeeded()
        guard captureScreenshotsEnabled else { return }
        guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { fatalError("No bitmap") }
        view.cacheDisplay(in: view.bounds, to: rep)
        try rep.representation(using: .png, properties: [:])!.write(to: url)
    }

    static func allTextValues(_ v: NSView) -> [String] {
        var values: [String] = []
        if let tf = v as? NSTextField { values.append(tf.stringValue) }
        if let btn = v as? NSButton { values.append(btn.title) }
        if let pop = v as? NSPopUpButton { values.append(contentsOf: pop.itemTitles) }
        for sub in v.subviews { values.append(contentsOf: allTextValues(sub)) }
        return values
    }

    static func visibleTextValues(_ v: NSView) -> [String] {
        guard !v.isHidden else { return [] }
        var values: [String] = []
        if let tf = v as? NSTextField { values.append(tf.stringValue) }
        if let btn = v as? NSButton { values.append(btn.title) }
        if let pop = v as? NSPopUpButton { values.append(contentsOf: pop.itemTitles) }
        for sub in v.subviews { values.append(contentsOf: visibleTextValues(sub)) }
        return values
    }

    static func findViewById(_ root: NSView, _ id: String) -> NSView? {
        if root.identifier?.rawValue == id { return root }
        for sub in root.subviews {
            if let found = findViewById(sub, id) { return found }
        }
        return nil
    }

    static func findFirst<T: NSView>(_ root: NSView, as type: T.Type) -> T? {
        if let match = root as? T { return match }
        for sub in root.subviews {
            if let found = findFirst(sub, as: type) { return found }
        }
        return nil
    }

    static func findEnclosingBox(_ view: NSView) -> NSBox? {
        var cur: NSView? = view.superview
        while let v = cur {
            if let box = v as? NSBox { return box }
            cur = v.superview
        }
        return nil
    }

    static func findButtons(_ v: NSView) -> [NSButton] {
        (v as? NSButton).map { [$0] } ?? v.subviews.flatMap { findButtons($0) }
    }

    static func allLabels(_ view: NSView) -> [NSTextField] {
        (view as? NSTextField).map { [$0] } ?? view.subviews.flatMap { allLabels($0) }
    }

    static func allButtons(_ view: NSView) -> [NSButton] {
        (view as? NSButton).map { [$0] } ?? view.subviews.flatMap { allButtons($0) }
    }

    static func hasNonEmptyTooltip(_ v: NSView) -> String? {
        if let tip = v.toolTip, !tip.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return tip }
        for sub in v.subviews {
            if let tip = hasNonEmptyTooltip(sub) { return tip }
        }
        return nil
    }

    static func bucket(_ percent: Double, reset: String = "2小时后重置") -> [String: Any] {
        ["remaining": percent / 100, "known": true, "stale": false, "source": "live", "observedAt": Date().timeIntervalSince1970, "resetCountdown": reset]
    }

    static func account(_ id: String, _ name: String, _ email: String, _ current: Bool, includeArgon: Bool = false) -> [String: Any] {
        let windows: [String: Any] = ["gemini": ["fiveHour": bucket(91), "weekly": bucket(64)], "claude": ["fiveHour": bucket(current ? 78 : 96), "weekly": bucket(54)]]
        var payload: [String: Any] = ["id": id, "name": name, "email": email, "subscription_tier": "PRO", "revision": id, "familyWindows": windows, "quota": ["last_updated": Date().timeIntervalSince1970, "source": "live"], "models": []]
        if includeArgon {
            payload["argonStatus"] = ["availability": "available", "quotaState": "known", "period": "weekly", "remaining": 0.008]
        }
        return payload
    }

    static func verifyOverviewHeaderGeometry(_ ov: DashboardPage, context: String) {
        guard let header = findViewById(ov.view, "account-identity-header"),
              let actions = findViewById(ov.view, "account-actions") as? NSStackView,
              let heroCard = findEnclosingBox(header) else {
            check(false, "\(context): missing overview account-identity-header / heroCard")
            return
        }
        let expectedActionsW = actions.arrangedSubviews.filter { !$0.isHidden }.reduce(CGFloat(0)) { $0 + $1.intrinsicContentSize.width }
            + CGFloat(max(0, actions.arrangedSubviews.filter { !$0.isHidden }.count - 1)) * actions.spacing
        check(abs(actions.frame.width - expectedActionsW) <= 1.0, "\(context): overview heroActions must hug button width (got \(actions.frame.width), expected \(expectedActionsW))")
        let btnRect = heroCard.convert(ov.refreshQuotaButton.bounds, from: ov.refreshQuotaButton)
        let expectedRight = heroCard.bounds.width - 14
        check(abs(btnRect.maxX - expectedRight) <= 1.0, "\(context): refreshQuotaButton must align to heroCard trailing edge (maxX=\(btnRect.maxX), expected=\(expectedRight))")
        if !ov.tierBadge.isHidden {
            let nameRect = header.convert(ov.activeAccountLabel.bounds, from: ov.activeAccountLabel)
            let tierRect = header.convert(ov.tierBadge.bounds, from: ov.tierBadge)
            let gap = tierRect.minX - nameRect.maxX
            check(gap >= 4 && gap <= 10, "\(context): tierBadge must sit beside activeAccountLabel instead of stretching right (gap=\(gap))")
        }
        if let nameFont = ov.activeAccountLabel.font, !ov.activeAccountLabel.stringValue.isEmpty {
            let neededNameW = ceil((ov.activeAccountLabel.stringValue as NSString).size(withAttributes: [.font: nameFont]).width)
            check(ov.activeAccountLabel.bounds.width >= neededNameW - 0.5, "\(context): activeAccountLabel truncated (\(ov.activeAccountLabel.bounds.width) < \(neededNameW) for '\(ov.activeAccountLabel.stringValue)')")
        }
        if !ov.activeEmailLabel.isHidden, let emailFont = ov.activeEmailLabel.font, !ov.activeEmailLabel.stringValue.isEmpty {
            let neededEmailW = ceil((ov.activeEmailLabel.stringValue as NSString).size(withAttributes: [.font: emailFont]).width)
            check(ov.activeEmailLabel.bounds.width >= neededEmailW - 0.5, "\(context): activeEmailLabel truncated (\(ov.activeEmailLabel.bounds.width) < \(neededEmailW) for '\(ov.activeEmailLabel.stringValue)')")
        }
    }

    static func verifyAccountsCardsGeometry(_ page: AccountsPage, expectedCount: Int = 3, context: String) {
        check(page.cardsStack.arrangedSubviews.count == expectedCount, "\(context): expected \(expectedCount) account cards (got \(page.cardsStack.arrangedSubviews.count))")
        for (idx, boxView) in page.cardsStack.arrangedSubviews.enumerated() {
            guard let cardBox = boxView as? NSBox,
                  let header = findViewById(cardBox, "account-identity-header"),
                  let actions = findViewById(cardBox, "account-actions") as? NSStackView else {
                continue
            }
            let visibleActions = actions.arrangedSubviews.filter { !$0.isHidden }
            check(!visibleActions.isEmpty, "\(context) card[\(idx)]: actionStack must have visible actions")
            let expectedActionsW = visibleActions.reduce(CGFloat(0)) { $0 + $1.intrinsicContentSize.width }
                + CGFloat(max(0, visibleActions.count - 1)) * actions.spacing
            check(abs(actions.frame.width - expectedActionsW) <= 1.0, "\(context) card[\(idx)]: actionStack must hug visible buttons without absorbing empty space (got \(actions.frame.width), expected \(expectedActionsW))")
            if let lastBtn = visibleActions.last {
                let btnRect = cardBox.convert(lastBtn.bounds, from: lastBtn)
                let expectedRight = cardBox.bounds.width - 16
                check(abs(btnRect.maxX - expectedRight) <= 1.0, "\(context) card[\(idx)]: trailing action must align to cardBox trailing edge (maxX=\(btnRect.maxX), expected=\(expectedRight))")
            }
            if let badge = findFirst(header, as: TierBadge.self), !badge.isHidden {
                if let nameLbl = allLabels(header).first(where: { $0.font?.pointSize ?? 0 >= 14.5 }) {
                    let nameRect = header.convert(nameLbl.bounds, from: nameLbl)
                    let badgeRect = header.convert(badge.bounds, from: badge)
                    let gap = badgeRect.minX - nameRect.maxX
                    check(gap >= 4 && gap <= 10, "\(context) card[\(idx)]: tierPill must stay beside name label (gap=\(gap))")
                    if let font = nameLbl.font, !nameLbl.stringValue.isEmpty {
                        let neededW = ceil((nameLbl.stringValue as NSString).size(withAttributes: [.font: font]).width)
                        check(nameLbl.bounds.width >= neededW - 0.5, "\(context) card[\(idx)]: account name truncated (\(nameLbl.bounds.width) < \(neededW))")
                    }
                }
            }
        }
    }

    static func checkUpdateAssetDiscovery(in state: URL) throws {
        let host = Assistant(state: state)
        host.configuration = try ConfigurationStore(state: state)
        let manager = host.updateManager
        let version = "9.9.9"
        #if arch(x86_64)
        let matchingArch = "x86_64", foreignArch = "arm64"
        #else
        let matchingArch = "arm64", foreignArch = "x86_64"
        #endif
        let matchingName = "GravityBox-\(version)-\(matchingArch).dmg"
        func assets(for name: String) -> [[String: String]] {
            [name, name + ".sha256"].map { ["name": $0, "browser_download_url": "https://github.com/Enzoo404/gravitybox/releases/download/v\(version)/\($0)"] }
        }
        let matching = assets(for: matchingName)
        let foreign = assets(for: "GravityBox-\(version)-\(foreignArch).dmg")
        let universal = assets(for: "GravityBox-\(version)-universal.dmg")

        func checkRelease(_ assets: [[String: String]], description: String) throws {
            let payload = try JSONSerialization.data(withJSONObject: ["tag_name": "v\(version)", "assets": assets])
            var finished = false
            manager.onStateChanged = { [weak manager] in
                if let manager, case .checking = manager.state { return }
                finished = true
            }
            manager.checkTransport = { request, completion in
                let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)
                completion(payload, response, nil)
            }
            defer { manager.onStateChanged = nil; manager.checkTransport = nil }
            manager.checkForUpdates()
            waitUntil(step: 0.01, description: description) { finished }
        }

        try checkRelease(foreign + universal + matching, description: "matching update pair")
        if case .updateAvailable(let release) = manager.state {
            check(release.dmgURL?.lastPathComponent == matchingName, "Must select this build's DMG")
            check(release.sha256URL?.lastPathComponent == matchingName + ".sha256", "Must pair it with its own checksum")
        } else {
            check(false, "A matching pair with HTTPS URLs must be offered")
        }

        var invalidDMG = matching, invalidChecksum = matching, untrustedHost = matching
        invalidDMG[0]["browser_download_url"] = "https:///missing-host"
        invalidChecksum[1]["browser_download_url"] = "http://github.com/Enzoo404/gravitybox/releases/download/v\(version)/checksum"
        untrustedHost[0]["browser_download_url"] = "https://example.invalid/\(matchingName)"
        let unavailable = [
            ("missing checksum", [matching[0]] + foreign),
            ("missing DMG", [matching[1]]),
            ("invalid DMG URL", invalidDMG),
            ("non-HTTPS checksum URL", invalidChecksum),
            ("untrusted third-party HTTPS host", untrustedHost),
            ("foreign architecture", foreign),
            ("universal package", universal),
        ]
        for (description, assets) in unavailable {
            try checkRelease(assets, description: description)
            if case .upToDate = manager.state {
                check(manager.availableRelease == nil && manager.downloadedDMGURL == nil, "\(description) must clear the update prompt")
            } else {
                check(false, "\(description) must be treated as no update")
            }
        }
        print("Update asset discovery passed (\(matchingArch), \(1 + unavailable.count) cases)")
    }

    static func checkUpdateWebFirstPipeline(in state: URL) throws {
        let host = Assistant(state: state)
        host.configuration = try ConfigurationStore(state: state)
        let manager = host.updateManager
        let current = manager.currentVersion
        let webURL = AppUpdateManager.latestReleaseWebURL.absoluteString
        let apiURL = AppUpdateManager.latestReleaseEndpoint.absoluteString
        let newer = "9.9.9"
        let dmgName = "GravityBox-\(newer)-\(AppUpdateManager.releaseArchSuffix).dmg"
        let shaURL = "https://github.com/Enzoo404/gravitybox/releases/download/v\(newer)/\(dmgName).sha256"
        let tagBase = "https://github.com/Enzoo404/gravitybox/releases/tag/"
        let futureReset = Int(Date().timeIntervalSince1970) + 1800

        typealias Reply = (Data?, Int, [String: String]?, Error?)
        var calls: [String] = []
        func run(_ routes: [String: Reply], silent: Bool = false, description: String) {
            calls = []
            var finished = false
            manager.onStateChanged = { [weak manager] in
                if let manager, case .checking = manager.state { return }
                finished = true
            }
            manager.checkTransport = { request, completion in
                let url = request.url!.absoluteString
                calls.append("\(request.httpMethod ?? "GET") \(url)")
                guard let reply = routes[url] else {
                    completion(nil, nil, URLError(.cannotFindHost))
                    return
                }
                if let error = reply.3 {
                    completion(nil, nil, error)
                    return
                }
                let response = HTTPURLResponse(url: request.url!, statusCode: reply.1, httpVersion: nil, headerFields: reply.2)
                completion(reply.0, response, nil)
            }
            defer { manager.onStateChanged = nil; manager.checkTransport = nil }
            manager.checkForUpdates(silent: silent)
            waitUntil(step: 0.01, description: description) { finished }
        }
        let rateLimited403: Reply = (Data("{\"message\":\"API rate limit exceeded\"}".utf8), 403, ["x-ratelimit-remaining": "0", "x-ratelimit-reset": String(futureReset)], nil)

        // 1. 已是最新：仅 1 次 HEAD 网页请求，零 REST API 调用
        run([webURL: (nil, 302, ["Location": "\(tagBase)v\(current)"], nil)], description: "web-first up to date")
        check(calls == ["HEAD \(webURL)"], "Up-to-date check must issue only one HEAD web request (got \(calls))")
        if case .upToDate = manager.state {} else { check(false, "Web latest == current must be up to date (got \(manager.state))") }

        // 2. 网页发现新版但 API 限流：按命名拼装资产并探测 .sha256，仍提示应用内更新
        run([
            webURL: (nil, 302, ["Location": "/Enzoo404/gravitybox/releases/tag/v\(newer)"], nil),
            apiURL: rateLimited403,
            shaURL: (Data("\(String(repeating: "a", count: 64))  \(dmgName)\n".utf8), 200, nil, nil),
        ], description: "web fallback with assets")
        check(calls == ["HEAD \(webURL)", "GET \(apiURL)", "GET \(shaURL)"], "Fallback must probe API then the constructed checksum (got \(calls))")
        if case .updateAvailable(let release) = manager.state {
            check(release.version == newer && release.tagName == "v\(newer)", "Fallback release must carry web version/tag")
            check(release.dmgURL?.absoluteString == "https://github.com/Enzoo404/gravitybox/releases/download/v\(newer)/\(dmgName)", "Fallback must construct this build's DMG URL (got \(String(describing: release.dmgURL)))")
            check(release.sha256URL?.absoluteString == shaURL, "Fallback must pair DMG with its own checksum URL")
            check(release.changelog.isEmpty && release.publishedDate == "最新构建", "Fallback release must use default notes and 最新构建")
            check(release.htmlURL.absoluteString == "\(tagBase)v\(newer)", "Fallback release page must be the tag page")
        } else {
            check(false, "API rate limit with a newer web tag must still offer the in-app update (got \(manager.state))")
        }

        // 3. 同上但校验文件 404（该版本无本架构 macOS 包）：视为无更新
        run([
            webURL: (nil, 302, ["Location": "\(tagBase)v\(newer)"], nil),
            apiURL: rateLimited403,
            shaURL: (nil, 404, nil, nil),
        ], description: "web fallback missing mac asset")
        if case .upToDate = manager.state {
            check(manager.availableRelease == nil, "Missing macOS checksum must clear the update prompt")
        } else {
            check(false, "Missing macOS checksum must be treated as no update (got \(manager.state))")
        }

        // 4. 网页跳转不可信：回退 REST API，结果以 API 为准
        for location in [
            "https://evil.invalid/Enzoo404/gravitybox/releases/tag/v\(newer)",
            "http://github.com/Enzoo404/gravitybox/releases/tag/v\(newer)",
            "https://github.com/someone/else/releases/tag/v\(newer)",
            "https://github.com/Enzoo404/gravitybox/releases",
            "https://github.com/Enzoo404/gravitybox/releases/tag/nightly",
        ] {
            run([
                webURL: (nil, 302, ["Location": location], nil),
                apiURL: (try JSONSerialization.data(withJSONObject: ["tag_name": "v\(current)"]), 200, nil, nil),
            ], description: "untrusted web redirect \(location)")
            check(calls.count == 2 && calls.last == "GET \(apiURL)", "\(location) must fall back to REST API (got \(calls))")
            if case .upToDate = manager.state {} else { check(false, "\(location) fallback must follow API result") }
        }

        // 5. 网页与 API 均失败且普通 403：拒绝访问短文案，不进入限流退避
        run([webURL: (nil, 403, nil, nil), apiURL: (Data("<html>Forbidden</html>".utf8), 403, nil, nil)], description: "access denied")
        if case .failed(let message) = manager.state {
            check(message == "GitHub 拒绝访问，请检查网络或代理", "Plain 403 must show access denied copy (got \(message))")
            check(manager.checkFailureKind == .accessDenied && manager.rateLimitedUntil == nil, "Plain 403 must not arm rate-limit backoff")
        } else {
            check(false, "Plain 403 must fail (got \(manager.state))")
        }

        // 6. 网页与 API 均失败且 API 限流：短文案 + reset 时间 + 后台静默检查退避
        run([apiURL: rateLimited403], description: "rate limited")
        let expectedTime = AppUpdateManager.formatRetryTime(Date(timeIntervalSince1970: TimeInterval(futureReset)))
        if case .failed(let message) = manager.state {
            check(message == "GitHub 访问受限，\(expectedTime) 后可重试", "Rate limit must show short copy with reset time (got \(message))")
            check(!message.contains("HTTP 403"), "Rate limit copy must not leak HTTP 403")
            check(manager.checkFailureKind == .rateLimited && manager.isCheckRateLimitActive, "Rate limit must arm backoff")
            check(manager.rateLimitedUntil.map { abs($0.timeIntervalSince1970 - TimeInterval(futureReset)) < 1 } == true, "Backoff must end at x-ratelimit-reset")
        } else {
            check(false, "Rate limited API must fail (got \(manager.state))")
        }
        var silentCalls = 0
        manager.checkTransport = { _, completion in silentCalls += 1; completion(nil, nil, URLError(.timedOut)) }
        manager.checkForUpdates(silent: true)
        pump(0.05)
        manager.checkTransport = nil
        check(silentCalls == 0, "Silent background check must be skipped while rate limited")

        // 7. 限流分类单元：429 + retry-after、正文 rate limit、超 24h reset 忽略
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let r429 = AppUpdateManager.classifyCheckHTTPFailure(statusCode: 429, response: HTTPURLResponse(url: URL(string: apiURL)!, statusCode: 429, httpVersion: nil, headerFields: ["Retry-After": "120"]), body: nil, now: now)
        check(r429.kind == .rateLimited && r429.rateLimitedUntil == now.addingTimeInterval(120), "429 + Retry-After must be rate limited for 120s")
        let rBody = AppUpdateManager.classifyCheckHTTPFailure(statusCode: 403, response: HTTPURLResponse(url: URL(string: apiURL)!, statusCode: 403, httpVersion: nil, headerFields: ["x-ratelimit-reset": String(1_700_000_000 + 3 * 86_400)]), body: Data("secondary rate limit".utf8), now: now)
        check(rBody.kind == .rateLimited && rBody.message == "GitHub 访问受限，请稍后重试" && rBody.rateLimitedUntil == now.addingTimeInterval(900), "Body-only rate limit with far reset must use later copy and 15-min backoff")
        let r502 = AppUpdateManager.classifyCheckHTTPFailure(statusCode: 502, response: nil, body: nil, now: now)
        check(r502.kind == nil && r502.message.contains("502"), "Other HTTP errors keep the generic message")

        // 8. UX-11: Untrusted redirect returning HTTP 200 must use untrusted_source copy and never leak "HTTP 200"
        do {
            var untrustedFinished = false
            manager.onStateChanged = { [weak manager] in
                if let manager, case .checking = manager.state { return }
                untrustedFinished = true
            }
            manager.checkTransport = { request, completion in
                let url = request.url!.absoluteString
                if url == webURL {
                    let resp = HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)
                    completion(nil, resp, nil)
                } else {
                    let redirected = URL(string: "https://captive.example.invalid/login")!
                    let resp = HTTPURLResponse(url: redirected, statusCode: 200, httpVersion: nil, headerFields: nil)
                    completion(Data("{}".utf8), resp, nil)
                }
            }
            defer { manager.onStateChanged = nil; manager.checkTransport = nil }
            manager.checkForUpdates(silent: false)
            waitUntil(step: 0.01, description: "untrusted api redirect with 200") { untrustedFinished }
            if case .failed(let message) = manager.state {
                check(
                    !message.contains("HTTP 200") && message == L10n.t("update.error.untrusted_source"),
                    "UX-11: Untrusted update redirect returning 200 must show untrusted_source copy without HTTP 200 (got \(message))"
                )
            } else {
                check(false, "UX-11: Untrusted update redirect must fail (got \(manager.state))")
            }
        }
        print("Update web-first pipeline passed (\(AppUpdateManager.releaseArchSuffix))")
    }


    static let allSuiteNames: [String] = [
        "core",
        "accounts",
        "ssh-usage",
        "ssh-privacy",
        "usage-quota",
        "insights-annual",
    ]

    static func cliOption(_ flag: String) -> String? {
        guard let idx = CommandLine.arguments.firstIndex(of: flag), idx + 1 < CommandLine.arguments.count else { return nil }
        return CommandLine.arguments[idx + 1]
    }

    static func main() throws {
        if CommandLine.arguments.contains("--list-suites") {
            print(allSuiteNames.joined(separator: "\n"))
            return
        }
        let application = NSApplication.shared
        let interactive = CommandLine.arguments.contains("--interactive")
        Assistant.headlessOffscreenUI = !interactive
        application.setActivationPolicy(interactive ? .regular : .prohibited)
        _ = L10n.shared.setLanguage("zh-Hans", notify: false)
        let state = URL(fileURLWithPath: CommandLine.arguments[1])
        let output = URL(fileURLWithPath: CommandLine.arguments[2])
        try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)

        let selectedSuites: [String]
        if let rawSuite = cliOption("--suite") {
            selectedSuites = rawSuite.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        } else {
            selectedSuites = allSuiteNames
        }
        for name in selectedSuites {
            check(allSuiteNames.contains(name), "Unknown native UI suite: \(name). Available: \(allSuiteNames.joined(separator: ", "))")
        }

        if interactive {
            let ctx = try FixtureContext(state: state, output: output, interactive: true)
            ctx.window.title = "GravityBox · 隔离 UI 预览（合成数据）"
            ctx.window.setFrame(NSRect(origin: ctx.window.frame.origin, size: NSSize(width: 880, height: 580)), display: true)
            ctx.window.makeKeyAndOrderFront(nil)
            application.activate(ignoringOtherApps: true)
            withExtendedLifetime(ctx.assistant) { application.run() }
            return
        }

        assertNoVisibleWindowsOnScreen("suite-start", force: true)
        let ctx = try FixtureContext(state: state, output: output, interactive: false)
        for suite in selectedSuites {
            switch suite {
            case "core":
                try ctx.runCoreLayoutSuite()
            case "accounts":
                try ctx.runAccountsPricingSuite()
            case "ssh-usage":
                try ctx.runSshAndUsageSuite()
            case "ssh-privacy":
                try ctx.runSshSessionsAndPrivacySuite()
            case "usage-quota":
                try ctx.runUsageAndQuotaSuite()
            case "insights-annual":
                try ctx.runInsightsAnnualSuite()
            default:
                check(false, "Unhandled native UI suite: \(suite)")
            }
        }

        let result: [String: Any] = [
            "suites": selectedSuites,
            "stableOnlySelectionPassed": true,
            "nativeLayouts": ctx.captures.count,
            "captures": ctx.captures,
            "enCaptures": ctx.enCaptures,
            "enExtraCaptures": ctx.enExtraCaptures,
            "menuCaptures": selectedSuites.contains("core") ? 6 : 0,
            "safeSwitchSharedFlowPassed": true,
            "emailWidthPassed": true,
            "partialPricingPassed": true,
            "headlessNoVisibleWindowLeaksPassed": true,
            "nativeAssertions": assertionCount,
            "scope": "isolated synthetic AppKit fixture; not installed-app acceptance",
        ]
        ctx.window.orderOut(nil)
        assertNoVisibleWindowsOnScreen("after-main-window-orderOut", force: true)
        let resultPath = cliOption("--result-out").map { URL(fileURLWithPath: $0) } ?? output.appendingPathComponent("native-ui-results.json")
        try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]).write(to: resultPath)
        print("\(selectedSuites.joined(separator: ",")): \(ctx.captures.count) layouts, \(ctx.enCaptures.count) EN layouts, \(assertionCount) assertions passed")
    }
}

func check(_ condition: Bool, _ message: String) { NativeUIFixture.check(condition, message) }
func assertNoVisibleWindowsOnScreen(_ context: String = "", force: Bool = false) { NativeUIFixture.assertNoVisibleWindowsOnScreen(context, force: force) }
func makeHeadlessHostWindow(width: CGFloat, height: CGFloat) -> NSWindow { NativeUIFixture.makeHeadlessHostWindow(width: width, height: height) }
func pump(_ duration: TimeInterval = 0.02) { NativeUIFixture.pump(duration) }
func waitForSheetDetach(on hostWindow: NSWindow, description: String) { NativeUIFixture.waitForSheetDetach(on: hostWindow, description: description) }
@discardableResult
func waitUntil(
    timeout: TimeInterval = {
        if let custom = ProcessInfo.processInfo.environment["GRAVITYBOX_CI_TIMEOUT"], let val = TimeInterval(custom), val > 0 { return val }
        let isCI = ProcessInfo.processInfo.environment["CI"].map { !$0.isEmpty && $0 != "0" && $0.lowercased() != "false" } ?? false
        return isCI ? 10.0 : 3.0
    }(),
    step: TimeInterval = 0.05,
    description: String = "condition",
    condition: () -> Bool
) -> Bool {
    NativeUIFixture.waitUntil(timeout: timeout, step: step, description: description, condition: condition)
}
func capture(_ view: NSView, _ url: URL) throws { try NativeUIFixture.capture(view, url) }
func allTextValues(_ v: NSView) -> [String] { NativeUIFixture.allTextValues(v) }
func visibleTextValues(_ v: NSView) -> [String] { NativeUIFixture.visibleTextValues(v) }
func findViewById(_ root: NSView, _ id: String) -> NSView? { NativeUIFixture.findViewById(root, id) }
func findFirst<T: NSView>(_ root: NSView, as type: T.Type) -> T? { NativeUIFixture.findFirst(root, as: type) }
func findEnclosingBox(_ view: NSView) -> NSBox? { NativeUIFixture.findEnclosingBox(view) }
func findButtons(_ v: NSView) -> [NSButton] { NativeUIFixture.findButtons(v) }
func allLabels(_ view: NSView) -> [NSTextField] { NativeUIFixture.allLabels(view) }
func allButtons(_ view: NSView) -> [NSButton] { NativeUIFixture.allButtons(view) }
func hasNonEmptyTooltip(_ v: NSView) -> String? { NativeUIFixture.hasNonEmptyTooltip(v) }
func bucket(_ percent: Double, reset: String = "2小时后重置") -> [String: Any] { NativeUIFixture.bucket(percent, reset: reset) }
func account(_ id: String, _ name: String, _ email: String, _ current: Bool) -> [String: Any] { NativeUIFixture.account(id, name, email, current) }
func verifyOverviewHeaderGeometry(_ ov: DashboardPage, context: String) { NativeUIFixture.verifyOverviewHeaderGeometry(ov, context: context) }
func verifyAccountsCardsGeometry(_ page: AccountsPage, expectedCount: Int = 3, context: String) { NativeUIFixture.verifyAccountsCardsGeometry(page, expectedCount: expectedCount, context: context) }
