import Cocoa
#if canImport(GravityBoxCore)
@testable import GravityBoxCore
#endif

extension FixtureContext {
    func runUsageV13AndQuotaSuite() throws {
        // v1.3.0 原生 UI 回归：输出速率 tok/s、思考强度分档切换、自定义日期与明细弹窗继承
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            AccountIdentity.isPrivacyMaskEnabled = false
            defer {
                AccountIdentity.isPrivacyMaskEnabled = false
                L10n.shared.setLanguage("zh-Hans", notify: false)
            }

            // 1. ModelUsageRow 与 UsageEventCard 输出速率与思考强度原样英文徽章
            let richModelRow = ModelUsageRow(
                name: "Gemini 3.1 Pro",
                rawModelId: "gemini-3.1-pro-xhigh",
                tokens: "12.5K",
                input: "8K",
                output: "4.5K",
                requests: 12,
                cost: "$0.35",
                share: 60,
                shareText: "60%",
                thinkingEffort: "xhigh",
                medianOutputTps: 68.4
            )
            check(!richModelRow.effortBadge.isHidden && richModelRow.effortBadge.label.stringValue == "XHigh", "v1.3.0 ModelUsageRow must keep untranslated English XHigh badge in zh-Hans (got \(richModelRow.effortBadge.label.stringValue))")
            check(!richModelRow.speedLabel.isHidden && richModelRow.speedLabel.stringValue == "68.4 tok/s", "v1.3.0 ModelUsageRow must format output speed to 1 decimal tok/s (got \(richModelRow.speedLabel.stringValue))")

            let plainModelRow = ModelUsageRow(
                name: "Claude Sonnet 4.6",
                rawModelId: "claude-sonnet-4-6",
                tokens: "4K",
                input: "3K",
                output: "1K",
                requests: 3,
                cost: "$0.12",
                share: 40,
                shareText: "40%",
                thinkingEffort: nil,
                medianOutputTps: nil
            )
            check(plainModelRow.effortBadge.isHidden && plainModelRow.speedLabel.isHidden, "v1.3.0 ModelUsageRow must hide effortBadge and speedLabel when absent")

            let speedCard = UsageEventCard(frame: NSRect(x: 0, y: 0, width: 560, height: 64))
            speedCard.configure([
                "model": "claude-sonnet-4-6",
                "thinking_effort": "high",
                "output_tps": 52.3,
                "input_tokens": 200,
                "output_tokens": 80,
                "cached_tokens": 100,
                "total_tokens": 380,
                "estimated_usd": 0.01
            ], showLocalEnvironmentBadge: false)
            check(!speedCard.effortBadge.isHidden && speedCard.effortBadge.label.stringValue == "High", "v1.3.0 UsageEventCard must display untranslated High effort badge")
            check(!speedCard.speedLabel.isHidden && speedCard.speedLabel.stringValue == "52.3 tok/s", "v1.3.0 UsageEventCard must display 1-decimal tok/s")
            speedCard.prepareForReuse()
            speedCard.configure([
                "model": "claude-sonnet-4-6",
                "input_tokens": 100,
                "output_tokens": 40,
                "cached_tokens": 0,
                "total_tokens": 140,
                "estimated_usd": 0.005
            ], showLocalEnvironmentBadge: false)
            check(speedCard.effortBadge.isHidden && speedCard.speedLabel.isHidden, "v1.3.0 UsageEventCard must reset and hide effortBadge/speedLabel when reused without metadata")

            // 2. UsagePage + UsageLogController 完整联动测试
            let v130StateDir = state.appendingPathComponent("v130-usage-suite")
            try? FileManager.default.removeItem(at: v130StateDir)
            try FileManager.default.createDirectory(at: v130StateDir, withIntermediateDirectories: true)
            try Data(#"{"schema":2,"lastPage":2}"#.utf8).write(to: v130StateDir.appendingPathComponent("config.json"))

            let v130Host = Assistant(state: v130StateDir)
            v130Host.configuration = try ConfigurationStore(state: v130StateDir)
            v130Host.bridge = BackendBridge(resources: state, state: v130StateDir)
            v130Host.reachable = true
            v130Host.cachedAccounts = [
                [
                    "id": "acc-1",
                    "name": "主力账号",
                    "email": "primary@example.invalid",
                    "subscription_tier": "PRO"
                ],
                [
                    "id": "acc-2",
                    "name": "备用号",
                    "email": "backup@example.invalid",
                    "subscription_tier": "FREE"
                ]
            ]
            v130Host.activeAccountId = "acc-1"

            var v130RichMode = false
            var v130SummaryReqs: [[String: Any]] = []
            var v130EventReqs: [[String: Any]] = []

            v130Host.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "usage_summary" {
                    v130SummaryReqs.append(payload)
                    let reqPeriod = payload["period"] as? String ?? "today"
                    let reqStart = (payload["startDate"] as? String) ?? ""
                    let reqEnd = (payload["endDate"] as? String) ?? ""
                    let singleDay = reqPeriod == "custom" && !reqStart.isEmpty && reqStart == reqEnd
                    let hourlyPts: [[String: Any]] = (0..<24).map { h in
                        ["hour": String(format: "%@ %02d:00", reqStart.isEmpty ? "2026-11-26" : reqStart, h), "total_tokens": h == 10 ? 1200 : 100]
                    }
                    let multiDailyPts: [[String: Any]] = [
                        ["date": "2026-11-20", "total_tokens": 500],
                        ["date": "2026-11-21", "total_tokens": 700],
                        ["date": "2026-11-22", "total_tokens": 900],
                        ["date": "2026-11-23", "total_tokens": 400],
                        ["date": "2026-11-24", "total_tokens": 600],
                        ["date": "2026-11-25", "total_tokens": 800]
                    ]
                    var resp: [String: Any] = [
                        "ok": true,
                        "period": reqPeriod,
                        "snapshotId": "v130-\(reqPeriod)-\(reqStart)-\(reqEnd)-\(v130RichMode ? "rich" : "plain")",
                        "selectedEnvironmentId": "all",
                        "selectedAccountId": "all",
                        "dailyTrends": reqPeriod == "custom" ? (singleDay ? [["date": reqStart, "total_tokens": 3500]] : multiDailyPts) : multiDailyPts,
                        "todayHourly": hourlyPts
                    ]
                    if reqPeriod == "custom" {
                        resp["customRange"] = ["startDate": reqStart, "endDate": reqEnd, "days": singleDay ? 1 : 6, "isSingleDay": singleDay]
                    }
                    if !v130RichMode {
                        resp["summary"] = [
                            "availability": "complete",
                            "totalTokens": 5000,
                            "promptTokens": 3000,
                            "cachedTokens": 1000,
                            "candidatesTokens": 1000,
                            "requestCount": 5,
                            "estimatedUsd": 0.25,
                            "pricedModels": 1,
                            "unpricedModels": 0,
                            "databasesScanned": 2,
                            "databasesDiscovered": 2,
                            "medianOutputTps": NSNull(),
                            "speedSampleCount": 0
                        ]
                        resp["byModel"] = [
                            ["model": "Gemini 3.1 Pro", "totalTokens": 5000, "promptTokens": 3000, "candidatesTokens": 1000, "cachedTokens": 1000, "requestCount": 5, "estimatedUsd": 0.25, "priced": true]
                        ]
                        resp["byModelEffort"] = []
                        resp["hasThinkingEffortVariants"] = false
                    } else {
                        resp["summary"] = [
                            "availability": "complete",
                            "totalTokens": 8000,
                            "promptTokens": 5000,
                            "cachedTokens": 1500,
                            "candidatesTokens": 1500,
                            "requestCount": 8,
                            "estimatedUsd": 0.45,
                            "pricedModels": 1,
                            "unpricedModels": 0,
                            "databasesScanned": 2,
                            "databasesDiscovered": 2,
                            "medianOutputTps": 58.6,
                            "speedSampleCount": 12
                        ]
                        resp["byModel"] = [
                            ["model": "Gemini 3.1 Pro", "totalTokens": 8000, "promptTokens": 5000, "candidatesTokens": 1500, "cachedTokens": 1500, "requestCount": 8, "estimatedUsd": 0.45, "priced": true, "medianOutputTps": 58.6, "speedSampleCount": 12]
                        ]
                        resp["byModelEffort"] = [
                            ["model": "Gemini 3.1 Pro", "thinkingEffort": "high", "totalTokens": 5000, "promptTokens": 3200, "candidatesTokens": 900, "cachedTokens": 900, "requestCount": 5, "estimatedUsd": 0.30, "priced": true, "medianOutputTps": 61.2, "speedSampleCount": 8],
                            ["model": "Gemini 3.1 Pro", "thinkingEffort": "xhigh", "totalTokens": 3000, "promptTokens": 1800, "candidatesTokens": 600, "cachedTokens": 600, "requestCount": 3, "estimatedUsd": 0.15, "priced": true, "medianOutputTps": 52.0, "speedSampleCount": 4]
                        ]
                        resp["hasThinkingEffortVariants"] = true
                    }
                    return resp
                }
                if cmd == "usage_events" {
                    v130EventReqs.append(payload)
                    return [
                        "ok": true,
                        "period": payload["period"] as? String ?? "custom",
                        "selectedEnvironmentId": "all",
                        "selectedAccountId": "all",
                        "snapshot_id": "v130-events-snap",
                        "generated_at": 1761544400,
                        "scope": "本机历史记录",
                        "total": 1,
                        "rows": [
                            [
                                "model": "Gemini 3.1 Pro",
                                "thinking_effort": "high",
                                "output_tps": 61.2,
                                "timestamp_seconds": 1761544200,
                                "input_tokens": 500,
                                "output_tokens": 180,
                                "cached_tokens": 200,
                                "total_tokens": 880,
                                "estimated_usd": 0.04
                            ]
                        ]
                    ]
                }
                return ["ok": true]
            }

            let v130Win = makeHeadlessHostWindow(width: 960, height: 680)
            v130Host.window = v130Win
            let v130Usage = UsagePage(app: v130Host)
            v130Host.usagePage = v130Usage
            v130Win.contentView = v130Usage.view
            waitUntil(step: 0.01, description: "v130Usage initial load") { !v130Usage.loading && v130SummaryReqs.count >= 1 }
            v130Win.contentView?.layoutSubtreeIfNeeded()
            defer {
                v130Win.contentView = nil
                v130Host.usagePage = nil
                v130Host.window = nil
                v130Win.orderOut(nil)
            }

            // D3 & D4 (无变体、无速率样本): 自动隐藏开关，双账号通过单行顶栏 scopeButton 展示并保持 52pt 吸顶，输出速率优雅显示 "—"
            check(v130Usage.effortModeSegment.isHidden && !v130Usage.scopeButton.isHidden && v130Usage.contextBarRow.isHidden && v130Usage.speedMetric.stringValue == "—", "v1.3.1 D3/D4: Plain report must hide effortModeSegment and contextBarRow while keeping scopeButton visible and show '—' speed (got '\(v130Usage.speedMetric.stringValue)')")
            check(abs(((v130Usage.view as? StickyHeaderScrollView)?.headerHost.frame.height ?? 0) - 52.0) <= 0.5, "v1.3.1 D3: Multi-account plain report keeps single-row 52pt sticky header")

            // 单账号场景：无思考变体与含思考变体均维持 52pt 单行吸顶，思考档切换器驻留「模型用量」卡片标题栏右侧
            let savedV130Accounts = v130Host.cachedAccounts
            v130Host.cachedAccounts = [savedV130Accounts[0]]
            let v130SingleUsage = UsagePage(app: v130Host)
            v130Win.contentView = v130SingleUsage.view
            waitUntil(step: 0.01, description: "v130SingleUsage plain load") { !v130SingleUsage.loading }
            v130Win.contentView?.layoutSubtreeIfNeeded()
            check(v130SingleUsage.effortModeSegment.isHidden && v130SingleUsage.scopeButton.isHidden && v130SingleUsage.contextBarRow.isHidden, "v1.3.1 D3: Single-account plain report must hide scopeButton, contextBarRow and effortModeSegment")
            check(abs(((v130SingleUsage.view as? StickyHeaderScrollView)?.headerHost.frame.height ?? 0) - 52.0) <= 0.5, "v1.3.1 D3: Single-account plain report must keep sticky header at 52pt")
            v130RichMode = true
            v130SingleUsage.fetch(force: true)
            waitUntil(step: 0.01, description: "v130SingleUsage rich load") { !v130SingleUsage.loading && !v130SingleUsage.effortModeSegment.isHidden }
            v130Win.contentView?.layoutSubtreeIfNeeded()
            check(v130SingleUsage.contextBarRow.isHidden && v130SingleUsage.scopeButton.isHidden && !v130SingleUsage.effortModeSegment.isHidden && v130SingleUsage.effortModeSegment.superview?.identifier?.rawValue == "usage-breakdown-header", "v1.3.1 D3: Single-account rich report must host effortModeSegment in usage-breakdown-header while keeping 52pt single-row header")
            check(abs(((v130SingleUsage.view as? StickyHeaderScrollView)?.headerHost.frame.height ?? 0) - 52.0) <= 0.5, "v1.3.1 D3: Single-account rich report must stay 52pt single-row sticky header")
            v130Host.cachedAccounts = savedV130Accounts
            v130Win.contentView = v130Usage.view

            // D3 & D4 (含思考变体与速率): 单行吸顶 52pt、「模型用量」卡片标题栏右侧显示「按模型 | 按思考档」且零原生 tooltip、切换细分不发 IPC，同步重绘环图与列表并更新条目计数
            v130RichMode = true
            v130Usage.fetch(force: true)
            waitUntil(step: 0.01, description: "v130Usage rich mode fetch") { !v130Usage.loading && v130Usage.speedMetric.stringValue == "58.6 tok/s" }
            let v130Sticky = v130Usage.view as? StickyHeaderScrollView
            check(!v130Usage.effortModeSegment.isHidden && v130Usage.contextBarRow.isHidden && v130Usage.effortModeSegment.superview?.identifier?.rawValue == "usage-breakdown-header", "v1.3.1 D3: Effort toggle must sit inside usage-breakdown-header")
            check(abs((v130Sticky?.headerHost.frame.height ?? 0) - 52.0) <= 0.5, "v1.3.1 D3: Rich mode with effort variants must keep single-row 52pt sticky header (got \(v130Sticky?.headerHost.frame.height ?? -1))")
            check(v130Usage.effortModeSegment.labels == ["按模型", "按思考档"] && v130Usage.effortModeSegment.toolTip == nil && !(v130Usage.effortModeSegment.accessibilityHelp() ?? "").isEmpty, "v1.3.0 D3: Effort segment must display simplified Chinese labels, nil toolTip, and non-empty accessibilityHelp")
            check(v130Usage.modelsCountLabel.stringValue == "1 个模型", "v1.3.0 D3: Folded mode must show model count '1 个模型' (got '\(v130Usage.modelsCountLabel.stringValue)')")
            check(v130Usage.donutChart.slices.count == 1, "v1.3.0 D3: Folded rich mode shows 1 donut slice")
            let summaryCountBeforeSplit = v130SummaryReqs.count
            let donutLegendBeforeSplit = v130Usage.donutLegendStack.arrangedSubviews.first
            v130Usage.effortModeSegment.selectedSegment = 1
            v130Usage.effortModeChanged(v130Usage.effortModeSegment)
            pump()
            check(v130SummaryReqs.count == summaryCountBeforeSplit, "v1.3.0 D3: Effort toggle must redraw synchronously without extra usage_summary IPC")
            check(v130Usage.donutLegendStack.arrangedSubviews.first === donutLegendBeforeSplit, "Effort toggle must only refresh modelsBreakdownStack without tearing down donutLegendStack")
            check(v130Usage.modelsCountLabel.stringValue == "2 项", "v1.3.0 D3: Split mode must show entry count '2 项' (got '\(v130Usage.modelsCountLabel.stringValue)')")
            check(findViewById(v130Usage.view, "usage-cost-effort-badge") == nil, "v1.3.1: API Cost Estimation header must not render redundant read-only effort badge")
            check(v130Usage.donutChart.slices.count == 1, "v1.3.1: Effort toggle inside Model Usage must stay local and keep API Cost Estimation donut folded by base model")
            let splitModelRows = v130Usage.modelsBreakdownStack.arrangedSubviews.compactMap { $0 as? ModelUsageRow }
            check(splitModelRows.count == 2 && splitModelRows.allSatisfy { !$0.effortBadge.isHidden && !$0.speedLabel.isHidden }, "v1.3.0 D3/D4: Effort split rows must render untranslated effort badge and speed")
            if let v130Sticky {
                v130Win.setContentSize(NSSize(width: 960, height: 420))
                v130Sticky.layoutSubtreeIfNeeded()
                let yBeforeScroll = v130Usage.scopeButton.convert(v130Usage.scopeButton.bounds, to: v130Win.contentView).origin.y
                v130Sticky.contentView.scroll(to: NSPoint(x: 0, y: 120))
                v130Sticky.reflectScrolledClipView(v130Sticky.contentView)
                v130Sticky.layoutSubtreeIfNeeded()
                pump()
                let yAfterScroll = v130Usage.scopeButton.convert(v130Usage.scopeButton.bounds, to: v130Win.contentView).origin.y
                check(v130Sticky.contentView.bounds.origin.y > 10 && abs(yAfterScroll - yBeforeScroll) <= 0.5 && !v130Sticky.headerDivider.isHidden, "v1.3.1 D3: Sticky single-row header scopeButton Y must stay pinned on scroll and reveal headerDivider (scrollY=\(v130Sticky.contentView.bounds.origin.y), before=\(yBeforeScroll), after=\(yAfterScroll))")
                check(v130Sticky.currentTopFeatherStrength >= 0.99, "ScrollEdge: Scrolled StickyHeaderScrollView must activate top feather (topFeather=\(v130Sticky.currentTopFeatherStrength))")
                let maxScrollY = max(0, (v130Sticky.documentView?.frame.height ?? 0) - v130Sticky.contentView.bounds.height)
                if maxScrollY > 40 {
                    v130Sticky.contentView.scroll(to: NSPoint(x: 0, y: maxScrollY))
                    v130Sticky.reflectScrolledClipView(v130Sticky.contentView)
                    pump()
                    check(v130Sticky.currentTopFeatherStrength >= 0.99 && v130Sticky.currentBottomFeatherStrength <= 0.01, "ScrollEdge: Bottom-scrolled StickyHeaderScrollView must keep top feather active and clear bottom feather (top=\(v130Sticky.currentTopFeatherStrength), bot=\(v130Sticky.currentBottomFeatherStrength))")
                }
                v130Sticky.contentView.scroll(to: .zero)
                v130Sticky.reflectScrolledClipView(v130Sticky.contentView)
                pump()
                check(v130Sticky.currentTopFeatherStrength <= 0.01, "ScrollEdge: Top-rest StickyHeaderScrollView must keep top feather cleared")
                v130Win.setContentSize(NSSize(width: 960, height: 680))
                v130Sticky.layoutSubtreeIfNeeded()
            }

            // D5: 融合两行自定义日期、非法区间拦截、单日小时柱状图、多日每日柱状图、官方 5h/每周多池周期与详情弹窗只读继承
            let expectedDef = UsagePage.defaultCustomDateRange()
            v130Usage.applyCustomDateRange(startDate: expectedDef.start, endDate: expectedDef.end)
            waitUntil(step: 0.01, description: "v130Usage switch to custom period") { !v130Usage.loading && v130SummaryReqs.last?["period"] as? String == "custom" }
            check(v130Usage.currentPeriod == "custom" && v130Usage.periodSegment.selectedSegment == -1 && v130Usage.customRangeButton.isActiveState && v130Usage.customStartDate == expectedDef.start && v130Usage.customEndDate == expectedDef.end, "v1.3.0 D5: Selecting custom must activate customRangeButton and deselect 4-segment periodSegment")
            check(v130SummaryReqs.last?["startDate"] as? String == expectedDef.start && v130SummaryReqs.last?["endDate"] as? String == expectedDef.end, "v1.3.0 D5: custom usage_summary IPC must carry startDate and endDate")

            let countBeforeInvalid = v130SummaryReqs.count
            v130Usage.applyCustomDateRange(startDate: "2026-11-26", endDate: "2026-11-20")
            pump()
            check(!v130Usage.requestDetailsButton.isEnabled && !v130Usage.exportButton.isEnabled && v130SummaryReqs.count == countBeforeInvalid, "v1.3.0 D5: Inverted custom range must disable requestDetails/export and block usage_summary IPC")

            v130Usage.applyCustomDateRange(startDate: "2026-11-25", endDate: "2026-11-25")
            waitUntil(step: 0.01, description: "v130 single-day custom fetch") { !v130Usage.loading && v130Usage.trendChart.points.count == 24 }
            check(v130Usage.requestDetailsButton.isEnabled && v130Usage.trendRangeSubtitleLabel.stringValue.contains(L10n.t("usage.custom.single_day")) && v130Usage.trendChart.points.count == 24, "v1.3.0 D5: Single-day custom range must show single-day subtitle and render 24 hourly bars")

            v130Usage.applyCustomDateRange(startDate: "2026-11-20", endDate: "2026-11-25")
            waitUntil(step: 0.01, description: "v130 multi-day custom fetch") { !v130Usage.loading && v130Usage.trendChart.points.count == 6 }
            check(v130Usage.trendRangeSubtitleLabel.stringValue.contains(L10n.t("usage.custom.days_count", ["days": 6])), "v1.3.0 D5: Multi-day custom range must display 6-day subtitle")

            // 验证融合方案双栏 Popover 与多池 5h/每周周期目录
            v130Usage.openCustomRangePopover()
            check(v130Usage.customRangePopover != nil && v130Usage.customRangePopoverController != nil, "v1.3.0 D5: openCustomRangePopover must present UsageCustomRangePopoverController")
            v130Usage.dismissCustomRangePopover()
            check(v130Usage.customRangePopover == nil, "v1.3.0 D5: dismissCustomRangePopover must clear popover reference")

            // 验证 UsageQuotaCycleCatalog：同步合并 vs 错开分列（含 100% 未启动）
            let cycleNow = Date(timeIntervalSince1970: 1_796_200_000)
            let isoFmt = ISO8601DateFormatter()
            let splitQuotaRaw: [String: Any] = [
                "quotaGroups": [
                    [
                        "key": "gemini",
                        "displayName": "Gemini",
                        "windows": [
                            ["id": "5h", "period": "5h", "known": true, "remaining": 0.98, "stale": false, "resetTime": isoFmt.string(from: cycleNow.addingTimeInterval(4 * 3600 + 48 * 60))],
                            ["id": "weekly", "period": "weekly", "known": true, "remaining": 0.86, "stale": false, "resetTime": isoFmt.string(from: cycleNow.addingTimeInterval(5 * 86_400 + 22 * 3600))]
                        ]
                    ],
                    [
                        "key": "claude",
                        "displayName": "Claude/GPT",
                        "windows": [
                            ["id": "5h", "period": "5h", "known": true, "remaining": 1.0, "stale": false],
                            ["id": "weekly", "period": "weekly", "known": true, "remaining": 0.66, "stale": false, "resetTime": isoFmt.string(from: cycleNow.addingTimeInterval(1 * 86_400 + 2 * 3600))]
                        ]
                    ]
                ]
            ]
            let splitOpts = UsageQuotaCycleCatalog.buildOptions(contract: QuotaPresentation.contract(splitQuotaRaw), targetAccountId: "acc-1", now: cycleNow)
            check(splitOpts.contains(where: { $0.id == "gemini:5h" && $0.isAvailable }), "Cycle catalog must expose available Gemini 5h")
            check(splitOpts.contains(where: { $0.id == "idle:claude:5h" && !$0.isAvailable }), "Cycle catalog must mark 100% idle Claude 5h as unavailable")
            check(splitOpts.contains(where: { $0.id == "gemini:weekly" && $0.isAvailable }) && splitOpts.contains(where: { $0.id == "claude:weekly" && $0.isAvailable }), "Cycle catalog must split staggered Gemini and Claude weekly cycles")

            let mixedExpiredRaw: [String: Any] = [
                "quotaGroups": [
                    [
                        "key": "gemini",
                        "displayName": "Gemini",
                        "windows": [
                            ["id": "5h", "period": "5h", "known": true, "remaining": 0.23, "stale": false, "resetTime": isoFmt.string(from: cycleNow.addingTimeInterval(-3600))],
                            ["id": "weekly", "period": "weekly", "known": true, "remaining": 0.57, "stale": false, "resetTime": isoFmt.string(from: cycleNow.addingTimeInterval(4 * 86_400))]
                        ]
                    ],
                    [
                        "key": "claude",
                        "displayName": "Claude/GPT",
                        "windows": [
                            ["id": "5h", "period": "5h", "known": true, "remaining": 0.57, "stale": false, "resetTime": isoFmt.string(from: cycleNow.addingTimeInterval(3 * 3600))],
                            ["id": "weekly", "period": "weekly", "known": true, "remaining": 0.78, "stale": false, "resetTime": isoFmt.string(from: cycleNow.addingTimeInterval(6 * 86_400))]
                        ]
                    ]
                ]
            ]
            let mixedExpiredOpts = UsageQuotaCycleCatalog.buildOptions(
                contract: QuotaPresentation.contract(mixedExpiredRaw),
                targetAccountId: "acc-pro-backup",
                now: cycleNow,
                separateFamilies: false
            )
            check(!mixedExpiredOpts.contains(where: { $0.id == "merged:5h" }), "Cycle catalog must not merge 5h into generic cycle when sibling 5h pool is expired")
            check(mixedExpiredOpts.contains(where: { $0.id == "claude:5h" && $0.isAvailable }), "Cycle catalog must label single active 5h sibling with its family name when other 5h pool is expired")
            check(mixedExpiredOpts.contains(where: { $0.id == "expired:gemini:5h" && !$0.isAvailable && $0.isExpired }), "Cycle catalog must expose expired sibling 5h pool in date picker options")

            v130Usage.showLog()
            pump()
            guard let v130Log = v130Usage.logController else {
                check(false, "v1.3.0 D5: showLog under custom must open UsageLogController")
                fatalError("Unreachable")
            }
            func countDatePickers(in root: NSView) -> Int {
                (root is NSDatePicker ? 1 : 0) + root.subviews.reduce(0) { $0 + countDatePickers(in: $1) }
            }
            check(v130Log.usingCustomRange && !v130Log.customRangeBadge.isHidden && v130Log.customRangeBadge.title == "2026-11-20 – 2026-11-25", "v1.3.0 D5: UsageLogController must inherit read-only custom range badge")
            check(v130Log.sheet.contentView.map(countDatePickers(in:)) == 0, "v1.3.0 D5: UsageLogController must not embed duplicate NSDatePicker controls")
            check(v130EventReqs.last?["period"] as? String == "custom" && v130EventReqs.last?["startDate"] as? String == "2026-11-20" && v130EventReqs.last?["endDate"] as? String == "2026-11-25", "v1.3.0 D5: usage_events under custom must forward period=custom, startDate, endDate")
            v130Log.closeSheet()
            waitForSheetDetach(on: v130Win, description: "v130Log sheet detach")

            // 英文 + 880pt 最小窗口宽度（内容 670pt）全展开布局与零中文泄漏检查
            L10n.shared.setLanguage("en", notify: false)
            v130Host.cachedAccounts = [
                [
                    "id": "acc-1",
                    "name": "Primary",
                    "email": "primary@example.invalid",
                    "subscription_tier": "PRO"
                ],
                [
                    "id": "acc-2",
                    "name": "Backup",
                    "email": "backup@example.invalid",
                    "subscription_tier": "FREE"
                ]
            ]
            let v130EnUsage = UsagePage(app: v130Host)
            v130Win.contentView = v130EnUsage.view
            v130Win.setContentSize(NSSize(width: 670, height: 760))
            v130EnUsage.applyCustomDateRange(startDate: expectedDef.start, endDate: expectedDef.end)
            waitUntil(step: 0.01, description: "v130EnUsage custom fetch") { !v130EnUsage.loading }
            v130Win.contentView?.layoutSubtreeIfNeeded()
            check(v130EnUsage.effortModeSegment.labels == ["By Model", "By Effort"], "v1.3.0 D3: English effort segment must show By Model | By Effort (got \(v130EnUsage.effortModeSegment.labels))")
            check(v130EnUsage.modelsCountLabel.stringValue == "2 entries", "v1.3.0 D3: English split mode must show '2 entries' (got '\(v130EnUsage.modelsCountLabel.stringValue)')")
            if let hdr = findViewById(v130EnUsage.view, "usage-page-header") as? NSStackView,
               let titleV = hdr.arrangedSubviews.first(where: { $0.identifier?.rawValue == "page-title" }) {
                v130EnUsage.updateHeaderFold()
                hdr.layoutSubtreeIfNeeded()
                var frames: [NSRect] = [titleV.convert(titleV.bounds, to: hdr)]
                if !v130EnUsage.scopeButton.isHidden {
                    frames.append(v130EnUsage.scopeButton.convert(v130EnUsage.scopeButton.bounds, to: hdr))
                }
                if !v130EnUsage.periodSegment.isHidden {
                    frames.append(v130EnUsage.periodSegment.convert(v130EnUsage.periodSegment.bounds, to: hdr))
                }
                frames.append(v130EnUsage.customRangeButton.convert(v130EnUsage.customRangeButton.bounds, to: hdr))
                frames.append(v130EnUsage.refreshButton.convert(v130EnUsage.refreshButton.bounds, to: hdr))
                frames.append(v130EnUsage.exportButton.convert(v130EnUsage.exportButton.bounds, to: hdr))
                let nonOverlapping = zip(frames, frames.dropFirst()).allSatisfy { $0.maxX <= $1.minX + 0.5 }
                let fitsWidth = (frames.last?.maxX ?? 0) <= hdr.bounds.width + 0.5
                check(nonOverlapping && fitsWidth, "v1.3.0 D5: 880pt English hybrid UsagePage single-row header must not overlap or overflow (frames=\(frames), hdrW=\(hdr.bounds.width))")
            } else {
                check(false, "v1.3.0 D5: Missing English UsagePage header")
            }
            v130EnUsage.openCustomRangePopover()
            if let popVC = v130EnUsage.customRangePopoverController {
                popVC.view.layoutSubtreeIfNeeded()
                let popLeaks = allTextValues(popVC.view).filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil }
                check(popLeaks.isEmpty, "v1.3.0 English UsageCustomRangePopoverController must contain zero Chinese characters: \(popLeaks)")
                v130EnUsage.dismissCustomRangePopover()
            } else {
                check(false, "v1.3.0 English openCustomRangePopover must build UsageCustomRangePopoverController")
            }
            let v130EnLeaks = allTextValues(v130EnUsage.view).filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil }
            check(v130EnLeaks.isEmpty, "v1.3.0 English UsagePage (incl. custom) must contain zero Chinese characters: \(v130EnLeaks)")
            if let enReqCard = findViewById(v130EnUsage.view, "requests-cache-card"),
               let enReqSub = findViewById(enReqCard, "requests-subcard"),
               let enSpdSub = findViewById(enReqCard, "speed-subcard") {
                let rf = enReqCard.convert(enReqSub.bounds, from: enReqSub)
                let sf = enReqCard.convert(enSpdSub.bounds, from: enSpdSub)
                check(rf.maxX <= sf.minX + 0.5 && sf.maxX <= enReqCard.bounds.width + 0.5, "v1.3.0 English narrow UsagePage subcards must stay side-by-side inside card")
                check(abs(rf.width - sf.width) <= 1.0 && abs(rf.height - sf.height) <= 1.0, "v1.3.0 English narrow UsagePage subcards must have equal size")
            } else {
                check(false, "v1.3.0 English UsagePage must contain requests-cache-card and subcards")
            }
        }

        // 战区 2B 全量修复回归验证（隐私遮挡 PE-05、SSH 融合与徽标、策略弹窗、维护/关于/代理/图表）
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            defer {
                AccountIdentity.isPrivacyMaskEnabled = false
                SystemProxyResolver.testSystemProxySettingsOverride = nil
                L10n.shared.setLanguage("zh-Hans", notify: false)
            }

            // 1) UsageFilterSupport privacy mask fallback ID (VC-P1-16)
            let fallbackPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
            _ = UsageFilterSupport.syncAccountPopup(
                fallbackPopup,
                accounts: [["id": "secret-id@example.invalid"]],
                selectedId: "all",
                allTitle: "全部账号",
                masked: true
            )
            let maskedMenuTitles = (fallbackPopup.menu?.items ?? []).map(\.title)
            check(!maskedMenuTitles.contains { $0.contains("secret-id@example.invalid") }, "VC-P1-16: syncAccountPopup must mask fallback email-shaped ID (got \(maskedMenuTitles))")

            // 3) VC-P1-15 + VC-P1-19 + VC-P2-44 + VC-P3-04 (SshEnvironment)
            let longFqdn = "gpu-train-node-01.ml-infra.us-west-2.internal.corp.example.com"
            let longBadge = SshHostTagBadge(hostLabel: longFqdn, state: .online, scale: .regular, showStatusDot: true)
            let shortBadge = SshHostTagBadge(hostLabel: "dev-box", state: .online, scale: .regular, showStatusDot: true)
            check(longBadge.contentCompressionResistancePriority(for: .horizontal) == NSLayoutConstraint.Priority(720), "VC-P1-19: SshHostTagBadge horizontal compression resistance must be 720")
            check(longBadge.toolTip == longFqdn && shortBadge.toolTip == nil, "VC-P1-19: SshHostTagBadge must expose full host toolTip only when exceeding visual width cap")

            let nowEpoch = Date().timeIntervalSince1970
            let fusedNode = CanonicalHostEnvironment(
                environmentId: "host:fresh-ssh",
                hostLabel: "fresh-ssh",
                primaryRemoteKey: "rk-fused",
                windowCount: 1,
                state: .online,
                email: "fused@example.invalid",
                name: "Fused",
                tier: "PRO",
                matchedLocalAccountId: "acc-fused",
                lastError: "",
                quotaLastUpdated: nowEpoch,
                observedAt: nowEpoch,
                lastFocusedAt: nowEpoch,
                rawSession: [
                    "email": "fused@example.invalid",
                    "quotaGroups": [[
                        "key": "gemini",
                        "displayName": "Gemini",
                        "windows": [["period": "weekly", "percentage": 88, "stale": false]]
                    ]]
                ],
                probing: false,
                quotaFreshness: .fresh
            )
            let staleLocalAcc: [String: Any] = [
                "id": "acc-fused",
                "email": "fused@example.invalid",
                "quota_last_updated": nowEpoch - 3600,
                "quota_refresh_error": "OAuth token expired",
                "stale_groups": [["key": "gemini"]]
            ]
            let fusedAcc = SshEnvironmentResolver.fuseAccountQuota(account: staleLocalAcc, hosts: [fusedNode])
            check(fusedAcc["quota_refresh_error"] == nil && fusedAcc["stale_groups"] == nil, "VC-P1-15: fuseAccountQuota must clear stale local quota_refresh_error and stale_groups")
            check(SshEnvironmentResolver.resolveQuotaFreshness(forAccount: fusedAcc, staleThresholdSeconds: 900) == .fresh, "VC-P1-15: fused account freshness must resolve to .fresh")

            let wideMenu = SshEnvironmentVisuals.buildGroupedMenu(items: [
                EnvironmentContextPill.Item(scope: .all, hostLabel: "全部", secondaryText: "100%"),
                EnvironmentContextPill.Item(scope: .remote(environmentId: "ssh:\(longFqdn)"), hostLabel: longFqdn, state: .online, windowCount: 1, secondaryText: "48%")
            ])
            check(wideMenu.minimumWidth > 300 && wideMenu.minimumWidth <= 420, "VC-P3-04: EnvironmentContextPill menu must expand dynamic tabStop up to 380pt for long hostnames (got minWidth=\(wideMenu.minimumWidth))")

            // 4) VC-P2-11: SystemProxyResolver URLComponents double-port prevention
            SystemProxyResolver.testSystemProxySettingsOverride = [
                "HTTPEnable": 1,
                "HTTPProxy": "http://127.0.0.1:8080",
                "HTTPPort": 7890
            ]
            if case .active(let httpUrl, _, _, _) = SystemProxyResolver.resolve(mode: .system, manualUrl: "") {
                check(httpUrl == "http://127.0.0.1:8080", "VC-P2-11: existing port in proxy URL must not append duplicate port (got \(httpUrl))")
            } else {
                check(false, "VC-P2-11: expected .active proxy resolution for existing-port URL")
            }
            SystemProxyResolver.testSystemProxySettingsOverride = [
                "HTTPEnable": 1,
                "HTTPProxy": "http://127.0.0.1",
                "HTTPPort": 7890
            ]
            if case .active(let httpUrl2, _, _, _) = SystemProxyResolver.resolve(mode: .system, manualUrl: "") {
                check(httpUrl2 == "http://127.0.0.1:7890", "VC-P2-11: portless proxy URL must populate port via URLComponents (got \(httpUrl2))")
            } else {
                check(false, "VC-P2-11: expected .active proxy resolution for portless URL")
            }
            SystemProxyResolver.testSystemProxySettingsOverride = nil

            // 5) VC-P2-15: QuotaPresentation.menuAccountSummary must use effectiveStale(at:)
            let pastIso = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-7200))
            let overdueRaw: [String: Any] = [
                "quotaGroups": [[
                    "key": "gemini",
                    "displayName": "Gemini",
                    "summaryLabel": "Gemini",
                    "isStandalone": false,
                    "windows": [[
                        "period": "5h",
                        "label": "5h",
                        "known": true,
                        "remaining": 0.15,
                        "stale": false,
                        "resetTime": pastIso
                    ]]
                ]]
            ]
            let overdueSummary = QuotaPresentation.menuAccountSummary(overdueRaw)
            check(overdueSummary.contains(L10n.t("quota.stale", fallback: "已过期")), "VC-P2-15: menuAccountSummary must mark overdue reset window as stale via effectiveStale (got '\(overdueSummary)')")

            // 6) VC-P2-25 + VC-P2-40: UsagePage invalid custom range disables showLog & UsageLogController custom 5th segment
            let u2bDir = state.appendingPathComponent("v130-2b-regression")
            try? FileManager.default.removeItem(at: u2bDir)
            try FileManager.default.createDirectory(at: u2bDir, withIntermediateDirectories: true)
            let u2bHost = Assistant(state: u2bDir)
            u2bHost.configuration = try ConfigurationStore(state: u2bDir)
            u2bHost.bridge = BackendBridge(resources: state, state: u2bDir)
            u2bHost.reachable = true
            u2bHost.cachedAccounts = [
                [
                    "id": "acc-a",
                    "name": "Alpha",
                    "email": "alpha@example.invalid"
                ],
                [
                    "id": "acc-b",
                    "name": "Beta",
                    "email": "beta@example.invalid"
                ]
            ]
            u2bHost.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "usage_events" {
                    return ["ok": true, "period": payload["period"] as? String ?? "custom", "selectedEnvironmentId": "all", "selectedAccountId": "all", "snapshot_id": "s2b", "generated_at": 1761544400, "total": 0, "rows": []]
                }
                return [
                    "ok": true,
                    "period": payload["period"] as? String ?? "today",
                    "snapshotId": "u2b-snap",
                    "selectedEnvironmentId": "all",
                    "selectedAccountId": payload["accountId"] as? String ?? "all",
                    "availableAccounts": [
                        ["id": "acc-a", "email": "alpha@example.invalid"],
                        ["id": "acc-b", "email": "beta@example.invalid"]
                    ],
                    "summary": ["availability": "complete", "totalTokens": 0, "requestCount": 0, "estimatedUsd": 0.0],
                    "byModel": []
                ]
            }
            let u2bWin = makeHeadlessHostWindow(width: 960, height: 680)
            u2bHost.window = u2bWin
            let u2bUsage = UsagePage(app: u2bHost)
            u2bHost.usagePage = u2bUsage
            u2bWin.contentView = u2bUsage.view
            waitUntil(step: 0.01, description: "u2bUsage init") { !u2bUsage.loading }
            defer {
                u2bWin.contentView = nil
                u2bHost.usagePage = nil
                u2bHost.window = nil
                u2bWin.orderOut(nil)
            }
            // VC-P2-40: inverted custom range disables requestDetailsButton and guards showLog
            u2bUsage.applyCustomDateRange(startDate: "2026-11-26", endDate: "2026-11-20")
            check(!u2bUsage.requestDetailsButton.isEnabled, "VC-P2-40: invalid custom range must disable requestDetailsButton")
            u2bUsage.showLog()
            check(u2bUsage.logController == nil, "VC-P2-40: showLog must guard against inverted custom range")

            // VC-P2-25: valid custom range opens UsageLogController with 5th 'custom' segment selected, clicking 0 hides badge while keeping 5th segment returnable
            u2bUsage.applyCustomDateRange(startDate: "2026-11-20", endDate: "2026-11-25")
            check(u2bUsage.requestDetailsButton.isEnabled, "VC-P2-40: valid custom range must re-enable requestDetailsButton")
            u2bUsage.showLog()
            pump()
            if let logCtrl = u2bUsage.logController {
                check(logCtrl.period.segmentCount == 5 && logCtrl.period.selectedSegment == 4, "VC-P2-25: UsageLogController under custom must show and select 5th custom segment (count=\(logCtrl.period.segmentCount), sel=\(logCtrl.period.selectedSegment))")
                logCtrl.period.selectedSegment = 0
                logCtrl.periodChanged()
                check(!logCtrl.usingCustomRange && logCtrl.period.segmentCount == 5 && logCtrl.period.selectedSegment == 0 && logCtrl.customRangeBadge.isHidden, "VC-P2-25: selecting Today must hide custom badge while keeping 5th segment returnable")
                logCtrl.period.selectedSegment = 4
                logCtrl.periodChanged()
                check(logCtrl.usingCustomRange && !logCtrl.customRangeBadge.isHidden, "VC-P2-25: clicking 5th segment must restore inherited custom range")
                logCtrl.closeSheet()
                waitForSheetDetach(on: u2bWin, description: "u2b log detach")
            } else {
                check(false, "VC-P2-25: valid custom range showLog must present UsageLogController")
            }

            // 7) VC-P1-18: AccountPolicySheet removes design-control-width constraints before setting unified <=216pt width
            let policy2b = AccountPolicySheet(app: u2bHost, config: ["strategy": "priority", "monitored_model": "all", "reserve_percentage": 10, "candidate_min_percentage": 30], saved: {})
            let leftoverWidthConstraints = [policy2b.strategyPopup, policy2b.modelPopup].flatMap { popup in
                popup.constraints.filter { $0.identifier == "design-control-width" || $0.identifier == "design-control-max-width" }
            }
            check(leftoverWidthConstraints.isEmpty, "VC-P1-18: AccountPolicySheet must remove design-control-width constraints to avoid AutoLayout conflict")

            // 8) VC-P1-16: AddAccountSheet fail masks email
            AccountIdentity.isPrivacyMaskEnabled = true
            let add2b = AddAccountSheet(app: u2bHost, accountCount: 1, saved: {})
            add2b.fail("import failed for leak2@example.invalid")
            check(!add2b.status.stringValue.contains("leak2@example.invalid"), "VC-P1-16: AddAccountSheet.fail must mask emails when privacy mask is enabled")
            AccountIdentity.isPrivacyMaskEnabled = false

            // 9) VC-P2-14 + VC-P2-26 + VC-P3-06: MaintenanceSheetController + MaintenancePopover + AboutPage
            let mSheet = MaintenanceSheetController(app: u2bHost)
            mSheet.cachePage.feedbackLabel.stringValue = "stale feedback"
            mSheet.cachePage.feedbackLabel.isHidden = false
            mSheet.cachePage.clearTransientFeedback()
            check(mSheet.cachePage.feedbackLabel.isHidden && mSheet.cachePage.feedbackLabel.stringValue.isEmpty, "VC-P2-14: clearTransientFeedback must hide and clear residual feedbackLabel")
            mSheet.cachePage.snapshots = [[
                "id": "snap-9",
                "totalBytes": 9000,
                "fileCount": 9,
                "timestamp": Int(nowEpoch),
                "items": (1...9).map { "custom-item-\($0)" }
            ]]
            let snapPopoverView = mSheet.cachePage.makeDetailPopoverContentView(for: .snapshot)
            let snapPopoverTexts = allTextValues(snapPopoverView)
            check(snapPopoverTexts.contains { $0.contains("3") }, "VC-P3-06: snapshot popover with 9 items must include +3 more summary row (got \(snapPopoverTexts))")

            let about2b = AboutPage(app: u2bHost)
            AccountIdentity.isPrivacyMaskEnabled = true
            u2bHost.updateManager.simulateFailed("proxy timeout for leak3@example.invalid")
            about2b.refreshUpdateState()
            check(about2b.updateStatusLabel.toolTip != nil && !(about2b.updateStatusLabel.toolTip?.contains("leak3@example.invalid") ?? true), "VC-P2-26: AboutPage failed status must attach masked toolTip")
            u2bHost.updateManager.simulateRelease(nil)
            about2b.refreshUpdateState()
            check(about2b.updateStatusLabel.toolTip == nil, "VC-P2-26: AboutPage short non-error status must keep toolTip nil")
            AccountIdentity.isPrivacyMaskEnabled = false

            // 10) VC-P3-07: PreferencesController resets abandoned manual proxy draft
            let pref2b = PreferencesController(app: u2bHost)
            if let manualItem = pref2b.proxyModePopup.itemArray.first(where: { ($0.representedObject as? String) == AntigravityProxyMode.manual.rawValue }) {
                pref2b.proxyModePopup.select(manualItem)
                pref2b.proxyModeChanged()
            }
            check(!pref2b.proxyManualContainer.isHidden, "VC-P3-07: selecting Manual opens draft input")
            pref2b.resetAbandonedManualProxyDraft()
            check(pref2b.proxyManualContainer.isHidden, "VC-P3-07: abandoned empty manual draft must reset to effective mode")
        }

        // Visual audit Batch 1-3 regression assertions (P1-8..P1-13, P2-7..P2-11)
        do {
            let savedLocale = L10n.shared.currentLocale
            defer { _ = L10n.shared.setLanguage(savedLocale, notify: false) }

            let vaDir = state.appendingPathComponent("visual-audit-regression")
            try? FileManager.default.removeItem(at: vaDir)
            try FileManager.default.createDirectory(at: vaDir, withIntermediateDirectories: true)
            let vaHost = Assistant(state: vaDir)
            vaHost.configuration = try ConfigurationStore(state: vaDir)
            vaHost.bridge = BackendBridge(resources: state, state: vaDir)
            vaHost.reachable = true
            let nowVa = Date().timeIntervalSince1970
            let vaIso3h = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: nowVa + 3 * 3600 + 660))
            let vaIso4d = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: nowVa + 4 * 86400 + 36000))
            let vaIso1h39m = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: nowVa + 1 * 3600 + 2340))
            let vaIso2d7h = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: nowVa + 2 * 86400 + 25200))
            let vaLongName = "Extremely Long Enterprise Developer Display Name For Overflow Stress Testing 2026"
            vaHost.cachedAccounts = [
                [
                    "id": "va-acc-1",
                    "name": vaLongName,
                    "email": "enterprise.platform.engineering.superlong.alias@example.invalid",
                    "subscription_tier": "ULTRA",
                    "quota_updated_at": Int(nowVa),
                    "quotaGroups": [
                        [
                            "key": "gemini",
                            "displayName": "Gemini",
                            "summaryLabel": "Gemini",
                            "isStandalone": false,
                            "windows": [
                                ["period": "5h", "label": "5h", "known": true, "remaining": 0.84, "stale": false, "resetTime": vaIso3h],
                                ["period": "weekly", "label": "weekly", "known": true, "remaining": 0.42, "stale": false, "resetTime": vaIso4d]
                            ]
                        ],
                        [
                            "key": "claude",
                            "displayName": "Claude/GPT",
                            "summaryLabel": "Claude/GPT",
                            "isStandalone": false,
                            "windows": [
                                ["period": "5h", "label": "5h", "known": true, "remaining": 0.18, "stale": false, "resetTime": vaIso1h39m],
                                ["period": "weekly", "label": "weekly", "known": true, "remaining": 0.56, "stale": false, "resetTime": vaIso2d7h]
                            ]
                        ]
                    ]
                ]
            ]
            vaHost.activeAccountId = "va-acc-1"
            vaHost.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "usage_events" {
                    return [
                        "ok": true,
                        "period": payload["period"] as? String ?? "today",
                        "selectedEnvironmentId": "all",
                        "selectedAccountId": "all",
                        "snapshot_id": "va-snap",
                        "generated_at": Int(nowVa),
                        "total": 1,
                        "rows": [[
                            "model": "claude-opus-4-6-extended-thinking-high-experimental-2026-12",
                            "model_id": "claude-opus-4-6-extended-thinking-high-experimental-2026-12",
                            "thinking_effort": "high",
                            "environment_kind": "ssh",
                            "environment_id": "ssh:gpu-cluster-east-01.internal",
                            "environment_label": "gpu-cluster-east-01.internal",
                            "account_email": "enterprise.platform@example.invalid",
                            "input_tokens": 12420,
                            "output_tokens": 2428,
                            "cached_tokens": 283720,
                            "cache_write_tokens": 8500,
                            "output_tps": 89.5,
                            "timestamp_seconds": nowVa
                        ]]
                    ]
                }
                if cmd == "cache_status" {
                    return [
                        "ok": true,
                        "running": false,
                        "reclaimableBytes": 128_000_000,
                        "safeBytes": 96_000_000,
                        "historyBytes": 32_000_000,
                        "protectedBytes": 64_000_000,
                        "runtimeTargets": [],
                        "historyTargets": [],
                        "snapshots": [[
                            "id": "va-snap-1",
                            "totalBytes": 96_000_000,
                            "fileCount": 14,
                            "timestamp": Int(nowVa - 300),
                            "items": ["GPUCache", "DawnGraphiteCache"]
                        ]]
                    ]
                }
                return ["ok": true]
            }

            let vaWin = makeHeadlessHostWindow(width: 880, height: 580)
            vaHost.window = vaWin
            defer {
                vaWin.contentView = nil
                vaHost.window = nil
                vaWin.orderOut(nil)
            }

            // 1) P1-8: UsageLogController search field icon does not overlap placeholder/text rect
            _ = L10n.shared.setLanguage("zh-Hans", notify: false)
            let vaLog = UsageLogController(app: vaHost, period: "today")
            vaLog.show(in: vaWin, onDismiss: {})
            pump(0.05)
            vaLog.sheet.contentView?.layoutSubtreeIfNeeded()
            if let searchCell = vaLog.search.cell as? NSSearchFieldCell {
                let sBounds = vaLog.search.bounds
                let btnRect = searchCell.searchButtonRect(forBounds: sBounds)
                let txtRect = searchCell.searchTextRect(forBounds: sBounds)
                check(
                    sBounds.width > 0 && txtRect.minX >= btnRect.maxX + 2.0,
                    "VA-P1-8: UsageLogController searchTextRect.minX (\(txtRect.minX)) must be >= searchButtonRect.maxX + 2 (\(btnRect.maxX + 2))"
                )
            } else {
                check(false, "VA-P1-8: UsageLogController search must use NSSearchFieldCell")
            }
            vaLog.closeSheet()
            waitForSheetDetach(on: vaWin, description: "vaLog detach")

            // 2) P1-9: MenuFloatingPanel Tab 2 stays locked to panelWidth with 65+ char account display name
            _ = L10n.shared.setLanguage("en", notify: false)
            let vaMenuCtrl = vaHost.ensureMenuPanelController()
            let vaMenuPanel = vaHost.ensureMenuPanel(hosting: vaMenuCtrl)
            vaMenuPanel.setFrameOrigin(NSPoint(x: -24000, y: -24000))
            vaMenuCtrl.panelWillOpen()
            vaMenuCtrl.selectTab(2, persist: false)
            pump(0.05)
            vaMenuCtrl.view.layoutSubtreeIfNeeded()
            check(
                vaMenuPanel.frame.width <= MenuPanelController.panelWidth + 0.5,
                "VA-P1-9: MenuFloatingPanel Tab 2 width (\(vaMenuPanel.frame.width)) must stay <= \(MenuPanelController.panelWidth + 0.5)"
            )
            vaMenuPanel.orderOut(nil)

            // 3) P1-10: UsageEventCard attributed model string carries truncating lineBreakMode & non-empty accountLabel width >= 80
            let vaCardHost = NSView(frame: NSRect(x: 0, y: 0, width: 656, height: 64))
            let vaCard = UsageEventCard(frame: NSRect(x: 0, y: 0, width: 656, height: 64))
            vaCard.translatesAutoresizingMaskIntoConstraints = false
            vaCardHost.addSubview(vaCard)
            NSLayoutConstraint.activate([
                vaCard.leadingAnchor.constraint(equalTo: vaCardHost.leadingAnchor),
                vaCard.trailingAnchor.constraint(equalTo: vaCardHost.trailingAnchor),
                vaCard.topAnchor.constraint(equalTo: vaCardHost.topAnchor),
                vaCard.bottomAnchor.constraint(equalTo: vaCardHost.bottomAnchor)
            ])
            vaCard.configure([
                "model": "claude-opus-4-6-extended-thinking-high-experimental-2026-12",
                "model_id": "claude-opus-4-6-extended-thinking-high-experimental-2026-12",
                "thinking_effort": "high",
                "environment_kind": "ssh",
                "environment_id": "ssh:gpu-cluster-east-01.internal",
                "environment_label": "gpu-cluster-east-01.internal",
                "account_email": "enterprise.platform@example.invalid",
                "input_tokens": 12420,
                "output_tokens": 2428,
                "cached_tokens": 283720,
                "cache_write_tokens": 8500,
                "output_tps": 89.5,
                "timestamp_seconds": nowVa
            ])
            vaCardHost.layoutSubtreeIfNeeded()
            let vaModelAttr = vaCard.modelLabel.attributedStringValue
            let vaPara = vaModelAttr.length > 0 ? (vaModelAttr.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle) : nil
            let hasTruncatingBreak = vaPara?.lineBreakMode == .byTruncatingMiddle
                || vaPara?.lineBreakMode == .byTruncatingTail
                || vaPara?.lineBreakMode == .byTruncatingHead
            check(hasTruncatingBreak, "VA-P1-10: UsageEventCard modelLabel attributedStringValue must specify truncating lineBreakMode")
            check(
                !vaCard.accountLabel.isHidden && vaCard.accountLabel.bounds.width >= 80.0,
                "VA-P1-10: UsageEventCard non-empty accountLabel width (\(vaCard.accountLabel.bounds.width)) must be >= 80pt"
            )

            // 4) P1-11 + Unified 2x2 Summary Card: UsageCustomRangePopoverController single-line cycles + always-on 52pt summary card + folded 4-seg common bar do not truncate or jump in zh-Hans and en
            for locale in ["zh-Hans", "en"] {
                _ = L10n.shared.setLanguage(locale, notify: false)
                let opts = UsageQuotaCycleCatalog.buildOptions(
                    contract: QuotaPresentation.contract(vaHost.cachedAccounts[0]),
                    targetAccountId: "va-acc-1",
                    now: Date(timeIntervalSince1970: nowVa)
                )
                func makePopAndMeasure(
                    activeCycleId: String?,
                    activePreset: UsagePage.CustomDatePreset?,
                    commonIndex: Int?,
                    folded: Bool
                ) -> (UsageCustomRangePopoverController, NSWindow, CGFloat, CGFloat) {
                    let vc = UsageCustomRangePopoverController(
                        startDate: "2026-11-26",
                        endDate: "2026-12-02",
                        cycleOptions: opts,
                        activeCycleId: activeCycleId,
                        activeCalendarPreset: activePreset
                    )
                    vc.activeCommonPeriodIndex = commonIndex
                    if folded {
                        vc.commonPeriodTitles = ["today", "7d", "30d", "all"].map { L10n.t("usage.custom.common.\($0)") }
                    }
                    let win = makeHeadlessHostWindow(width: 550, height: 420)
                    win.contentViewController = vc
                    vc.view.layoutSubtreeIfNeeded()
                    let fit = vc.view.fittingSize
                    win.setContentSize(NSSize(width: max(550, fit.width), height: fit.height))
                    vc.view.layoutSubtreeIfNeeded()
                    return (vc, win, vc.view.bounds.height, vc.cycleInfoBox.bounds.height)
                }

                // 4a) Folded narrow mode + Official cycle selected
                let (popVC, popWin, cycleTotalH, cycleCardH) = makePopAndMeasure(
                    activeCycleId: opts.first(where: { $0.isAvailable })?.id,
                    activePreset: nil,
                    commonIndex: nil,
                    folded: true
                )
                check(findViewById(popVC.view, "usage-custom-common-seg") != nil, "VA-P1-11 (\(locale)): folded popover must render compact 4-segment common bar")
                check(!popVC.cycleInfoBox.isHidden, "VA-P1-11 (\(locale)): summary card must be visible for official cycle")
                check(cycleCardH >= 40 && cycleCardH <= 64, "VA-P1-11 (\(locale)): summary card height must stay compact without vertical stretching (got \(cycleCardH))")
                check(cycleTotalH <= 440, "VA-P1-11 (\(locale)): folded popover height must stay compact (got \(cycleTotalH))")

                // Verify single-line cycle rows fit titles without truncation and preserve subtitle tooltips
                let expectedTitles = Set(opts.map(\.menuTitle))
                var checkedCycleTitles = 0
                var checkedTooltips = 0
                func walkPopover(_ v: NSView) {
                    if let row = v as? UsageCustomPopoverRow, let tip = row.toolTip, !tip.isEmpty {
                        checkedTooltips += 1
                    }
                    if let tf = v as? NSTextField, !tf.isHidden, expectedTitles.contains(tf.stringValue) {
                        checkedCycleTitles += 1
                        let measuredW = ceil((tf.stringValue as NSString).size(withAttributes: [.font: tf.font ?? NSFont.systemFont(ofSize: 12)]).width)
                        check(
                            measuredW <= tf.bounds.width + 1.5,
                            "VA-P1-11 (\(locale)): popover cycle title '\(tf.stringValue)' truncated (measured=\(measuredW) > bounds=\(tf.bounds.width))"
                        )
                    }
                    for child in v.subviews { walkPopover(child) }
                }
                walkPopover(popVC.view)
                check(checkedCycleTitles >= 4, "VA-P1-11 (\(locale)): expected >= 4 cycle titles checked, got \(checkedCycleTitles)")
                check(checkedTooltips >= 4, "VA-P1-11 (\(locale)): expected >= 4 cycle tooltips preserved, got \(checkedTooltips)")
                popWin.orderOut(nil)

                // 4b) Common period (7d & all), Calendar preset, and Custom date keep identical always-on summary card & zero height jump
                let (popCommon, winCommon, commonTotalH, commonCardH) = makePopAndMeasure(activeCycleId: nil, activePreset: nil, commonIndex: 1, folded: true)
                check(!popCommon.cycleInfoBox.isHidden && commonCardH >= 40 && commonCardH <= 64, "VA-P1-11 (\(locale)): common 7d must keep compact summary card (h=\(commonCardH))")
                check(abs(commonTotalH - cycleTotalH) <= 2.0, "VA-P1-11 (\(locale)): common 7d height (\(commonTotalH)) must match cycle height (\(cycleTotalH)) with zero jump")
                winCommon.orderOut(nil)

                let (popAll, winAll, allTotalH, allCardH) = makePopAndMeasure(activeCycleId: nil, activePreset: nil, commonIndex: 3, folded: true)
                check(!popAll.cycleInfoBox.isHidden && allCardH >= 40 && allCardH <= 64, "VA-P1-11 (\(locale)): common all must keep compact summary card (h=\(allCardH))")
                check(abs(allTotalH - cycleTotalH) <= 2.0, "VA-P1-11 (\(locale)): common all height (\(allTotalH)) must match cycle height (\(cycleTotalH)) with zero jump")
                winAll.orderOut(nil)

                let (popPreset, winPreset, presetTotalH, presetCardH) = makePopAndMeasure(activeCycleId: nil, activePreset: .thisWeek, commonIndex: nil, folded: true)
                check(!popPreset.cycleInfoBox.isHidden && presetCardH >= 40 && presetCardH <= 64, "VA-P1-11 (\(locale)): calendar preset must keep compact summary card (h=\(presetCardH))")
                check(abs(presetTotalH - cycleTotalH) <= 2.0, "VA-P1-11 (\(locale)): calendar preset height (\(presetTotalH)) must match cycle height (\(cycleTotalH)) with zero jump")
                winPreset.orderOut(nil)

                let (popCustom, winCustom, customTotalH, customCardH) = makePopAndMeasure(activeCycleId: nil, activePreset: nil, commonIndex: nil, folded: true)
                check(!popCustom.cycleInfoBox.isHidden && customCardH >= 40 && customCardH <= 64, "VA-P1-11 (\(locale)): custom date must keep compact summary card (h=\(customCardH))")
                check(abs(customTotalH - cycleTotalH) <= 2.0, "VA-P1-11 (\(locale)): custom date height (\(customTotalH)) must match cycle height (\(cycleTotalH)) with zero jump")
                winCustom.orderOut(nil)
            }

            // 5) P1-12 + P2-11: English 880x580 critical subtitles wrap up to 2 lines without clipping & QuotaBarView overdue+stale fits
            _ = L10n.shared.setLanguage("en", notify: false)
            func assertMultilineNoClip(_ label: NSTextField, name: String) {
                check(label.maximumNumberOfLines == 2, "VA-P1-12: \(name) must allow 2 lines (got \(label.maximumNumberOfLines))")
                let neededH = ceil(label.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: max(1, label.bounds.width), height: 10000)).height ?? 0)
                check(
                    label.bounds.width > 0 && neededH <= label.bounds.height + 2.5,
                    "VA-P1-12: \(name) clipped at 880x580 EN (neededH=\(neededH) > boundsH=\(label.bounds.height), boundsW=\(label.bounds.width))"
                )
            }

            // 5a) Overview debug port warning banner
            let vaOverview = DashboardPage(app: vaHost)
            let overviewSplitHost = NSView(frame: NSRect(x: 0, y: 0, width: 690, height: 580))
            vaOverview.view.translatesAutoresizingMaskIntoConstraints = false
            overviewSplitHost.addSubview(vaOverview.view)
            pin(vaOverview.view, to: overviewSplitHost)
            vaWin.contentView = overviewSplitHost
            vaOverview.debugPortBannerBox.isHidden = false
            vaOverview.debugPortBodyLabel.stringValue = L10n.t("debug_port_missing.banner_body")
            overviewSplitHost.layoutSubtreeIfNeeded()
            assertMultilineNoClip(vaOverview.debugPortBodyLabel, name: "Overview.debugPortBodyLabel")

            // 5b) Accounts standby advisor subtitle
            let vaAccounts = AccountsPage(app: vaHost)
            let accSplitHost = NSView(frame: NSRect(x: 0, y: 0, width: 690, height: 580))
            vaAccounts.view.translatesAutoresizingMaskIntoConstraints = false
            accSplitHost.addSubview(vaAccounts.view)
            pin(vaAccounts.view, to: accSplitHost)
            vaWin.contentView = accSplitHost
            vaAccounts.policySubtitleLabel.stringValue = "Monitor All Available Models · Recommend at ≤ 15% (≥ 35%, confirm to switch) · Local only"
            accSplitHost.layoutSubtreeIfNeeded()
            assertMultilineNoClip(vaAccounts.policySubtitleLabel, name: "Accounts.policySubtitleLabel")

            // 5c) Settings refresh interval subtitle
            let vaPrefs = PreferencesController(app: vaHost)
            let prefSplitHost = NSView(frame: NSRect(x: 0, y: 0, width: 690, height: 580))
            vaPrefs.view.translatesAutoresizingMaskIntoConstraints = false
            prefSplitHost.addSubview(vaPrefs.view)
            pin(vaPrefs.view, to: prefSplitHost)
            vaWin.contentView = prefSplitHost
            prefSplitHost.layoutSubtreeIfNeeded()
            var foundRefreshSubtitle: NSTextField?
            func findRefreshSub(_ v: NSView) {
                if let tf = v as? NSTextField, tf.stringValue.contains("Manual Only") {
                    foundRefreshSubtitle = tf
                    return
                }
                for child in v.subviews where foundRefreshSubtitle == nil { findRefreshSub(child) }
            }
            findRefreshSub(vaPrefs.view)
            if let refreshSub = foundRefreshSubtitle {
                assertMultilineNoClip(refreshSub, name: "Settings.refreshSubtitle")
            } else {
                check(false, "VA-P1-12: failed to locate Settings refresh interval English subtitle")
            }

            // P2-11 quick guard: QuotaBarView at 880x580 column width (~276pt) fits overdue+stale reset text
            let vaBarHost = NSView(frame: NSRect(x: 0, y: 0, width: 276, height: 36))
            let vaBar = QuotaBarView(title: "Claude/GPT · 5 Hours", percentage: 18, resetText: "Reset overdue · Stale data", stale: true)
            vaBar.translatesAutoresizingMaskIntoConstraints = false
            vaBarHost.addSubview(vaBar)
            pin(vaBar, to: vaBarHost)
            vaBarHost.layoutSubtreeIfNeeded()
            let vaResetMeasured = ceil((vaBar.resetLabel.stringValue as NSString).size(withAttributes: [.font: vaBar.resetLabel.font ?? NSFont.systemFont(ofSize: 10)]).width)
            check(
                vaResetMeasured <= vaBar.resetLabel.bounds.width + 1.0,
                "VA-P2-11: QuotaBarView overdue+stale text '\(vaBar.resetLabel.stringValue)' must not truncate at 276pt (measured=\(vaResetMeasured) > bounds=\(vaBar.resetLabel.bounds.width))"
            )

            // 6) P1-13: UpdateSheetController downloading state has zero hasAmbiguousLayout and percentLabel right-aligned with progressBar
            let vaRelease = AppReleaseInfo(
                version: "1.4.0",
                tagName: "v1.4.0",
                title: "GravityBox v1.4.0",
                changelog: "- Regression verification release",
                publishedDate: "2026-12-02",
                htmlURL: URL(string: "https://github.com/example/gravitybox/releases/tag/v1.4.0")!,
                dmgURL: URL(string: "https://example.invalid/GravityBox-1.4.0-arm64.dmg"),
                sha256URL: URL(string: "https://example.invalid/GravityBox-1.4.0-arm64.dmg.sha256")
            )
            vaHost.updateManager.simulateRelease(vaRelease)
            vaHost.presentUpdateSheet()
            pump(0.04)
            if let upd = vaHost.updateSheetController, let root = upd.sheet.contentView {
                vaHost.updateManager.simulateDownloading(vaRelease, progressPercent: 64, completedBytes: 26_843_545, totalBytes: 41_943_040)
                pump(0.04)
                root.layoutSubtreeIfNeeded()
                var ambiguousViews: [String] = []
                func walkAmbiguous(_ v: NSView) {
                    if v.isHidden { return }
                    if v.hasAmbiguousLayout {
                        ambiguousViews.append(String(describing: type(of: v)))
                    }
                    for child in v.subviews { walkAmbiguous(child) }
                }
                walkAmbiguous(root)
                check(ambiguousViews.isEmpty, "VA-P1-13: UpdateSheetController downloading must have zero ambiguous layout (found \(ambiguousViews))")
                let pctMaxX = upd.progressPercentLabel.convert(upd.progressPercentLabel.bounds, to: root).maxX
                let barMaxX = upd.progressBarView.convert(upd.progressBarView.bounds, to: root).maxX
                check(
                    abs(pctMaxX - barMaxX) <= 1.0,
                    "VA-P1-13: UpdateSheetController percentLabel.maxX (\(pctMaxX)) must align with progressBar.maxX (\(barMaxX))"
                )
                upd.closeSheet()
                waitForSheetDetach(on: vaWin, description: "vaUpdate detach")
            } else {
                check(false, "VA-P1-13: failed to present UpdateSheetController")
            }

            // 7) P2-8: MaintenanceSheetController English stays within sheetWidth + 0.5
            _ = L10n.shared.setLanguage("en", notify: false)
            let vaMaint = MaintenanceSheetController(app: vaHost)
            vaMaint.show(in: vaWin)
            pump(0.06)
            vaMaint.sheet.contentView?.layoutSubtreeIfNeeded()
            let maintW = vaMaint.sheet.contentView?.bounds.width ?? 0
            check(
                maintW > 0 && maintW <= MaintenanceSheetController.sheetWidth + 0.5,
                "VA-P2-8: MaintenanceSheetController EN width (\(maintW)) must stay <= \(MaintenanceSheetController.sheetWidth + 0.5)"
            )
            vaMaint.closeSheet()
            waitForSheetDetach(on: vaWin, description: "vaMaint detach")
        }

        // 配额满额等效估算（QuotaEquivalenceCalculator + UsageQuotaCycleOption 元数据 + UsagePage 入口微胶囊 + 2×2 Sheet）回归测试
        do {
            let savedLocale = L10n.shared.currentLocale
            let savedMask = AccountIdentity.isPrivacyMaskEnabled
            defer {
                AccountIdentity.isPrivacyMaskEnabled = savedMask
                _ = L10n.shared.setLanguage(savedLocale, notify: false)
            }

            // 1) modelMatchesPool 全池匹配与隔离断言
            check(QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "all", model: "anything", modelId: "x"), "QE: familyKey=all must match all models")
            check(QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "gemini", model: "Gemini 3 Pro", modelId: "gemini-3-pro"), "QE: gemini pool must match gemini models")
            check(!QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "gemini", model: "Claude Sonnet 4.6", modelId: "claude-sonnet-4-6"), "QE: gemini pool must exclude Claude")
            check(!QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "gemini", model: "GPT-5", modelId: "gpt-5"), "QE: gemini pool must exclude GPT")
            check(!QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "gemini", model: "OpenAI o3", modelId: "openai/o3"), "QE: gemini pool must exclude OpenAI")
            check(!QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "gemini", model: "Gemini Argon", modelId: "gemini-argon"), "QE: gemini pool must exclude Argon")
            check(!QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "gemini", model: "Gemini Carbon", modelId: "gemini-carbon"), "QE: gemini pool must exclude Carbon")
            check(QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "claude", model: "Claude Opus 4.6", modelId: "claude-opus-4-6"), "QE: claude pool must match Claude")
            check(QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "claude", model: "Sonnet", modelId: "sonnet-4"), "QE: claude pool must match Sonnet")
            check(QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "claude", model: "GPT-5.2", modelId: "gpt-5.2"), "QE: claude pool must match GPT")
            check(QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "claude", model: "o3-mini", modelId: "o3-mini"), "QE: claude pool must match o3")
            check(QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "claude", model: "o4-mini", modelId: "o4-mini"), "QE: claude pool must match o4")
            check(QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "claude", model: "o1-preview", modelId: "o1-preview"), "QE: claude pool must match o1")
            check(!QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "claude", model: "Gemini 3 Pro", modelId: "gemini-3-pro"), "QE: claude pool must exclude Gemini")
            check(!QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "claude", model: "Gemini Pro1", modelId: "gemini-pro1"), "QE: claude pool must not falsely match o1 inside pro1")
            check(QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "argon", model: "Argon Preview", modelId: "argon-1") && !QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "argon", model: "Gemini 3 Pro", modelId: "gemini-3-pro"), "QE: standalone argon pool must match only argon")

            // 2) evaluate 全状态分支断言
            func makeCycleOpt(
                id: String = "claude:weekly",
                familyKey: String = "claude",
                isAvailable: Bool = true,
                remainingPct: Int? = 66,
                isStale: Bool = false,
                isExpired: Bool = false,
                isIdle: Bool = false
            ) -> UsageQuotaCycleOption {
                UsageQuotaCycleOption(
                    id: id,
                    window: "weekly",
                    familyKey: familyKey,
                    familyTitle: familyKey == "gemini" ? "Gemini" : "Claude/GPT",
                    menuTitle: familyKey == "gemini" ? "Gemini · 本周" : "Claude/GPT · 本周",
                    buttonShortTitle: familyKey == "gemini" ? "Gemini 本周" : "Claude 本周",
                    trendTitle: familyKey == "gemini" ? "Gemini · 本周配额周期" : "Claude/GPT · 本周配额周期",
                    subtitle: "",
                    metaText: "11-26–12-03",
                    rangeSummaryText: "11-26 10:00 → 12-03 10:00",
                    countdownText: "2天后重置",
                    startSec: 1_795_600_000,
                    endExclusiveSec: 1_796_204_800,
                    resetTimeIso: "2026-12-03T10:00:00Z",
                    isAvailable: isAvailable,
                    targetAccountId: "qe-acc-1",
                    remainingPct: remainingPct,
                    isStale: isStale,
                    isExpired: isExpired,
                    isIdle: isIdle
                )
            }

            let sampleModels: [[String: Any]] = [
                [
                    "model": "claude-sonnet-4-6",
                    "promptTokens": 1_200_000,
                    "cachedTokens": 6_000_000,
                    "totalTokens": 7_412_000,
                    "estimatedUsd": 5.58,
                    "priced": true
                ],
                [
                    "model": "gemini-3-pro",
                    "promptTokens": 500_000,
                    "cachedTokens": 2_000_000,
                    "totalTokens": 2_600_000,
                    "estimatedUsd": 1.80,
                    "priced": true
                ]
            ]

            // >= 15% 正常反推（Claude 34% 已用，排除 Gemini）
            let readyEst = QuotaEquivalenceCalculator.evaluate(option: makeCycleOpt(familyKey: "claude", remainingPct: 66), models: sampleModels)
            check(readyEst.status == .ready && !readyEst.isRough && !readyEst.isPartialPricing && !readyEst.isUnpriced, "QE: 34% used priced pool must be normal ready")
            check(readyEst.usedPct == 34 && readyEst.remainingPct == 66 && readyEst.poolTokens == 7_412_000, "QE: ready pool must sum only matching Claude models (got tokens=\(readyEst.poolTokens))")
            check(readyEst.impliedFullTokens == Int(round(7_412_000.0 / 0.34)), "QE: impliedFullTokens mismatch (got \(readyEst.impliedFullTokens))")
            check(abs((readyEst.impliedFullUsd ?? 0) - (5.58 / 0.34)) < 0.001, "QE: impliedFullUsd mismatch")
            check(readyEst.cacheRatePct == 83, "QE: cacheRatePct must be 6M/(1.2M+6M)=83% (got \(String(describing: readyEst.cacheRatePct)))")

            // 5% ~ 14% 粗略估算
            let roughEst = QuotaEquivalenceCalculator.evaluate(option: makeCycleOpt(familyKey: "gemini", remainingPct: 90), models: sampleModels)
            check(roughEst.status == .ready && roughEst.isRough && !roughEst.isPartialPricing && !roughEst.isUnpriced, "QE: 10% used must mark isRough=true")
            check(roughEst.impliedFullTokens == 26_000_000 && abs((roughEst.impliedFullUsd ?? 0) - 18.0) < 0.001, "QE: 10% rough extrapolation must scale 10x")

            // < 5% 样本不足
            let lowEst = QuotaEquivalenceCalculator.evaluate(option: makeCycleOpt(remainingPct: 97), models: sampleModels)
            check(lowEst.status == .lowSample(usedPct: 3), "QE: 3% used must return .lowSample(usedPct: 3)")

            // 部分未定价
            let partialModels: [[String: Any]] = [
                ["model": "claude-opus-4-6", "totalTokens": 4_000_000, "promptTokens": 1_000_000, "cachedTokens": 3_000_000, "estimatedUsd": 8.0, "priced": true],
                ["model": "gpt-5-preview", "totalTokens": 1_000_000, "promptTokens": 500_000, "cachedTokens": 500_000, "estimatedUsd": 0.0, "priced": false]
            ]
            let partialEst = QuotaEquivalenceCalculator.evaluate(option: makeCycleOpt(familyKey: "claude", remainingPct: 80), models: partialModels)
            check(partialEst.status == .ready && partialEst.isPartialPricing && !partialEst.isUnpriced && abs((partialEst.impliedFullUsd ?? 0) - 40.0) < 0.001, "QE: mixed priced+unpriced must mark isPartialPricing=true with non-nil impliedFullUsd")

            // 全未定价
            let unpricedModels: [[String: Any]] = [
                ["model": "claude-experimental", "totalTokens": 2_000_000, "promptTokens": 500_000, "cachedTokens": 1_500_000, "estimatedUsd": 0.0, "priced": false]
            ]
            let unpricedEst = QuotaEquivalenceCalculator.evaluate(option: makeCycleOpt(familyKey: "claude", remainingPct: 80), models: unpricedModels)
            check(unpricedEst.status == .ready && unpricedEst.isUnpriced && !unpricedEst.isPartialPricing && unpricedEst.impliedFullUsd == nil && unpricedEst.impliedFullTokens == 10_000_000, "QE: fully unpriced pool must set impliedFullUsd=nil and isUnpriced=true")

            // stale / expired / idle / unavailable / noLedger
            check(QuotaEquivalenceCalculator.evaluate(option: makeCycleOpt(remainingPct: 60, isStale: true), models: sampleModels).status == .stale, "QE: isStale must return .stale")
            check(QuotaEquivalenceCalculator.evaluate(option: makeCycleOpt(remainingPct: 60, isExpired: true), models: sampleModels).status == .stale, "QE: isExpired must return .stale")
            check(QuotaEquivalenceCalculator.evaluate(option: makeCycleOpt(isAvailable: false, remainingPct: 100, isIdle: true), models: sampleModels).status == .idle, "QE: isIdle must return .idle")
            check(QuotaEquivalenceCalculator.evaluate(option: makeCycleOpt(isAvailable: false, remainingPct: nil), models: sampleModels).status == .unavailable, "QE: unavailable option must return .unavailable")
            check(QuotaEquivalenceCalculator.evaluate(option: makeCycleOpt(familyKey: "argon", remainingPct: 70), models: sampleModels).status == .noLedger(usedPct: 30), "QE: zero matching tokens must return .noLedger(usedPct: 30)")

            // 3) UsageQuotaCycleCatalog 元数据填充 + UsagePage 880x580 EN 防重叠 + QuotaEquivalenceSheetController 离屏验证
            let qeDir = state.appendingPathComponent("quota-equivalence-regression")
            try? FileManager.default.removeItem(at: qeDir)
            try FileManager.default.createDirectory(at: qeDir, withIntermediateDirectories: true)
            let qeHost = Assistant(state: qeDir)
            qeHost.configuration = try ConfigurationStore(state: qeDir)
            qeHost.bridge = BackendBridge(resources: state, state: qeDir)
            qeHost.reachable = true
            let qeNow = Date()
            let qeIso = ISO8601DateFormatter()
            qeHost.cachedAccounts = [[
                "id": "qe-acc-1",
                "name": "Alex Chen",
                "email": "alex.chen@example.invalid",
                "subscription_tier": "PRO",
                "quotaGroups": [
                    [
                        "key": "gemini",
                        "displayName": "Gemini",
                        "windows": [
                            ["period": "5h", "known": true, "remaining": 0.97, "stale": false, "resetTime": qeIso.string(from: qeNow.addingTimeInterval(4 * 3600 + 20 * 60))],
                            ["period": "weekly", "known": true, "remaining": 0.88, "stale": false, "resetTime": qeIso.string(from: qeNow.addingTimeInterval(5 * 86_400 + 8 * 3600))]
                        ]
                    ],
                    [
                        "key": "claude",
                        "displayName": "Claude/GPT",
                        "windows": [
                            ["period": "5h", "known": true, "remaining": 1.0, "stale": false],
                            ["period": "weekly", "known": true, "remaining": 0.66, "stale": false, "resetTime": qeIso.string(from: qeNow.addingTimeInterval(2 * 86_400 + 4 * 3600))]
                        ]
                    ]
                ]
            ]]
            qeHost.activeAccountId = "qe-acc-1"

            var qeCommands: [String] = []
            qeHost.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                qeCommands.append(cmd)
                if cmd == "usage_summary" {
                    return [
                        "ok": true,
                        "period": payload["period"] as? String ?? "custom",
                        "snapshotId": "qe-snap",
                        "selectedEnvironmentId": "all",
                        "selectedAccountId": payload["accountId"] as? String ?? "all",
                        "summary": [
                            "availability": "complete",
                            "totalTokens": 10_012_000,
                            "promptTokens": 1_700_000,
                            "cachedTokens": 8_000_000,
                            "requestCount": 42,
                            "estimatedUsd": 7.38
                        ],
                        "byModel": sampleModels
                    ]
                }
                return ["ok": true]
            }

            let catalogOpts = UsageQuotaCycleCatalog.buildOptions(
                contract: QuotaPresentation.contract(qeHost.cachedAccounts[0]),
                targetAccountId: "qe-acc-1",
                now: qeNow
            )
            check(catalogOpts.first(where: { $0.id == "gemini:5h" })?.remainingPct == 97, "QE: buildOptions must populate remainingPct for gemini:5h")
            check(catalogOpts.first(where: { $0.id == "idle:claude:5h" })?.isIdle == true && catalogOpts.first(where: { $0.id == "idle:claude:5h" })?.remainingPct == 100, "QE: buildOptions must populate isIdle=true and remainingPct=100")
            check(catalogOpts.first(where: { $0.id == "claude:weekly" })?.remainingPct == 66 && catalogOpts.first(where: { $0.id == "claude:weekly" })?.isStale == false, "QE: buildOptions must populate claude:weekly remainingPct=66")

            _ = L10n.shared.setLanguage("en", notify: false)
            let qeWin = makeHeadlessHostWindow(width: 670, height: 580)
            qeHost.window = qeWin
            let qeUsage = UsagePage(app: qeHost)
            qeHost.usagePage = qeUsage
            qeWin.contentView = qeUsage.view
            waitUntil(step: 0.01, description: "qeUsage initial load") { !qeUsage.loading }
            defer {
                qeWin.contentView = nil
                qeHost.usagePage = nil
                qeHost.window = nil
                qeWin.orderOut(nil)
            }

            if let claudeWeekly = qeUsage.resolveQuotaCycleCatalog(now: qeNow).first(where: { $0.id == "claude:weekly" }) {
                qeUsage.applyQuotaCycleOption(claudeWeekly)
                waitUntil(step: 0.01, description: "qeUsage claude weekly cycle load") { !qeUsage.loading }
            }
            qeWin.contentView?.layoutSubtreeIfNeeded()

            if let trendTitleStack = findViewById(qeUsage.view, "usage-trend-title-stack") {
                let pillRect = qeUsage.quotaEstimateButton.convert(qeUsage.quotaEstimateButton.bounds, to: qeUsage.view)
                let titleRect = trendTitleStack.convert(trendTitleStack.bounds, to: qeUsage.view)
                let metricRect = qeUsage.totalTokensMetric.convert(qeUsage.totalTokensMetric.bounds, to: qeUsage.view)
                let gap = pillRect.minX - metricRect.maxX
                check(abs(pillRect.height - DesignDisclosureButton.pillHeight) <= 0.5, "QE: quotaEstimateButton height must be \(DesignDisclosureButton.pillHeight)pt (got \(pillRect.height))")
                check(qeUsage.quotaEstimateButton.isDescendant(of: trendTitleStack) && titleRect.minX <= pillRect.minX + 0.5 && pillRect.maxX <= titleRect.maxX + 0.5, "QE: quotaEstimateButton must live inside top-right usage-trend-title-stack")
                check(gap >= 80.0, "QE: 880x580 EN UsagePage quotaEstimateButton must keep >=80pt gap from totalTokensMetric (got \(gap)pt)")
            } else {
                check(false, "QE: missing usage-trend-title-stack")
            }

            // 打开 2×2 Sheet，核验零后台配额请求、锁宽 640pt、零歧义布局、零中文泄漏、隐私遮挡生效
            qeCommands.removeAll()
            qeUsage.showQuotaEquivalenceSheet()
            pump(0.08)
            if let sheetCtrl = qeUsage.quotaEquivalenceSheet, let sheetRoot = sheetCtrl.sheet.contentView {
                waitUntil(step: 0.01, description: "qeSheet ledger queries complete") { sheetCtrl.loadingOptionIds.isEmpty }
                sheetRoot.layoutSubtreeIfNeeded()
                check(!qeCommands.contains("quota_refresh") && !qeCommands.contains("quota_refresh_start"), "QE: opening sheet must never trigger background quota RPC (cmds=\(qeCommands))")
                check(sheetRoot.bounds.width <= QuotaEquivalenceSheetController.sheetWidth + 0.5, "QE: sheet width (\(sheetRoot.bounds.width)) must stay <= 640.5pt")
                var qeAmbiguous: [String] = []
                func walkQE(_ v: NSView) {
                    if v.isHidden { return }
                    if v.hasAmbiguousLayout { qeAmbiguous.append(String(describing: type(of: v))) }
                    for child in v.subviews { walkQE(child) }
                }
                walkQE(sheetRoot)
                check(qeAmbiguous.isEmpty, "QE: QuotaEquivalenceSheetController must have zero hasAmbiguousLayout (got \(qeAmbiguous))")
                let sheetEnLeaks = allTextValues(sheetRoot).filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil }
                check(sheetEnLeaks.isEmpty, "QE: English sheet must contain zero Chinese characters (got \(sheetEnLeaks))")
                let footNeededH = ceil(sheetCtrl.footnoteLabel.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: max(1, sheetCtrl.footnoteLabel.bounds.width), height: 10000)).height ?? 0)
                check(
                    sheetCtrl.footnoteLabel.bounds.width > 0 && footNeededH <= sheetCtrl.footnoteLabel.bounds.height + 2.5,
                    "QE: English sheet footnote must not clip (neededH=\(footNeededH) > boundsH=\(sheetCtrl.footnoteLabel.bounds.height))"
                )

                // 全局隐私遮挡同步（弹窗内不放置冗余独立遮挡开关，自动跟随全局隐私遮挡状态）；周期回归卡片标题、底部保留公式注脚
                check(findViewById(sheetRoot, "quota-est-privacy-toggle") == nil, "QE: sheet must not render redundant standalone privacy toggle button")
                check(findViewById(sheetRoot, "quota-est-info-btn") === sheetCtrl.infoButton, "QE: sheet must mount infoButton quota-est-info-btn")
                check(findViewById(sheetRoot, "quota-est-section-5h") == nil && findViewById(sheetRoot, "quota-est-section-weekly") == nil, "QE: sheet must not render external cycle section headers")
                check(findViewById(sheetRoot, "quota-est-inspect-claude:weekly") != nil, "QE: inspectable card must expose top-right window+chevron button")
                var qeTooltipHits: [String] = []
                func walkQETooltips(_ v: NSView) {
                    if let tip = v.toolTip, !tip.isEmpty { qeTooltipHits.append(tip) }
                    for child in v.subviews { walkQETooltips(child) }
                }
                walkQETooltips(sheetRoot)
                check(qeTooltipHits.isEmpty, "QE: sheet must not attach hover tooltips (got \(qeTooltipHits))")
                if let weeklyCard = findViewById(sheetRoot, "quota-est-card-claude:weekly") as? DesignCardBox {
                    check(!weeklyCard.enablesHoverHighlight, "QE: card surface must remain calm without whole-card hover highlight")
                }
                check(sheetCtrl.footnoteLabel.stringValue.contains("“spend ÷ used %”"), "QE: EN sheet footnote must render quoted “spend ÷ used %” formula phrase (got '\(sheetCtrl.footnoteLabel.stringValue)')")
                check(!sheetCtrl.subtitleLabel.stringValue.contains("100%"), "QE: EN sheet subtitle must stay concise without 100% projection tail (got '\(sheetCtrl.subtitleLabel.stringValue)')")
                func verifyRulesPopoverLayout(_ controller: QuotaEquivalenceSheetController, label: String) {
                    guard let popView = controller.rulesPopover?.contentViewController?.view else {
                        check(false, "QE (\(label)): missing rulesPopover content view")
                        return
                    }
                    let fitSize = popView.fittingSize
                    popView.setFrameSize(NSSize(width: max(388, fitSize.width), height: fitSize.height))
                    popView.layoutSubtreeIfNeeded()
                    var cardBoxHits: [String] = []
                    var popAmbiguous: [String] = []
                    var selectableFields: [String] = []
                    func walkPop(_ v: NSView) {
                        if v is DesignCardBox { cardBoxHits.append(String(describing: type(of: v))) }
                        if !v.isHidden && v.hasAmbiguousLayout { popAmbiguous.append(String(describing: type(of: v))) }
                        if let tf = v as? NSTextField, tf.isSelectable {
                            selectableFields.append(tf.stringValue)
                        }
                        for child in v.subviews { walkPop(child) }
                    }
                    walkPop(popView)
                    check(cardBoxHits.isEmpty, "QE (\(label)): rulesPopover must not contain nested DesignCardBox glass frames (got \(cardBoxHits))")
                    check(popAmbiguous.isEmpty, "QE (\(label)): rulesPopover must have zero hasAmbiguousLayout (got \(popAmbiguous))")
                    check(selectableFields.isEmpty, "QE (\(label)): rulesPopover labels must disable isSelectable to prevent click font-size jump (got \(selectableFields))")
                    let popTexts = allTextValues(popView)
                    check(popTexts.contains(where: { $0.contains("$20") && $0.contains("10%") && $0.contains("$200") }), "QE (\(label)): rulesPopover formula example must use $20 / 10% / $200 (got \(popTexts))")
                    check(!popTexts.contains(where: { $0.contains("5%–14%") || $0.contains("粗略估算") }), "QE (\(label)): rulesPopover must omit removed rough-estimate tier (got \(popTexts))")
                    var detailMinXs: [CGFloat] = []
                    for idx in 0..<3 {
                        if let pctField = findViewById(popView, "quota-est-rules-pct-\(idx)") as? NSTextField {
                            let neededW = ceil(pctField.intrinsicContentSize.width)
                            check(
                                pctField.bounds.width >= neededW - 0.5,
                                "QE (\(label)): tier pct '\(pctField.stringValue)' must not clip (boundsW=\(pctField.bounds.width) < neededW=\(neededW))"
                            )
                        } else {
                            check(false, "QE (\(label)): missing quota-est-rules-pct-\(idx)")
                        }
                        if let detailField = findViewById(popView, "quota-est-rules-detail-\(idx)") as? NSTextField {
                            detailMinXs.append(detailField.convert(detailField.bounds, to: popView).minX)
                        } else {
                            check(false, "QE (\(label)): missing quota-est-rules-detail-\(idx)")
                        }
                    }
                    if detailMinXs.count == 3 {
                        check(abs(detailMinXs[0] - detailMinXs[1]) <= 0.5 && abs(detailMinXs[1] - detailMinXs[2]) <= 0.5, "QE (\(label)): all 3 tier description columns must left-align identically (minXs=\(detailMinXs))")
                    }
                }
                sheetCtrl.openRulesPopover(highlight: .tiers)
                check(sheetCtrl.rulesPopover != nil && sheetCtrl.activeRulesSection == .tiers, "QE: openRulesPopover(highlight: .tiers) must activate rulesPopover with .tiers highlight")
                verifyRulesPopoverLayout(sheetCtrl, label: "EN")
                // 同一锚点再点一次必须收起（含模拟 .transient 先关闭后的防反弹）
                sheetCtrl.toggleRulesPopover(highlight: .tiers, relativeTo: sheetCtrl.infoButton)
                check(sheetCtrl.rulesPopover == nil, "QE: second toggleRulesPopover on same anchor must dismiss popover")
                sheetCtrl.openRulesPopover(highlight: .tiers, relativeTo: sheetCtrl.infoButton)
                if let activePop = sheetCtrl.rulesPopover {
                    sheetCtrl.popoverDidClose(Notification(name: NSPopover.didCloseNotification, object: activePop))
                }
                sheetCtrl.toggleRulesPopover(highlight: .tiers, relativeTo: sheetCtrl.infoButton)
                check(sheetCtrl.rulesPopover == nil, "QE: transient mouseDown close followed by mouseUp toggle on same anchor must stay collapsed")
                sheetCtrl.openRulesPopover(highlight: .tiers)
                sheetCtrl.sheet.onCancelOperation?()
                pump(0.02)
                check(sheetCtrl.rulesPopover == nil && sheetCtrl.sheet.sheetParent === qeWin, "QE: first Escape must dismiss rulesPopover while keeping sheet open")

                let enCardTexts = allTextValues(sheetRoot)
                check(enCardTexts.contains(where: { $0.contains("cache hit") }), "QE: ready EN sheet must render cache hit copy")

                AccountIdentity.isPrivacyMaskEnabled = true
                NotificationCenter.default.post(name: Assistant.privacyMaskDidChangeNotification, object: qeHost)
                pump(0.02)
                let maskedTexts = allTextValues(sheetRoot)
                check(!maskedTexts.contains(where: { $0.contains("alex.chen@example.invalid") || $0.contains("Alex Chen") }), "QE: masked sheet must hide raw name and email when global privacy mask is enabled (got \(maskedTexts))")
                AccountIdentity.isPrivacyMaskEnabled = false
                NotificationCenter.default.post(name: Assistant.privacyMaskDidChangeNotification, object: qeHost)
                pump(0.02)

                sheetCtrl.sheet.onCancelOperation?()
                waitForSheetDetach(on: qeWin, description: "qeSheet detach")
            } else {
                check(false, "QE: showQuotaEquivalenceSheet failed to present QuotaEquivalenceSheetController")
            }

            // 3b) 部分计价 + 粗略估算卡片在公式与文案上保留双重信息（≥ 与 用量 <15%）
            do {
                _ = L10n.shared.setLanguage("zh-Hans", notify: false)
                let roughPartialOpt = makeCycleOpt(id: "claude:5h", familyKey: "claude", remainingPct: 91)
                let roughPartialSheet = QuotaEquivalenceSheetController(
                    app: qeHost,
                    cycleOptions: [roughPartialOpt],
                    targetAccountId: "qe-acc-1",
                    accountDisplayName: "Alex Chen",
                    accountEmail: "alex.chen@example.invalid",
                    subscriptionTier: "PRO"
                )
                let startS = roughPartialOpt.startSec ?? 0
                let endS = roughPartialOpt.endExclusiveSec ?? 0
                roughPartialSheet.applyEvaluatedModelsByRange([
                    "\(startS):\(endS)": [
                        ["model": "claude-opus-4-6", "promptTokens": 500_000, "cachedTokens": 1_500_000, "totalTokens": 2_200_000, "estimatedUsd": 4.5, "priced": true],
                        ["model": "gpt-5-preview", "promptTokens": 200_000, "cachedTokens": 800_000, "totalTokens": 1_000_000, "estimatedUsd": 0.0, "priced": false]
                    ]
                ])
                if let cardView = findViewById(roughPartialSheet.sheet.contentView!, "quota-est-card-claude:5h") {
                    let cardTexts = allTextValues(cardView)
                    check(cardTexts.contains(where: { $0.contains("已用 9%") && $0.contains("≥ $4.50") }), "QE: partial-pricing card measured row must include used % and ≥ spend (got \(cardTexts))")
                    check(!cardTexts.contains(where: { $0.contains("粗略估算") || $0.contains("用量 <15%") || $0.contains("Rough est.") || $0.contains("<15% used") }), "QE: card must not display redundant rough badge or rough_cue (got \(cardTexts))")
                    check(cardTexts.contains(where: { $0.contains("缓存命中") }), "QE: zh ready card must render 缓存命中 copy (got \(cardTexts))")
                } else {
                    check(false, "QE: missing quota-est-card-claude:5h for partial+rough assertion")
                }
                roughPartialSheet.sheet.contentView?.layoutSubtreeIfNeeded()
                check(roughPartialSheet.footnoteLabel.stringValue.contains("「已花费用 ÷ 已用比例」"), "QE: ZH sheet footnote must render bracketed formula phrase (got '\(roughPartialSheet.footnoteLabel.stringValue)')")
                let zhFootNeededH = ceil(roughPartialSheet.footnoteLabel.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: max(1, roughPartialSheet.footnoteLabel.bounds.width), height: 10000)).height ?? 0)
                check(
                    roughPartialSheet.footnoteLabel.bounds.width > 0 && zhFootNeededH <= roughPartialSheet.footnoteLabel.bounds.height + 2.5,
                    "QE: ZH sheet footnote must not clip (neededH=\(zhFootNeededH) > boundsH=\(roughPartialSheet.footnoteLabel.bounds.height))"
                )
                roughPartialSheet.openRulesPopover(highlight: .formula)
                if let zhPopView = roughPartialSheet.rulesPopover?.contentViewController?.view {
                    let zhFit = zhPopView.fittingSize
                    zhPopView.setFrameSize(NSSize(width: max(388, zhFit.width), height: zhFit.height))
                    zhPopView.layoutSubtreeIfNeeded()
                    var zhCardHits = 0
                    var zhPopAmbiguous = 0
                    func walkZhPop(_ v: NSView) {
                        if v is DesignCardBox { zhCardHits += 1 }
                        if !v.isHidden && v.hasAmbiguousLayout { zhPopAmbiguous += 1 }
                        for child in v.subviews { walkZhPop(child) }
                    }
                    walkZhPop(zhPopView)
                    check(zhCardHits == 0 && zhPopAmbiguous == 0, "QE (ZH): rulesPopover must avoid nested DesignCardBox (\(zhCardHits)) and ambiguous layout (\(zhPopAmbiguous))")
                    var zhDetailMinXs: [CGFloat] = []
                    for idx in 0..<3 {
                        if let pctField = findViewById(zhPopView, "quota-est-rules-pct-\(idx)") as? NSTextField {
                            let neededW = ceil(pctField.intrinsicContentSize.width)
                            check(pctField.bounds.width >= neededW - 0.5, "QE (ZH): tier pct '\(pctField.stringValue)' must not clip (boundsW=\(pctField.bounds.width) < neededW=\(neededW))")
                        } else {
                            check(false, "QE (ZH): missing quota-est-rules-pct-\(idx)")
                        }
                        if let detailField = findViewById(zhPopView, "quota-est-rules-detail-\(idx)") as? NSTextField {
                            zhDetailMinXs.append(detailField.convert(detailField.bounds, to: zhPopView).minX)
                        } else {
                            check(false, "QE (ZH): missing quota-est-rules-detail-\(idx)")
                        }
                    }
                    if zhDetailMinXs.count == 3 {
                        check(abs(zhDetailMinXs[0] - zhDetailMinXs[1]) <= 0.5 && abs(zhDetailMinXs[1] - zhDetailMinXs[2]) <= 0.5, "QE (ZH): all 3 tier description columns must left-align identically (minXs=\(zhDetailMinXs))")
                    }
                } else {
                    check(false, "QE (ZH): missing rulesPopover content view")
                }
            }

            // 4) 用量页 11 项审计修复回归断言
            // #2: ledgerFailed 必须返回 .ledgerError 而非 .noLedger
            let ledgerErrEst = QuotaEquivalenceCalculator.evaluate(
                option: makeCycleOpt(familyKey: "claude", remainingPct: 56),
                models: [],
                ledgerFailed: true
            )
            check(ledgerErrEst.status == .ledgerError(usedPct: 44), "AuditFix#2: ledger failure must map to .ledgerError(44), got \(ledgerErrEst.status)")

            // #11: 最大余额法必须把 [12.55, 4.2, 2.11, 1.34, 0.12] 凑整为 100% 而非 101%
            let sampleUsd = [12.55, 4.20, 2.11, 1.34, 0.12]
            let allocPcts = ModelDonutChartView.allocateRoundedPercentages(values: sampleUsd, total: sampleUsd.reduce(0, +))
            check(allocPcts.reduce(0, +) == 100, "AuditFix#11: allocated donut percentages must sum to 100 (got \(allocPcts))")

            // #8: UsageCustomPopoverRow 支持键盘焦点与 accessibilityPerformPress()
            var rowActivated = false
            let a11yRow = UsageCustomPopoverRow(title: "This Week", meta: "11-30–12-03", enabled: true, selected: false, secondaryPreset: true)
            a11yRow.onActivate = { rowActivated = true }
            check(a11yRow.acceptsFirstResponder, "AuditFix#8: enabled UsageCustomPopoverRow must accept first responder")
            check(a11yRow.accessibilityPerformPress() && rowActivated, "AuditFix#8: accessibilityPerformPress must invoke onActivate")

            // #4 + #5: 从全部账号下钻单池官方周期，副标题标明全模型，切回今日自动还原全部账号
            if let claudeWeekly = catalogOpts.first(where: { $0.isAvailable && $0.familyKey == "claude" && $0.window == "weekly" }) {
                qeUsage.selectedAccountId = "all"
                qeUsage.applyQuotaCycleOption(claudeWeekly)
                check(qeUsage.selectedAccountId == "qe-acc-1", "AuditFix#5: drilling into cycle from 'all' should scope to target account (got \(qeUsage.selectedAccountId))")
                check(qeUsage.accountIdBeforeQuotaCycle == "all", "AuditFix#5: should remember prior 'all' account scope")
                check(qeUsage.trendRangeSubtitleLabel.stringValue.contains(L10n.t("usage.custom.cycle.all_models_note")), "AuditFix#4: cycle subtitle must disclose all-models scope (got \(qeUsage.trendRangeSubtitleLabel.stringValue))")
                qeUsage.periodSegment.selectedSegment = 0
                qeUsage.periodChanged(qeUsage.periodSegment)
                check(qeUsage.selectedAccountId == "all", "AuditFix#5: returning to Today must restore prior 'all' account scope (got \(qeUsage.selectedAccountId))")
            } else {
                check(false, "AuditFix#4/#5: missing claude weekly option in catalogOpts")
            }

            // #1 + #7: 请求明细清除搜索不扩大账号范围，且切常用周期后保留第 5 段「自定义」可切回
            let logCtrl = UsageLogController(
                app: qeHost,
                period: "custom",
                environmentId: "all",
                accountId: "qe-acc-1",
                customStartDate: "2026-11-29",
                customEndDate: "2026-12-06",
                customStartSec: Int(qeNow.timeIntervalSince1970) - 7 * 86400,
                customEndExclusiveSec: Int(qeNow.timeIntervalSince1970),
                customRangeLabel: "Claude Weekly"
            )
            logCtrl.search.stringValue = "zz-no-match"
            logCtrl.rows = []
            logCtrl.updateEmptyState(failed: false)
            check(!logCtrl.clearSearchButton.isHidden && !logCtrl.clearFiltersButton.isHidden, "AuditFix#1: empty search under scoped account must show separate Clear Search and Clear All Filters buttons")
            logCtrl.clearSearchOnly()
            check(logCtrl.search.stringValue.isEmpty && logCtrl.selectedAccountId == "qe-acc-1", "AuditFix#1: clearSearchOnly must keep selectedAccountId=qe-acc-1 (got \(logCtrl.selectedAccountId))")
            check(logCtrl.period.segmentCount == 5 && logCtrl.usingCustomRange, "AuditFix#7: custom log opens with 5 period segments")
            logCtrl.period.selectedSegment = 1
            logCtrl.periodChanged()
            check(logCtrl.period.segmentCount == 5 && !logCtrl.usingCustomRange, "AuditFix#7: switching to 7d must keep 5th Custom segment available")
            logCtrl.period.selectedSegment = 4
            logCtrl.periodChanged()
            check(logCtrl.usingCustomRange && !logCtrl.customRangeBadge.isHidden, "AuditFix#7: clicking 5th Custom segment must restore inherited custom range")

            // #3: 首屏刷新失败横幅可见（不再把读取失败藏在底部 footerBox）
            qeHost.bridge.fixtureReply = { _ in ["ok": false, "error": "The usage ledger is temporarily unavailable"] }
            qeUsage.fetch(force: true, interruptInFlight: true)
            waitUntil(step: 0.01, description: "auditFix3 read failure completes") { !qeUsage.loading }
            check(
                !qeUsage.readErrorBannerBox.isHidden
                    && qeUsage.readErrorBannerLabel.stringValue.contains("temporarily unavailable")
                    && !qeUsage.statusSummary.stringValue.contains("temporarily unavailable"),
                "AuditFix#3: read error must show in top readErrorBannerBox rather than bottom statusSummary"
            )

            // 5) 全应用 UI 审计 9 项修复回归断言
            // #6/#7/#9: 双语关键文案与语义消歧
            _ = L10n.shared.setLanguage("zh-Hans", notify: false)
            check(L10n.t("usage.period.all") == "全部时间", "AppAudit#6: zh usage.period.all must be 全部时间")
            check(!L10n.t("maintenance.simple.scope_runtime_sub").contains("零副作用"), "AppAudit#9: zh runtime cache subtitle must not claim 零副作用")
            _ = L10n.shared.setLanguage("en", notify: false)
            check(L10n.t("usage.period.all") == "All Time", "AppAudit#6: en usage.period.all must be All Time")
            check(L10n.t("usage.section.model_breakdown") == "Model Usage", "AppAudit#7: en model breakdown title must be Model Usage")
            check(!L10n.t("maintenance.simple.scope_runtime_sub").localizedCaseInsensitiveContains("zero side effects"), "AppAudit#9: en runtime cache subtitle must not claim zero side effects")

            // #2: 过期状态前置且高优抗压缩，不被截成单字
            _ = L10n.shared.setLanguage("zh-Hans", notify: false)
            let staleWin = QuotaPresentation.GroupWindow(
                id: "argon-weekly",
                period: "weekly",
                label: "每周",
                known: true,
                remaining: 0.82,
                stale: true,
                resetCountdown: "3 天 17 小时后重置",
                resetTime: ISO8601DateFormatter().string(from: qeNow.addingTimeInterval(323_000)),
                observedAt: qeNow.timeIntervalSince1970,
                source: "live",
                unknownReason: ""
            )
            let staleResetText = staleWin.effectiveResetText(at: qeNow)
            check(staleResetText.hasPrefix(QuotaPresentation.staleResetText), "AppAudit#2: stale resetText must lead with 数据已过期 (got '\(staleResetText)')")
            let staleBar = QuotaBarView(title: "Gemini Deep Think · 每周", percentage: 82, resetText: staleResetText, stale: true)
            check(staleBar.resetLabel.contentCompressionResistancePriority(for: .horizontal).rawValue >= 245, "AppAudit#2: stale resetLabel must keep high compression resistance")

            // #8: 账号页「配置…」与关于页 Star 按钮显式设置本地化无障碍名称
            let a11yAccounts = AccountsPage(app: qeHost)
            check(a11yAccounts.configButton.accessibilityLabel() == L10n.t("accounts.smart_switch.config_a11y"), "AppAudit#8: AccountsPage configButton must set localized accessibilityLabel")
            let a11yAbout = AboutPage(app: qeHost)
            a11yAbout.refreshStarButtonAppearance()
            check(a11yAbout.githubStarBtn.accessibilityLabel() == L10n.t("about.project.star_a11y"), "AppAudit#8: AboutPage githubStarBtn must set localized accessibilityLabel")

            // #1: 账号遮挡开启时，重命名弹窗输入框绝不暴露明文原名
            qeHost.configuration.value.privacyMaskAccounts = true
            AccountIdentity.isPrivacyMaskEnabled = true
            a11yAccounts.accounts = [[
                "id": "acc-mask-test",
                "name": "Morgan Elizabeth Montgomery",
                "email": "morgan@example.invalid"
            ]]
            let renameMenuItem = NSMenuItem(title: "Rename", action: nil, keyEquivalent: "")
            renameMenuItem.representedObject = "acc-mask-test"
            a11yAccounts.renameAccount(renameMenuItem)
            pump(0.05)
            if let renameSheet = qeWin.activeSheetWindow, let renameRoot = renameSheet.contentView {
                let textFields = allTextValues(renameRoot)
                check(!textFields.contains(where: { $0.contains("Morgan Elizabeth Montgomery") }), "AppAudit#1: masked rename sheet must not expose plaintext display name (got \(textFields))")
                qeWin.endSheet(renameSheet, returnCode: .cancel)
                waitForSheetDetach(on: qeWin, description: "masked rename sheet detach")
            } else {
                check(false, "AppAudit#1: renameAccount failed to present sheet")
            }
            qeHost.configuration.value.privacyMaskAccounts = false
            AccountIdentity.isPrivacyMaskEnabled = false

            // MAC-02: 重命名弹窗修改输入后失焦或点击取消绝不得触发 account_rename 保存
            do {
                let savedFixtureReply = qeHost.bridge.fixtureReply
                var renameCommandCalls = 0
                qeHost.bridge.fixtureReply = { payload in
                    if (payload["command"] as? String) == "account_rename" {
                        renameCommandCalls += 1
                    }
                    return savedFixtureReply?(payload) ?? ["ok": true]
                }
                defer { qeHost.bridge.fixtureReply = savedFixtureReply }

                a11yAccounts.renameAccount(renameMenuItem)
                pump(0.05)
                if let renameSheet = qeWin.activeSheetWindow, let renameRoot = renameSheet.contentView {
                    func findEditableField(_ view: NSView) -> NSTextField? {
                        if let tf = view as? NSTextField, tf.isEditable { return tf }
                        for sub in view.subviews {
                            if let hit = findEditableField(sub) { return hit }
                        }
                        return nil
                    }
                    func findButton(in view: NSView, title: String) -> NSButton? {
                        if let btn = view as? NSButton, btn.title == title { return btn }
                        for sub in view.subviews {
                            if let hit = findButton(in: sub, title: title) { return hit }
                        }
                        return nil
                    }
                    if let field = findEditableField(renameRoot),
                       let cancelBtn = findButton(in: renameRoot, title: L10n.t("common.cancel")) {
                        check((field.cell as? NSTextFieldCell)?.sendsActionOnEndEditing == false, "MAC-02: rename text field must set sendsActionOnEndEditing = false")
                        _ = renameSheet.makeFirstResponder(field)
                        field.stringValue = "Edited Then Cancelled"
                        NotificationCenter.default.post(name: NSControl.textDidChangeNotification, object: field)
                        // 模拟失焦（endEditing）后再点击取消，均不得触发保存提交
                        _ = renameSheet.makeFirstResponder(nil)
                        renameSheet.endEditing(for: nil)
                        pump(0.02)
                        check(renameCommandCalls == 0 && qeWin.activeSheetWindow === renameSheet, "MAC-02: blurring rename text field must not auto-submit save")
                        cancelBtn.performClick(nil)
                        waitForSheetDetach(on: qeWin, description: "MAC-02 rename sheet cancel detach")
                        pump(0.03)
                        check(renameCommandCalls == 0, "MAC-02: clicking Cancel after editing rename field must never send account_rename (got \(renameCommandCalls))")
                    } else {
                        qeWin.endSheet(renameSheet, returnCode: .cancel)
                        waitForSheetDetach(on: qeWin, description: "MAC-02 fallback detach")
                        check(false, "MAC-02: rename sheet must contain editable field and cancel button")
                    }
                } else {
                    check(false, "MAC-02: renameAccount failed to present sheet")
                }
            }

            // XPLAT-05 / MAC-04 / MAC-05 / MAC-08 回归断言
            check(BackendBridge.readOnlyCommands.contains("usage_conversations"), "XPLAT-05: usage_conversations must be in BackendBridge.readOnlyCommands")
            check(!BackendBridge.readOnlyCommands.contains("maintenance_preflight"), "XPLAT-05: maintenance_preflight must be serialized write (not in readOnlyCommands)")
            do {
                let customDir = URL(fileURLWithPath: "/tmp/gb-sandbox-log-test", isDirectory: true)
                let resolvedCustom = BackendBridge.resolveLogDirectory(state: customDir, environment: ["GRAVITYBOX_STATE_DIR": customDir.path])
                check(resolvedCustom.standardizedFileURL.path == customDir.appendingPathComponent("logs", isDirectory: true).standardizedFileURL.path, "MAC-05: custom GRAVITYBOX_STATE_DIR must isolate backend.log into state/logs (got \(resolvedCustom.path))")
                let privTmp = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("gb-priv-atomic-\(UUID().uuidString).json")
                defer { try? FileManager.default.removeItem(at: privTmp) }
                try Assistant.writePrivateFileAtomically(Data("{\"ok\":true}".utf8), to: privTmp)
                let perms = (try? FileManager.default.attributesOfItem(atPath: privTmp.path)[.posixPermissions] as? NSNumber)?.intValue
                check(perms == 0o600, "MAC-08: writePrivateFileAtomically must create target file with 0o600 permissions (got \(String(describing: perms)))")
            }
            do {
                let rel = AppReleaseInfo(
                    version: "9.9.9",
                    tagName: "v9.9.9",
                    title: "GravityBox v9.9.9",
                    changelog: "• Test",
                    publishedDate: "2026-12-25",
                    htmlURL: URL(string: "https://github.com/Enzoo404/gravitybox/releases/tag/v9.9.9")!,
                    dmgURL: nil,
                    sha256URL: nil
                )
                let prevState = qeHost.updateManager.state
                let prevRel = qeHost.updateManager.availableRelease
                qeHost.updateManager.availableRelease = rel
                qeHost.updateManager.state = .failed("校验失败测试")
                a11yAbout.refreshUpdateState()
                check(!a11yAbout.updateStatusLabel.stringValue.contains("检查更新未完成"), "MAC-04: failed download/install with availableRelease must not misreport check failure (got '\(a11yAbout.updateStatusLabel.stringValue)')")
                check(!a11yAbout.installNowBtn.isHidden && a11yAbout.installNowBtn.isEnabled, "MAC-04: failed download/install with availableRelease must keep retry/view update button visible")
                qeHost.updateManager.availableRelease = prevRel
                qeHost.updateManager.state = prevState
                a11yAbout.refreshUpdateState()
            }

            // #3: 总览刷新配额失败时，前端 singleAccountRefreshErrors 立即呈现在总览状态行
            let ovPage = DashboardPage(app: qeHost)
            qeHost.overview = ovPage
            ovPage.renderSummary([
                "accounts": [
                    "currentAccountId": "qe-acc-1",
                    "activeName": "Alex Chen",
                    "activeEmail": "alex.chen@example.invalid",
                    "activeTier": "PRO",
                    "isLiveVerified": true
                ],
                "usage": ["todayTokens": 100, "requestCount": 1, "availability": "complete"]
            ], isStaleFallback: false)
            qeHost.singleAccountRefreshErrors["qe-acc-1"] = "Official language server is offline"
            ovPage.syncLiveQuotaRefreshStatus()
            check(!ovPage.accountStatusLabel.isHidden && !ovPage.accountStatusLabel.stringValue.isEmpty, "AppAudit#3: OverviewPage must show inline quota refresh error when singleAccountRefreshErrors is set")
            qeHost.singleAccountRefreshErrors.removeAll()
            ovPage.syncLiveQuotaRefreshStatus()
            check(ovPage.accountStatusLabel.isHidden, "AppAudit#3: OverviewPage status error must clear after singleAccountRefreshErrors clears")
            qeHost.overview = nil

            // #5: 维护弹层打开明细后，按一次 Escape 仅关明细不关维护窗口
            let maintSheet = MaintenanceSheetController(app: qeHost)
            let prevPrefs = qeHost.preferencesController
            let maintPrefs = PreferencesController(app: qeHost)
            maintPrefs.maintenanceSheet = maintSheet
            qeHost.preferencesController = maintPrefs
            maintSheet.show(in: qeWin)
            pump(0.04)
            maintSheet.cachePage.openDetailPopover(.runtime, relativeTo: maintSheet.cachePage.view)
            check(maintSheet.cachePage.activePopoverKind == .runtime, "AppAudit#5: runtime detail popover should be active")
            maintSheet.sheet.onCancelOperation?()
            pump(0.02)
            check(maintSheet.cachePage.activePopoverKind == nil && maintSheet.sheet.sheetParent === qeWin, "AppAudit#5: first Escape must dismiss detail popover while keeping Maintenance sheet open")
            // MAC-03: 缓存清理进行中（busy == true）时，dismissAllSheetsAndPopovers 绝不得强毁维护进度 Sheet
            maintSheet.cachePage.busy = true
            qeHost.dismissAllSheetsAndPopovers()
            pump(0.02)
            check(maintSheet.sheet.sheetParent === qeWin && qeWin.activeSheetWindow === maintSheet.sheet, "MAC-03: busy Maintenance sheet must remain attached across dismissAllSheetsAndPopovers")
            maintSheet.cachePage.busy = false
            maintSheet.sheet.onCancelOperation?()
            waitForSheetDetach(on: qeWin, description: "maintenance sheet detach on second Escape")
            qeHost.preferencesController = prevPrefs

            // v1.3.1 final audit regressions (P1-1, P1-3, P1-8, P2-3)
            let syncResetIso = ISO8601DateFormatter().string(from: Date().addingTimeInterval(3600))
            let syncContract = QuotaPresentation.contract([
                "quotaGroups": [
                    [
                        "key": "gemini",
                        "displayName": "Gemini",
                        "isStandalone": false,
                        "windows": [[
                            "id": "5h", "period": "5h", "known": true, "remaining": 0.9, "resetTime": syncResetIso, "stale": false
                        ]]
                    ],
                    [
                        "key": "claude",
                        "displayName": "Claude/GPT",
                        "isStandalone": false,
                        "windows": [[
                            "id": "5h", "period": "5h", "known": true, "remaining": 0.5, "resetTime": syncResetIso, "stale": false
                        ]]
                    ],
                    [
                        "key": "gemini-4-novel",
                        "displayName": "Gemini 4 Novel",
                        "isStandalone": true,
                        "windows": [[
                            "id": "5h", "period": "5h", "known": true, "remaining": 0.8, "resetTime": syncResetIso, "stale": false
                        ]]
                    ],
                    [
                        "key": "gemini-4-novel-plus",
                        "displayName": "Gemini 4 Novel Plus",
                        "isStandalone": true,
                        "windows": [[
                            "id": "5h", "period": "5h", "known": true, "remaining": 0.7, "resetTime": syncResetIso, "stale": false
                        ]]
                    ]
                ],
                "argonStatus": [
                    "availability": "available",
                    "quotaState": "known",
                    "mode": "unified",
                    "pooledInFamily": "gemini"
                ]
            ])
            let sepOpts = UsageQuotaCycleCatalog.buildOptions(
                contract: syncContract,
                targetAccountId: "acc-sync",
                now: Date(),
                separateFamilies: true
            ).filter { $0.window == "5h" }
            check(sepOpts.count == 4, "P1-1: separateFamilies must keep synchronized Gemini, Claude, Novel, and Novel Plus as 4 distinct pools (got \(sepOpts.count))")
            if let gemOpt = sepOpts.first(where: { $0.familyKey == "gemini" }),
               let claudeOpt = sepOpts.first(where: { $0.familyKey == "claude" }),
               let novelOpt = sepOpts.first(where: { $0.familyKey == "gemini-4-novel" }),
               let novelPlusOpt = sepOpts.first(where: { $0.familyKey == "gemini-4-novel-plus" }) {
                let sampleRows: [[String: Any]] = [
                    ["model": "gemini-3.8-flash", "totalTokens": 1000, "promptTokens": 40, "cachedTokens": 80, "cacheWriteTokens": 80, "estimatedUsd": 1.0, "priced": true],
                    ["model": "gemini-4-argon", "totalTokens": 500, "promptTokens": 100, "cachedTokens": 0, "cacheWriteTokens": 0, "estimatedUsd": 0.5, "priced": true],
                    ["model": "gemini-4-novel-high", "totalTokens": 400, "promptTokens": 100, "cachedTokens": 0, "cacheWriteTokens": 0, "estimatedUsd": 0.4, "priced": true],
                    ["model": "Gemini 4 Novel Plus", "totalTokens": 600, "promptTokens": 100, "cachedTokens": 0, "cacheWriteTokens": 0, "estimatedUsd": 0.6, "priced": true],
                    ["model": "gemini-pro-orchestrator", "totalTokens": 9999, "promptTokens": 5000, "cachedTokens": 0, "cacheWriteTokens": 0, "estimatedUsd": 99.0, "priced": true],
                    ["model": "claude-sonnet-4-6", "totalTokens": 2000, "promptTokens": 1000, "cachedTokens": 0, "cacheWriteTokens": 0, "estimatedUsd": 4.0, "priced": true]
                ]
                let gemEst = QuotaEquivalenceCalculator.evaluate(option: gemOpt, models: sampleRows)
                let claudeEst = QuotaEquivalenceCalculator.evaluate(option: claudeOpt, models: sampleRows)
                let novelEst = QuotaEquivalenceCalculator.evaluate(option: novelOpt, models: sampleRows)
                let novelPlusEst = QuotaEquivalenceCalculator.evaluate(option: novelPlusOpt, models: sampleRows)
                check(gemEst.status == .ready && gemEst.poolTokens == 1500, "P1-1: Gemini pool must include unified Argon, exclude standalone Novel/Novel Plus and Orchestrator (got \(gemEst.poolTokens))")
                check(claudeEst.status == .ready && claudeEst.poolTokens == 2000 && abs((claudeEst.impliedFullUsd ?? 0) - 8.0) < 0.01, "P1-1: Claude pool must compute $4 / 50% = $8 (got \(String(describing: claudeEst.impliedFullUsd)))")
                check(novelEst.status == .ready && novelEst.poolTokens == 400, "P1-1: standalone Gemini 4 Novel pool must match thinking variant without double-counting Novel Plus (got \(novelEst.poolTokens))")
                check(novelPlusEst.status == .ready && novelPlusEst.poolTokens == 600, "P1-1: standalone Gemini 4 Novel Plus pool must match only Novel Plus (got \(novelPlusEst.poolTokens))")

                // P1-3: cacheWriteTokens denominator (80 / (40 + 80 + 80) = 40%) and priced $0 preservation
                let zeroPricedEst = QuotaEquivalenceCalculator.evaluate(option: gemOpt, models: [
                    ["model": "gemini-3.8-flash", "totalTokens": 200, "promptTokens": 40, "cachedTokens": 80, "cacheWriteTokens": 80, "estimatedUsd": 0.0, "priced": true]
                ])
                check(zeroPricedEst.status == .ready && zeroPricedEst.cacheRatePct == 40, "P1-3: cacheRatePct must include cacheWriteTokens in denominator (got \(String(describing: zeroPricedEst.cacheRatePct)))")
                check(!zeroPricedEst.isUnpriced && zeroPricedEst.impliedFullUsd == 0.0, "P1-3: priced $0 row must keep impliedFullUsd=0 instead of marking unpriced")
            } else {
                check(false, "P1-1: expected gemini, claude, gemini-4-novel, and gemini-4-novel-plus options")
            }

            // P1-8: proxy redaction must strip full userinfo (including percent-encoded email) and query/path/fragment suffixes
            check(
                SystemProxyResolver.redactProxyUrl("http://alice:pw@127.0.0.1:7890/path?token=secret#frag") == "http://[REDACTED]@127.0.0.1:7890",
                "P1-8: redactProxyUrl must strip full userinfo and path/query/fragment"
            )
            check(
                SystemProxyResolver.redactProxyUrl("http://alice%40example.invalid:pw@127.0.0.1:8080/proxy.pac?token=secret#frag", preservePath: true) == "http://[REDACTED]@127.0.0.1:8080/proxy.pac",
                "P1-8: PAC redaction must preserve .pac path while stripping percent-encoded email, password, query, and fragment"
            )
            check(
                SystemProxyResolver.redactProxyUrl("http://127.0.0.1:7890/p?token=secret") == "http://127.0.0.1:7890",
                "P1-8: redactProxyUrl must strip path/query/fragment without credentials"
            )

            // P2-3: corrupted starPromptShownVersions type must conservatively suppress star prompt
            let corruptStarData = #"{"schema":2,"starPromptShownVersions":"corrupted"}"#.data(using: .utf8)!
            if let decodedCorrupt = try? JSONDecoder().decode(AppConfiguration.self, from: corruptStarData) {
                check(!decodedCorrupt.shouldShowUpdateSheetStar(forVersion: "1.3.2"), "P2-3: corrupted starPromptShownVersions must suppress star prompt")
            } else {
                check(false, "P2-3: AppConfiguration should gracefully decode with corrupted starPromptShownVersions")
            }

            // P1-06/P1-08/P1-09/P2-12/P2-14: v1.3.1 全量审计补强验证
            // 1) P1-06: QuotaEquivalenceSheetController 在 880x580 父窗口呈现 6 个池时启用可滚动网格并封顶高度，显示错误横幅后仍保持上限且无歧义布局
            let sixWin = makeHeadlessHostWindow(width: 880, height: 580)
            defer { sixWin.orderOut(nil) }
            let sixPools = (0..<6).map { idx in
                makeCycleOpt(
                    id: "pool-\(idx)",
                    familyKey: idx == 0 ? "gemini" : (idx == 1 ? "claude" : "pool-\(idx)"),
                    remainingPct: 75 - idx * 5
                )
            }
            let sixSheet = QuotaEquivalenceSheetController(
                app: qeHost,
                cycleOptions: sixPools,
                targetAccountId: "qe-acc-1",
                accountDisplayName: "Alex Chen",
                accountEmail: "alex.chen@example.invalid",
                subscriptionTier: "PRO"
            )
            sixSheet.show(in: sixWin)
            waitUntil(step: 0.01, description: "sixSheet ledger queries complete") { sixSheet.loadingOptionIds.isEmpty }
            pump(0.03)
            check(findViewById(sixSheet.sheet.contentView!, "quota-est-scroll") === sixSheet.gridScroll, "P1-06: QuotaEquivalenceSheetController must mount scrollable container quota-est-scroll")
            check(sixSheet.sheet.frame.height <= 552.5, "P1-06: 6-pool QuotaEquivalenceSheetController must cap height <= 552.5pt at 880x580 parent (got \(sixSheet.sheet.frame.height))")
            sixSheet.setQuotaRefreshError("Network offline while refreshing")
            pump(0.02)
            check(!sixSheet.errorBannerBox.isHidden && sixSheet.errorBannerLabel.stringValue.contains("Network offline while refreshing"), "P1-06: error banner must render after setQuotaRefreshError")
            check(sixSheet.sheet.frame.height <= 552.5, "P1-06: QuotaEquivalenceSheetController height must stay <= 552.5pt even with error banner (got \(sixSheet.sheet.frame.height))")
            var sixAmbiguous: [String] = []
            func walkSix(_ v: NSView) {
                if v.isHidden { return }
                if v.hasAmbiguousLayout { sixAmbiguous.append(String(describing: type(of: v))) }
                for c in v.subviews { walkSix(c) }
            }
            walkSix(sixSheet.sheet.contentView!)
            check(sixAmbiguous.isEmpty, "P1-06: 6-pool scrollable sheet must have zero ambiguous layout (got \(sixAmbiguous))")
            sixSheet.closeSheet(); waitForSheetDetach(on: sixWin, description: "sixSheet detach")

            // 2) P1-08: 多账号模式下目标账号为空时拒绝查询全部账本并标注为不可用
            let multiAccDir = state.appendingPathComponent("multi-acc-qe-guard")
            try? FileManager.default.removeItem(at: multiAccDir)
            try FileManager.default.createDirectory(at: multiAccDir, withIntermediateDirectories: true)
            let multiHost = Assistant(state: multiAccDir)
            multiHost.configuration = try ConfigurationStore(state: multiAccDir)
            multiHost.bridge = BackendBridge(resources: state, state: multiAccDir)
            multiHost.reachable = true
            multiHost.cachedAccounts = [
                ["id": "acc-m1", "email": "m1@example.invalid"],
                ["id": "acc-m2", "email": "m2@example.invalid"]
            ]
            var multiCmds: [String] = []
            multiHost.bridge.fixtureReply = { payload in
                multiCmds.append(payload["command"] as? String ?? "")
                return ["ok": true]
            }
            let multiNoTargetOpts = [
                UsageQuotaCycleOption(
                    id: "gemini:5h",
                    window: "5h",
                    familyKey: "gemini",
                    familyTitle: "Gemini",
                    menuTitle: "Gemini · 5h",
                    buttonShortTitle: "Gemini 5h",
                    trendTitle: "Gemini 5h Cycle",
                    subtitle: "",
                    metaText: "4h",
                    rangeSummaryText: "Now",
                    countdownText: "4h",
                    startSec: Int(qeNow.timeIntervalSince1970) - 3600,
                    endExclusiveSec: Int(qeNow.timeIntervalSince1970) + 14400,
                    resetTimeIso: nil,
                    isAvailable: true,
                    targetAccountId: nil,
                    remainingPct: 70,
                    isStale: false,
                    isExpired: false,
                    isIdle: false,
                    includedSubfamilies: [],
                    excludedSubfamilies: []
                )
            ]
            let multiSheet = QuotaEquivalenceSheetController(
                app: multiHost,
                cycleOptions: multiNoTargetOpts,
                targetAccountId: nil,
                accountDisplayName: "",
                accountEmail: "",
                subscriptionTier: nil
            )
            multiSheet.show(in: sixWin)
            pump(0.03)
            check(!multiCmds.contains("usage_summary"), "P1-08: multi-account empty target must never query usage_summary across all accounts")
            check(multiSheet.estimatesById["gemini:5h"]?.status == QuotaEquivalenceCalculator.Status.unavailable, "P1-08: multi-account empty target pool must evaluate to .unavailable")
            multiSheet.closeSheet(); waitForSheetDetach(on: sixWin, description: "multiSheet detach")

            // 3) P1-08: 从局部环境进入官方配额周期会自动切至 all，切回普通周期后准确恢复原环境
            let scopeWin = makeHeadlessHostWindow(width: 880, height: 580)
            defer { scopeWin.orderOut(nil) }
            qeHost.window = scopeWin
            let scopeUsage = UsagePage(app: qeHost)
            qeHost.usagePage = scopeUsage
            scopeWin.contentView = scopeUsage.view
            waitUntil(step: 0.01, description: "scopeUsage initial load") { !scopeUsage.loading }
            scopeUsage.applyExternalFilter(period: 0, environmentId: "local")
            waitUntil(step: 0.01, description: "scopeUsage local filter load") { !scopeUsage.loading }
            check(scopeUsage.selectedEnvironmentId == "local", "P1-08: precondition selectedEnvironmentId must be local")
            if let cycOpt = scopeUsage.resolveQuotaCycleCatalog(now: qeNow).first(where: { $0.isAvailable }) {
                scopeUsage.applyQuotaCycleOption(cycOpt)
                waitUntil(step: 0.01, description: "scopeUsage cycle load") { !scopeUsage.loading }
                check(scopeUsage.selectedEnvironmentId == "all" && scopeUsage.environmentIdBeforeQuotaCycle == "local", "P1-08: entering quota cycle must temporarily switch env to all and remember local")
                scopeUsage.periodSegment.selectedSegment = 0
                scopeUsage.periodChanged(scopeUsage.periodSegment)
                waitUntil(step: 0.01, description: "scopeUsage restored load") { !scopeUsage.loading }
                check(scopeUsage.selectedEnvironmentId == "local" && scopeUsage.environmentIdBeforeQuotaCycle == nil, "P1-08: exiting quota cycle back to regular period must restore environmentId to local")
            } else {
                check(false, "P1-08: expected available cycle option for scopeUsage")
            }
            scopeWin.contentView = nil
            qeHost.usagePage = nil
            qeHost.window = nil

            // 4) P1-09: 安装更新期间 dismissAllSheetsAndPopovers() 保留 .installing 弹层，仅 quitForUpdate() 强制收尾
            let updWin = makeHeadlessHostWindow(width: 880, height: 580)
            defer { updWin.orderOut(nil) }
            let updHost = Assistant(state: state.appendingPathComponent("p109-upd-host"))
            updHost.configuration = try ConfigurationStore(state: updHost.state)
            updHost.bridge = BackendBridge(resources: state, state: updHost.state)
            updHost.window = updWin
            let updRel = AppReleaseInfo(
                version: "1.3.2",
                tagName: "v1.3.2",
                title: "GravityBox v1.3.2",
                changelog: "- fix",
                publishedDate: "2026-12-04",
                htmlURL: URL(string: "https://github.com/Enzoo404/gravitybox/releases/tag/v1.3.2")!,
                dmgURL: nil,
                sha256URL: nil
            )
            updHost.updateManager.simulateInstalling(updRel)
            updHost.presentUpdateSheet()
            pump(0.03)
            let updSheetCtrl = updHost.updateSheetController
            check(updSheetCtrl != nil && updWin.activeSheetWindow === updSheetCtrl?.sheet, "P1-09: installing UpdateSheetController must attach")
            updHost.dismissAllSheetsAndPopovers()
            pump(0.02)
            check(updWin.activeSheetWindow === updSheetCtrl?.sheet, "P1-09: generic dismissAllSheetsAndPopovers() must NOT close sheet while .installing")
            updHost.quitForUpdate()
            waitForSheetDetach(on: updWin, description: "quitForUpdate detaches installing update sheet")
            check(updWin.activeSheetWindow == nil, "P1-09: quitForUpdate() must force-dismiss .installing sheet")
            updHost.window = nil

            // 5) P2-12: 复合短横线通用档位后缀拒绝误判（如 gemini-4-pro-high 不得匹配所有 gemini 模型）
            check(!QuotaEquivalenceCalculator.modelMatchesPool(familyKey: "gemini-4-pro-high", model: "Gemini 3 Flash", modelId: "gemini-3-flash"), "P2-12: generic tier compound pool key must not broadly match unrelated Gemini models")

            // 6) P2-14: CSV 数字导出必须强制使用 POSIX 小数点
            let csvOut = UsageCsvExporter.buildUsageSummaryCsv(
                report: [
                    "summary": [
                        "totalTokens": 1234,
                        "promptTokens": 1000,
                        "cachedTokens": 0,
                        "cacheWriteTokens": 0,
                        "candidatesTokens": 234,
                        "requestCount": 1,
                        "estimatedUsd": 12.34,
                        "avgOutputTps": 45.6
                    ],
                    "byModel": [[
                        "model": "Gemini 3.1 Pro",
                        "modelId": "gemini-3.1-pro",
                        "totalTokens": 1234,
                        "promptTokens": 1000,
                        "cachedTokens": 0,
                        "cacheWriteTokens": 0,
                        "candidatesTokens": 234,
                        "requestCount": 1,
                        "estimatedUsd": 12.34,
                        "priced": true,
                        "avgOutputTps": 45.6
                    ]]
                ],
                period: "today",
                startDate: "",
                endDate: "",
                environmentId: "all",
                accountId: "all",
                effortSplit: false,
                maskPrivacy: false
            )
            check(csvOut.contains("12.34") && csvOut.contains("45.6"), "P2-14: UsageCsvExporter must serialize decimals with POSIX dot separator: \(csvOut)")
        }

    }
}
