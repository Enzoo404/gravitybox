import Cocoa
#if canImport(GravityBoxCore)
@testable import GravityBoxCore
#endif

extension FixtureContext {
    func runAccountsPricingSuite() throws {
        // Failed account changes must never export stale contents under the new account name.
        do {
            let isolated = Assistant(state: state.appendingPathComponent("usage-query-contract"))
            isolated.configuration = try ConfigurationStore(state: isolated.state)
            isolated.bridge = BackendBridge(resources: state, state: isolated.state)
            isolated.reachable = true
            var fail = false
            isolated.bridge.fixtureReply = { request in
                if fail { return ["ok": false, "error": "synthetic read failure"] }
                return ["ok": true, "period": request["period"] as? String ?? "today", "selectedAccountId": "all", "snapshotId": "stable-query-snapshot", "summary": ["availability": "complete", "totalTokens": 150, "requestCount": 1, "databasesScanned": 1, "databasesDiscovered": 1], "byModel": [], "dailyTrends": [], "todayHourly": []]
            }
            let page = UsagePage(app: isolated)
            pump()
            fail = true; page.fetch(force: true); pump()
            check(!page.readErrorBannerBox.isHidden && (page.readErrorBannerLabel.stringValue.contains("读取失败") || page.readErrorBannerLabel.stringValue.contains("刷新失败")), "Failure feedback must be present in top readErrorBannerBox")
            fail = false; page.fetch(force: true); pump()
            check(page.readErrorBannerBox.isHidden && page.readErrorBannerLabel.stringValue.isEmpty, "Same snapshot success must clear an earlier failure")
            page.periodSegment.selectedSegment = 1
            fail = true; page.fetch(force: true); pump()
            check(!page.exportButton.isEnabled, "A period mismatch must disable stale export")
            if let overview = assistant.dashboardPage {
                overview.renderSummary([
                    "accounts": ["activeEmail": "test@example.invalid", "activeName": "Test", "activeTier": "PRO", "isLiveVerified": true],
                    "usage": ["todayTokens": 100, "totalTokens": 1000, "estimatedUsd": 0.1, "allTimeEstimatedUsd": 1.0, "requestCount": 1, "totalRequestCount": 10, "databasesScanned": 378, "databasesDiscovered": 378, "failedDatabasesCount": 0, "skippedLargeRecords": 0, "unknownTimeRecords": 0, "hasError": false, "availability": "partial"]
                ], isStaleFallback: false)
                check(overview.usageQualityLabel.isHidden, "Overview usageQualityLabel must remain hidden when 378/378 DBs succeeded with 0 failed/skipped/unknown despite partial historical availability")
            }
            page.updateReadStatus(["databasesScanned": 378, "databasesDiscovered": 378, "failedDatabasesCount": 0, "skippedLargeRecords": 0, "unknownTimeRecords": 0, "unpricedModels": 0, "availability": "partial", "pricing_warnings": ["旧JSON含缺少来源或归属证据的记录，原件已保留；请查看只读账本预览", "历史金额凭据缺少原始用量或时间，已单独保留待核对，不计入Token和请求数"]])
            check(page.footerBox.isHidden, "Usage footerBox must remain hidden in healthy state even with read-only legacy archive notes")
            page.updateReadStatus(["databasesScanned": 377, "databasesDiscovered": 378, "failedDatabasesCount": 1, "skippedLargeRecords": 0, "unknownTimeRecords": 0, "unpricedModels": 0, "availability": "partial"])
            check(!page.footerBox.isHidden && page.statusSummary.stringValue.contains("1"), "Usage footerBox must appear when failedDatabasesCount > 0")
            let pricingSheet = PricingSyncSheetController(app: isolated)

            // Package A: Modal sheet lifecycle, healed count, badge varieties, empty state and recheck
            let testParentWindow = makeHeadlessHostWindow(width: 800, height: 600)
            pricingSheet.show(in: testParentWindow, payload: [
                "synced": true,
                "count": 3,
                "healedCount": 12,
                "version": "2026-11-13",
                "status": ["lastCheckAt": 1794539810722.0, "modelCount": 3],
                "prices": [
                    "gemini-custom": [
                        "input": 0.5, "output": 2.5, "cached": 0.05,
                        "provenance": ["platform": "Custom", "checkedAt": "2026-11-13"]
                    ],
                    "gemini-expired": [
                        "input": 1.0, "output": 5.0, "cached": 0.1,
                        "provenance": ["platform": "Google Cloud", "checkedAt": "2026-01-01"]
                    ],
                    "gemini-legacy": [
                        "input": 0.8, "output": 4.0, "cached": 0.08
                    ]
                ],
                "pricingStatus": ["gemini-custom": "user", "gemini-expired": "expired", "gemini-legacy": "historical"]
            ])
            check(pricingSheet.sheet.sheetParent === testParentWindow, "PricingSyncSheetController must attach to parent window")
            check(pricingSheet.renderedSummaryLines.contains { $0.contains("gemini-custom [自定义]") }, "Must render user pricing status as 自定义")
            check(pricingSheet.renderedSummaryLines.contains { $0.contains("gemini-expired [已过期]") }, "Must render expired pricing status as 已过期")
            check(pricingSheet.renderedSummaryLines.contains { $0.contains("gemini-legacy [参考估算]") }, "Must render default pricing status as 参考估算")
            check(pricingSheet.subtitleLabel.stringValue.contains("已自动补齐 12 条历史未计价记录"), "Must display auto-healed count in subtitle")
            check(allTextValues(pricingSheet.sheet.contentView!).contains("价格基准已同步并补齐历史记录"), "Must display healed title")
            pricingSheet.closeSheet()
            waitForSheetDetach(on: testParentWindow, description: "PricingSyncSheetController to detach")
            check(testParentWindow.attachedSheet == nil, "PricingSyncSheetController must cleanly detach on close")

            // Empty prices dictionary
            pricingSheet.apply(payload: ["synced": true, "prices": [:]])
            check(allTextValues(pricingSheet.sheet.contentView!).contains("暂无可用的模型价格基准记录"), "Empty prices must render empty label")

            // Recheck button
            check(pricingSheet.recheckBtn.title == "重新检查" && pricingSheet.recheckBtn.frame.width >= 88, "Recheck button must be titled 重新检查 with width >= 88")
            pricingSheet.recheck()
            pump()

            // Triggering pricingSheet from PreferencesController
            let testPrefs = PreferencesController(app: isolated)
            isolated.window = testParentWindow
            let prevReply = isolated.bridge.fixtureReply
            isolated.bridge.fixtureReply = { payload in
                if payload["command"] as? String == "pricing_sync_check" {
                    return ["ok": true, "synced": true, "prices": ["model-a": ["input": 1.0, "output": 2.0, "cached": 0.1]]]
                }
                return prevReply?(payload) ?? ["ok": true]
            }
            testPrefs.checkPricingSync()
            pump()
            check(testPrefs.pricingSheet != nil && testPrefs.pricingSheet?.sheet.sheetParent === testParentWindow, "checkPricingSync must show pricingSheet attached to window")
            testPrefs.pricingSheet?.closeSheet()
            waitForSheetDetach(on: testParentWindow, description: "Preferences pricingSheet to detach")
            isolated.bridge.fixtureReply = prevReply

            pricingSheet.apply(payload: [
                "synced": true,
                "count": 2,
                "version": "2026-11-13",
                "status": ["lastCheckAt": 1794539810722.0, "modelCount": 2],
                "prices": [
                    "gemini-3.8-flash": [
                        "input": 0.75, "output": 3.75, "cached": 0.075,
                        "provenance": ["platform": "Google Cloud 标准 Global API", "checkedAt": "2026-11-12", "validUntil": "2026-12-31T23:59:59Z", "sourceUrl": "https://cloud.google.com/vertex-ai/generative-ai/pricing"]
                    ],
                    "gemini-4-hydrogen": [
                        "input": 1.5, "output": 7.5, "cached": 0.075, "cacheWrite": 0,
                        "contextTiers": [
                            ["thresholdTokens": 200000, "input": 3.0, "output": 15.0, "cached": 0.15, "cacheWrite": 0]
                        ],
                        "provenance": ["platform": "Google Cloud 标准 Global API", "checkedAt": "2026-11-13", "sourceUrl": "https://cloud.google.com/model-garden/pricing?hl=en"]
                    ]
                ],
                "pricingStatus": ["gemini-3.8-flash": "confirmed", "gemini-4-hydrogen": "confirmed"],
            ])
            check(pricingSheet.sheet.contentView != nil, "PricingSyncSheetController must populate native sheet view")
            check(hasNonEmptyTooltip(pricingSheet.sheet.contentView!) == nil, "PricingSyncSheetController must have zero hover tooltips even with sourceUrl")
            func allPricingButtons(_ v: NSView) -> [NSButton] { (v as? NSButton).map { [$0] } ?? v.subviews.flatMap { allPricingButtons($0) } }
            check(!allPricingButtons(pricingSheet.sheet.contentView!).contains { $0.title == "复制价格表" }, "PricingSyncSheetController must remove 复制价格表 button")
            check(pricingSheet.closeBtn.title == "完成", "PricingSyncSheetController exit button must be titled 完成")
            check(pricingSheet.subtitleLabel.isHidden && pricingSheet.subtitleLabel.stringValue.isEmpty, "PricingSyncSheetController must hide header subtitle on normal synced state")
            check(pricingSheet.summaryPill.title.hasPrefix("已同步 ") && pricingSheet.summaryPill.title.hasSuffix("· 2 款"), "PricingSyncSheetController pill must display latest sync time and active count: \(pricingSheet.summaryPill.title)")
            check(!pricingSheet.historicalNoteLabel.isHidden && pricingSheet.historicalNoteLabel.stringValue.contains("已下架模型"), "PricingSyncSheetController must explain historical pricing retention")
            check(pricingSheet.renderedSummaryLines.contains { $0.contains("官方定价 2026-11-12 · 优惠至 2026-12-31") } && !pricingSheet.renderedSummaryLines.contains { $0.contains("核对 2026") }, "PricingSyncSheetController must use Plan 1 date wording")
            check(pricingSheet.renderedSummaryLines.contains { $0.contains("缓存写 限免") && $0.contains(">200K 阶梯") }, "PricingSyncSheetController must display zero-rate cacheWrite free label and contextTiers: \(pricingSheet.renderedSummaryLines)")
            try capture(pricingSheet.sheet.contentView!, output.appendingPathComponent("light-pricing-sheet.png"))
            pricingSheet.apply(payload: [
                "synced": false,
                "error": "offline",
                "status": ["lastCheckAt": 1794539910722.0, "modelCount": 1],
                "prices": [
                    "gemini-4-hydrogen": ["input": 1.5, "output": 7.5, "cached": 0.075]
                ],
                "pricingStatus": ["gemini-4-hydrogen": "confirmed"],
            ])
            check(!pricingSheet.subtitleLabel.isHidden && pricingSheet.subtitleLabel.stringValue == "检查提示：offline", "PricingSyncSheetController must show concise failure reason without unit suffix")
            check(pricingSheet.summaryPill.title.hasSuffix("· 1 款"), "PricingSyncSheetController pill must display failed check time and active count: \(pricingSheet.summaryPill.title)")

            // Real-time active / tier-aware / unpriced live / collapsible retired section assertions (zh-Hans)
            let tierPricingPayload: [String: Any] = [
                "synced": true,
                "version": "2026-11-16",
                "status": ["lastCheckAt": 1794539910722.0, "modelCount": 6],
                "unpricedLiveModels": [
                    ["key": "gemini-4.5-live", "displayName": "Gemini 4.5 Live", "disabled": false],
                    ["key": "gemini-4.5-locked", "displayName": "Gemini 4.5 Locked", "disabled": true]
                ],
                "prices": [
                    "gemini-4-other": ["input": 1.2, "output": 6.0, "cached": 0.12],
                    "gemini-4-carbon": ["input": 2.0, "output": 10.0, "cached": 0.2],
                    "gemini-4-argon": ["input": 1.5, "output": 7.5, "cached": 0.15],
                    "gemini-3.8-flash": ["input": 0.75, "output": 3.75, "cached": 0.075]
                ],
                "retiredPrices": [
                    "gemini-2.5-pro": ["input": 1.25, "output": 10.0, "cached": 0.31],
                    "claude-3.5-sonnet": ["input": 3.0, "output": 15.0, "cached": 0.3]
                ],
                "pricingStatus": [
                    "gemini-3.8-flash": "confirmed",
                    "gemini-4-argon": "confirmed",
                    "gemini-4-carbon": "confirmed",
                    "gemini-4-other": "confirmed",
                    "gemini-2.5-pro": "historical",
                    "claude-3.5-sonnet": "confirmed"
                ],
                "modelCatalogState": [
                    "gemini-4.5-live": ["availability": "unpriced_live", "displayName": "Gemini 4.5 Live"],
                    "gemini-4.5-locked": ["availability": "unpriced_live", "displayName": "Gemini 4.5 Locked"],
                    "gemini-3.8-flash": ["availability": "available", "displayName": "Gemini 3.8 Flash", "activeTier": "PRO"],
                    "gemini-4-argon": ["availability": "tier_locked", "displayName": "Gemini 4 Argon", "activeTier": "FREE"],
                    "gemini-4-carbon": ["availability": "other_tier_only", "displayName": "Gemini 4 Carbon", "availableInTiers": ["ULTRA"], "activeTier": "PRO"],
                    "gemini-4-other": ["availability": "other_tier_only", "displayName": "Gemini 4 Other", "availableInTiers": []],
                    "gemini-2.5-pro": ["availability": "retired", "displayName": "Gemini 2.5 Pro"],
                    "claude-3.5-sonnet": ["availability": "retired", "displayName": "Claude 3.5 Sonnet"]
                ]
            ]
            pricingSheet.retiredExpanded = true
            pricingSheet.show(in: testParentWindow, payload: tierPricingPayload)
            pump()
            check(pricingSheet.retiredExpanded == false, "PricingSyncSheetController.show must reset retiredExpanded to false")
            check(pricingSheet.summaryPill.title.hasSuffix("· 6 款"), "summaryPill must count only active + unpriced live (6), excluding retired: \(pricingSheet.summaryPill.title)")
            check(pricingSheet.renderedSummaryLines.count == 6, "renderedSummaryLines must contain 6 active/unpriced entries (got \(pricingSheet.renderedSummaryLines.count))")
            check(pricingSheet.renderedSummaryLines[0].contains("gemini-4.5-live [新上线 · 待定价]"), "First card must be unpriced live model: \(pricingSheet.renderedSummaryLines)")
            check(pricingSheet.renderedSummaryLines[1].contains("gemini-4.5-locked [新上线 · 暂未解锁]"), "Disabled unpriced live model must fold into single combined badge: \(pricingSheet.renderedSummaryLines)")
            check(pricingSheet.renderedSummaryLines[2].hasPrefix("gemini-3.8-flash [已核对]"), "Available rank must precede tier_locked: \(pricingSheet.renderedSummaryLines)")
            check(pricingSheet.renderedSummaryLines[3].hasPrefix("gemini-4-argon [已核对]") && pricingSheet.renderedSummaryLines[3].contains("[暂未解锁]"), "tier_locked rank must follow available")
            check(pricingSheet.renderedSummaryLines[4].hasPrefix("gemini-4-carbon [已核对]") && pricingSheet.renderedSummaryLines[4].contains("[限 ULTRA]"), "other_tier_only must sort Gemini-first by family/series and include named tiers")
            check(pricingSheet.renderedSummaryLines[5].hasPrefix("gemini-4-other [已核对]") && pricingSheet.renderedSummaryLines[5].contains("[其他套餐]"), "other_tier_only with empty availableInTiers must use generic badge")
            check(!pricingSheet.renderedSummaryLines.contains { $0.contains("gemini-2.5-pro") || $0.contains("claude-3.5-sonnet") }, "retiredPrices must be absent from renderedSummaryLines")
            check(pricingSheet.retiredToggleBtn?.isBordered == false && pricingSheet.retiredToggleBtn?.title == "▸ 已下架模型（2 款 · 仅用于历史账单核算）", "Collapsed retiredToggleBtn must show collapsed count title: \(pricingSheet.retiredToggleBtn?.title ?? "nil")")
            check(pricingSheet.retiredListStack?.isHidden == true, "retiredListStack must be hidden by default")
            check(pricingSheet.renderedRetiredSummaryLines.count == 2 && pricingSheet.renderedRetiredSummaryLines[0].contains("gemini-2.5-pro [参考估算]") && pricingSheet.renderedRetiredSummaryLines[1].contains("claude-3.5-sonnet [已核对]"), "renderedRetiredSummaryLines must sort Gemini before third-party models: \(pricingSheet.renderedRetiredSummaryLines)")
            let visibleSheetTexts = allTextValues(pricingSheet.sheet.contentView!)
            check(pricingSheet.subtitleLabel.isHidden && pricingSheet.subtitleLabel.stringValue.isEmpty, "Sheet header subtitle must stay hidden when unpriced banner already explains it: \(pricingSheet.subtitleLabel.stringValue)")
            check(visibleSheetTexts.contains("Gemini 4 Argon") && visibleSheetTexts.contains("Gemini 4.5 Live") && visibleSheetTexts.contains { $0.contains("检测到 2 组新上线模型暂未公布公开单价") }, "Sheet must render displayName and unified unpriced summary banner")
            func findPricingScrollView(_ v: NSView) -> NSScrollView? {
                if let sv = v as? NSScrollView { return sv }
                for sub in v.subviews { if let found = findPricingScrollView(sub) { return found } }
                return nil
            }
            var preExpandScrollY: CGFloat?
            if let sv = findPricingScrollView(pricingSheet.sheet.contentView!) {
                let docH = sv.documentView?.bounds.height ?? 0
                let clipH = sv.contentView.bounds.height
                let targetY = min(30.0, max(0.0, docH - clipH))
                sv.contentView.scroll(to: NSPoint(x: 0, y: targetY))
                sv.reflectScrolledClipView(sv.contentView)
                preExpandScrollY = sv.contentView.bounds.origin.y
            }
            pricingSheet.retiredToggleBtn?.performClick(nil); pump()
            check(pricingSheet.retiredExpanded == true && pricingSheet.retiredListStack?.isHidden == false, "Clicking retiredToggleBtn must expand retiredListStack")
            check(pricingSheet.retiredToggleBtn?.title == "▾ 已下架模型（2 款 · 仅用于历史账单核算）", "Expanded retiredToggleBtn must show expanded count title: \(pricingSheet.retiredToggleBtn?.title ?? "nil")")
            if let beforeY = preExpandScrollY, let sv = findPricingScrollView(pricingSheet.sheet.contentView!) {
                let afterY = sv.contentView.bounds.origin.y
                check(abs(afterY - beforeY) <= 1.0, "Expanding retired section must not jump scroll to bottom (before=\(beforeY), after=\(afterY))")
            }
            pricingSheet.retiredToggleBtn?.performClick(nil); pump()
            check(pricingSheet.retiredExpanded == false && pricingSheet.retiredListStack?.isHidden == true, "Clicking retiredToggleBtn again must collapse retiredListStack")
            pricingSheet.closeSheet(); waitForSheetDetach(on: testParentWindow, description: "Tiered PricingSyncSheetController to detach")

            // Retired-only payload must show toggle button without empty-state message
            pricingSheet.apply(payload: [
                "synced": true,
                "prices": [:],
                "retiredPrices": ["gemini-2.5-pro": ["input": 1.25, "output": 10.0, "cached": 0.31]],
                "pricingStatus": ["gemini-2.5-pro": "historical"],
                "modelCatalogState": ["gemini-2.5-pro": ["availability": "retired", "displayName": "Gemini 2.5 Pro"]],
                "status": ["modelCount": 0]
            ])
            check(pricingSheet.retiredToggleBtn != nil && !allTextValues(pricingSheet.sheet.contentView!).contains("暂无可用的模型价格基准记录"), "Retired-only payload must not show empty-state label")
            var checks = 0
            let manager = isolated.updateManager
            manager.checkTransport = { request, completion in
                // 仅统计 REST API 请求：网页优先通道会先发一次 HEAD。
                if request.url == AppUpdateManager.latestReleaseEndpoint { checks += 1 }
                DispatchQueue.global().async {
                    let response = HTTPURLResponse(url: request.url!, statusCode: 403, httpVersion: nil, headerFields: nil)
                    completion(nil, response, nil)
                }
            }
            manager.checkForUpdates(silent: true)
            manager.checkForUpdates(silent: false)
            waitUntil(step: 0.01, description: "first background 403 update check to finish") {
                if case .checking = manager.state { return false }
                return true
            }
            pump()
            check(checks == 1, "Overlapping update checks must share the main-thread busy gate")
            manager.checkForUpdates(silent: false)
            waitUntil(step: 0.01, description: "retry background 403 update check to finish") {
                if case .checking = manager.state { return false }
                return checks == 2
            }
            pump()
            check(checks == 2, "A background 403 must reset busy state so retry can run")
            for (input, expected) in [(999, "999"), (1000, "1K"), (999499, "999K"), (999500, "1M"), (999999, "1M"), (1_000_000, "1M"), (999_500_000, "1B")] {
                check(InterfaceText.formatCompactTokens(input) == expected, "Compact number boundary must match HUD: \(input)")
            }
            check(ModelIcons.brands(for: "Helium Preview") == ["gemini"] && ModelIcons.brands(for: "o4-mini") == ["openai"], "ModelIcons delegates Helium and OpenAI o1-o9 brand inference to QuotaPresentation")
            let appPaths = ["/Applications/Antigravity.app"]
            check(
                Assistant.hasRunningAntigravityProcess(
                    psOutput: "/Applications/Antigravity.app/Contents/MacOS/Electron\n",
                    appPaths: appPaths
                ) == true,
                "Executable inside Antigravity.app/Contents must count as running"
            )
            check(
                Assistant.hasRunningAntigravityProcess(
                    psOutput: "/bin/zsh -c ls /Applications/Antigravity.app/Contents/Resources\n",
                    appPaths: appPaths
                ) == false,
                "Unrelated process mentioning app path in arguments must not block switching"
            )
            check(
                Assistant.hasRunningAntigravityProcess(
                    psOutput: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --subclient_type hub\n",
                    appPaths: appPaths,
                    includeLanguageServer: true
                ) == true,
                "Standalone language_server must still block full quit when includeLanguageServer=true"
            )
            check(
                Assistant.hasRunningAntigravityProcess(
                    psOutput: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --subclient_type hub\n",
                    appPaths: appPaths,
                    includeLanguageServer: false
                ) == false,
                "Safe debug relaunch must ignore external/detached language_server when includeLanguageServer=false"
            )
            check(
                Assistant.hasRunningAntigravityProcess(
                    psOutput: "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --type=gpu-process\n",
                    appPaths: appPaths,
                    includeLanguageServer: false
                ) == true,
                "Safe debug relaunch must still drain Electron helper processes when includeLanguageServer=false"
            )
            let psTreeWithSidecarOnly = """
            64189 63870 /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --enable_sidecars
            69480 64189 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --import=file:///Users/test/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs
            69485 69480 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --custom-worker
            69490 63870 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/chrome_crashpad_handler --monitor-self
            """
            check(
                Assistant.hasRunningAntigravityProcess(
                    psPidPpidArgsOutput: psTreeWithSidecarOnly,
                    appPaths: appPaths,
                    includeLanguageServer: false
                ) == false,
                "Safe debug relaunch must ignore language_server, its sidecar_sdk Antigravity Helper descendants, and chrome_crashpad_handler"
            )
            check(
                Assistant.hasRunningAntigravityProcess(
                    psPidPpidArgsOutput: psTreeWithSidecarOnly,
                    appPaths: appPaths,
                    includeLanguageServer: true
                ) == true,
                "Full quit check with includeLanguageServer=true must still detect language_server and its tree"
            )
            let psTreeWithLiveRenderer = psTreeWithSidecarOnly + "\n63900 63870 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (Renderer).app/Contents/MacOS/Antigravity Helper (Renderer) --type=renderer\n"
            check(
                Assistant.hasRunningAntigravityProcess(
                    psPidPpidArgsOutput: psTreeWithLiveRenderer,
                    appPaths: appPaths,
                    includeLanguageServer: false
                ) == true,
                "Safe debug relaunch must still wait for Chromium renderer/gpu/utility processes"
            )
            check(
                Assistant.describeBlockingAntigravityProcesses(
                    psPidPpidArgsOutput: psTreeWithLiveRenderer,
                    appPaths: appPaths,
                    includeLanguageServer: false
                ) == ["renderer"],
                "Blocking process diagnostics must report sanitized roles excluding language_server tree"
            )
            let psTreeWithOrphanSidecar = """
            84608 1 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --import=file:///Users/test/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs
            64200 1 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/chrome_crashpad_handler --monitor-self
            90002 1 /bin/zsh -c ls /Applications/Antigravity.app/Contents/Resources/bin/language_server
            """
            let orphanInspection = Assistant.inspectAntigravityProcesses(
                psPidPpidArgsOutput: psTreeWithOrphanSidecar,
                appPaths: appPaths
            )
            check(
                !orphanInspection.hasUiProcesses
                    && orphanInspection.detachedDaemonKinds == ["sidecar"]
                    && orphanInspection.detachedDaemons.map(\.pid) == [84608],
                "Orphan sidecar_sdk helper with PPID=1 must be classified as detached daemon rather than blocking UI"
            )
            let currentUid = Int32(getuid())
            check(
                Assistant.isEligibleDetachedDaemonForTermination(
                    uid: currentUid,
                    currentUid: currentUid,
                    pid: 84608,
                    args: "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --import=file:///Users/test/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs",
                    appPaths: appPaths
                ) == true
                    && Assistant.isEligibleDetachedDaemonForTermination(
                        uid: currentUid + 1,
                        currentUid: currentUid,
                        pid: 84608,
                        args: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone",
                        appPaths: appPaths
                    ) == false
                    && Assistant.isEligibleDetachedDaemonForTermination(
                        uid: currentUid,
                        currentUid: currentUid,
                        pid: 1,
                        args: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone",
                        appPaths: appPaths
                    ) == false
                    && Assistant.isEligibleDetachedDaemonForTermination(
                        uid: currentUid,
                        currentUid: currentUid,
                        pid: 84609,
                        args: "/Applications/Antigravity - Insiders.app/Contents/Resources/bin/language_server --standalone",
                        appPaths: appPaths
                    ) == false
                    && Assistant.isEligibleDetachedDaemonForTermination(
                        uid: currentUid,
                        currentUid: currentUid,
                        pid: 84610,
                        args: "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
                        appPaths: appPaths
                    ) == false
                    && Assistant.isEligibleDetachedDaemonForTermination(
                        uid: currentUid,
                        currentUid: currentUid,
                        pid: 90002,
                        args: "/bin/zsh -c ls /Applications/Antigravity.app/Contents/Resources/bin/language_server",
                        appPaths: appPaths
                    ) == false,
                "Detached daemon termination guard must enforce current UID, PID > 1, non-Insiders, and non-UI allowlist"
            )
            check(
                Assistant.parseDevToolsActivePort("55777\n/devtools/browser/mock-id\n") == 55777 &&
                Assistant.parseDevToolsActivePort("0\n/devtools/browser/mock-id\n") == nil &&
                Assistant.parseDevToolsActivePort("not-a-port\n") == nil,
                "parseDevToolsActivePort must accept valid TCP ports and reject invalid values"
            )
            check(
                Assistant.hasDebugPortArgument(
                    inPsOutput: "/Applications/Antigravity.app/Contents/MacOS/Antigravity --remote-debugging-port=0\n",
                    appPaths: appPaths
                ) == true &&
                Assistant.hasDebugPortArgument(
                    inPsOutput: "/Applications/Antigravity.app/Contents/MacOS/Antigravity\n",
                    appPaths: appPaths
                ) == false &&
                Assistant.hasDebugPortArgument(
                    inPsOutput: "/Applications/Other.app/Contents/MacOS/Other --remote-debugging-port=0\n",
                    appPaths: appPaths
                ) == false,
                "hasDebugPortArgument must strictly match Antigravity main executable with --remote-debugging-port"
            )
            isolated.suppressLifecycleAutoQuit(seconds: 60.0)
            let longDeadline = isolated.suppressLifecycleAutoQuitUntil
            isolated.suppressLifecycleAutoQuit(seconds: 5.0)
            check(
                isolated.suppressLifecycleAutoQuitUntil >= longDeadline,
                "Shorter lifecycle auto-quit suppression must not shorten an existing longer deadline"
            )
            // Reparenting race regression: once tracked daemon child (Antigravity Helper --worker) is reparented to PPID=1 after parent exits, poll step must keep treating it as stillExiting instead of .uiStillRunning
            var trackedDaemons: [Int32: DetachedDaemonKind] = [:]
            let stepBeforeParentExit = Assistant.inspectAntigravityProcessesDetailed(
                psPidPpidArgsOutput: psTreeWithSidecarOnly,
                appPaths: appPaths
            )
            let evalInitial = Assistant.evaluateDetachedPollStep(
                registeredRunning: false,
                detailed: stepBeforeParentExit,
                trackedKindsByPid: &trackedDaemons,
                appPaths: appPaths
            )
            if case .stillExiting(let initialRemaining) = evalInitial {
                check(initialRemaining.count == 3, "Initial detached snapshot must track all 3 detached processes")
            } else {
                check(false, "Initial detached tree must evaluate to stillExiting")
            }
            let psTreeReparentedChild = "69485 1 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --custom-worker\n"
            let stepReparented = Assistant.inspectAntigravityProcessesDetailed(
                psPidPpidArgsOutput: psTreeReparentedChild,
                appPaths: appPaths
            )
            let evalReparented = Assistant.evaluateDetachedPollStep(
                registeredRunning: false,
                detailed: stepReparented,
                trackedKindsByPid: &trackedDaemons,
                appPaths: appPaths
            )
            if case .stillExiting(let remaining) = evalReparented {
                check(remaining.map(\.pid) == [69485] && remaining.first?.kind == .sidecar, "Reparented detached daemon child must stay classified as stillExiting sidecar")
            } else {
                check(false, "Reparented detached daemon child must never trigger uiStillRunning")
            }

            // Package E: MenuPanelController accounts list & cache invalidation
            let menuCheck = MenuPanelController(app: isolated)
            let menuCheckWin = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            menuCheckWin.contentView = menuCheck.view
            isolated.cachedAccounts = []
            menuCheck.selectTab(2, persist: false)
            menuCheck.syncAccountsTab()
            check(menuCheck.accountsCardsStack.arrangedSubviews.count >= 1, "Empty MenuPanel accounts tab must render empty state view")
            isolated.cachedAccounts = accounts
            isolated.activeAccountId = "a"
            menuCheck.syncAccountsTab()
            let menuAccountTexts = allTextValues(menuCheck.accountsCardsStack)
            check(menuAccountTexts.contains { $0.contains("Alex") } && menuAccountTexts.contains { $0.contains("PRO") }, "MenuPanel accounts tab must show account name and tier (got \(menuAccountTexts))")
            menuCheckWin.orderOut(nil)

            isolated.cachedUsageReportsByPeriod["today"] = ["summary": totals]
            check(!isolated.cachedUsageReportsByPeriod.isEmpty, "Usage report cache must be populated")
            isolated.invalidateUsageReportCache()
            check(isolated.cachedUsageReportsByPeriod.isEmpty, "invalidateUsageReportCache must clear cachedUsageReportsByPeriod")
            testParentWindow.orderOut(nil)
        }

        // Exercise the real countdown view, rather than a JS reimplementation of its old colors.
        let countdown = QuotaBarView(percentage: 80, resetText: "6天12小时后重置")
        check(countdown.resetLabel.textColor == Design.secondary, "Normal countdown stays neutral")
        countdown.update(percentage: 5, resetText: "3小时后重置")
        check(countdown.resetLabel.textColor == Design.secondary, "Low percentage does not turn a normal reset time into an urgent notice")
        countdown.update(percentage: 50, resetText: "即将重置")
        check(countdown.resetLabel.textColor != Design.secondary, "Imminent reset uses warning color")
        countdown.update(percentage: 50, resetText: "重置时间已过")
        check(countdown.resetLabel.textColor != Design.secondary, "Expired reset uses warning color")

        // Production account quota updates reuse card views, including unchanged snapshots.
        do {
            if assistant.accountsPage == nil { assistant.selectPage(1); pump() }
            let page = assistant.accountsPage!
            let windows = ["gemini":["fiveHour":bucket(80),"weekly":bucket(90)],"claude":["fiveHour":bucket(100),"weekly":bucket(70)]]
            let base: [String: Any] = ["id":"gate-account", "email":"gate@example.invalid", "revision":"gate-revision", "familyWindows":windows]
            page.fetch(["accounts":[base], "activeId":"gate-account"])
            let cards = page.cardsStack.arrangedSubviews
            page.fetch(["accounts":[base], "activeId":"gate-account"])
            check(zip(cards,page.cardsStack.arrangedSubviews).allSatisfy { $0 === $1 }, "Identical snapshots retain card views")
            func quotaViews(_ view: NSView) -> [QuotaBarView] { (view as? QuotaBarView).map{[$0]} ?? view.subviews.flatMap{quotaViews($0)} }
            for (family, key, percent, title) in [("gemini","fiveHour",40.0,"Gemini · 5 小时"),("gemini","weekly",85.0,"Gemini · 每周"),("claude","fiveHour",50.0,"Claude/GPT · 5 小时")] {
                var changed = base
                var nextWindows = windows; nextWindows[family]?[key] = bucket(percent)
                changed["familyWindows"] = nextWindows
                page.fetch(["accounts":[changed], "activeId":"gate-account"])
                check(quotaViews(page.view).contains { $0.titleLabel.stringValue == title && $0.percentageKnown && $0.percentage == Int(percent) }, "Production card refresh observes \(family)/\(key)")
                check(page.cardsStack.arrangedSubviews.count == cards.count && zip(cards,page.cardsStack.arrangedSubviews).allSatisfy { $0 === $1 }, "Account quota changes reuse existing card views")
                let cardTexts = allTextValues(page.cardsStack)
                check(!cardTexts.contains("当前账号") && !cardTexts.contains("已选记录"), "Accounts page active card must not display redundant 当前账号 or 已选记录 pill")
            }
        }

        // Production dashboard identity handling includes mismatch, missing identity and offline states.
        do {
            if assistant.dashboardPage == nil { assistant.selectPage(0); pump() }
            let page = assistant.dashboardPage!
            for (verified, liveEmail, expectedStatus) in [(true,"other@example.invalid","账号不一致"),(true,"gate@example.invalid",""),(true,"",""),(false,"","")] {
                page.renderSummary(["accounts":["activeEmail":"gate@example.invalid", "isLiveVerified":verified, "liveAccountEmail":liveEmail]], isStaleFallback:false)
                check(page.accountStatusLabel.stringValue == expectedStatus, "Production dashboard identity status for \(liveEmail)")
                check(page.activeEmailLabel.stringValue == "gate@example.invalid", "Identity warning preserves saved email")
                check(page.contextPill.isHidden && page.contextMetaLabel.isHidden && page.heroRemoteHostBadge.isHidden, "Dashboard must hide contextPill, contextMetaLabel, and heroRemoteHostBadge when no SSH hosts are active")
                let dashTexts = allTextValues(page.view)
                check(!dashTexts.contains("当前账号") && !dashTexts.contains("已选记录"), "Dashboard must never render 当前账号 or 已选记录 pill")
            }
        }

        // Phase A 1.1.1 regressions: P0-04/P0-06/P0-07, P1-01/P1-09/P1-21/P1-24/P1-25/P1-27/P1-28/P1-29
        do {
            let p1Host = Assistant(state: state.appendingPathComponent("p1-regressions"))
            p1Host.configuration = try ConfigurationStore(state: p1Host.state)
            p1Host.bridge = BackendBridge(resources: state, state: p1Host.state)
            p1Host.reachable = true
            var usageEventsFetches = 0
            p1Host.bridge.fixtureReply = { request in
                let cmd = request["command"] as? String ?? ""
                if cmd == "usage_events" {
                    usageEventsFetches += 1
                    let offset = request["offset"] as? Int ?? 0
                    return [
                        "ok": true, "snapshotId": "log-snap", "generated_at": 1700000000,
                        "scope": "2 DBs", "total": 450,
                        "rows": [["model": "gemini-test", "timestamp_seconds": 1700000000, "input_tokens": 100 + offset, "output_tokens": 50, "cached_tokens": 25, "cache_write_tokens": 25]]
                    ]
                }
                if cmd == "maintenance_scan" {
                    return [
                        "ok": true, "token": "scan-tok-1", "running": false,
                        "retentionDays": request["retentionDays"] as? Int ?? 7,
                        "scannedAt": 1700000000, "totalBytes": 4096, "totalFiles": 4,
                        "entries": [
                            ["name": "Cache", "bytes": 2048, "fileCount": 2, "clearable": true, "category": "safe"],
                            ["name": "GPUCache", "bytes": 1024, "fileCount": 1, "clearable": true, "category": "safe"],
                            ["name": "Code Cache", "bytes": 1024, "fileCount": 1, "clearable": true, "category": "safe"]
                        ],
                        "snapshots": [
                            ["id": "snap-1", "timestamp": 1700000000, "totalBytes": 1024, "restorable": true, "items": ["Cache"]],
                            ["id": "snap-2", "timestamp": 1699990000, "totalBytes": 1024, "restorable": true, "items": ["GPUCache"]]
                        ]
                    ]
                }
                return [
                    "ok": true, "period": request["period"] as? String ?? "today",
                    "selectedAccountId": "all", "snapshotId": "p109-snap",
                    "summary": [
                        "availability": "complete",
                        "totalTokens": 300,
                        "promptTokens": 50,
                        "cachedTokens": 50,
                        "cacheWriteTokens": 100,
                        "requestCount": 3,
                        "estimatedUsd": 0.15,
                        "databasesScanned": 2,
                        "databasesDiscovered": 2
                    ],
                    "byModel": [["model": "claude-sonnet-4.5", "totalTokens": 300, "inputTokens": 50, "outputTokens": 100, "requestCount": 3, "priced": false]],
                    "dailyTrends": [],
                    "todayHourly": [["hour": "2026-11-15 10:00", "totalTokens": 300, "requestCount": 3]]
                ]
            }

            // P0-04 + P1-09: usage page cacheWriteTokens denominator + structured pricing_warning_codes
            let uPage = UsagePage(app: p1Host)
            uPage.fetch(force: true); pump()
            check(uPage.cacheRateMetric.stringValue == "25.0%", "P1-09: UsagePage cacheHitRate denominator must include cacheWriteTokens (expected 25.0%, got \(uPage.cacheRateMetric.stringValue))")
            uPage.updateReadStatus([
                "databasesScanned": 2, "databasesDiscovered": 2,
                "pricing_warning_codes": ["legacy_json_migrated", "legacy_ledger_migrated", "historical_receipts_locked"],
                "pricing_warnings": ["Custom localized migration", "Another internal migration", "Locked receipts notice"]
            ])
            check(uPage.footerBox.isHidden, "P0-04: pricing_warning_codes must filter internal migration warnings regardless of text")
            uPage.updateReadStatus([
                "databasesScanned": 2, "databasesDiscovered": 2,
                "pricing_warnings": ["Legacy JSON archive", "Legacy ledger preserved", "Historical cost receipts"]
            ])
            check(uPage.footerBox.isHidden, "P0-04: English legacy warning prefixes must remain filtered")
            uPage.updateReadStatus([
                "databasesScanned": 2, "databasesDiscovered": 2,
                "pricing_warning_codes": ["pricing_rate_anomaly"],
                "pricing_warnings": ["Pricing interval check needed"]
            ])
            check(!uPage.footerBox.isHidden && uPage.statusSummary.stringValue.contains("Pricing interval check needed"), "P0-04: Unknown warning codes must stay visible")
            check(InterfaceText.isInternalDualWindowError("Dual window unavailable") && InterfaceText.isInternalDualWindowError("双周期缺失") && !InterfaceText.isInternalDualWindowError("HTTP 500"), "P0-04: Dual window error helper must handle English and Chinese")

            // P1-09 + P1-28 + P0-07: MenuPanel cacheWriteTokens, unavailable clearing, cachedRecommendedAccountId + language reopen
            L10n.shared.setLanguage("zh-Hans", notify: false)
            p1Host.cachedUsageReportsByPeriod["today"] = [
                "snapshotId": "menu-p109",
                "summary": [
                    "availability": "complete",
                    "totalTokens": 300,
                    "promptTokens": 50,
                    "cachedTokens": 50,
                    "cacheWriteTokens": 100,
                    "requestCount": 3,
                    "estimatedUsd": 0.15,
                    "databasesScanned": 2,
                    "databasesDiscovered": 2
                ],
                "byModel": [["model": "gemini-test", "totalTokens": 300]],
                "todayHourly": [["hour": "2026-11-15 10:00", "totalTokens": 300, "requestCount": 3]]
            ]
            p1Host.cachedAccounts = [
                ["id": "a", "email": "a@example.invalid", "name": "Alpha", "subscription_tier": "PRO"],
                ["id": "b", "email": "b@example.invalid", "name": "Beta", "subscription_tier": "PRO"]
            ]
            p1Host.activeAccountId = "a"
            p1Host.cachedRecommendedAccountId = "b"
            let mPanel = p1Host.ensureMenuPanelController()
            mPanel.selectTab(0, persist: false); mPanel.panelWillOpen(); pump()
            check(mPanel.cacheTile.valueLabel.stringValue == "25.0%", "P1-09: MenuPanel cacheTile must include cacheWriteTokens in denominator")
            check(!mPanel.trendChart.buckets.isEmpty && !mPanel.modelsListStack.arrangedSubviews.isEmpty, "MenuPanel chart and models must populate on complete data")

            p1Host.cachedUsageReportsByPeriod["today"] = ["summary": ["availability": "unavailable"]]
            mPanel.panelWillOpen(); pump()
            check(mPanel.trendChart.buckets.isEmpty && mPanel.modelsListStack.arrangedSubviews.isEmpty && mPanel.modelsHeaderCountLabel.stringValue.isEmpty && mPanel.toggleModelsButton.isHidden, "P1-28: Unavailable state must clear old MenuPanel trend chart and model rows")

            mPanel.selectTab(2, persist: false); mPanel.panelWillOpen(); pump()
            check(allTextValues(mPanel.accountsCardsStack).contains("推荐备用"), "P0-07: MenuPanel must read cachedRecommendedAccountId even before AccountsPage opens")
            p1Host.setGlobalLanguage("en"); pump()
            check(p1Host.menuPanelController == nil && p1Host.menuPanel?.contentView == nil && p1Host.menuPanel?.contentViewController == nil, "P0-07: Closed panel controller and contentView must clear on language switch")
            let panelCtrlForTest = p1Host.ensureMenuPanelController()
            let floatingPanel = p1Host.ensureMenuPanel(hosting: panelCtrlForTest)
            check(floatingPanel.styleMask.contains(.nonactivatingPanel) && floatingPanel.canBecomeKey && !floatingPanel.canBecomeMain && !floatingPanel.hidesOnDeactivate && floatingPanel.worksWhenModal, "MenuFloatingPanel must use non-activating keyable panel with worksWhenModal so background/Stage Manager clicks open reliably without pulling main window")
            check(floatingPanel.contentViewController == nil && floatingPanel.contentView === panelCtrlForTest.view, "MenuFloatingPanel must attach controller.view directly without contentViewController to prevent preferredContentSize layout conflicts")
            check(panelCtrlForTest.preferredContentSize == .zero, "MenuPanelController hosted in MenuFloatingPanel must clear preferredContentSize so AppKit does not install priority-501 height constraints")
            check(floatingPanel.collectionBehavior.contains(.canJoinAllSpaces) && floatingPanel.collectionBehavior.contains(.fullScreenAuxiliary) && floatingPanel.collectionBehavior.contains(.canJoinAllApplications) && floatingPanel.collectionBehavior.contains(.ignoresCycle), "MenuFloatingPanel must stay reachable across Spaces, full-screen apps, and Stage Manager")
            check(floatingPanel.level == .statusBar && floatingPanel.level.rawValue < NSWindow.Level.popUpMenu.rawValue, "MenuFloatingPanel must sit at .statusBar level (25) so screenshot tools can snap to it and NSMenu layers above it")
            let rootView = panelCtrlForTest.view as? MenuPanelRootView
            check(rootView != nil && rootView?.maskImage != nil && (rootView?.layer?.cornerRadius ?? -1) == 0 && (rootView?.layer?.borderWidth ?? -1) == 0 && rootView?.subviews.last is MenuPanelRimOverlayView, "MenuPanelRootView must use maskImage rounded clipping and top MenuPanelRimOverlayView without layer cornerRadius/border artifacts")
            floatingPanel.setFrame(NSRect(x: 400, y: 300, width: MenuPanelController.panelWidth, height: 420), display: false)
            let anchoredMaxY = floatingPanel.frame.maxY
            p1Host.resizeMenuPanel(to: NSSize(width: MenuPanelController.panelWidth, height: 500), animate: false)
            check(abs(floatingPanel.frame.maxY - anchoredMaxY) <= 1 && abs(floatingPanel.frame.height - 500) <= 1, "Resizing MenuFloatingPanel upward must keep top edge anchored below menu bar (beforeMaxY=\(anchoredMaxY), after=\(floatingPanel.frame))")
            p1Host.resizeMenuPanel(to: NSSize(width: MenuPanelController.panelWidth, height: 360), animate: false)
            check(abs(floatingPanel.frame.maxY - anchoredMaxY) <= 1 && abs(floatingPanel.frame.height - 360) <= 1, "Resizing MenuFloatingPanel downward must keep top edge anchored below menu bar (beforeMaxY=\(anchoredMaxY), after=\(floatingPanel.frame))")
            p1Host.menuPanelController = nil
            p1Host.menuPanel?.contentView = nil
            let reopenedPanel = p1Host.ensureMenuPanelController()
            reopenedPanel.selectTab(2, persist: false); reopenedPanel.panelWillOpen(); pump()
            check(allTextValues(reopenedPanel.accountsCardsStack).contains("Recommended") && !allTextValues(reopenedPanel.accountsCardsStack).contains("推荐备用"), "P0-07: Recreated MenuPanel must preserve recommendation badge in English")

            // P1-28: UsageLog jumpToPage single fetch on blurred Enter
            let sheetHostWin = makeHeadlessHostWindow(width: 820, height: 620)
            let logCtrl = UsageLogController(app: p1Host, period: "today")
            logCtrl.show(in: sheetHostWin) {}
            waitUntil(step: 0.01, description: "P1-28 UsageLog initial fetch completion") {
                usageEventsFetches == 1 && !logCtrl.loading && logCtrl.total == 450
            }
            check(usageEventsFetches == 1, "UsageLog initial show must trigger one fetch")
            logCtrl.sheet.makeFirstResponder(logCtrl.pageNumber)
            logCtrl.pageNumber.stringValue = "2"
            logCtrl.jumpToPage()
            waitUntil(step: 0.01, description: "P1-28 UsageLog jumpToPage fetch completion") {
                usageEventsFetches >= 2 && !logCtrl.loading
            }
            pump()
            check(usageEventsFetches == 2, "P1-28: UsageLog jumpToPage + focus loss must not double-fetch usage_events (got \(usageEventsFetches))")
            logCtrl.closeSheet(); waitForSheetDetach(on: sheetHostWin, description: "P1-28 UsageLogController to detach")

            // P1-28: Maintenance busy-state locks scanButton, clearButton, switches, retentionPopup & restoreLatestButton
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let cacheCtrl = CachePage(app: p1Host)
            cacheCtrl.fetch(force: true); pump()
            cacheCtrl.fetch(force: true)
            check(cacheCtrl.busy && !cacheCtrl.scanButton.isEnabled && !cacheCtrl.retentionPopup.isEnabled && !cacheCtrl.clearButton.isEnabled && !cacheCtrl.runtimeCacheSwitch.isEnabled && !cacheCtrl.historyLogsSwitch.isEnabled && !cacheCtrl.restoreLatestButton.isEnabled, "P1-28: Maintenance busy state must disable all interactive controls during scan")
            pump()
            check(!cacheCtrl.busy && cacheCtrl.scanButton.isEnabled && cacheCtrl.runtimeCacheSwitch.isEnabled && cacheCtrl.restoreLatestButton.isEnabled, "Maintenance scan completion must restore interactive controls")

            // Verify blocked sub-items (e.g. symlinked GPUCache) are silently skipped in 2-bucket projection & smart_clear dispatches scopes cleanly
            var smartClearedScopes: [String] = []
            let prevP1Reply = p1Host.bridge.fixtureReply
            p1Host.bridge.fixtureReply = { request in
                let cmd = request["command"] as? String ?? ""
                if cmd == "maintenance_scan" {
                    return [
                        "ok": true, "token": "scan-tok-partial-block", "running": false,
                        "retentionDays": 7, "scannedAt": 1700000010, "totalBytes": 3072, "totalFiles": 3,
                        "trashDir": "/tmp/gb-fallback-trash", "usingFallbackTrash": true,
                        "entries": [
                            ["name": "Cache", "bytes": 2048, "fileCount": 2, "clearable": true, "category": "safe", "defaultSelected": true],
                            ["name": "Code Cache", "bytes": 1024, "fileCount": 1, "clearable": true, "category": "safe", "defaultSelected": true],
                            ["name": "GPUCache", "bytes": 0, "fileCount": 0, "clearable": false, "reason": "缓存含符号链接，已跳过", "category": "safe", "defaultSelected": true]
                        ],
                        "snapshots": []
                    ]
                }
                if cmd == "maintenance_smart_clear" {
                    smartClearedScopes = (request["scopes"] as? [String]) ?? []
                    return ["ok": true, "moved": 2, "clearedBytes": 3072, "trashDir": "/tmp/gb-fallback-trash", "usingFallbackTrash": true, "supersededSnapshotPaths": []]
                }
                return prevP1Reply?(request) ?? ["ok": true]
            }
            cacheCtrl.fetch(force: true); pump()
            check(cacheCtrl.clearButton.isEnabled && cacheCtrl.runtimeBucketBytes == 3072 && cacheCtrl.restoreLatestButton.isHidden && cacheCtrl.usingFallbackTrash && cacheCtrl.activeTrashPath == "/tmp/gb-fallback-trash", "Blocked sub-item must be silently skipped while keeping healthy runtime bucket enabled")
            cacheCtrl.clearSelectedCaches(); pump()
            check(smartClearedScopes == ["runtime_cache"], "clearSelectedCaches must dispatch maintenance_smart_clear with active scopes")
            p1Host.bridge.fixtureReply = prevP1Reply
            sheetHostWin.orderOut(nil)

            // P0-06: Open modal sheets remain alive & interactive while background window re-localizes on language change
            assistant.setGlobalLanguage("zh-Hans"); pump()
            assistant.selectPage(4); pump()
            let sheetObj = PricingSyncSheetController(app: assistant)
            assistant.preferencesController?.pricingSheet = sheetObj
            sheetObj.show(in: window, payload: ["synced": true, "prices": [:], "status": ["modelCount": 0]]) { [weak prefs = assistant.preferencesController] in
                prefs?.pricingSheet = nil
            }
            pump()
            check(window.activeSheetWindow === sheetObj.sheet, "P0-06: PricingSyncSheetController must attach before language switch")
            assistant.setGlobalLanguage("en")
        waitUntil(description: "setGlobalLanguage(en) callback") {
            lastLanguageCommand == "en" && assistant.statusValue.locale == "en"
        }
        pump()
            check(window.activeSheetWindow === sheetObj.sheet && sheetObj.closeBtn.target != nil, "P0-06: PricingSyncSheetController must stay retained and responsive across live language change")
            check(assistant.names == ["Overview", "Accounts", "Usage", "Insights", "Settings", "About"], "P0-06: Background main window must re-localize while modal sheet stays open")
            sheetObj.closeBtn.performClick(nil); waitForSheetDetach(on: window, description: "P0-06 PricingSyncSheetController to detach")
            check(window.activeSheetWindow == nil, "P0-06: PricingSyncSheetController close button must dismiss cleanly after language switch")

            assistant.selectPage(1); pump()
            let policySheet = AccountPolicySheet(app: assistant, config: ["strategy": "priority", "monitored_model": "gemini", "reserve_percentage": 10, "candidate_min_percentage": 30]) {}
            assistant.accountsPage?.policySheet = policySheet
            policySheet.show(in: window) { [weak page = assistant.accountsPage] in
                page?.policySheet = nil
            }
            pump()
            check(window.activeSheetWindow === policySheet.window, "P0-06: AccountPolicySheet must attach before language switch")
            assistant.setGlobalLanguage("zh-Hans"); pump()
            check(window.activeSheetWindow === policySheet.window && assistant.names == ["总览", "账号", "用量", "洞察", "设置", "关于"], "P0-06: AccountPolicySheet must stay open while background window switches back to Chinese")
            policySheet.cancel(); waitForSheetDetach(on: window, description: "P0-06 AccountPolicySheet to detach")
            check(window.activeSheetWindow == nil, "P0-06: AccountPolicySheet cancel must work after language switch")

            // P1-01, P1-21, P1-25, P1-27, P1-29 English assertions
            assistant.setGlobalLanguage("en")
        waitUntil(description: "setGlobalLanguage(en) callback") {
            lastLanguageCommand == "en" && assistant.statusValue.locale == "en"
        }
        pump()
            let updateBuild = assistant.updateManager.currentBuildDisplay
            check((Int(updateBuild) ?? 0) >= 10101, "P1-01: UpdateManager currentBuildDisplay fallback/build must be >= 10101 (got \(updateBuild))")
            let updaterScript = AppUpdateManager.buildDetachedUpdaterScript(myPid: 99999, workDirPath: "/tmp/gb-upd", i18nDirPath: "/tmp/gb-upd/i18n", appLanguage: "en")
            let expectedUpdaterExport = String(AppUpdateManager.shellQuote("export GRAVITYBOX_I18N_DIR=" + AppUpdateManager.shellQuote("/tmp/gb-upd/i18n") + " GRAVITYBOX_LANGUAGE=" + AppUpdateManager.shellQuote("en")).dropFirst().dropLast())
            check(updaterScript.contains(expectedUpdaterExport), "P1-21: Updater script must propagate GRAVITYBOX_I18N_DIR and GRAVITYBOX_LANGUAGE")
            let cleanedNotes = AppUpdateManager.formatReleaseNotes("## Checksum\nsha256: abc\n## Release Notes\n- English layout polish\n")
            check(!cleanedNotes.contains("Checksum") && cleanedNotes.contains("English layout polish"), "P1-25: Boilerplate heading filter must drop English Checksum sections")
            let bilingualRaw = """
            > **100% local** · [Homepage](https://example.invalid)

            <table><tr><td><img src="https://example.invalid/a.png" /></td></tr></table>

            ## Highlights
            - Generic English fallback bullet

            ## Installation & Checksums
            ### macOS (Primary)
            - Should never leak into popup

            <details>
            <summary>简体中文版本说明</summary>

            ### 核心新特性
            - 折叠区中文回退要点

            ### 安装与校验
            - 不应出现在弹窗的安装项
            </details>

            <!-- app-update-en
            - Refined frosted glass UI
            - Event-driven millisecond HUD updates
            -->
            <!-- app-update-zh
            - 优化双端磨砂玻璃界面
            - 升级 HUD 为事件驱动毫秒级刷新
            -->
            """
            let enFromComment = AppUpdateManager.formatReleaseNotes(bilingualRaw, isEnglish: true)
            check(enFromComment == "• Refined frosted glass UI\n• Event-driven millisecond HUD updates", "v1.3.2: English update sheet must read app-update-en comment block cleanly (got: \(enFromComment))")
            let zhFromComment = AppUpdateManager.formatReleaseNotes(bilingualRaw, isEnglish: false)
            check(zhFromComment == "• 优化双端磨砂玻璃界面\n• 升级 HUD 为事件驱动毫秒级刷新", "v1.3.2: Chinese update sheet must read app-update-zh comment block cleanly (got: \(zhFromComment))")
            let rawNoComment = bilingualRaw.components(separatedBy: "<!-- app-update-en").first ?? bilingualRaw
            let enGeneric = AppUpdateManager.formatReleaseNotes(rawNoComment, isEnglish: true)
            check(enGeneric == "• Generic English fallback bullet" && !enGeneric.contains("<table") && !enGeneric.contains("Should never leak") && !enGeneric.contains("折叠区中文"), "v1.3.2: Generic English fallback must strip HTML/install sub-headings and Chinese details (got: \(enGeneric))")
            let zhGeneric = AppUpdateManager.formatReleaseNotes(rawNoComment, isEnglish: false)
            check(zhGeneric == "• 折叠区中文回退要点" && !zhGeneric.contains("不应出现在弹窗"), "v1.3.2: Generic Chinese fallback must read Chinese details and strip install boilerplate (got: \(zhGeneric))")
            // CH-2: Self-closing tags and unclosed HTML blocks must match Windows parser
            let malformedSelfClosing = """
            <div />
            ## Highlights
            - Kept after self-closing div
            <details/>
            <details>
            <summary>简体中文版本说明</summary>
            - 不应泄漏到英文弹窗
            </details>
            """
            let enSelfClosing = AppUpdateManager.formatReleaseNotes(malformedSelfClosing, isEnglish: true)
            check(
                enSelfClosing == "• Kept after self-closing div" && !enSelfClosing.contains("不应泄漏到英文弹窗"),
                "CH-2: Self-closing HTML tags must not break stripping of subsequent details blocks (got: \(enSelfClosing))"
            )
            let unclosedDetails = """
            ## Highlights
            - Safe English note

            <details>
            <summary>简体中文版本说明</summary>
            - 未闭合中文亮点
            """
            let enUnclosed = AppUpdateManager.formatReleaseNotes(unclosedDetails, isEnglish: true)
            check(
                enUnclosed == "• Safe English note" && !enUnclosed.contains("未闭合中文亮点"),
                "CH-2: Unclosed details block must truncate cleanly for English notes (got: \(enUnclosed))"
            )
            let zhUnclosed = AppUpdateManager.formatReleaseNotes(unclosedDetails, isEnglish: false)
            check(
                zhUnclosed == "• 未闭合中文亮点",
                "CH-2: Unclosed Chinese details block must still extract Chinese notes (got: \(zhUnclosed))"
            )
            let wideRefreshBtn = InlineRefreshButton("Check for Updates", width: 124, target: nil, action: #selector(PricingSyncSheetController.closeSheet))
            check(wideRefreshBtn.intrinsicContentSize.width > 124, "P1-27: InlineRefreshButton must expand beyond 124pt for longer English label (got \(wideRefreshBtn.intrinsicContentSize.width))")

            assistant.selectPage(0); pump()
            check(assistant.dashboardPage?.usageMetric.allowsDefaultTighteningForTruncation == true, "P1-27: Overview cost metric must enable allowsDefaultTighteningForTruncation")
            let enModelRow = ModelUsageRow(name: "unpriced-test", tokens: "100", input: "50", output: "50", requests: 1, cost: L10n.t("menu_panel.usage.unpriced"), share: 100, isUnpriced: true)
            check(enModelRow.costLabel.textColor == Design.secondary && enModelRow.costLabel.stringValue != "未计价", "P1-25: English unpriced model row must style cleanly without Chinese sentinel")

            let enUsagePage = UsagePage(app: p1Host)
            enUsagePage.fetch(force: true); pump()
            let usageTexts = allTextValues(enUsagePage.view)
            check(usageTexts.allSatisfy { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) == nil }, "P1-29: English UsagePage must not leak Chinese characters: \(usageTexts.filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil })")
            let enMaintSheet = MaintenanceSheetController(app: p1Host)
            enMaintSheet.cachePage.fetch(force: true); pump()
            enMaintSheet.sheet.contentView?.layoutSubtreeIfNeeded(); pump()
            let maintTexts = allTextValues(enMaintSheet.sheet.contentView!)
            check(maintTexts.allSatisfy { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) == nil }, "English MaintenanceSheetController must not leak Chinese characters: \(maintTexts.filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil })")
            check(hasNonEmptyTooltip(enMaintSheet.sheet.contentView!) == nil, "MaintenanceSheetController must have zero hover tooltips")
            for enLbl in [enMaintSheet.cachePage.reclaimableTitleLabel, enMaintSheet.cachePage.reclaimableValueLabel, enMaintSheet.cachePage.heroSubtitleLabel, enMaintSheet.cachePage.safeLegendLabel, enMaintSheet.cachePage.statefulLegendLabel, enMaintSheet.cachePage.protectedLegendLabel, enMaintSheet.cachePage.runtimeTitleLabel, enMaintSheet.cachePage.runtimeSubtitleLabel, enMaintSheet.cachePage.historyTitleLabel, enMaintSheet.cachePage.historySubtitleLabel, enMaintSheet.cachePage.recoveryTitleLabel, enMaintSheet.cachePage.recoverySubtitleLabel] where !enLbl.isHidden && !enLbl.stringValue.isEmpty {
                let natW = (enLbl.stringValue as NSString).size(withAttributes: [.font: enLbl.font!]).width
                check(enLbl.bounds.width + 1.5 >= floor(natW), "English Maintenance label must not truncate (\(enLbl.stringValue)): \(enLbl.bounds.width) < \(natW)")
            }
            // Verify all 4 Maintenance NSPopover kinds & running confirmation in English mode (both minimal fixture & Chinese-titled main fixture) emit zero CJK & zero tooltips
            let enMainCache = assistant.cachePage ?? CachePage(app: assistant)
            enMainCache.fetch(force: true); pump()
            for (hostLabel, targetCache) in [("minimal", enMaintSheet.cachePage), ("mainFixture", enMainCache)] {
                let confirmEn = targetCache.buildRunningClearConfirmationBody()
                check(confirmEn.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) == nil && (confirmEn.contains("selected categories") || confirmEn.contains("selected category")), "English \(hostLabel) confirmation body must not leak CJK: \(confirmEn)")
                for kind in [CachePage.DetailKind.runtime, .history, .protected, .snapshot] {
                    targetCache.openDetailPopover(kind, relativeTo: targetCache.runtimeInfoButton)
                    guard let popView = targetCache.detailPopover?.contentViewController?.view else {
                        check(false, "English \(hostLabel) popover \(kind.rawValue) must build contentViewController")
                        continue
                    }
                    let popTexts = allTextValues(popView)
                    let popLeaks = popTexts.filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil }
                    check(popLeaks.isEmpty, "English \(hostLabel) \(kind.rawValue) popover must not leak Chinese characters: \(popLeaks)")
                    check(hasNonEmptyTooltip(popView) == nil, "English \(hostLabel) \(kind.rawValue) popover must have zero hover tooltips")
                    if kind == .runtime {
                        check(popTexts.contains("App Runtime Caches") && popTexts.contains("Network & Static Asset Cache"), "English \(hostLabel) runtime popover must localize catalog titles: \(popTexts)")
                    } else if kind == .protected {
                        check(popTexts.contains("Protected Core Data") && popTexts.contains("Never Touched"), "English \(hostLabel) protected popover must render Never Touched badge: \(popTexts)")
                    } else if kind == .snapshot {
                        check(popTexts.contains("Last Cleanup Snapshot") && popTexts.contains("Network & Static Asset Cache"), "English \(hostLabel) snapshot popover must localize snapshot itemTitles: \(popTexts)")
                    }
                }
                targetCache.dismissDetailPopover()
            }

            // English pricing sheet localization & live language switch coverage
            let enPricingHost = Assistant(state: state.appendingPathComponent("en-pricing-sheet"))
            enPricingHost.configuration = try ConfigurationStore(state: enPricingHost.state)
            enPricingHost.bridge = BackendBridge(resources: state, state: enPricingHost.state)
            let enPricingPayload: [String: Any] = [
                "synced": true,
                "status": ["lastCheckAt": 1794539910722.0, "modelCount": 4],
                "unpricedLiveModels": [
                    ["key": "gemini-4.5-live", "displayName": "Gemini 4.5 Live", "disabled": false]
                ],
                "prices": [
                    "gemini-3.8-flash": ["input": 0.75, "output": 3.75, "cached": 0.075],
                    "gemini-4-argon": ["input": 1.5, "output": 7.5, "cached": 0.15],
                    "gemini-4-carbon": ["input": 2.0, "output": 10.0, "cached": 0.2]
                ],
                "retiredPrices": [
                    "claude-3.5-sonnet": ["input": 3.0, "output": 15.0, "cached": 0.3],
                    "gemini-2.5-pro": ["input": 1.25, "output": 10.0, "cached": 0.31]
                ],
                "pricingStatus": [
                    "gemini-3.8-flash": "confirmed",
                    "gemini-4-argon": "confirmed",
                    "gemini-4-carbon": "confirmed",
                    "claude-3.5-sonnet": "confirmed",
                    "gemini-2.5-pro": "historical"
                ],
                "modelCatalogState": [
                    "gemini-4.5-live": ["availability": "unpriced_live", "displayName": "Gemini 4.5 Live"],
                    "gemini-3.8-flash": ["availability": "available", "displayName": "Gemini 3.8 Flash"],
                    "gemini-4-argon": ["availability": "tier_locked", "displayName": "Gemini 4 Argon"],
                    "gemini-4-carbon": ["availability": "other_tier_only", "displayName": "Gemini 4 Carbon", "availableInTiers": ["ULTRA"]],
                    "claude-3.5-sonnet": ["availability": "retired", "displayName": "Claude 3.5 Sonnet"],
                    "gemini-2.5-pro": ["availability": "retired", "displayName": "Gemini 2.5 Pro"]
                ]
            ]
            assistant.setGlobalLanguage("zh-Hans"); pump()
            let enPricingSheet = PricingSyncSheetController(app: enPricingHost)
            enPricingSheet.show(in: window, payload: enPricingPayload)
            pump()
            check(enPricingSheet.retiredToggleBtn?.title == "▸ 已下架模型（2 款 · 仅用于历史账单核算）", "Live switch test starts in zh-Hans before switching to en")
            assistant.setGlobalLanguage("en")
        waitUntil(description: "setGlobalLanguage(en) callback") {
            lastLanguageCommand == "en" && assistant.statusValue.locale == "en"
        }
        pump()
            check(enPricingSheet.retiredToggleBtn?.title == "▸ Deprecated Models (2 · Historical Ledger Only)", "Live setGlobalLanguage(\"en\") must localize collapsed toggle title: \(enPricingSheet.retiredToggleBtn?.title ?? "nil")")
            enPricingSheet.retiredToggleBtn?.performClick(nil); pump()
            check(enPricingSheet.retiredToggleBtn?.title == "▾ Deprecated Models (2 · Historical Ledger Only)", "Expanded English toggle title must match spec: \(enPricingSheet.retiredToggleBtn?.title ?? "nil")")
            let enPricingTexts = allTextValues(enPricingSheet.sheet.contentView!)
            check(enPricingSheet.subtitleLabel.isHidden && enPricingSheet.subtitleLabel.stringValue.isEmpty, "English pricing sheet header subtitle must stay hidden when unpriced banner is shown: \(enPricingSheet.subtitleLabel.stringValue)")
            check(enPricingTexts.contains("New · Unpriced") && enPricingTexts.contains("Locked") && enPricingTexts.contains("ULTRA Only") && enPricingTexts.contains("Deprecated") && enPricingTexts.contains { $0.contains("Detected 1 newly launched model(s) without public rates yet") }, "English pricing sheet must localize all badges and unified banner: \(enPricingTexts)")
            let enPricingCjkLeaks = enPricingTexts.filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil }
            check(enPricingCjkLeaks.isEmpty, "English pricing sheet must not leak Chinese characters: \(enPricingCjkLeaks)")
            enPricingSheet.closeSheet(); waitForSheetDetach(on: window, description: "English PricingSyncSheetController to detach")

            assistant.setGlobalLanguage("zh-Hans"); pump()

            // Antigravity hostOrder native ordering + 0-to-1 pill decluttering + non-truncated model IDs
            let orderedHostSheet = PricingSyncSheetController(app: enPricingHost)
            let hostOrderPayload: [String: Any] = [
                "synced": true,
                "status": ["lastCheckAt": 1794539910722.0, "modelCount": 11],
                "prices": [
                    "claude-sonnet-4-6": ["input": 3.0, "output": 15.0, "cached": 0.3],
                    "gemini-3-flash": ["input": 0.5, "output": 3.0, "cached": 0.05],
                    "claude-opus-4-6": ["input": 5.0, "output": 25.0, "cached": 0.5, "cacheWrite": 6.25],
                    "gemini-4-carbon": ["input": 2.0, "output": 10.0, "cached": 0.1, "provenance": ["checkedAt": "2026-11-13", "validUntil": "2026-11-30T23:59:59Z", "sourceUrl": "https://cloud.google.com/model-garden/pricing?hl=en"]],
                    "gpt-oss-120b": ["input": 0.15, "output": 0.6, "cached": 0.075],
                    "claude-sonnet-5-5": ["input": 2.0, "output": 10.0, "cached": 0.1, "cacheWrite": 2.5],
                    "claude-opus-5-5": ["input": 4.0, "output": 20.0, "cached": 0.2, "cacheWrite": 5.0],
                    "gemini-3.8-flash": ["input": 0.75, "output": 3.75, "cached": 0.075],
                    "gemini-4-hydrogen": ["input": 1.5, "output": 7.5, "cached": 0.075],
                    "gemini-4-argon": ["input": 1.5, "output": 7.5, "cached": 0.075],
                    "gemini-4-neon": ["input": 2.5, "output": 12.5, "cached": 0.25]
                ],
                "pricingStatus": [
                    "gemini-4-neon": "confirmed",
                    "gemini-4-argon": "confirmed",
                    "gemini-4-hydrogen": "confirmed",
                    "gemini-3.8-flash": "confirmed",
                    "claude-opus-5-5": "confirmed",
                    "claude-sonnet-5-5": "confirmed",
                    "gpt-oss-120b": "historical",
                    "gemini-4-carbon": "confirmed",
                    "gemini-3-flash": "historical",
                    "claude-opus-4-6": "confirmed",
                    "claude-sonnet-4-6": "confirmed"
                ],
                "modelCatalogState": [
                    "gemini-4-neon": ["availability": "available", "displayName": "Gemini 4 Neon", "hostOrder": 0],
                    "gemini-4-argon": ["availability": "available", "displayName": "Gemini 4 Argon", "hostOrder": 1],
                    "gemini-4-hydrogen": ["availability": "available", "displayName": "Gemini 4 Hydrogen", "hostOrder": 2],
                    "gemini-3.8-flash": ["availability": "available", "displayName": "Gemini 3.8 Flash", "hostOrder": 3],
                    "claude-opus-5-5": ["availability": "available", "displayName": "Claude Opus 5.5", "hostOrder": 4],
                    "claude-sonnet-5-5": ["availability": "available", "displayName": "Claude Sonnet 5.5", "hostOrder": 5],
                    "gpt-oss-120b": ["availability": "available", "displayName": "GPT-OSS 120B", "hostOrder": 6],
                    "gemini-4-carbon": ["availability": "tier_locked", "displayName": "Gemini 4 Carbon", "hostOrder": 7],
                    "gemini-3-flash": ["availability": "other_tier_only", "displayName": "Gemini 3 Flash", "availableInTiers": ["FREE"]],
                    "claude-opus-4-6": ["availability": "other_tier_only", "displayName": "Claude Opus 4.6", "availableInTiers": ["FREE"]],
                    "claude-sonnet-4-6": ["availability": "other_tier_only", "displayName": "Claude Sonnet 4.6", "availableInTiers": ["FREE"]]
                ]
            ]
            orderedHostSheet.show(in: window, payload: hostOrderPayload)
            pump()
            let orderedKeys = orderedHostSheet.renderedSummaryLines.compactMap { $0.split(separator: " ").first.map(String.init) }
            check(orderedKeys == [
                "gemini-4-neon", "gemini-4-argon", "gemini-4-hydrogen", "gemini-3.8-flash",
                "claude-opus-5-5", "claude-sonnet-5-5", "gpt-oss-120b", "gemini-4-carbon",
                "gemini-3-flash", "claude-opus-4-6", "claude-sonnet-4-6"
            ], "Option 1 must follow Antigravity hostOrder for current plan then Gemini-first other plans (got \(orderedKeys))")
            func countPills(in view: NSView) -> Int {
                (view is PillBadge ? 1 : 0) + view.subviews.reduce(0) { $0 + countPills(in: $1) }
            }
            func collectTextFields(_ v: NSView) -> [NSTextField] {
                ((v as? NSTextField).map { [$0] } ?? []) + v.subviews.flatMap { collectTextFields($0) }
            }
            let cards = orderedHostSheet.listStack.arrangedSubviews.filter { $0.identifier?.rawValue == "pricing-model-row" }
            check(cards.count == 11, "Expected 11 model cards (got \(cards.count))")
            check(cards.allSatisfy { countPills(in: $0) <= 1 }, "Every pricing card must show at most 1 pill badge")
            check(countPills(in: cards[0]) == 0, "Confirmed available model card (gemini-4-neon) must show 0 pills for visual clarity")
            check(countPills(in: cards[6]) == 0 && allTextValues(cards[6]).contains { $0.contains("参考估算") }, "Historical available card (gpt-oss-120b) must show 0 pills and move 参考估算 to line 2 metadata")
            check(countPills(in: cards[7]) == 1 && allTextValues(cards[7]).contains("暂未解锁"), "Locked current-plan card must show single 暂未解锁 pill")
            let orderedTexts = allTextValues(orderedHostSheet.sheet.contentView!)
            check(orderedTexts.contains("当前账号模型") && orderedTexts.contains("其他套餐模型"), "Section headers must separate current and other plan models")
            check(!orderedTexts.contains("已核对"), "Verified available cards must omit redundant 已核对 pills")
            orderedHostSheet.sheet.contentView?.layoutSubtreeIfNeeded()
            check(abs(orderedHostSheet.listScroll.bounds.height - (orderedHostSheet.listCard.bounds.height - 20)) <= 1.0, "Pricing listScroll must fill listCard vertically without bottom blank gap (scrollH=\(orderedHostSheet.listScroll.bounds.height), cardH=\(orderedHostSheet.listCard.bounds.height))")
            if let carbonKeyLabel = collectTextFields(cards[7]).first(where: { $0.stringValue == "gemini-4-carbon" }) {
                let natW = (carbonKeyLabel.stringValue as NSString).size(withAttributes: [.font: carbonKeyLabel.font!]).width
                check(carbonKeyLabel.bounds.width + 1.0 >= ceil(natW), "Model key label must not truncate when single pill + moved date free row width (\(carbonKeyLabel.bounds.width) < \(natW))")
            } else {
                check(false, "Expected full gemini-4-carbon key label on locked card")
            }
            orderedHostSheet.closeSheet(); waitForSheetDetach(on: window, description: "Ordered PricingSyncSheetController to detach")

            assistant.setGlobalLanguage("zh-Hans"); pump()

            // Dynamic per-tier quotaGroups across Overview, Accounts, MenuPanel, and ModelIcons
            check(ModelIcons.brands(for: "Orchestrator (Argon)") == ["gemini"], "Orchestrator group resolves Gemini brand icon")

            let ultraAcc: [String: Any] = [
                "id": "ultra-1",
                "name": "Ultra User",
                "email": "ultra@example.invalid",
                "subscription_tier": "ULTRA",
                "status": "normal",
                "is_current": true,
                "quotaGroups": [
                    [
                        "key": "gemini",
                        "displayName": "Gemini",
                        "summaryLabel": "Gemini",
                        "brands": ["gemini"],
                        "isStandalone": false,
                        "availability": "available",
                        "quotaState": "known",
                        "windows": [
                            ["id": "five_hour", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.64, "stale": false, "resetCountdown": "4小时后重置"],
                            ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.64, "stale": false, "resetCountdown": "6天后重置"]
                        ]
                    ],
                    [
                        "key": "claude_gpt",
                        "displayName": "Claude/GPT",
                        "summaryLabel": "Claude/GPT",
                        "brands": ["claude", "gpt"],
                        "isStandalone": false,
                        "availability": "available",
                        "quotaState": "known",
                        "windows": [
                            ["id": "five_hour", "period": "5h", "label": "5 小时", "known": true, "remaining": 1.0, "stale": false, "resetCountdown": "5小时后重置"],
                            ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 1.0, "stale": false, "resetCountdown": "7天后重置"]
                        ]
                    ]
                ]
            ]
            let proAcc: [String: Any] = [
                "id": "pro-1",
                "name": "Pro User",
                "email": "pro@example.invalid",
                "subscription_tier": "PRO",
                "status": "normal",
                "is_current": true,
                "quotaGroups": [
                    ["key": "gemini", "displayName": "Gemini", "summaryLabel": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known", "windows": [["id": "five_hour", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.53, "stale": false], ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.53, "stale": false]]],
                    ["key": "claude_gpt", "displayName": "Claude/GPT", "summaryLabel": "Claude/GPT", "brands": ["claude", "gpt"], "isStandalone": false, "availability": "available", "quotaState": "known", "windows": [["id": "five_hour", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.76, "stale": false], ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.76, "stale": false]]],
                    ["key": "argon", "displayName": "Gemini 4 Argon", "summaryLabel": "Argon", "brands": ["gemini"], "isStandalone": true, "availability": "available", "quotaState": "known", "windows": [["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.64, "stale": false, "resetCountdown": "6天后重置"]]]
                ]
            ]
            let freeAcc: [String: Any] = [
                "id": "free-1",
                "name": "Free User",
                "email": "free@example.invalid",
                "subscription_tier": "FREE",
                "status": "normal",
                "is_current": true,
                "familyWindows": [
                    "gemini": ["model_quota": ["remaining": 1.0, "known": true, "stale": false]],
                    "claude": ["model_quota": ["remaining": 0.8, "known": true, "stale": false]]
                ],
                "argonStatus": ["availability": "disabled", "quotaState": "not_reported"]
            ]

            let ultraDashAcc: [String: Any] = [
                "activeEmail": "ultra@example.invalid",
                "activeName": "Ultra User",
                "activeTier": "ULTRA",
                "isLiveVerified": true,
                "quotaGroups": ultraAcc["quotaGroups"] ?? []
            ]
            let proDashAcc: [String: Any] = [
                "activeEmail": "pro@example.invalid",
                "activeName": "Pro User",
                "activeTier": "PRO",
                "isLiveVerified": true,
                "quotaGroups": proAcc["quotaGroups"] ?? []
            ]
            let freeDashAcc: [String: Any] = [
                "activeEmail": "free@example.invalid",
                "activeName": "Free User",
                "activeTier": "FREE",
                "isLiveVerified": true,
                "familyWindows": freeAcc["familyWindows"] ?? [:],
                "argonStatus": freeAcc["argonStatus"] ?? [:]
            ]

            let dashHost = Assistant(state: state.appendingPathComponent("dyn-dash"))
            dashHost.configuration = try ConfigurationStore(state: dashHost.state)
            dashHost.bridge = BackendBridge(resources: state, state: dashHost.state)
            dashHost.reachable = false

            let ultraDash = DashboardPage(app: dashHost)
            ultraDash.view.frame = NSRect(x: 0, y: 0, width: 920, height: 760)
            ultraDash.renderSummary(["accounts": ultraDashAcc], isStaleFallback: false)
            ultraDash.view.layoutSubtreeIfNeeded(); pump()
            let ultraDashTexts = allTextValues(ultraDash.view)
            check(ultraDash.standaloneDivider.isHidden && ultraDash.standaloneQuotaStack.isHidden, "Ultra overview must hide standalone divider and rows")
            check(!ultraDashTexts.contains(where: { $0.contains("Argon") || $0.contains("Carbon") || $0.contains("周期未知") }), "Ultra overview must not show Argon, Carbon, or 周期未知")
            check(ultraDash.trendTitleLabel.stringValue == "今日时段消耗" && ultraDash.trendTitleLabel.bounds.width >= 60, "Overview trend title must remain visible without collapsing to 0pt")
            check(ultraDash.trendDetailLabel.isHidden && ultraDash.trendDetailLabel.stringValue.isEmpty, "Overview trend detail must stay hidden when today has zero usage")
            check(ultraDash.todayPeakBadge.frame.minX > ultraDash.trendTitleLabel.frame.maxX + 8, "Overview peak caption must align to trailing edge after trend title")
            check(ultraDash.todayTrendChart.bounds.height > 100 && ultraDash.todayTrendChart.bounds.height <= 114.5, "Overview trend chart must cap vertical bar height at <= 114pt while keeping compact clarity (got \(ultraDash.todayTrendChart.bounds.height))")
            ultraDash.renderSummary([
                "accounts": ultraDashAcc,
                "usage": ["todayHourly": [["hour": "2026-12-11 09:00", "totalTokens": 12000]]]
            ], isStaleFallback: false)
            ultraDash.view.layoutSubtreeIfNeeded(); pump()
            check(!ultraDash.trendDetailLabel.isHidden && ultraDash.trendDetailLabel.stringValue.hasPrefix("今日 ") && ultraDash.trendDetailLabel.bounds.width >= 110, "Overview trend detail subtitle must have enough horizontal room without truncating at 920px (got width=\(ultraDash.trendDetailLabel.bounds.width))")
            ultraDash.renderSummary(["accounts": ultraDashAcc], isStaleFallback: false)
            ultraDash.view.layoutSubtreeIfNeeded(); pump()

            let proDash = DashboardPage(app: dashHost)
            proDash.view.frame = NSRect(x: 0, y: 0, width: 920, height: 760)
            proDash.renderSummary(["accounts": proDashAcc], isStaleFallback: false)
            proDash.view.layoutSubtreeIfNeeded(); pump()
            let proDashTexts = allTextValues(proDash.view)
            check(!proDash.standaloneDivider.isHidden && !proDash.standaloneQuotaStack.isHidden, "Pro overview must show standalone Argon row")
            check(proDashTexts.contains("Gemini 4 Argon · 每周") && !proDashTexts.contains(where: { $0.contains("Carbon") || $0.contains("周期未知") }), "Pro overview must show Gemini 4 Argon · 每周 without Carbon or 周期未知")

            let freeDash = DashboardPage(app: dashHost)
            freeDash.view.frame = NSRect(x: 0, y: 0, width: 920, height: 760)
            freeDash.renderSummary(["accounts": freeDashAcc], isStaleFallback: false)
            freeDash.view.layoutSubtreeIfNeeded(); pump()
            check(freeDash.standaloneDivider.isHidden && freeDash.standaloneQuotaStack.isHidden, "Free overview with disabled Argon must show zero standalone rows")

            // Future unknown multi-window standalone pool (5h + weekly + daily) & ModelIcons graceful fallback
            check(ModelIcons.brands(for: "Nova Models").isEmpty && ModelIcons.image("nova") == nil && ModelIcons.fallbackIcon() != nil, "Unknown future pool degrades cleanly to fallback icon without mislabeling or crashing")
            let fallbackHeader = MenuQuotaHelpers.groupHeader("Nova Models", brands: ["nova"], fontSize: 11.5, iconSize: 13)
            check((fallbackHeader as? NSStackView)?.arrangedSubviews.contains(where: { $0 is NSImageView }) == true, "MenuQuotaHelpers.groupHeader renders fallback model icon for unknown future pool")
            let futureIso5h = ISO8601DateFormatter().string(from: Date().addingTimeInterval(3 * 3600 + 25 * 60))
            let futureIsoDaily = ISO8601DateFormatter().string(from: Date().addingTimeInterval(11 * 3600 + 10 * 60))
            let futureIsoWeekly = ISO8601DateFormatter().string(from: Date().addingTimeInterval(4 * 24 * 3600 + 2 * 3600))
            let multiWinStandaloneAcc: [String: Any] = [
                "activeEmail": "future@example.invalid",
                "activeName": "Future User",
                "activeTier": "PRO",
                "isLiveVerified": true,
                "quotaLastUpdated": Date().timeIntervalSince1970,
                "quotaGroups": [
                    ["key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known", "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.85, "stale": false, "resetTime": futureIso5h]]],
                    ["key": "claude_gpt", "displayName": "Claude/GPT", "brands": ["claude", "gpt"], "isStandalone": false, "availability": "available", "quotaState": "known", "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.90, "stale": false, "resetTime": futureIso5h]]],
                    ["key": "gemini-pro-orchestrator-neon", "displayName": "Orchestrator (Neon)", "brands": ["gemini"], "isStandalone": true, "availability": "unknown", "quotaState": "stale", "windows": [["id": "model", "period": "unspecified", "label": "模型配额", "known": true, "remaining": 1.0, "stale": true]]],
                    [
                        "key": "nova-models",
                        "displayName": "Nova Models",
                        "brands": ["nova"],
                        "isStandalone": true,
                        "availability": "available",
                        "quotaState": "known",
                        "windows": [
                            ["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.72, "stale": false, "resetTime": futureIso5h],
                            ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.44, "stale": false, "resetTime": futureIsoWeekly]
                        ]
                    ],
                    [
                        "key": "pulse-daily",
                        "displayName": "Pulse Daily",
                        "brands": [],
                        "isStandalone": true,
                        "availability": "available",
                        "quotaState": "known",
                        "windows": [
                            ["id": "daily", "period": "daily", "label": "每日", "known": true, "remaining": 0.61, "stale": false, "resetTime": futureIsoDaily]
                        ]
                    ]
                ]
            ]
            let multiWinDash = DashboardPage(app: dashHost)
            multiWinDash.view.frame = NSRect(x: 0, y: 0, width: 920, height: 760)
            multiWinDash.renderSummary(["accounts": multiWinStandaloneAcc], isStaleFallback: false)
            multiWinDash.view.layoutSubtreeIfNeeded(); pump()
            let multiWinTexts = allTextValues(multiWinDash.view)
            check(!multiWinDash.standaloneDivider.isHidden && !multiWinDash.standaloneQuotaStack.isHidden, "Future multi-window standalone pools render standalone section")
            check(multiWinTexts.contains("Nova Models · 5 小时") && multiWinTexts.contains("Nova Models · 每周") && multiWinTexts.contains("Pulse Daily · 每日"), "Dashboard renders all 5h, weekly, and daily windows for future standalone pools")
            check(!multiWinTexts.contains(where: { $0.contains("Orchestrator") }), "Dashboard must never render Orchestrator meta-models as standalone pools")

            let singleWindowFreeGroups: [[String: Any]] = [
                [
                    "key": "gemini",
                    "displayName": "Gemini",
                    "summaryLabel": "Gemini",
                    "brands": ["gemini"],
                    "isStandalone": false,
                    "availability": "available",
                    "quotaState": "known",
                    "windows": [
                        ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 1.0, "stale": false, "resetCountdown": "6天23小时后重置"]
                    ]
                ],
                [
                    "key": "claude_gpt",
                    "displayName": "Claude/GPT",
                    "summaryLabel": "Claude/GPT",
                    "brands": ["claude", "gpt"],
                    "isStandalone": false,
                    "availability": "available",
                    "quotaState": "known",
                    "windows": [
                        ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 1.0, "stale": false, "resetCountdown": "6天23小时后重置"]
                    ]
                ]
            ]
            let singleWinFreeDashAcc: [String: Any] = [
                "activeEmail": "free1w@example.invalid",
                "activeName": "Alex",
                "activeTier": "FREE",
                "isLiveVerified": true,
                "quotaLastUpdated": Date().timeIntervalSince1970,
                "quotaGroups": singleWindowFreeGroups
            ]
            let singleWinFreeDash = DashboardPage(app: dashHost)
            singleWinFreeDash.view.frame = NSRect(x: 0, y: 0, width: 920, height: 760)
            singleWinFreeDash.renderSummary(["accounts": singleWinFreeDashAcc], isStaleFallback: false)
            singleWinFreeDash.view.layoutSubtreeIfNeeded(); pump()
            check(singleWinFreeDash.coreQuotaStack.arrangedSubviews.count == 1, "Single-window FREE core groups must pair side-by-side into 1 two-column row")
            if let pairedRow = singleWinFreeDash.coreQuotaStack.arrangedSubviews.first as? NSStackView {
                check(pairedRow.arrangedSubviews.count == 2 && pairedRow.arrangedSubviews.allSatisfy { $0 is QuotaBarView }, "Paired FREE core row must render two QuotaBarViews side-by-side")
            }

            for (tierName, dashPage) in [("ULTRA", ultraDash), ("PRO", proDash), ("FREE", freeDash), ("FREE-1W", singleWinFreeDash)] {
                if let scroll = dashPage.view as? NSScrollView, let doc = scroll.documentView {
                    let bentoBottom = doc.convert(dashPage.bentoRow.bounds, from: dashPage.bentoRow).maxY
                    let viewportH = scroll.contentView.bounds.height
                    check(abs(viewportH - 708) <= 1.0 && abs(bentoBottom - (viewportH - 16)) <= 2.0, "\(tierName) overview must adaptively expand vertically to fill viewport down to 16pt bottom margin (bentoBottom=\(bentoBottom), viewportH=\(viewportH))")
                } else {
                    check(false, "Overview view must be an NSScrollView")
                }
            }
            check(ultraDash.refreshQuotaButton.intrinsicContentSize.width <= 96 && ultraDash.refreshQuotaButton.intrinsicContentSize.width >= 84, "Chinese QuotaRefreshButton must use compact width (got \(ultraDash.refreshQuotaButton.intrinsicContentSize.width))")
            let idleRefreshW = ultraDash.refreshQuotaButton.intrinsicContentSize.width
            ultraDash.refreshQuotaButton.setRefreshState(busy: true, available: true, error: nil)
            ultraDash.refreshQuotaButton.frame = NSRect(x: 0, y: 0, width: idleRefreshW, height: 28)
            ultraDash.refreshQuotaButton.layoutSubtreeIfNeeded()
            check(ultraDash.refreshQuotaButton.intrinsicContentSize.width == idleRefreshW && ultraDash.refreshQuotaButton.spinner.frame.minX >= 10, "Busy QuotaRefreshButton must preserve constant width while centering spinner+label group")
            ultraDash.refreshQuotaButton.setRefreshState(busy: false, available: true, error: nil)

            // Capture 1024x710 Dark verification screenshots for Ultra / Pro / Free Overview and 3-tier Accounts
            let prevWinSize = window.frame.size
            window.appearance = NSAppearance(named: .darkAqua)
            window.setFrame(NSRect(origin: window.frame.origin, size: NSSize(width: 1024, height: 710)), display: true)
            assistant.selectPage(0); pump()
            var tierMetricHeights: [String: CGFloat] = [:]
            var tierModelCounts: [String: Int] = [:]
            var tierBadges: [String: String] = [:]
            for (slug, accPayload) in [("ultra", ultraDashAcc), ("pro", proDashAcc), ("free", singleWinFreeDashAcc)] {
                var enriched = accPayload
                enriched["quotaLastUpdated"] = Date().timeIntervalSince1970
                assistant.overview!.renderSummary([
                    "accounts": enriched,
                    "usage": ["todayTokens": 303_000_000, "totalTokens": 3_770_000_000, "estimatedUsd": 75.37, "allTimeEstimatedUsd": 679.89, "requestCount": 2381, "totalRequestCount": 33949, "todayPricedModels": 4, "todayUnpricedModels": 0, "pricedModels": 4, "unpricedModels": 0, "databasesScanned": 343, "databasesDiscovered": 343, "availability": "complete", "todayByModel": models, "todayHourly": todayHourly]
                ], isStaleFallback: false)
                window.contentView?.layoutSubtreeIfNeeded(); pump()
                window.contentView?.layoutSubtreeIfNeeded()
                verifyOverviewHeaderGeometry(assistant.overview!, context: "1024x710-\(slug)")
                tierMetricHeights[slug] = assistant.overview!.tokenMetricCard?.bounds.height ?? 0
                tierModelCounts[slug] = assistant.overview!.bentoRightStack.arrangedSubviews.filter { $0.accessibilityRole() == .group }.count
                tierBadges[slug] = assistant.overview!.rightBentoCountBadge.stringValue
                try capture(window.contentView!, output.appendingPathComponent("verify-dark-overview-\(slug).png"))
            }
            let proMetricH = tierMetricHeights["pro"] ?? 0
            let ultraMetricH = tierMetricHeights["ultra"] ?? 0
            let freeMetricH = tierMetricHeights["free"] ?? 0
            check(proMetricH >= 132 && abs(proMetricH - ultraMetricH) <= 2.0 && abs(proMetricH - freeMetricH) <= 2.0, "1024x710 KPI cards must stay tall and uniform across PRO/ULTRA/FREE (got pro=\(proMetricH), ultra=\(ultraMetricH), free=\(freeMetricH))")
            check(tierModelCounts["pro"] == 2 && tierBadges["pro"] == "Top 2 / 共 4 个", "1024x710 PRO overview must render Top 2 active models (got \(tierModelCounts["pro"] ?? -1), \(tierBadges["pro"] ?? ""))")
            check(tierModelCounts["ultra"] == 2 && tierBadges["ultra"] == "Top 2 / 共 4 个", "1024x710 ULTRA overview must render Top 2 active models (got \(tierModelCounts["ultra"] ?? -1), \(tierBadges["ultra"] ?? ""))")
            check(tierModelCounts["free"] == 3 && tierBadges["free"] == "Top 3 / 共 4 个", "1024x710 1-row FREE overview must auto-expand to Top 3 active models (got \(tierModelCounts["free"] ?? -1), \(tierBadges["free"] ?? ""))")
            let singleWinFreeCardAcc: [String: Any] = [
                "id": "free-1w",
                "name": "Alex",
                "email": "free1w@example.invalid",
                "subscription_tier": "FREE",
                "status": "normal",
                "quota": ["last_updated": Date().timeIntervalSince1970],
                "quotaGroups": singleWindowFreeGroups
            ]
            var ultraCardWithStamp = ultraAcc; ultraCardWithStamp["quota"] = ["last_updated": Date().timeIntervalSince1970]
            var proCardWithStamp = proAcc; proCardWithStamp["quota"] = ["last_updated": Date().timeIntervalSince1970]; proCardWithStamp["is_current"] = false
            assistant.selectPage(1); pump()
            assistant.accountsPage!.fetch(["accounts": [ultraCardWithStamp, proCardWithStamp, singleWinFreeCardAcc], "activeId": "ultra-1"]); pump()
            window.contentView?.layoutSubtreeIfNeeded(); pump()
            try capture(window.contentView!, output.appendingPathComponent("verify-dark-accounts-3tiers.png"))
            func collectQuotaRefreshButtons(_ view: NSView) -> [QuotaRefreshButton] {
                (view as? QuotaRefreshButton).map { [$0] } ?? view.subviews.flatMap { collectQuotaRefreshButtons($0) }
            }
            let accountRefreshButtons = collectQuotaRefreshButtons(assistant.pageHost)
            check(!accountRefreshButtons.isEmpty && accountRefreshButtons.allSatisfy { !$0.isActivitySpinning && $0.isEnabled }, "Accounts refresh buttons must start idle and enabled")
            assistant.quotaRefreshing = true
            assistant.updateQuotaRefreshControls(forcePageUpdate: true)
            window.contentView?.layoutSubtreeIfNeeded(); pump()
            check(accountRefreshButtons.allSatisfy { $0.isActivitySpinning && !$0.isEnabled }, "Accounts refresh buttons must render busy spinner and disabled state during quotaRefreshing")
            try capture(window.contentView!, output.appendingPathComponent("verify-dark-accounts-refreshing.png"))
            assistant.quotaRefreshing = false
            assistant.updateQuotaRefreshControls(forcePageUpdate: true)
            window.contentView?.layoutSubtreeIfNeeded(); pump()
            check(accountRefreshButtons.allSatisfy { !$0.isActivitySpinning && $0.isEnabled }, "Accounts refresh buttons must reset to idle and enabled after quotaRefreshing completes")
            window.setFrame(NSRect(origin: window.frame.origin, size: prevWinSize), display: true)

            let dynAccountsHost = Assistant(state: state.appendingPathComponent("dyn-quota-groups"))
            dynAccountsHost.configuration = try ConfigurationStore(state: dynAccountsHost.state)
            dynAccountsHost.bridge = BackendBridge(resources: state, state: dynAccountsHost.state)
            dynAccountsHost.reachable = true
            dynAccountsHost.cachedAccounts = [ultraAcc, proAcc]
            dynAccountsHost.activeAccountId = "ultra-1"
            dynAccountsHost.statusValue = LiveStatus(["running": true, "runningChannel": "stable", "liveAccountEmail": "ultra@example.invalid"])
            dynAccountsHost.bridge.fixtureReply = { request in
                let cmd = request["command"] as? String ?? ""
                if cmd == "account_list" {
                    return ["ok": true, "accounts": [ultraAcc, proAcc], "activeId": "ultra-1"]
                }
                if cmd == "smart_switch_status" || cmd == "auto_switch_get" {
                    return ["ok": true, "config": ["enabled": true, "strategy": "priority", "monitored_model": "argon", "reserve_percentage": 10, "candidate_min_percentage": 30]]
                }
                return ["ok": true]
            }
            let dynAccountsPage = AccountsPage(app: dynAccountsHost)
            dynAccountsPage.view.frame = NSRect(x: 0, y: 0, width: 920, height: 760)
            dynAccountsPage.fetch(["accounts": [ultraAcc, proAcc], "activeId": "ultra-1"]); pump()
            dynAccountsPage.fetchPolicy(); pump()
            check(dynAccountsPage.policySubtitleLabel.stringValue == "监测 Gemini · 剩余 ≤ 10% 时推荐备用（≥ 30%，需手动确认切换）", "Ultra active account must display pooled Gemini summary even if saved policy says argon")
            check(dynAccountsPage.policySubtitleLabel.toolTip == nil && (dynAccountsPage.policySubtitleLabel.accessibilityHelp() ?? "").contains("自适应为 Gemini"), "Ultra active account policy subtitle must expose cross-tier adaptation via accessibilityHelp without hover tooltip")
            var capturedSavedMonitored: String?
            let prevDynFixture = dynAccountsHost.bridge.fixtureReply
            dynAccountsHost.bridge.fixtureReply = { request in
                if (request["command"] as? String) == "auto_switch_set",
                   let cfg = request["config"] as? [String: Any] {
                    capturedSavedMonitored = cfg["monitored_model"] as? String
                }
                return prevDynFixture?(request) ?? ["ok": true]
            }
            let ultraScopedPolicy = AccountPolicySheet(app: dynAccountsHost, config: ["strategy": "priority", "monitored_model": "argon", "reserve_percentage": 10, "candidate_min_percentage": 30], saved: {})
            ultraScopedPolicy.window.contentView?.layoutSubtreeIfNeeded()
            check((ultraScopedPolicy.modelPopup.menu?.items ?? []).filter { !$0.isSeparatorItem }.map(\.title) == ["全部可用模型", "Gemini", "Claude/GPT"], "Ultra active account policy popup must not leak standby Pro account's Gemini 4 Argon")
            check(ultraScopedPolicy.modelPopup.selectedItem?.title == "Gemini", "Ultra active account policy popup must remap argon selection to Gemini")
            ultraScopedPolicy.save(); pump()
            check(capturedSavedMonitored == "argon", "Saving Ultra policy sheet without modifying monitored scope must preserve underlying argon config")
            dynAccountsHost.bridge.fixtureReply = prevDynFixture
            var ultraWithNeon = ultraAcc
            ultraWithNeon["models"] = [
                ["name": "gemini-4-argon", "model_id": "gemini-4-argon", "display_name": "Gemini 4 Argon", "disabled": false],
                ["name": "gemini-4-carbon", "model_id": "gemini-4-carbon", "display_name": "Gemini 4 Carbon", "disabled": false],
                ["name": "gemini-4-neon", "model_id": "gemini-4-neon", "display_name": "Gemini 4 Neon", "disabled": false]
            ]
            check(QuotaPresentation.monitoredScopeSubtitle(for: "gemini", activeAccount: ultraWithNeon) == "Ultra 套餐已将 Argon、Carbon 与 Neon 并入此共享池，一并监测", "Ultra gemini subtitle dynamically lists pooled Argon, Carbon, and Neon models when present")
            check(ultraScopedPolicy.strategyPopup.frame.width == ultraScopedPolicy.modelPopup.frame.width, "Ultra policy popups must share uniform width")
            check(ultraScopedPolicy.modelPopup.frame.width <= 130 && ultraScopedPolicy.modelPopup.frame.width >= Design.fittedPopUpWidth(ultraScopedPolicy.modelPopup) - 0.5, "Ultra policy popups must shrink tightly to longest option without 220pt bloat (got \(ultraScopedPolicy.modelPopup.frame.width))")
            check((ultraScopedPolicy.window.contentView?.frame.height ?? 999) < 395 && ultraScopedPolicy.fieldsCard.frame.height <= (groupStack(ultraScopedPolicy.fieldsCard)?.fittingSize.height ?? 0) + 34, "Ultra policy sheet must hug content without bottom blank space (contentH=\(ultraScopedPolicy.window.contentView?.frame.height ?? -1), cardH=\(ultraScopedPolicy.fieldsCard.frame.height))")
            check(ultraScopedPolicy.monitoredSubLabel.stringValue == "仅监测当前 Ultra 账号的 Gemini 共享配额池", "Ultra policy popup without member evidence omits unverified Argon/Carbon")
            if let ultraCardBox = dynAccountsPage.cardsStack.arrangedSubviews.first {
                let ultraExpandedTexts = allTextValues(ultraCardBox)
                check(!ultraExpandedTexts.contains(where: { $0.contains("Argon") || $0.contains("Carbon") || $0.contains("周期未知") }), "Ultra expanded account card omits Argon, Carbon, and 周期未知")
            } else {
                check(false, "Expected Ultra expanded account card")
            }
            if let proCardBox = dynAccountsPage.cardsStack.arrangedSubviews.dropFirst().first {
                let proExpandedTexts = allTextValues(proCardBox)
                check(proExpandedTexts.contains("Gemini 4 Argon · 每周") && !proExpandedTexts.contains(where: { $0.contains("Carbon") || $0.contains("周期未知") }), "Pro expanded account card shows Gemini 4 Argon · 每周 without Carbon")
            } else {
                check(false, "Expected Pro expanded account card")
            }
            dynAccountsPage.toggleCollapseAllAccounts(); pump()
            let dynAccountsTexts = allTextValues(dynAccountsPage.cardsStack)
            check(dynAccountsTexts.contains { $0.contains("Gemini") && $0.contains("64%") && $0.contains("Claude/GPT") && $0.contains("100%") && !$0.contains("Argon") }, "Ultra account summary omits Argon/Carbon")
            check(dynAccountsTexts.contains { $0.contains("Gemini") && $0.contains("53%") && $0.contains("Claude/GPT") && $0.contains("76%") && $0.contains("Argon") && $0.contains("64%") }, "Pro account summary includes Argon 64%")

            let dynMenu = MenuPanelController(app: dynAccountsHost)
            dynMenu.loadViewIfNeeded()
            dynMenu.selectTab(1, persist: false); pump()
            let dynMenuQuotaTexts = allTextValues(dynMenu.quotaGroupsContainer)
            check(dynMenuQuotaTexts.contains("Gemini") && dynMenuQuotaTexts.contains("Claude/GPT") && !dynMenuQuotaTexts.contains(where: { $0.contains("Argon") || $0.contains("Carbon") || $0.contains("周期未知") }), "Ultra menu quota tab omits Argon, Carbon, and 周期未知")
            dynMenu.selectTab(2, persist: false); pump()
            if let ultraCard = dynMenu.accountsCardsStack.arrangedSubviews.compactMap({ $0 as? MenuExpandableAccountCardView }).first {
                let ultraCardTexts = allTextValues(ultraCard.detailContainer)
                check(!ultraCardTexts.contains(where: { $0.contains("Argon") || $0.contains("Carbon") || $0.contains("周期未知") }), "Ultra menu account card omits Argon, Carbon, and 周期未知")
            } else {
                check(false, "Expected Ultra MenuExpandableAccountCardView")
            }
        }

        // Verify debug-port-missing status, menu panel & overview safe relaunch guidance UI, and safeRelaunchAntigravityForDebug flow
        do {
            let debugStatus = LiveStatus(["mode": "debug-port-missing"])
            check(debugStatus.title == "未开启调试端口", "LiveStatus debug-port-missing title must be 未开启调试端口 (got \(debugStatus.title))")
            check(debugStatus.color == .systemOrange, "LiveStatus debug-port-missing color must be .systemOrange")
            check(debugStatus.isConnected == false, "LiveStatus debug-port-missing isConnected must be false")

            let prevStatus = assistant.statusValue
            let prevReachable = assistant.reachable
            assistant.reachable = true
            assistant.statusValue = LiveStatus(["mode": "connected", "windows": 1, "entries": 4300])

            let dbgStatusBtn = NSButton(frame: NSRect(x: 0, y: 0, width: 22, height: 22))
            assistant.updateStatusItemState(buttonOverride: dbgStatusBtn)
            check(dbgStatusBtn.subviews.first(where: { $0.identifier?.rawValue == "status-item-attention-dot" })?.isHidden == true, "Menu bar attention dot must stay hidden when connected")

            let dbgMenu = MenuPanelController(app: assistant)
            let dbgPanelHost = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            dbgPanelHost.contentViewController = dbgMenu
            dbgMenu.loadViewIfNeeded()
            dbgMenu.syncFromAssistant(); pump()
            check(dbgMenu.debugPortBannerBox.isHidden == true && dbgMenu.safeRelaunchBtn.isHidden == true, "MenuPanel must hide debugPortBannerBox and safeRelaunchBtn when connected")
            check(dbgMenu.openAntigravityBtn.isHidden == false && dbgMenu.openAntigravityBtn.title == "打开 Antigravity", "MenuPanel openAntigravityBtn must remain visible and intact when connected")

            let dbgOverview = DashboardPage(app: assistant)
            dbgOverview.view.frame = NSRect(x: 0, y: 0, width: 920, height: 700)
            dbgOverview.update(); pump()
            check(dbgOverview.debugPortBannerBox.isHidden == true && dbgOverview.safeRelaunchButton.isHidden == true, "DashboardPage must hide debugPortBannerBox and safeRelaunchButton when connected")

            assistant.statusValue = LiveStatus(["mode": "debug-port-missing", "running": true])
            assistant.updateStatusItemState(buttonOverride: dbgStatusBtn)
            check(dbgStatusBtn.subviews.first(where: { $0.identifier?.rawValue == "status-item-attention-dot" })?.isHidden == false, "Menu bar attention dot must appear in amber orange when mode is debug-port-missing")
            check(dbgStatusBtn.image?.isTemplate == true, "Base menu bar icon must remain a template image while showing attention dot")
            dbgMenu.syncFromAssistant(); pump()
            dbgPanelHost.setContentSize(dbgMenu.preferredContentSize)
            dbgPanelHost.contentView?.layoutSubtreeIfNeeded(); pump()
            check(dbgMenu.debugPortBannerBox.isHidden == false && dbgMenu.safeRelaunchBtn.isHidden == false, "MenuPanel must display debugPortBannerBox and safeRelaunchBtn in debug-port-missing mode")
            check(dbgMenu.safeRelaunchBtn.title == "安全重启以连接", "MenuPanel safeRelaunchBtn title must match requirement")
            check(dbgMenu.safeRelaunchBtn.bezelColor == nil && dbgMenu.safeRelaunchBtn.intrinsicContentSize.height == 24, "MenuPanel safeRelaunchBtn must use compact 24pt translucent glass style without heavy blue fill")
            check(dbgMenu.safeRelaunchBtn.toolTip == nil, "MenuPanel safeRelaunchBtn must not set tooltip")
            check(dbgMenu.openAntigravityBtn.isHidden == false && dbgMenu.openAntigravityBtn.title == "打开 Antigravity", "MenuPanel openAntigravityBtn must remain unaffected in debug-port-missing mode")
            let dbgMenuTexts = allTextValues(dbgMenu.debugPortBannerBox)
            check(dbgMenuTexts.contains("未开启调试端口") && dbgMenuTexts.contains(where: { $0.contains("调试端口") }), "MenuPanel debug banner must present clear cause copy")

            dbgOverview.update(); pump()
            dbgOverview.view.layoutSubtreeIfNeeded(); pump()
            check(dbgOverview.debugPortBannerBox.isHidden == false && dbgOverview.safeRelaunchButton.isHidden == false, "DashboardPage must display debugPortBannerBox and safeRelaunchButton in debug-port-missing mode")
            check(dbgOverview.safeRelaunchButton.bezelColor == nil && dbgOverview.safeRelaunchButton.intrinsicContentSize.height == 24, "DashboardPage safeRelaunchButton must use compact 24pt glass style without heavy blue fill")
            check(dbgOverview.safeRelaunchButton.title == "安全重启以连接", "DashboardPage safeRelaunchButton title must match requirement")
            check(dbgOverview.safeRelaunchButton.toolTip == nil, "DashboardPage safeRelaunchButton must not set tooltip")
            let dbgOverviewTexts = allTextValues(dbgOverview.debugPortBannerBox)
            check(dbgOverviewTexts.contains("未开启调试端口") && dbgOverviewTexts.contains(where: { $0.contains("调试端口") }), "DashboardPage debug banner must present clear cause copy")

            check(Assistant.remoteDebuggingArguments == ["--remote-debugging-port=0"], "Cold launch and relaunch must inject --remote-debugging-port=0")

            // Test safeRelaunchAntigravityForDebug direct execution (no secondary confirmation modal or forced main window pop), graceful exit + relaunch path, and timeout path
            var simulatedRunning = true
            var terminateCalls = 0
            let opensBeforeMenuClick = assistant.openedApplications
            let mainWinVisibleBeforeMenuClick = assistant.window?.isVisible == true
            assistant.setSafeRelaunchTestingHooks(SafeRelaunchTestingHooks(
                isRunning: { simulatedRunning },
                terminate: {
                    terminateCalls += 1
                    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(30)) {
                        simulatedRunning = false
                    }
                },
                timeoutSeconds: 2.0,
                pollIntervalMilliseconds: 20
            ))
            dbgMenu.safeRelaunchBtn.performClick(nil)
            check(assistant.isSafeRelaunchInFlight == true, "Safe relaunch must mark in-flight immediately after click")
            dbgMenu.syncDebugPortBanner()
            dbgOverview.syncDebugPortBanner()
            check(dbgMenu.safeRelaunchBtn.title == "正在安全重启…" && dbgMenu.safeRelaunchBtn.isEnabled == false, "Menu banner safe relaunch button must show busy state while relaunch is in flight")
            check(dbgOverview.safeRelaunchButton.title == "正在安全重启…" && dbgOverview.safeRelaunchButton.isEnabled == false, "Overview banner safe relaunch button must show busy state while relaunch is in flight")
            waitUntil(description: "safeRelaunchAntigravityForDebug direct menu banner execution") {
                assistant.openedApplications == opensBeforeMenuClick + 1 && !assistant.isSafeRelaunchInFlight
            }
            dbgMenu.syncDebugPortBanner()
            dbgOverview.syncDebugPortBanner()
            check(dbgMenu.safeRelaunchBtn.title == "安全重启以连接" && dbgMenu.safeRelaunchBtn.isEnabled == true, "Menu banner safe relaunch button must restore enabled state after completion")
            check(terminateCalls == 1 && assistant.openedApplications == opensBeforeMenuClick + 1, "Menu banner safe relaunch must directly terminate gracefully and reopen Antigravity without a redundant modal alert")
            check((assistant.window?.isVisible == true) == mainWinVisibleBeforeMenuClick, "Menu banner safe relaunch must not force-open the main window")

            simulatedRunning = true
            let opensBeforeSafeConfirm = assistant.openedApplications
            assistant.setSafeRelaunchTestingHooks(SafeRelaunchTestingHooks(
                isRunning: { simulatedRunning },
                terminate: {
                    terminateCalls += 1
                    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(40)) {
                        simulatedRunning = false
                    }
                },
                timeoutSeconds: 2.0,
                pollIntervalMilliseconds: 20
            ))
            dbgOverview.safeRelaunchButton.performClick(nil)
            waitUntil(description: "safeRelaunchAntigravityForDebug graceful exit and relaunch") {
                assistant.openedApplications == opensBeforeSafeConfirm + 1
            }
            check(terminateCalls == 2 && assistant.openedApplications == opensBeforeSafeConfirm + 1, "Overview safe relaunch must terminate gracefully and reopen Antigravity with --remote-debugging-port=0")

            // Clicking openAntigravity while in debug-port-missing must route through safeRelaunchAntigravityForDebug instead of focusing the non-debug instance
            assistant.statusValue = LiveStatus(["mode": "debug-port-missing", "running": true])
            simulatedRunning = true
            let opensBeforeOpenBtnInDebugMissing = assistant.openedApplications
            assistant.setSafeRelaunchTestingHooks(SafeRelaunchTestingHooks(
                isRunning: { simulatedRunning },
                terminate: {
                    terminateCalls += 1
                    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(30)) {
                        simulatedRunning = false
                    }
                },
                timeoutSeconds: 2.0,
                pollIntervalMilliseconds: 20
            ))
            assistant.openAntigravity()
            waitUntil(description: "openAntigravity in debug-port-missing triggers safe relaunch") {
                assistant.openedApplications == opensBeforeOpenBtnInDebugMissing + 1
            }
            check(terminateCalls == 3 && assistant.openedApplications == opensBeforeOpenBtnInDebugMissing + 1, "openAntigravity during debug-port-missing must execute safe relaunch instead of silently activating the non-debug app")

            // Stale debug-port-missing status after Antigravity already quit must launch directly without terminating/timing out
            assistant.statusValue = LiveStatus(["mode": "debug-port-missing", "running": true])
            let opensBeforeStaleOpen = assistant.openedApplications
            assistant.setSafeRelaunchTestingHooks(SafeRelaunchTestingHooks(
                isRunning: { false },
                terminate: { terminateCalls += 1 }
            ))
            assistant.openAntigravity()
            check(terminateCalls == 3 && assistant.openedApplications == opensBeforeStaleOpen + 1, "openAntigravity with stale debug-port-missing when Antigravity is not running must launch directly without relaunch loop")

            // Timeout path: Antigravity stays running past timeout, must report manual quit guidance and never reopen or force-kill
            var stuckRunning = true
            let opensBeforeTimeout = assistant.openedApplications
            assistant.showMessage("", error: false)
            assistant.setSafeRelaunchTestingHooks(SafeRelaunchTestingHooks(
                isRunning: { stuckRunning },
                terminate: { terminateCalls += 1 },
                timeoutSeconds: 0.2,
                pollIntervalMilliseconds: 20
            ))
            assistant.safeRelaunchAntigravityForDebug()
            waitUntil(description: "safeRelaunchAntigravityForDebug timeout guidance") {
                assistant.lastOperationError?.contains("手动退出") == true
            }
            stuckRunning = false
            check(assistant.openedApplications == opensBeforeTimeout, "Safe relaunch timeout must not reopen Antigravity while still running")
            assistant.showMessage("", error: false)

            // P1-02: Wait for lingering Antigravity helper/language_server subprocesses before relaunching, and retry transient LaunchServices open failures
            var mainAppAlive = true
            var helperSubprocessAlive = true
            var subprocPollsWhileMainExited = 0
            var launchAttemptsSeen: [Int] = []
            let opensBeforeSubprocDrain = assistant.openedApplications
            assistant.setSafeRelaunchTestingHooks(SafeRelaunchTestingHooks(
                isRunning: { mainAppAlive },
                hasSubprocesses: {
                    if !mainAppAlive && helperSubprocessAlive {
                        subprocPollsWhileMainExited += 1
                        if subprocPollsWhileMainExited >= 2 {
                            helperSubprocessAlive = false
                        }
                    }
                    return helperSubprocessAlive
                },
                terminate: {
                    mainAppAlive = false
                },
                relaunchAttempt: { attempt, done in
                    launchAttemptsSeen.append(attempt)
                    // Simulate transient LaunchServices rejection on attempt 1 while old job finishes tearing down
                    done(attempt >= 2)
                },
                timeoutSeconds: 2.0,
                pollIntervalMilliseconds: 15,
                relaunchRetryDelayMilliseconds: 15
            ))
            assistant.safeRelaunchAntigravityForDebug()
            check(assistant.openedApplications == opensBeforeSubprocDrain, "Safe relaunch must wait for lingering subprocesses before reopening")
            waitUntil(description: "safeRelaunchAntigravityForDebug subprocess drain and retry relaunch") {
                assistant.openedApplications == opensBeforeSubprocDrain + 1
            }
            check(subprocPollsWhileMainExited >= 2, "Safe relaunch must poll subprocess liveness after main app exits (polls=\(subprocPollsWhileMainExited))")
            check(launchAttemptsSeen == [1, 2], "Safe relaunch must retry transient launch failure before succeeding (attempts=\(launchAttemptsSeen))")

            // F-03: Exhausted safe relaunch failure must use safe-relaunch error copy (never misleading "Account switched")
            assistant.showMessage("", error: false)
            var failedAttempts = 0
            assistant.setSafeRelaunchTestingHooks(SafeRelaunchTestingHooks(
                isRunning: { false },
                hasSubprocesses: { false },
                terminate: {},
                relaunchAttempt: { _, done in
                    failedAttempts += 1
                    done(false)
                },
                timeoutSeconds: 1.0,
                pollIntervalMilliseconds: 10,
                relaunchRetryDelayMilliseconds: 10
            ))
            assistant.safeRelaunchAntigravityForDebug()
            waitUntil(description: "safeRelaunchAntigravityForDebug exhausted failure message") {
                assistant.lastOperationError?.contains("未能自动重新打开 Antigravity") == true
            }
            check(failedAttempts == 3, "Safe relaunch must try 3 times before reporting failure (got \(failedAttempts))")
            check(!(assistant.lastOperationError?.contains("账号已切换") ?? false), "Safe relaunch failure must not claim account was switched: \(assistant.lastOperationError ?? "")")
            assistant.showMessage("", error: false)
            assistant.setSafeRelaunchTestingHooks(nil)

            // P2-03: Switching global language while in debug-port-missing never alters debug-port-missing when HUD is enabled
            let dbgLangHost = Assistant(state: state.appendingPathComponent("dbg-lang-host"))
            dbgLangHost.configuration = try ConfigurationStore(state: dbgLangHost.state)
            dbgLangHost.bridge = BackendBridge(resources: state, state: dbgLangHost.state)
            dbgLangHost.reachable = true
            let dbgHudOn = true
            var dbgCurrentLang = "zh-Hans"
            dbgLangHost.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "language_set" {
                    dbgCurrentLang = payload["language"] as? String ?? "zh-Hans"
                }
                if cmd == "language_set" || cmd == "status" {
                    let resolved = dbgCurrentLang == "en" ? "en" : "zh-Hans"
                    return ["ok": true, "status": ["mode": "debug-port-missing", "running": true, "hudEnabled": dbgHudOn, "configuredLanguage": dbgCurrentLang, "locale": resolved], "tasks": [], "taskRevision": 0]
                }
                return ["ok": true]
            }
            dbgLangHost.configuration.value.hudEnabled = true
            dbgLangHost.statusValue = LiveStatus(["mode": "debug-port-missing", "running": true, "hudEnabled": true, "configuredLanguage": "zh-Hans", "locale": "zh-Hans"])
            dbgLangHost.setGlobalLanguage("en")
            check(dbgLangHost.statusValue.mode == "debug-port-missing", "P2-03: setGlobalLanguage(en) with HUD enabled must preserve debug-port-missing synchronously")
            pump()
            check(dbgLangHost.statusValue.mode == "debug-port-missing", "P2-03: debug-port-missing must remain steady after language_set reply when HUD is enabled")
            _ = L10n.shared.setLanguage("zh-Hans", notify: true); pump()

            // Connection restored -> banners hide
            assistant.statusValue = LiveStatus(["mode": "connected", "windows": 1, "entries": 4300])
            dbgMenu.syncFromAssistant(); pump()
            dbgOverview.update(); pump()
            check(dbgMenu.debugPortBannerBox.isHidden == true && dbgMenu.safeRelaunchBtn.isHidden == true, "MenuPanel safe relaunch banner must hide once connected")
            check(dbgOverview.debugPortBannerBox.isHidden == true && dbgOverview.safeRelaunchButton.isHidden == true, "DashboardPage safe relaunch banner must hide once connected")

            // English locale check for debug-port-missing
            _ = L10n.shared.setLanguage("en", notify: false)
            let enDebugStatus = LiveStatus(["mode": "debug-port-missing"])
            check(enDebugStatus.title == "Debug Port Not Enabled", "English LiveStatus debug-port-missing title mismatch (got \(enDebugStatus.title))")
            _ = L10n.shared.setLanguage("zh-Hans", notify: false)

            assistant.statusValue = prevStatus
            assistant.reachable = prevReachable
            dbgPanelHost.orderOut(nil)

            // Startup launch action & reopen launch action
            check(
                Assistant.startupLaunchAction(launchAntigravityOnStart: true, loginLaunch: false, restartedAfterUpdate: false, launchedByAntigravity: false) == .launchAntigravityInBackground &&
                Assistant.startupLaunchAction(launchAntigravityOnStart: false, loginLaunch: false, restartedAfterUpdate: false, launchedByAntigravity: false) == .showMainPanel &&
                Assistant.startupLaunchAction(launchAntigravityOnStart: true, loginLaunch: true, restartedAfterUpdate: false, launchedByAntigravity: false) == .stayInMenuBar &&
                Assistant.startupLaunchAction(launchAntigravityOnStart: true, loginLaunch: false, restartedAfterUpdate: true, launchedByAntigravity: false) == .showMainPanel &&
                Assistant.startupLaunchAction(launchAntigravityOnStart: true, loginLaunch: false, restartedAfterUpdate: false, launchedByAntigravity: true) == .stayInMenuBar,
                "startupLaunchAction must respect manual launch vs login/update/legacy flags"
            )
            check(
                Assistant.reopenLaunchAction(launchAntigravityOnStart: true, hasVisibleMainWindow: false, isAntigravityRunning: false) == .launchAntigravityInBackground &&
                Assistant.reopenLaunchAction(launchAntigravityOnStart: false, hasVisibleMainWindow: false, isAntigravityRunning: false) == .showMainPanel &&
                Assistant.reopenLaunchAction(launchAntigravityOnStart: true, hasVisibleMainWindow: true, isAntigravityRunning: false) == .showMainPanel &&
                Assistant.reopenLaunchAction(launchAntigravityOnStart: true, hasVisibleMainWindow: false, isAntigravityRunning: true) == .showMainPanel,
                "reopenLaunchAction must launch Antigravity directly only when enabled, GravityBox main window is hidden, and Antigravity is not running"
            )
        }

        // Unpriced / partial pricing UI decoupling, model badges, and PricingSyncSheet variant folding (zh-Hans & en)
        do {
            let partialHost = Assistant(state: state.appendingPathComponent("partial-pricing-ui"))
            partialHost.configuration = try ConfigurationStore(state: partialHost.state)
            partialHost.bridge = BackendBridge(resources: state, state: partialHost.state)
            partialHost.reachable = true
            let sampleModels: [[String: Any]] = [
                ["model": "gemini-5-nova", "totalTokens": 12_100_000, "promptTokens": 11_000_000, "candidatesTokens": 100_000, "cachedTokens": 1_000_000, "requestCount": 58, "estimatedUsd": 0.0, "priced": false, "partiallyPriced": false, "unpricedTokens": 12_100_000],
                ["model": "gemini-4-hydrogen", "totalTokens": 11_000_000, "promptTokens": 1_000_000, "candidatesTokens": 100_000, "cachedTokens": 9_900_000, "requestCount": 69, "estimatedUsd": 3.16, "priced": true, "partiallyPriced": false, "unpricedTokens": 0, "pricingStatus": "confirmed"]
            ]
            partialHost.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "dashboard_summary" {
                    return [
                        "ok": true,
                        "accounts": [
                            "activeName": "Alex", "activeEmail": "alex@example.invalid", "activeTier": "ULTRA",
                            "liveAccountEmail": "alex@example.invalid", "isLiveVerified": true,
                            "quotaGroups": [
                                ["id": "gemini", "displayName": "Gemini", "fiveHourRemaining": 94, "weeklyRemaining": 88]
                            ]
                        ],
                        "usage": [
                            "todayTokens": 23_100_000, "totalTokens": 4_730_000_000, "estimatedUsd": 3.16, "allTimeEstimatedUsd": 930.70,
                            "requestCount": 127, "totalRequestCount": 38964,
                            "todayPricedModels": 1, "todayUnpricedModels": 1, "pricedModels": 2, "unpricedModels": 1,
                            "databasesScanned": 10, "databasesDiscovered": 10, "availability": "complete",
                            "todayByModel": sampleModels, "todayHourly": []
                        ]
                    ]
                }
                if cmd == "usage_summary" {
                    return [
                        "ok": true, "period": payload["period"] as? String ?? "all", "snapshotId": "partial-snap-1",
                        "summary": [
                            "totalTokens": 4_730_000_000, "promptTokens": 100_000_000, "cachedTokens": 4_600_000_000, "candidatesTokens": 30_000_000,
                            "requestCount": 38964, "estimatedUsd": 930.70, "pricedModels": 2, "unpricedModels": 1,
                            "databasesScanned": 10, "databasesDiscovered": 10, "availability": "complete", "lastScannedAt": Date().timeIntervalSince1970
                        ],
                        "byModel": sampleModels, "models": sampleModels, "dailyTrends": [], "todayHourly": []
                    ]
                }
                return ["ok": true]
            }

            _ = L10n.shared.setLanguage("zh-Hans", notify: true); pump()
            let partialWindow = makeHeadlessHostWindow(width: 960, height: 640)
            partialHost.window = partialWindow
            let partialOverview = DashboardPage(app: partialHost)
            let partialUsage = UsagePage(app: partialHost)
            let ovBox = NSView(frame: NSRect(x: 0, y: 0, width: 880, height: 580))
            ovBox.addSubview(partialOverview.view); pin(partialOverview.view, to: ovBox)
            partialWindow.contentView = ovBox
            partialOverview.fetch(); pump()
            ovBox.layoutSubtreeIfNeeded(); pump()

            check(partialOverview.usageMetric.stringValue == "$3.16", "Partial overview KPI must show pure USD without prefix: \(partialOverview.usageMetric.stringValue)")
            check(partialOverview.costMetricCard?.statusBadge?.isHidden == false && partialOverview.costMetricCard?.statusBadge?.title == "部分计价", "Overview cost card must display 部分计价 status badge")
            check(partialOverview.usageDetail.stringValue == "含 1 款待定价 · 累计部分 $930.70", "Overview cost detail must surface pending count and partial total: \(partialOverview.usageDetail.stringValue)")
            let zhCostNatW = (partialOverview.usageMetric.stringValue as NSString).size(withAttributes: [.font: partialOverview.usageMetric.font!]).width
            check(partialOverview.usageMetric.bounds.width + 1.0 >= ceil(zhCostNatW), "Overview pure USD value must not truncate (\(partialOverview.usageMetric.bounds.width) < \(zhCostNatW))")
            let bentoTexts = allTextValues(partialOverview.bentoRightStack)
            check(bentoTexts.contains("待定价"), "Overview bento active models must show 待定价 pill for unpriced model: \(bentoTexts)")

            let usgBox = NSView(frame: NSRect(x: 0, y: 0, width: 880, height: 580))
            usgBox.addSubview(partialUsage.view); pin(partialUsage.view, to: usgBox)
            partialWindow.contentView = usgBox
            partialUsage.fetch(force: true); pump()
            usgBox.layoutSubtreeIfNeeded(); pump()
            check(partialUsage.usdMetric.stringValue == "$930.70", "UsagePage KPI must show pure USD without prefix: \(partialUsage.usdMetric.stringValue)")
            check(!partialUsage.costStatusBadge.isHidden && partialUsage.costStatusBadge.title == "部分计价", "UsagePage cost card must show 部分计价 pill")
            check(!partialUsage.usdDetail.isHidden && partialUsage.usdDetail.stringValue.contains("含 1 款待定价模型"), "UsagePage usdDetail must explain pending model: \(partialUsage.usdDetail.stringValue)")

            let partialMenu = partialHost.ensureMenuPanelController()
            let partialPanelHost = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            partialPanelHost.contentViewController = partialMenu
            partialMenu.selectTab(0, persist: false); partialMenu.panelWillOpen(); pump()
            partialPanelHost.setContentSize(partialMenu.preferredContentSize); partialPanelHost.contentView?.layoutSubtreeIfNeeded(); pump()
            check(partialMenu.costTile.valueLabel.stringValue == "$930.70", "MenuPanel costTile must display pure $930.70 without prefix: \(partialMenu.costTile.valueLabel.stringValue)")
            check(!partialMenu.costTile.statusBadge.isHidden && partialMenu.costTile.statusBadge.title == "部分", "MenuPanel costTile must show 部分 status badge")
            check(partialMenu.usageFooterLabel.stringValue.contains("1 款模型待定价"), "MenuPanel footer must note pending models: \(partialMenu.usageFooterLabel.stringValue)")
            let menuCostNatW = (partialMenu.costTile.valueLabel.stringValue as NSString).size(withAttributes: [.font: partialMenu.costTile.valueLabel.font!]).width
            check(partialMenu.costTile.valueLabel.bounds.width + 1.0 >= ceil(menuCostNatW), "MenuPanel pure USD value must not truncate (\(partialMenu.costTile.valueLabel.bounds.width) < \(menuCostNatW))")
            let menuModelsTexts = allTextValues(partialMenu.modelsListStack)
            check(menuModelsTexts.contains("待定价"), "MenuPanel models list must show 待定价 badge on unpriced row: \(menuModelsTexts)")

            // PricingSyncSheetController variant folding check (5 Neon/Nova variants -> 1 card + unified banner + subtitle)
            let foldedSheet = PricingSyncSheetController(app: partialHost)
            foldedSheet.show(in: partialWindow, payload: [
                "synced": true,
                "status": ["lastCheckAt": 1794539910722.0, "modelCount": 2],
                "unpricedLiveModels": [
                    ["key": "gemini-5-nova-high", "displayName": "Gemini 5 Nova (High)", "disabled": false],
                    ["key": "gemini-5-nova-xhigh", "displayName": "Gemini 5 Nova (XHigh)", "disabled": false],
                    ["key": "gemini-5-nova-medium", "displayName": "Gemini 5 Nova (Medium)", "disabled": false],
                    ["key": "gemini-5-nova-low", "displayName": "Gemini 5 Nova (Low)", "disabled": false],
                    ["key": "gemini-pro-orchestrator-nova", "displayName": "Orchestrator (Nova)", "disabled": false],
                ],
                "prices": [
                    "gemini-4-hydrogen": ["input": 1.5, "output": 7.5, "cached": 0.075]
                ],
                "pricingStatus": ["gemini-4-hydrogen": "confirmed"],
                "modelCatalogState": ["gemini-4-hydrogen": ["availability": "available", "displayName": "Gemini 4 Hydrogen"]],
            ])
            pump()
            check(foldedSheet.summaryPill.title.hasSuffix("· 2 款"), "Folded PricingSyncSheet must count grouped unpriced + priced as 2: \(foldedSheet.summaryPill.title)")
            check(foldedSheet.renderedSummaryLines.count == 2, "5 Nova variants must fold into 1 unpriced group + 1 priced card (got \(foldedSheet.renderedSummaryLines.count))")
            let foldedZhTexts = allTextValues(foldedSheet.sheet.contentView!)
            check(foldedZhTexts.contains("涵盖变体：Low · Medium · High · XHigh · Orchestrator"), "Folded group card must list combined variants: \(foldedZhTexts)")

            // Non-Gemini / standalone orchestrator rows must never fabricate gemini-4-<codename>; sibling matching + hostOrder must work cleanly
            let standaloneNonGeminiOrch = PricingSyncSheetController.groupUnpricedLiveModels([
                ["key": "gemini-pro-orchestrator-opus", "displayName": "Orchestrator (Opus)", "disabled": false],
                ["key": "gemini-flash-worker-agy", "displayName": "Orchestrator (Claude Opus 6)", "disabled": false],
            ])
            check(standaloneNonGeminiOrch.count == 2, "Standalone non-Gemini orchestrators remain distinct without fabricating gemini-4-*")
            check(standaloneNonGeminiOrch[0].key == "gemini-pro-orchestrator-opus" && standaloneNonGeminiOrch[0].displayName == "Orchestrator (Opus)", "Must not fabricate gemini-4-opus for unmatched Opus orchestrator (got \(standaloneNonGeminiOrch[0]))")
            check(standaloneNonGeminiOrch[1].key == "gemini-flash-worker-agy" && standaloneNonGeminiOrch[1].displayName == "Orchestrator (Claude Opus 6)", "Must preserve canonical key/displayName for unmatched Claude Opus orchestrator (got \(standaloneNonGeminiOrch[1]))")

            let pairedNonGeminiOrch = PricingSyncSheetController.groupUnpricedLiveModels([
                ["key": "claude-opus-6-high", "displayName": "Claude Opus 6 (High)", "disabled": false, "hostOrder": 2],
                ["key": "gemini-flash-worker-agy", "displayName": "Claude Opus 6 (Orchestrator)", "disabled": false, "hostOrder": 2],
                ["key": "gemini-5-zephyr-extra", "displayName": "Gemini 5 Zephyr (Extra)", "disabled": false, "hostOrder": 0],
            ])
            check(pairedNonGeminiOrch.count == 2, "Paired non-Gemini orchestrator folds into its sibling while respecting hostOrder")
            check(pairedNonGeminiOrch[0].key == "gemini-5-zephyr" && pairedNonGeminiOrch[0].displayName == "Gemini 5 Zephyr" && pairedNonGeminiOrch[0].variants == ["Extra"], "Unpriced grouping honors backend hostOrder and -extra variant (got \(pairedNonGeminiOrch[0]))")
            check(pairedNonGeminiOrch[1].key == "claude-opus-6" && pairedNonGeminiOrch[1].displayName == "Claude Opus 6" && pairedNonGeminiOrch[1].variants == ["High", "Orchestrator"], "Non-Gemini orchestrator folds into matching Claude sibling cleanly (got \(pairedNonGeminiOrch[1]))")

            let customHostOrder = PricingSyncSheetController.sortCurrentPlanKeys(
                ["gemini-4-neon", "gemini-4-zephyr", "claude-opus-5-5"],
                catalogState: [
                    "gemini-4-zephyr": ["availability": "available", "hostOrder": 0],
                    "claude-opus-5-5": ["availability": "available", "hostOrder": 1],
                    "gemini-4-neon": ["availability": "available", "hostOrder": 2],
                ]
            )
            check(customHostOrder == ["gemini-4-zephyr", "claude-opus-5-5", "gemini-4-neon"], "sortCurrentPlanKeys must follow backend hostOrder without hardcoded codename precedence (got \(customHostOrder))")

            _ = L10n.shared.setLanguage("en", notify: true); pump()
            let enPartialOverview = DashboardPage(app: partialHost)
            let enPartialUsage = UsagePage(app: partialHost)
            let enPartialMenu = MenuPanelController(app: partialHost)
            let enOvBox = NSView(frame: NSRect(x: 0, y: 0, width: 880, height: 580))
            enOvBox.addSubview(enPartialOverview.view); pin(enPartialOverview.view, to: enOvBox)
            partialWindow.contentView = enOvBox
            enPartialOverview.fetch(); pump()
            enOvBox.layoutSubtreeIfNeeded(); pump()

            let enUsgBox = NSView(frame: NSRect(x: 0, y: 0, width: 880, height: 580))
            enUsgBox.addSubview(enPartialUsage.view); pin(enPartialUsage.view, to: enUsgBox)
            partialWindow.contentView = enUsgBox
            enPartialUsage.fetch(force: true); pump()
            enUsgBox.layoutSubtreeIfNeeded(); pump()

            partialPanelHost.contentViewController = enPartialMenu
            enPartialMenu.selectTab(0, persist: false); enPartialMenu.panelWillOpen(); pump()
            partialPanelHost.setContentSize(enPartialMenu.preferredContentSize); partialPanelHost.contentView?.layoutSubtreeIfNeeded(); pump()

            check(enPartialOverview.costMetricCard?.statusBadge?.title == "Partial" && enPartialOverview.usageMetric.stringValue == "$3.16", "English Overview partial card must keep pure USD and Partial pill")
            check(!enPartialMenu.costTile.statusBadge.isHidden && enPartialMenu.costTile.statusBadge.title == "Partial" && enPartialMenu.costTile.valueLabel.stringValue == "$930.70", "English MenuPanel costTile must keep pure USD and Partial pill")
            check(!enPartialUsage.costStatusBadge.isHidden && enPartialUsage.costStatusBadge.title == "Partial" && enPartialUsage.usdMetric.stringValue == "$930.70", "English UsagePage cost must keep pure USD and Partial pill")
            let foldedEnTexts = allTextValues(foldedSheet.sheet.contentView!)
            check(foldedEnTexts.contains("Includes variants: Low · Medium · High · XHigh · Orchestrator"), "English folded group card must localize variants list: \(foldedEnTexts)")
            let partialEnLeaks = (allTextValues(enOvBox) + allTextValues(enUsgBox) + allTextValues(enPartialMenu.view) + foldedEnTexts)
                .filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil }
            check(partialEnLeaks.isEmpty, "English partial-pricing views must not leak Chinese characters: \(partialEnLeaks)")

            foldedSheet.closeSheet(); waitForSheetDetach(on: partialWindow, description: "Folded PricingSyncSheetController to detach")
            partialPanelHost.orderOut(nil)
            partialWindow.orderOut(nil)
            _ = L10n.shared.setLanguage("zh-Hans", notify: true); pump()
        }

        // Backup account stale quota refresh sync between Main App (AccountsPage) and Menu Bar (MenuPanelController)
        do {
            let syncHost = Assistant(state: state.appendingPathComponent("quota-menu-sync-host"))
            syncHost.configuration = try ConfigurationStore(state: syncHost.state)
            syncHost.bridge = BackendBridge(resources: state, state: syncHost.state)
            syncHost.reachable = true
            let nowTs = Date().timeIntervalSince1970
            let staleTs = nowTs - 1800
            let activeAcc: [String: Any] = [
                "id": "acc-main",
                "email": "main@example.invalid",
                "name": "MainUser",
                "subscription_tier": "PRO",
                "quota_last_updated": Int(nowTs),
                "quota": ["last_updated": nowTs, "subscription_tier": "PRO"],
                "quotaGroups": [
                    [
                        "key": "gemini",
                        "displayName": "Gemini",
                        "summaryLabel": "Gemini",
                        "brands": ["gemini"],
                        "isStandalone": false,
                        "availability": "available",
                        "quotaState": "known",
                        "windows": [
                            ["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.90, "stale": false, "resetCountdown": "4 小时 10 分后重置"],
                            ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.85, "stale": false, "resetCountdown": "5 天 2 小时后重置"]
                        ]
                    ]
                ]
            ]
            let makeBackupAccount: (_ stale5h: Bool, _ staleWeekly: Bool, _ known5h: Bool, _ ts: Double, _ rev: String) -> [String: Any] = { stale5h, staleWeekly, known5h, ts, rev in
                [
                    "id": "acc-backup",
                    "email": "backup@example.invalid",
                    "name": "BackupUser",
                    "subscription_tier": "PRO",
                    "revision": rev,
                    "quota_last_updated": Int(ts),
                    "quota": ["last_updated": ts, "subscription_tier": "PRO"],
                    "quotaGroups": [
                        [
                            "key": "gemini",
                            "displayName": "Gemini",
                            "summaryLabel": "Gemini",
                            "brands": ["gemini"],
                            "isStandalone": false,
                            "availability": "available",
                            "quotaState": (stale5h && staleWeekly) ? "stale" : "known",
                            "windows": [
                                [
                                    "id": "5h",
                                    "period": "5h",
                                    "label": "5 小时",
                                    "known": known5h,
                                    "remaining": known5h ? 0.88 : NSNull(),
                                    "stale": stale5h,
                                    "resetCountdown": known5h ? "4 小时 30 分后重置" : ""
                                ],
                                [
                                    "id": "weekly",
                                    "period": "weekly",
                                    "label": "每周",
                                    "known": true,
                                    "remaining": 0.92,
                                    "stale": staleWeekly,
                                    "resetCountdown": "6 天 1 小时后重置"
                                ]
                            ]
                        ]
                    ]
                ]
            }

            var currentBackup = makeBackupAccount(true, true, false, staleTs, "rev-stale:ready")
            var currentPoolRev = "pool-rev-1"
            syncHost.statusValue = LiveStatus(["running": true, "runningChannel": "stable", "liveAccountEmail": "main@example.invalid", "accountsRevision": currentPoolRev])
            syncHost.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "account_list" {
                    return [
                        "ok": true,
                        "activeId": "acc-main",
                        "currentAccountId": "acc-main",
                        "accounts": [activeAcc, currentBackup],
                        "pendingSwitch": false
                    ]
                }
                if cmd == "quota_refresh" {
                    currentBackup = makeBackupAccount(false, false, true, nowTs, "rev-fresh:ready")
                    currentPoolRev = "pool-rev-2"
                    return [
                        "ok": true,
                        "partial": false,
                        "message": "配额已刷新",
                        "account": currentBackup,
                        "quota": currentBackup["quota"] as Any,
                        "subscription_tier": "PRO"
                    ]
                }
                if cmd == "status" {
                    return [
                        "ok": true,
                        "status": [
                            "mode": "connected",
                            "running": true,
                            "runningChannel": "stable",
                            "liveAccountEmail": "main@example.invalid",
                            "accountsRevision": currentPoolRev
                        ],
                        "tasks": [],
                        "taskRevision": 1
                    ]
                }
                return ["ok": true]
            }

            // 1. Initial stale load into both Main App (AccountsPage) and MenuPanelController (Tab 2 expanded backup card)
            let syncAccountsPage = AccountsPage(app: syncHost)
            syncHost.accountsPage = syncAccountsPage
            let syncMenu = syncHost.ensureMenuPanelController()
            let syncMenuWin = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            syncMenuWin.contentViewController = syncMenu
            syncHost.fetchAccountList(notifyPage: true); pump()
            syncMenu.panelWillOpen(); syncMenu.selectTab(2, persist: true); pump()
            syncMenu.toggleAccountExpanded("acc-backup"); pump()

            let backupCardInMenu = syncMenu.accountsCardsStack.arrangedSubviews.compactMap { $0 as? MenuExpandableAccountCardView }.first { $0.accountId == "acc-backup" }
            check(backupCardInMenu != nil, "Menu accounts tab must mount backup account card")
            check(backupCardInMenu?.quotaRowViews.first?.valueLabel.stringValue == "已过期", "Stale unknown 5h window in menu backup card must initially render 已过期 (got \(backupCardInMenu?.quotaRowViews.first?.valueLabel.stringValue ?? ""))")

            // Verify partial window staleness in Main App collapsed summary (5h fresh, weekly stale -> still marks 已过期)
            currentBackup = makeBackupAccount(false, true, true, staleTs, "rev-partial-stale:ready")
            syncAccountsPage.fetch(["accounts": [activeAcc, currentBackup], "activeId": "acc-main", "pendingSwitch": false]); pump()
            if !syncAccountsPage.isAllCollapsedMode {
                syncAccountsPage.toggleCollapseAllAccounts(); pump()
            }
            let partialCollapsedTexts = allTextValues(syncAccountsPage.cardsStack)
            check(
                partialCollapsedTexts.contains { $0.contains("Gemini 5h 88%") && $0.contains("另有周期已过期") && !$0.contains("88% (已过期)") },
                "Collapsed summary in Main App must disclose separate partial-stale note without mislabeling fresh 5h window as (已过期): \(partialCollapsedTexts)"
            )

            // 2. Simulate in-flight account_list race: old account_list starts while backup is still stale, then backup updates before old account_list returns
            currentBackup = makeBackupAccount(true, true, false, staleTs, "rev-stale:ready")
            syncHost.menuTracking = false
            syncHost.fetchAccountList(notifyPage: true) // in-flight request #1 captures stale snapshot
            check(syncHost.accountListInFlight == true, "First fetchAccountList must mark accountListInFlight")
            currentBackup = makeBackupAccount(false, false, true, nowTs, "rev-fresh:ready")
            syncHost.fetchAccountList(notifyPage: true) // request #2 arrives while #1 is still in flight
            check(syncHost.accountListPendingRefetch == true, "fetchAccountList during in-flight account_list must queue accountListPendingRefetch instead of dropping")
            waitUntil(step: 0.01, description: "queued accountListPendingRefetch to complete") {
                !syncHost.accountListInFlight && !syncHost.accountListPendingRefetch
            }
            pump()
            check(backupCardInMenu?.quotaRowViews.first?.valueLabel.stringValue == "88%", "Queued accountListPendingRefetch must replace stale in-flight payload with fresh 88% in MenuPanelController (got \(backupCardInMenu?.quotaRowViews.first?.valueLabel.stringValue ?? ""))")

            // 2b. Reset backup to stale, then run single-account refresh in Main App while menu popover is closed
            currentBackup = makeBackupAccount(true, true, false, staleTs, "rev-stale-2:ready")
            syncHost.fetchAccountList(notifyPage: true)
            waitUntil(step: 0.01, description: "stale backup reset fetchAccountList to complete") {
                !syncHost.accountListInFlight && !syncHost.accountListPendingRefetch
            }
            pump()
            check(backupCardInMenu?.quotaRowViews.first?.valueLabel.stringValue == "已过期", "Menu backup card must reset to 已过期 before single-account refresh")
            syncHost.refreshSingleAccountQuota(id: "acc-backup")
            waitUntil(step: 0.01, description: "single-account quota refresh and account_list sync to complete") {
                !syncHost.refreshingAccountIds.contains("acc-backup")
                    && !syncHost.accountListInFlight
                    && !syncHost.accountListPendingRefetch
            }
            pump()

            // Verify MenuPanelController and cachedAccounts both reflect the fresh quota without reopening or manual refresh in menu bar
            check(backupCardInMenu?.quotaRowViews.first?.valueLabel.stringValue == "88%", "Menu backup account 5h quota must update from 已过期 to 88% after Main App refresh (got \(backupCardInMenu?.quotaRowViews.first?.valueLabel.stringValue ?? ""))")
            check(!(backupCardInMenu?.quotaRowViews.first?.resetLabel.stringValue.contains("过期") ?? true), "Menu backup account 5h resetLabel must clear 数据已过期 after Main App refresh")
            check(!(backupCardInMenu?.quotaRowViews.last?.resetLabel.stringValue.contains("过期") ?? true), "Menu backup account weekly resetLabel must clear 数据已过期 after Main App refresh")
            let refreshedCollapsedTexts = allTextValues(syncAccountsPage.cardsStack)
            check(refreshedCollapsedTexts.contains { $0.contains("Gemini 5h 88%") && !$0.contains("已过期") }, "Main App collapsed summary must also clear (已过期) after refresh: \(refreshedCollapsedTexts)")

            // 3. Verify opening MenuPanelController on Tab 2 when lastAccountListFetchAt is >= 15s old proactively refetches account_list
            currentBackup = makeBackupAccount(false, false, true, nowTs + 10, "rev-fresh-2:ready")
            if var g = (currentBackup["quotaGroups"] as? [[String: Any]])?.first,
               var ws = g["windows"] as? [[String: Any]], !ws.isEmpty {
                ws[0]["remaining"] = 0.96
                g["windows"] = ws
                currentBackup["quotaGroups"] = [g]
            }
            syncHost.lastAccountListFetchAt = Date(timeIntervalSinceNow: -20)
            syncMenu.panelWillOpen(); pump()
            waitUntil(step: 0.01, description: "MenuPanel reopen account_list refetch to complete") {
                !syncHost.accountListInFlight && !syncHost.accountListPendingRefetch
            }
            check(backupCardInMenu?.quotaRowViews.first?.valueLabel.stringValue == "96%", "Reopening MenuPanelController after 15s staleness window must proactively refetch account_list and render 96% (got \(backupCardInMenu?.quotaRowViews.first?.valueLabel.stringValue ?? ""))")
            syncMenuWin.orderOut(nil)
        }

        // Verify ModelUsageFold merges thinking variants (-low / -high / -xhigh) while preserving -n / -exp-a
        do {
            let folded = ModelUsageFold.foldThinkingVariants([
                ["model": "gemini-4-neon-high", "totalTokens": 1000, "promptTokens": 600, "candidatesTokens": 400, "requestCount": 2, "estimatedUsd": 0.12, "priced": true],
                ["model": "gemini-4-neon-xhigh", "totalTokens": 2500, "promptTokens": 1500, "candidatesTokens": 1000, "requestCount": 3, "estimatedUsd": 0.30, "priced": true],
                ["model": "gemini-4-neon-low", "totalTokens": 500, "promptTokens": 300, "candidatesTokens": 200, "requestCount": 1, "estimatedUsd": 0.06, "priced": true],
                ["model": "gemini-3.8-flash-n", "totalTokens": 800, "promptTokens": 500, "candidatesTokens": 300, "requestCount": 4, "estimatedUsd": 0.04, "priced": true],
            ])
            check(folded.count == 2, "Thinking effort variants of gemini-4-neon must fold into 1 row while keeping -n separate (got \(folded.count))")
            check((folded.first?["model"] as? String) == "gemini-4-neon", "Folded model key must be gemini-4-neon (got \(folded.first?["model"] ?? ""))")
            check(intVal(folded[0], "totalTokens") == 4000, "Folded totalTokens must sum to 4000")
            check(intVal(folded[0], "requestCount") == 6, "Folded requestCount must sum to 6")
            check(abs(doubleVal(folded[0], "estimatedUsd") - 0.48) < 1e-6, "Folded estimatedUsd must sum to 0.48")
            check((folded[1]["model"] as? String) == "gemini-3.8-flash-n", "Non-thinking -n suffix must remain distinct")
        }

        // OPT-08 / OPT-11 / OPT-12 / OPT-16: Claude Fable/Mythos & GPT-6+ safe sorting, MenuPanel warningSummary/outdated footer/15s refresh & keyboard navigation
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let futureHost = Assistant(state: state.appendingPathComponent("opt-future-pricing"))
            futureHost.configuration = try ConfigurationStore(state: futureHost.state)
            futureHost.bridge = BackendBridge(resources: state, state: futureHost.state)
            futureHost.reachable = true
            let futureSheet = PricingSyncSheetController(app: futureHost)
            let futurePayload: [String: Any] = [
                "synced": true,
                "status": ["lastCheckAt": 1794539910722.0, "modelCount": 5],
                "prices": [
                    "claude-opus-5-5": ["input": 4.0, "output": 20.0, "cached": 0.2],
                    "claude-fable-5-2": ["input": 8.0, "output": 40.0, "cached": 0.2],
                    "claude-mythos-5-2": ["input": 8.0, "output": 40.0, "cached": 0.2],
                    "gpt-6.2-astra": ["input": 8.0, "output": 40.0, "cached": 0.4],
                    "gpt-6-luna": ["input": 0.1, "output": 0.5, "cached": 0.01],
                ],
                "pricingStatus": [
                    "claude-opus-5-5": "confirmed",
                    "claude-fable-5-2": "confirmed",
                    "claude-mythos-5-2": "confirmed",
                    "gpt-6.2-astra": "confirmed",
                    "gpt-6-luna": "confirmed",
                ],
                "modelCatalogState": [
                    "claude-opus-5-5": ["availability": "available", "displayName": "Claude Opus 5.5"],
                    "claude-fable-5-2": ["availability": "available", "displayName": "Claude Fable 5.2"],
                    "claude-mythos-5-2": ["availability": "available", "displayName": "Claude Mythos 5.2"],
                    "gpt-6.2-astra": ["availability": "available", "displayName": "GPT-6.2 Astra"],
                    "gpt-6-luna": ["availability": "available", "displayName": "GPT-6 Luna"],
                ]
            ]
            futureSheet.show(in: window, payload: futurePayload)
            pump()
            let sortedFutureKeys = futureSheet.renderedSummaryLines.compactMap { $0.split(separator: " ").first.map(String.init) }
            check(sortedFutureKeys.count == 5, "Future models must render without NSRangeException crash (got \(sortedFutureKeys.count))")
            if let opusIdx = sortedFutureKeys.firstIndex(of: "claude-opus-5-5"),
               let fableIdx = sortedFutureKeys.firstIndex(of: "claude-fable-5-2"),
               let astraIdx = sortedFutureKeys.firstIndex(of: "gpt-6.2-astra"),
               let lunaIdx = sortedFutureKeys.firstIndex(of: "gpt-6-luna") {
                check(opusIdx < fableIdx, "Claude 5.5 must sort before Claude Fable 5.2")
                check(astraIdx < lunaIdx, "GPT-6.2 Astra must sort before GPT-6 Luna")
            } else {
                check(false, "Expected all future model keys in renderedSummaryLines: \(sortedFutureKeys)")
            }
            futureSheet.closeSheet(); waitForSheetDetach(on: window, description: "Future PricingSyncSheetController to detach")

            let optHost = Assistant(state: state.appendingPathComponent("opt-menu-panel"))
            optHost.configuration = try ConfigurationStore(state: optHost.state)
            optHost.bridge = BackendBridge(resources: state, state: optHost.state)
            optHost.reachable = true
            optHost.menuTracking = true
            var usageCalls = 0
            var recommendCalls = 0
            optHost.bridge.fixtureReply = { req in
                let cmd = req["command"] as? String ?? ""
                if cmd == "usage_summary" {
                    usageCalls += 1
                    return [
                        "ok": true, "period": "today", "snapshotId": "opt11-snap-\(usageCalls)",
                        "summary": ["availability": "complete", "totalTokens": 1200, "requestCount": 2, "estimatedUsd": 0.25, "pricedModels": 1, "unpricedModels": 0],
                        "byModel": [["model": "gemini-3.6-flash", "totalTokens": 1200, "requestCount": 2, "estimatedUsd": 0.25, "priced": true, "pricingStatus": "expired"]],
                        "dailyTrends": [], "todayHourly": []
                    ]
                }
                if cmd == "auto_switch_best" {
                    recommendCalls += 1
                    return ["ok": true, "shouldSwitch": true, "account": ["id": "opt-b"]]
                }
                return ["ok": true]
            }
            optHost.cachedAccounts = [
                [
                    "id": "opt-a", "email": "opta@example.invalid", "subscription_tier": "PRO",
                    "quotaWarnings": ["NO_MODEL_RECORDS: 未返回模型配额记录"],
                    "quotaWarningCodes": ["NO_MODEL_RECORDS"]
                ],
                ["id": "opt-b", "email": "optb@example.invalid", "subscription_tier": "PRO"]
            ]
            optHost.activeAccountId = "opt-a"
            optHost.lastFetchedAccountsRevision = "rev-opt-1"
            let optMenu = optHost.ensureMenuPanelController()
            optMenu.selectTab(0, persist: false); pump()
            let callsAfterOpen = usageCalls
            check(callsAfterOpen >= 1, "OPT-11: Initial MenuPanel Tab 0 should fetch usage_summary")
            optHost.usageLastFetchTimeByPeriod["today"] = Date(timeIntervalSinceNow: -20)
            optMenu.syncFromAssistant(updateSize: false)
            pump()
            check(usageCalls > callsAfterOpen, "OPT-11: Stale 15s usage cache while MenuPanel Tab 0 is shown must auto-refresh usage_summary")
            check(optMenu.usageFooterLabel.stringValue.contains("价格待核对") || optMenu.usageFooterLabel.stringValue.contains("定价已过期"), "OPT-11: MenuPanel usage footer must indicate expired model pricing")

            optMenu.selectTab(1, persist: false); pump()
            check(!optMenu.quotaWarningLabel.isHidden && !optMenu.quotaWarningLabel.stringValue.isEmpty, "OPT-11: MenuPanel quota tab must display QuotaPresentation.warningSummary")

            optMenu.selectTab(2, persist: false); pump()
            check(recommendCalls == 1 && optHost.cachedRecommendedAccountId == "opt-b", "OPT-12: MenuPanel standalone mode must query auto_switch_best(preview) and populate cachedRecommendedAccountId")
            check(allTextValues(optMenu.accountsCardsStack).contains("推荐备用"), "OPT-12: MenuPanel accounts card must show 推荐备用 badge without opening AccountsPage")
            let optACard = optMenu.accountsCardsStack.arrangedSubviews.compactMap { $0 as? MenuExpandableAccountCardView }.first { $0.accountId == "opt-a" }
            check((optACard?.warningLabel.isHidden == false) && !(optACard?.warningLabel.stringValue.isEmpty ?? true), "OPT-11: MenuExpandableAccountCardView must display QuotaPresentation.warningSummary")

            // OPT-16: Segmented tabs left/right keyboard navigation
            let segTabs = MenuSegmentedTabsView(items: ["A", "B", "C"], style: .primaryTabs, accessibilityLabel: "TestTabs")
            segTabs.moveSelection(by: 1)
            check(segTabs.selectedIndex == 1, "OPT-16: MenuSegmentedTabsView right arrow moves selection to index 1")
            segTabs.moveSelection(by: -1)
            check(segTabs.selectedIndex == 0, "OPT-16: MenuSegmentedTabsView left arrow moves selection back to index 0")
            let designSeg = DesignSegmentedControl(labels: ["One", "Two", "Three"])
            designSeg.moveSelection(by: 2)
            check(designSeg.selectedSegment == 2, "OPT-16: DesignSegmentedControl right arrow moves selection to index 2")
        }

        // R01 + R02 + R03: Continuous multi-frame SSH quota summary refresh, standalone model parity, and all-stale disclosure
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let regHost = Assistant(state: state.appendingPathComponent("r01-r03-quota-regression"))
            regHost.configuration = try ConfigurationStore(state: regHost.state)
            regHost.bridge = BackendBridge(resources: state, state: regHost.state)
            regHost.reachable = true
            regHost.cachedAccounts = [
                ["id": "acc-local", "email": "local@example.invalid", "subscription_tier": "PRO"]
            ]
            regHost.activeAccountId = "acc-local"

            let nowTs = Date().timeIntervalSince1970 * 1000
            func makeRemoteSession(
                fiveHourPct: Double,
                weeklyPct: Double,
                fiveHourStale: Bool = false,
                weeklyStale: Bool = false,
                standalonePct: Double? = nil
            ) -> [String: Any] {
                var groups: [[String: Any]] = [
                    [
                        "key": "gemini",
                        "displayName": "Gemini",
                        "summaryLabel": "Gemini",
                        "brands": ["gemini"],
                        "isStandalone": false,
                        "availability": "available",
                        "quotaState": "known",
                        "windows": [
                            ["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": fiveHourPct / 100.0, "stale": fiveHourStale, "resetCountdown": "3 小时后重置"],
                            ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": weeklyPct / 100.0, "stale": weeklyStale, "resetCountdown": "5 天后重置"]
                        ]
                    ]
                ]
                if let standalonePct {
                    groups.append([
                        "key": "argon",
                        "displayName": "Argon",
                        "summaryLabel": "Argon",
                        "brands": ["gemini"],
                        "isStandalone": true,
                        "availability": "available",
                        "quotaState": "known",
                        "windows": [
                            ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": standalonePct / 100.0, "stale": false, "resetCountdown": "6 天后重置"]
                        ]
                    ])
                }
                return [
                    "remoteKey": "rk-r01",
                    "environmentId": "host:gpu-r01",
                    "hostLabel": "gpu-r01",
                    "state": "connected",
                    "email": "remote@example.invalid",
                    "subscription_tier": "PRO",
                    "quotaLastUpdated": nowTs,
                    "quotaGroups": groups
                ]
            }

            let regMenu = regHost.ensureMenuPanelController()
            let regMenuWin = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            regMenuWin.contentViewController = regMenu
            let regDash = DashboardPage(app: regHost)
            let regDashWin = makeHeadlessHostWindow(width: 960, height: 680)
            regDashWin.contentView = regDash.view

            // R01 Frame 1: 5h=82%, weekly=74% -> both MenuPanel & Dashboard show 周 74%
            regHost.remoteSessions = [makeRemoteSession(fiveHourPct: 82, weeklyPct: 74)]
            regMenu.selectTab(2, persist: false); regMenu.syncAccountsTab()
            regDash.syncCompanionSection(localEmail: "local@example.invalid"); pump()
            let menuFrame1 = allTextValues(regMenu.accountsRemoteSectionStack)
            let dashFrame1 = allTextValues(regDash.companionRowsStack)
            check(menuFrame1.contains { $0.contains("周 74%") }, "R01 Frame 1: MenuPanel SSH row must show 周 74%: \(menuFrame1)")
            check(dashFrame1.contains { $0.contains("周 74%") }, "R01 Frame 1: Dashboard companion row must show 周 74%: \(dashFrame1)")

            // R01 Frame 2: 5h stays 82%, weekly drops to 4% -> MenuPanel must NOT stick on stale 周 74%
            regHost.remoteSessions = [makeRemoteSession(fiveHourPct: 82, weeklyPct: 4)]
            regMenu.syncAccountsTab()
            regDash.syncCompanionSection(localEmail: "local@example.invalid"); pump()
            let menuFrame2 = allTextValues(regMenu.accountsRemoteSectionStack)
            let dashFrame2 = allTextValues(regDash.companionRowsStack)
            check(menuFrame2.contains { $0.contains("周 4%") } && !menuFrame2.contains { $0.contains("74%") }, "R01 Frame 2: MenuPanel SSH row must immediately update to 周 4% when 5h stays 82%: \(menuFrame2)")
            check(dashFrame2.contains { $0.contains("周 4%") }, "R01 Frame 2: Dashboard companion row must update to 周 4%: \(dashFrame2)")

            // R01 Frame 3: swap 5h=4%, weekly=82% -> Dashboard companion must update period badge from 周 4% to 5h 4%
            regHost.remoteSessions = [makeRemoteSession(fiveHourPct: 4, weeklyPct: 82)]
            regMenu.syncAccountsTab()
            regDash.syncCompanionSection(localEmail: "local@example.invalid"); pump()
            let menuFrame3 = allTextValues(regMenu.accountsRemoteSectionStack)
            let dashFrame3 = allTextValues(regDash.companionRowsStack)
            check(menuFrame3.contains { $0.contains("5h 4%") }, "R01 Frame 3: MenuPanel SSH row must swap period to 5h 4%: \(menuFrame3)")
            check(dashFrame3.contains { $0.contains("5h 4%") }, "R01 Frame 3: Dashboard companion row must swap period from 周 4% to 5h 4%: \(dashFrame3)")

            // R02: Standalone Argon weekly 2% vs Core 70% -> both Dashboard and MenuPanel agree on Argon 周 2%
            regHost.remoteSessions = [makeRemoteSession(fiveHourPct: 70, weeklyPct: 80, standalonePct: 2)]
            regMenu.syncAccountsTab()
            regDash.syncCompanionSection(localEmail: "local@example.invalid"); pump()
            let menuR02 = allTextValues(regMenu.accountsRemoteSectionStack)
            let dashR02 = allTextValues(regDash.companionRowsStack)
            check(menuR02.contains { $0.contains("Argon 周 2%") }, "R02: MenuPanel SSH row must report standalone Argon 周 2%: \(menuR02)")
            check(dashR02.contains { $0.contains("Argon 周 2%") }, "R02: Dashboard companion row must match MenuPanel with Argon 周 2%: \(dashR02)")

            // R03: All windows stale -> both Dashboard and MenuPanel explicitly disclose 已过期
            regHost.remoteSessions = [makeRemoteSession(fiveHourPct: 60, weeklyPct: 50, fiveHourStale: true, weeklyStale: true)]
            regMenu.syncAccountsTab()
            regDash.syncCompanionSection(localEmail: "local@example.invalid"); pump()
            let menuR03 = allTextValues(regMenu.accountsRemoteSectionStack)
            let dashR03 = allTextValues(regDash.companionRowsStack)
            check(menuR03.contains { $0.contains("周 50%") && $0.contains("已过期") }, "R03: MenuPanel SSH row must disclose 已过期 when all windows are stale: \(menuR03)")
            check(dashR03.contains { $0.contains("周 50%") && $0.contains("已过期") }, "R03: Dashboard companion row must disclose 已过期 when all windows are stale: \(dashR03)")

            regMenuWin.orderOut(nil)
            regDashWin.orderOut(nil)
        }

        // Loop regressions: UX-8 (Pricing recheck failure), UX-6 (Maintenance offline gating), UX-10 (MenuPanel offline parity)
        try autoreleasepool {
            let uxState = state.appendingPathComponent("loop-macos-ux-regressions")
            try FileManager.default.createDirectory(at: uxState, withIntermediateDirectories: true)
            let uxHost = Assistant(state: uxState)
            uxHost.configuration = try ConfigurationStore(state: uxState)
            uxHost.bridge = BackendBridge(resources: state, state: uxState)
            uxHost.reachable = true
            var failPricingRecheck = true
            var maintenanceRpcCalls: [String] = []
            uxHost.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "pricing_sync_check" {
                    if failPricingRecheck {
                        return ["ok": false, "error": "network timeout"]
                    }
                    return [
                        "ok": true,
                        "synced": true,
                        "healed": 0,
                        "version": "2026-12-31",
                        "status": ["lastCheckAt": Date().timeIntervalSince1970 * 1000.0, "modelCount": 1],
                        "prices": ["claude-sonnet-4-6": ["input": 3.0, "output": 15.0]],
                    ]
                }
                if cmd.hasPrefix("maintenance_") {
                    maintenanceRpcCalls.append(cmd)
                    if cmd == "maintenance_scan" {
                        return [
                            "ok": true,
                            "retentionDays": 7,
                            "running": false,
                            "browserBusy": false,
                            "buckets": [
                                "runtimeCache": ["clearableBytes": 10_485_760, "fileCount": 12],
                                "historyLogs": ["clearableBytes": 2_097_152, "fileCount": 4, "subagentCount": 1],
                            ],
                            "latestRestorableSnapshot": ["id": "snap-loop-1", "totalBytes": 4_194_304, "timestamp": Int(Date().timeIntervalSince1970)],
                        ]
                    }
                    return ["ok": true]
                }
                return ["ok": true]
            }

            // UX-8: PricingSyncSheetController recheck failure switches header to incomplete while preserving rows
            let pricingSheet = PricingSyncSheetController(app: uxHost)
            let pricingWin = makeHeadlessHostWindow(width: 720, height: 540)
            let initialSyncedPayload: [String: Any] = [
                "synced": true,
                "healed": 0,
                "version": "2026-12-30",
                "status": ["lastCheckAt": Date().timeIntervalSince1970 * 1000.0, "modelCount": 1],
                "prices": ["claude-sonnet-4-6": ["input": 3.0, "output": 15.0]],
            ]
            pricingSheet.show(in: pricingWin, payload: initialSyncedPayload)
            pump()
            check(pricingSheet.titleLabel.stringValue == L10n.t("pricing_sheet.synced"), "UX-8: Initial pricing sheet must show synced header")
            pricingSheet.recheck()
            pump()
            check(
                pricingSheet.titleLabel.stringValue == L10n.t("pricing_sheet.sync_incomplete")
                    && !pricingSheet.subtitleLabel.isHidden
                    && pricingSheet.subtitleLabel.stringValue.contains("network timeout")
                    && (pricingSheet.lastPayload?["prices"] as? [String: Any])?.isEmpty == false,
                "UX-8: Failed pricing recheck must switch header to incomplete with error while preserving cached rows (got title='\(pricingSheet.titleLabel.stringValue)', sub='\(pricingSheet.subtitleLabel.stringValue)')"
            )
            pricingSheet.syncLocalizedChrome()
            check(
                pricingSheet.titleLabel.stringValue == L10n.t("pricing_sheet.sync_incomplete"),
                "UX-8: Re-localizing after failed recheck must not revert header to synced"
            )
            failPricingRecheck = false
            pricingSheet.recheck()
            pump()
            check(
                pricingSheet.titleLabel.stringValue == L10n.t("pricing_sheet.synced"),
                "UX-8: Successful pricing recheck must restore synced header"
            )
            pricingSheet.closeSheet()
            pricingWin.orderOut(nil)

            // UX-6: CachePage offline gating after completed scan & reconnect auto-refresh
            let cachePage = CachePage(app: uxHost)
            cachePage.fetch(force: true)
            pump()
            check(cachePage.hasCompletedScan && cachePage.clearButton.isEnabled && cachePage.runtimeCacheSwitch.isEnabled && cachePage.restoreLatestButton.isEnabled, "UX-6: Online scanned CachePage must enable controls")
            let rpcCountAfterInitialScan = maintenanceRpcCalls.count

            uxHost.reachable = false
            cachePage.update(force: false)
            pump()
            check(
                !cachePage.clearButton.isEnabled
                    && !cachePage.runtimeCacheSwitch.isEnabled
                    && !cachePage.historyLogsSwitch.isEnabled
                    && !cachePage.restoreLatestButton.isEnabled
                    && !cachePage.retentionPopup.isEnabled
                    && cachePage.heroSubtitleLabel.stringValue == L10n.t("menu_panel.usage.service_offline"),
                "UX-6: Going offline after scan must disable all write/toggle controls and show offline subtitle (got '\(cachePage.heroSubtitleLabel.stringValue)')"
            )
            cachePage.runtimeScopeToggled()
            cachePage.clearSelectedCaches()
            cachePage.restoreLatestSnapshot()
            pump()
            check(
                maintenanceRpcCalls.count == rpcCountAfterInitialScan
                    && !cachePage.clearButton.isEnabled
                    && cachePage.heroSubtitleLabel.stringValue == L10n.t("menu_panel.usage.service_offline"),
                "UX-6: Offline toggle/clean/undo must be no-op without erasing offline subtitle or sending RPC"
            )

            uxHost.reachable = true
            cachePage.update(force: false)
            pump()
            check(
                maintenanceRpcCalls.count > rpcCountAfterInitialScan && cachePage.clearButton.isEnabled && cachePage.runtimeCacheSwitch.isEnabled,
                "UX-6: Reconnecting within 60s must bypass cache window and re-enable Maintenance controls"
            )

            // UX-10: MenuPanelController offline state consistency across Usage, Quota, and Accounts tabs
            let offlineMenu = MenuPanelController(app: uxHost)
            let offlineMenuWin = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            offlineMenuWin.contentView = offlineMenu.view
            uxHost.reachable = false
            uxHost.cachedAccounts = []
            uxHost.cachedUsageReportsByPeriod = [:]
            uxHost.usageManualRefreshPeriods.insert("today")
            offlineMenu.selectTab(0)
            offlineMenu.syncFromAssistant(updateSize: false)
            check(
                offlineMenu.usageScopeLabel.stringValue == L10n.t("menu_panel.usage.service_offline")
                    && offlineMenu.usageFooterLabel.stringValue == L10n.t("menu_panel.usage.service_offline")
                    && offlineMenu.headerRefreshButton.isEnabled,
                "UX-10: Offline empty Usage tab must show service_offline in both scope and footer and keep header refresh enabled"
            )

            // Cached Usage tab while offline must disclose offline status in footer
            uxHost.cachedUsageReportsByPeriod["today"] = [
                "period": "today",
                "snapshotId": "snap-offline-1",
                "summary": [
                    "availability": "complete",
                    "totalTokens": 1200,
                    "requestCount": 3,
                    "estimatedUsd": 0.12,
                    "lastScannedAt": Date().timeIntervalSince1970,
                ],
                "byModel": [],
            ]
            offlineMenu.syncUsageTabFromCache()
            check(
                offlineMenu.usageFooterLabel.stringValue.contains(L10n.t("menu_panel.usage.service_offline")),
                "UX-10: Offline cached Usage tab must disclose service_offline in footer (got '\(offlineMenu.usageFooterLabel.stringValue)')"
            )

            // Offline Quota tab with no saved accounts must hide Add Account button and show service_offline
            offlineMenu.selectTab(1)
            offlineMenu.syncQuotaTab()
            check(
                offlineMenu.quotaAccountNameLabel.stringValue == L10n.t("menu_panel.usage.service_offline")
                    && offlineMenu.quotaEmptyButton.isHidden,
                "UX-10: Offline Quota tab without accounts must show service_offline and hide quotaEmptyButton"
            )

            // Offline Accounts tab without accounts shows service_offline; with cached accounts shows offline note
            offlineMenu.selectTab(2)
            offlineMenu.syncAccountsTab()
            let emptyAccTexts = allTextValues(offlineMenu.accountsCardsStack)
            check(
                emptyAccTexts.contains(L10n.t("menu_panel.usage.service_offline")),
                "UX-10: Offline empty Accounts tab must show service_offline (got \(emptyAccTexts))"
            )
            uxHost.cachedAccounts = [[
                "id": "acc-offline-1",
                "email": "offline@example.invalid",
                "name": "Offline User",
                "subscription_tier": "PRO",
            ]]
            offlineMenu.syncAccountsTab()
            check(
                !offlineMenu.accountsLocalOnlyNoteLabel.isHidden
                    && offlineMenu.accountsLocalOnlyNoteLabel.stringValue.contains(L10n.t("menu_panel.usage.service_offline")),
                "UX-10: Offline Accounts tab with cached accounts must show offline note in header (got '\(offlineMenu.accountsLocalOnlyNoteLabel.stringValue)')"
            )
            // UI-5: Offline MenuPanel period/environment switches must not fire RPC or overwrite offline status with read_failed
            var offlineMenuRpcCalls: [String] = []
            uxHost.bridge.fixtureReply = { req in
                offlineMenuRpcCalls.append(req["command"] as? String ?? "")
                return ["ok": false, "error": "should not fire offline"]
            }
            uxHost.reachable = false
            uxHost.cachedUsageReportsByPeriod = [:]
            uxHost.usageFetchErrorsByPeriod["7d"] = "stale previous error"
            offlineMenu.selectTab(0, persist: false)
            offlineMenu.selectPeriod(1, persist: false)
            offlineMenu.applyUsageEnvironmentSelection("local", persist: false, fetchAndSync: true)
            pump()
            check(
                offlineMenuRpcCalls.isEmpty
                    && offlineMenu.usageScopeLabel.stringValue == L10n.t("menu_panel.usage.service_offline")
                    && !offlineMenu.usageScopeLabel.stringValue.contains("读取失败")
                    && offlineMenu.headerRefreshButton.isEnabled,
                "UI-5: Offline period/env switches must not fire RPC, must prioritize service_offline ahead of stale fetch errors, and keep headerRefreshButton enabled (rpcs=\(offlineMenuRpcCalls), scope='\(offlineMenu.usageScopeLabel.stringValue)')"
            )
            uxHost.cachedUsageReportsByPeriod["7d|env=local|acc=all"] = [
                "period": "7d",
                "snapshotId": "snap-offline-7d",
                "summary": ["availability": "complete", "totalTokens": 500, "requestCount": 2, "estimatedUsd": 0.05, "lastScannedAt": Date().timeIntervalSince1970],
                "byModel": []
            ]
            uxHost.usageFetchErrorsByPeriod["7d|env=local|acc=all"] = "stale cached err"
            offlineMenu.syncUsageTabFromCache()
            check(
                offlineMenu.usageFooterLabel.stringValue.contains(L10n.t("menu_panel.usage.service_offline"))
                    && !offlineMenu.usageFooterLabel.stringValue.contains(L10n.t("menu_panel.usage.refresh_failed_cached")),
                "UI-5: Offline cached Usage tab must suppress redundant refresh_failed_cached alongside service_offline (got '\(offlineMenu.usageFooterLabel.stringValue)')"
            )
            offlineMenuWin.orderOut(nil)

            // UI-3: AccountsPage + AddAccountSheet + AccountPolicySheet reachability sync from Assistant.updateViews()
            do {
                let accHostWin = makeHeadlessHostWindow(width: 920, height: 640)
                uxHost.window = accHostWin
                uxHost.currentPage = 1
                uxHost.reachable = true
                let localA: [String: Any] = ["id": "acc-a", "email": "a@example.invalid", "name": "Active", "subscription_tier": "PRO"]
                let localB: [String: Any] = ["id": "acc-b", "email": "b@example.invalid", "name": "Backup", "subscription_tier": "PRO"]
                var accOfflineRpcCalls: [String] = []
                uxHost.bridge.fixtureReply = { req in
                    let cmd = req["command"] as? String ?? ""
                    accOfflineRpcCalls.append(cmd)
                    if cmd == "account_list" {
                        return ["ok": true, "accounts": [localA, localB], "activeId": "acc-a", "pendingSwitch": true]
                    }
                    if cmd == "auto_switch_get" {
                        return ["ok": true, "config": ["enabled": true, "reserve_percentage": 10, "candidate_min_percentage": 30, "strategy": "priority", "monitored_model": "all"]]
                    }
                    if cmd == "auto_switch_best" {
                        return ["ok": true, "shouldSwitch": true, "account": ["id": "acc-b", "email": "b@example.invalid", "name": "Backup"]]
                    }
                    return ["ok": true]
                }
                let accPage = AccountsPage(app: uxHost)
                uxHost.accountsPage = accPage
                accHostWin.contentView = accPage.view
                accPage.fetch(["accounts": [localA, localB], "activeId": "acc-a", "pendingSwitch": true])
                uxHost.syncRemoteSessionsFromPayload([[
                    "remoteKey": "rk-offline-check",
                    "environmentId": "ssh:offline-check",
                    "hostLabel": "remote-box",
                    "state": "connected",
                    "email": "remote@example.invalid",
                    "name": "Remote",
                    "subscription_tier": "ULTRA",
                    "observedAt": Date().timeIntervalSince1970 * 1000.0
                ]], focusedKey: "local")
                accPage.syncRemoteSessionsUI()
                pump()
                let addSheet = AddAccountSheet(app: uxHost, accountCount: 2, accounts: [localA, localB]) { }
                accPage.addAccountSheet = addSheet
                let policySheet = AccountPolicySheet(app: uxHost, config: ["reserve_percentage": 10, "candidate_min_percentage": 30]) { }
                accPage.policySheet = policySheet

                accOfflineRpcCalls.removeAll()
                uxHost.reachable = false
                uxHost.updateViews()
                let cardB = accPage.cardViewsById["acc-b"]
                let remoteCard = accPage.remoteCardViewsByEnvId.values.first
                check(
                    !accPage.manageAccountsButton.isEnabled
                        && !accPage.rollbackButton.isEnabled
                        && !accPage.configButton.isEnabled
                        && !accPage.autoSwitchToggle.isEnabled
                        && cardB?.switchButton.isEnabled == false
                        && cardB?.actionsButton.isEnabled == false
                        && remoteCard?.singleRefreshBtn.isEnabled == false
                        && !addSheet.currentButton.isEnabled
                        && !addSheet.importJsonButton.isEnabled
                        && !addSheet.exportButton.isEnabled
                        && !policySheet.saveButton.isEnabled,
                    "UI-3: Assistant.updateViews() offline must disable AccountsPage controls, card switch/actions, remote refresh, AddAccountSheet, and AccountPolicySheet save (manage=\(accPage.manageAccountsButton.isEnabled), rollback=\(accPage.rollbackButton.isEnabled), cfg=\(accPage.configButton.isEnabled), toggle=\(accPage.autoSwitchToggle.isEnabled), sw=\(String(describing: cardB?.switchButton.isEnabled)), act=\(String(describing: cardB?.actionsButton.isEnabled)), remote=\(String(describing: remoteCard?.singleRefreshBtn.isEnabled)), add=\(addSheet.currentButton.isEnabled), pol=\(policySheet.saveButton.isEnabled))"
                )
                addSheet.saveCurrent()
                policySheet.save()
                if let swBtn = cardB?.switchButton { accPage.switchCardAccountById(swBtn) }
                if let rBtn = remoteCard?.singleRefreshBtn { accPage.refreshRemoteHostByKey(rBtn) }
                pump()
                check(accOfflineRpcCalls.isEmpty, "UI-3: Offline account actions must not fire backend RPC (got \(accOfflineRpcCalls))")

                uxHost.reachable = true
                uxHost.updateViews()
                check(
                    accPage.manageAccountsButton.isEnabled
                        && accPage.rollbackButton.isEnabled
                        && accPage.configButton.isEnabled
                        && accPage.autoSwitchToggle.isEnabled
                        && cardB?.switchButton.isEnabled == true
                        && cardB?.actionsButton.isEnabled == true
                        && remoteCard?.singleRefreshBtn.isEnabled == true
                        && addSheet.currentButton.isEnabled
                        && addSheet.importJsonButton.isEnabled
                        && addSheet.exportButton.isEnabled
                        && policySheet.saveButton.isEnabled,
                    "UI-3: Assistant.updateViews() reconnect must re-enable AccountsPage controls and open account sheets"
                )
                accPage.addAccountSheet = nil
                accPage.policySheet = nil
                uxHost.accountsPage = nil
                uxHost.window = nil
                accHostWin.orderOut(nil)
            }

            // UI-4: PricingSyncSheetController reachability sync via PreferencesController & Assistant
            do {
                let pWin = makeHeadlessHostWindow(width: 880, height: 580)
                uxHost.window = pWin
                uxHost.currentPage = 4
                uxHost.reachable = true
                var pricingRpcCount = 0
                uxHost.bridge.fixtureReply = { req in
                    if (req["command"] as? String) == "pricing_sync_check" {
                        pricingRpcCount += 1
                    }
                    return ["ok": true, "synced": true, "count": 1, "prices": [:]]
                }
                let prefs = PreferencesController(app: uxHost)
                uxHost.preferencesController = prefs
                let pSheet = PricingSyncSheetController(app: uxHost)
                prefs.pricingSheet = pSheet
                pSheet.show(in: pWin, payload: ["synced": true, "count": 1, "prices": [:]])
                pump()
                check(pSheet.recheckBtn.isEnabled, "UI-4: PricingSyncSheetController recheckBtn must be enabled while online")

                uxHost.reachable = false
                uxHost.updateViews()
                check(!pSheet.recheckBtn.isEnabled, "UI-4: Disconnect must disable open PricingSyncSheetController recheckBtn")
                pSheet.recheck()
                pump()
                check(pricingRpcCount == 0 && (pSheet.lastPayload?["synced"] as? Bool) == true, "UI-4: Offline recheck must not fire RPC or degrade synced payload")

                uxHost.reachable = true
                uxHost.updateViews()
                check(pSheet.recheckBtn.isEnabled, "UI-4: Reconnect must re-enable PricingSyncSheetController recheckBtn automatically")
                pSheet.closeSheet()
                waitForSheetDetach(on: pWin, description: "UI-4 PricingSyncSheetController close")
                prefs.pricingSheet = nil
                uxHost.preferencesController = nil
                uxHost.window = nil
                pWin.orderOut(nil)
            }

            // UI-9: UsagePage.update() propagates reachability to open QuotaEquivalenceSheetController & UsageLogController
            do {
                let uWin = makeHeadlessHostWindow(width: 920, height: 640)
                uxHost.window = uWin
                uxHost.currentPage = 2
                uxHost.reachable = true
                var usageSheetQueries = 0
                var usageEventsCalls = 0
                uxHost.bridge.fixtureReply = { req in
                    let cmd = req["command"] as? String ?? ""
                    if cmd == "usage_summary" {
                        usageSheetQueries += 1
                        return ["ok": true, "period": req["period"] as? String ?? "today", "snapshotId": "snap-ui9", "summary": ["availability": "complete", "totalTokens": 100, "requestCount": 1], "byModel": []]
                    }
                    if cmd == "usage_events" {
                        usageEventsCalls += 1
                        return ["ok": true, "period": "today", "snapshot_id": "snap-ev-ui9", "total": 1, "rows": [["model": "gemini-2.5-pro", "total_tokens": 100, "input_tokens": 60, "output_tokens": 40, "estimated_usd": 0.01]]]
                    }
                    return ["ok": true]
                }
                let uPage = UsagePage(app: uxHost)
                uxHost.usagePage = uPage
                uWin.contentView = uPage.view
                pump()

                let nowSec = Int(Date().timeIntervalSince1970)
                let opt = UsageQuotaCycleOption(
                    id: "5h:gemini",
                    window: "5h",
                    familyKey: "gemini",
                    familyTitle: "Gemini",
                    menuTitle: "Gemini 5h",
                    buttonShortTitle: "5h",
                    trendTitle: "Gemini 5h",
                    subtitle: "10:00–15:00",
                    metaText: "10:00–15:00",
                    rangeSummaryText: "10:00–15:00",
                    countdownText: "",
                    startSec: nowSec - 3600,
                    endExclusiveSec: nowSec + 3600,
                    resetTimeIso: nil,
                    isAvailable: true,
                    targetAccountId: "acc-1",
                    remainingPct: 60,
                    isStale: false,
                    isExpired: false,
                    isIdle: false
                )
                let qSheet = QuotaEquivalenceSheetController(
                    app: uxHost,
                    cycleOptions: [opt],
                    targetAccountId: "acc-1",
                    accountDisplayName: "Demo",
                    accountEmail: "demo@example.invalid",
                    subscriptionTier: "PRO"
                )
                uPage.quotaEquivalenceSheet = qSheet
                qSheet.show(in: uWin)
                pump()
                check(qSheet.refreshQuotaBtn.isEnabled, "UI-9: QuotaEquivalenceSheetController refreshQuotaBtn must be enabled online")

                uxHost.reachable = false
                uPage.update(force: false)
                check(!qSheet.refreshQuotaBtn.isEnabled, "UI-9: UsagePage.update() offline must disable open QuotaEquivalenceSheetController refreshQuotaBtn")

                qSheet.applyEvaluatedModelsByRange([:], failedRangeKeys: ["\(nowSec - 3600):\(nowSec + 3600)"])
                let queriesBeforeReconnect = usageSheetQueries
                uxHost.reachable = true
                uPage.update(force: false)
                waitUntil(step: 0.01, description: "UI-9 QuotaEquivalenceSheetController auto-reload on reconnect") {
                    usageSheetQueries > queriesBeforeReconnect && qSheet.loadingOptionIds.isEmpty
                }
                check(qSheet.refreshQuotaBtn.isEnabled, "UI-9: Reconnect must re-enable QuotaEquivalenceSheetController refreshQuotaBtn and reload ledger errors")
                qSheet.closeSheet()
                waitForSheetDetach(on: uWin, description: "UI-9 QuotaEquivalenceSheetController close")
                uPage.quotaEquivalenceSheet = nil

                let logCtrl = UsageLogController(app: uxHost, period: "today")
                uPage.logController = logCtrl
                logCtrl.show(in: uWin) { }
                waitUntil(step: 0.01, description: "UI-9 UsageLogController initial load") {
                    !logCtrl.loading && logCtrl.rows.count == 1
                }
                check(logCtrl.refreshButton.isEnabled && logCtrl.exportButton.isEnabled, "UI-9: UsageLogController controls must be enabled online after load")

                let eventsBeforeOffline = usageEventsCalls
                uxHost.reachable = false
                uPage.update(force: false)
                check(!logCtrl.refreshButton.isEnabled && !logCtrl.exportButton.isEnabled, "UI-9: UsagePage.update() offline must disable UsageLogController refresh and export")
                logCtrl.fetch(force: true)
                check(usageEventsCalls == eventsBeforeOffline && logCtrl.rows.count == 1 && logCtrl.lastReadErrorMessage != nil, "UI-9: Offline fetch in UsageLogController must preserve loaded rows without firing RPC")

                uxHost.reachable = true
                uPage.update(force: false)
                waitUntil(step: 0.01, description: "UI-9 UsageLogController auto-retry on reconnect") {
                    usageEventsCalls > eventsBeforeOffline && !logCtrl.loading && logCtrl.lastReadErrorMessage == nil
                }
                check(logCtrl.refreshButton.isEnabled && logCtrl.exportButton.isEnabled, "UI-9: Reconnect must auto-retry failed UsageLogController read and re-enable controls")
                logCtrl.closeSheet()
                waitForSheetDetach(on: uWin, description: "UI-9 UsageLogController close")
                uPage.logController = nil
                uxHost.usagePage = nil
                uxHost.window = nil
                uWin.orderOut(nil)
            }

            uxHost.bridge.fixtureReply = nil
        }

    }
}
