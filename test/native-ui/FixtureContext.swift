import Cocoa
#if canImport(GravityBoxCore)
@testable import GravityBoxCore
#endif

final class FixtureContext {
    let state: URL
    let output: URL
    let interactive: Bool
    let assistant: Assistant
    var window: NSWindow!
    var fixtureStatus: [String: Any]
    let status: [String: Any]
    var accounts: [[String: Any]]
    var activeId: String = "a"
    var switches: Int = 0
    var preflightState: String = "safe"
    var lastLanguageCommand: String? = nil
    var lastHudCommandEnabled: Bool? = nil
    let models: [[String: Any]]
    let todayHourly: [[String: Any]]
    let conservedTokens: Int
    let conservedPrompt: Int
    let conservedCached: Int
    let conservedCandidates: Int
    let conservedRequests: Int
    let conservedUsd: Double
    let totals: [String: Any]
    var captures: [String] = []
    var enCaptures: [String] = []
    var enExtraCaptures: [String] = []

    var menuPanel: MenuPanelController { assistant.ensureMenuPanelController() }
    var accPage: AccountsPage { assistant.accountsPage! }
    var captureScreenshotsEnabled: Bool { NativeUIFixture.captureScreenshotsEnabled }

    init(state: URL, output: URL, interactive: Bool) throws {
        self.state = state
        self.output = output
        self.interactive = interactive
        let assistant = Assistant(state: state)
        assistant.configuration = try ConfigurationStore(state: state)
        assistant.configuration.value.navigationVersion = 6
        assistant.configuration.value.appLanguage = "zh-Hans"
        assistant.bridge = BackendBridge(resources: state, state: state)
        assistant.reachable = true
        self.assistant = assistant

        let initialStatus: [String: Any] = ["mode": "connected", "connectionState": "connected", "hudState": "active", "windows": 1, "appVersion": "2.43.1", "liveAccountEmail": "alex@example.invalid", "activeAccountEmail": "alex@example.invalid", "accountsRevision": "fixture", "pid": -1, "configuredLanguage": "zh-Hans", "locale": "zh-Hans", "hudEnabled": true]
        self.fixtureStatus = initialStatus
        self.status = initialStatus
        assistant.statusValue = LiveStatus(initialStatus)

        let claudeOnlyModels: [[String: Any]] = [
            ["model_id": "gemini-4-neon", "display_name": "Gemini Neon", "family": "gemini"],
            ["model_id": "gemini-helium", "display_name": "Gemini Helium", "family": "gemini"],
            ["model_id": "claude-opus-5-5", "display_name": "Claude Opus 5.5", "family": "claude"],
            ["model_id": "claude-sonnet-5-5", "display_name": "Claude Sonnet 5.5", "family": "claude"],
        ]
        var initialAccounts = [
            NativeUIFixture.account("a", "Alex", "alex@example.invalid", true),
            NativeUIFixture.account("b", "Bob", "bob@example.invalid", false),
            NativeUIFixture.account("c", "Charlie", "charlie@example.invalid", false),
        ]
        for idx in initialAccounts.indices {
            initialAccounts[idx]["models"] = claudeOnlyModels
        }
        initialAccounts[2]["subscription_tier"] = "FREE"
        initialAccounts[2]["familyWindows"] = ["gemini": ["weekly": NativeUIFixture.bucket(100, reset: "6天23小时后重置")], "claude": ["weekly": NativeUIFixture.bucket(100, reset: "6天23小时后重置")]]
        initialAccounts[2]["familyModelQuota"] = ["gemini": NativeUIFixture.bucket(100, reset: "4小时59分后重置"), "claude": NativeUIFixture.bucket(100, reset: "6天23小时后重置")]
        self.accounts = initialAccounts
        assistant.activeAccountId = "a"
        assistant.cachedAccounts = initialAccounts

        let models: [[String: Any]] = [
            ["model": "gemini-4-neon", "totalTokens": 72_500_000, "promptTokens": 2_800_000, "cachedTokens": 69_540_000, "candidatesTokens": 160_000, "requestCount": 532, "estimatedUsd": 12.02, "priced": true],
            ["model": "gemini-helium", "totalTokens": 11_200_000, "promptTokens": 640_000, "cachedTokens": 10_480_000, "candidatesTokens": 80_000, "requestCount": 122, "estimatedUsd": 3.58, "priced": true],
            ["model": "claude-opus-5-5", "totalTokens": 9_800_000, "promptTokens": 680_000, "cachedTokens": 9_040_000, "candidatesTokens": 80_000, "requestCount": 64, "estimatedUsd": 6.32, "priced": true],
            ["model": "claude-sonnet-5-5", "totalTokens": 4_700_000, "promptTokens": 380_000, "cachedTokens": 4_280_000, "candidatesTokens": 40_000, "requestCount": 38, "estimatedUsd": 1.86, "priced": true],
        ]
        let todayHourly: [[String: Any]] = [
            ["hour": "2026-10-23 09:00", "total_tokens": 6200000],
            ["hour": "2026-10-23 10:00", "total_tokens": 14800000],
            ["hour": "2026-10-23 11:00", "total_tokens": 11400000],
            ["hour": "2026-10-23 14:00", "total_tokens": 19600000],
            ["hour": "2026-10-23 15:00", "total_tokens": 16200000],
            ["hour": "2026-10-23 16:00", "total_tokens": 12500000],
            ["hour": "2026-10-23 20:00", "total_tokens": 9800000],
            ["hour": "2026-10-23 21:00", "total_tokens": 7700000],
        ]
        self.models = models
        self.todayHourly = todayHourly
        let conservedTokens = models.reduce(0) { $0 + ($1["totalTokens"] as? Int ?? 0) }
        let conservedPrompt = models.reduce(0) { $0 + ($1["promptTokens"] as? Int ?? 0) }
        let conservedCached = models.reduce(0) { $0 + ($1["cachedTokens"] as? Int ?? 0) }
        let conservedCandidates = models.reduce(0) { $0 + ($1["candidatesTokens"] as? Int ?? 0) }
        let conservedRequests = models.reduce(0) { $0 + ($1["requestCount"] as? Int ?? 0) }
        let conservedUsd = ((models.reduce(0.0) { $0 + ($1["estimatedUsd"] as? Double ?? 0) }) * 100.0).rounded() / 100.0
        let conservedHourlyTokens = todayHourly.reduce(0) { $0 + ($1["total_tokens"] as? Int ?? 0) }
        for m in models {
            let p = m["promptTokens"] as? Int ?? 0
            let c = m["cachedTokens"] as? Int ?? 0
            let o = m["candidatesTokens"] as? Int ?? 0
            let tot = m["totalTokens"] as? Int ?? 0
            NativeUIFixture.check(p + c + o == tot, "P1-24: model \(m["model"] ?? "") token breakdown must equal totalTokens")
        }
        NativeUIFixture.check(conservedPrompt + conservedCached + conservedCandidates == conservedTokens, "P1-24: conserved totals breakdown must equal conserved totalTokens")
        NativeUIFixture.check(conservedHourlyTokens == conservedTokens, "P1-24: todayHourly sum (\(conservedHourlyTokens)) must equal conserved totalTokens (\(conservedTokens))")
        self.conservedTokens = conservedTokens
        self.conservedPrompt = conservedPrompt
        self.conservedCached = conservedCached
        self.conservedCandidates = conservedCandidates
        self.conservedRequests = conservedRequests
        self.conservedUsd = conservedUsd
        self.totals = ["totalTokens": conservedTokens, "promptTokens": conservedPrompt, "cachedTokens": conservedCached, "candidatesTokens": conservedCandidates, "requestCount": conservedRequests, "estimatedUsd": conservedUsd, "avgOutputTps": 148.6, "medianOutputTps": 148.6, "speedSampleCount": 124, "speedOutputTokens": 44580, "speedDurationSeconds": 300, "pricedModels": models.count, "unpricedModels": 0, "databasesScanned": 343, "databasesDiscovered": 343, "availability": "complete", "scanScopeDescription": "全部 343 个会话数据库", "lastScannedAt": Date().timeIntervalSince1970]

        self.window = nil

        assistant.bridge.fixtureReply = { [unowned self] payload in
            switch payload["command"] as? String {
            case "status": return ["ok":true,"status":self.fixtureStatus,"tasks":[],"taskRevision":0]
            case "account_list": return ["ok":true,"activeId":self.activeId,"accounts":self.accounts,"pendingSwitch":false]
            case "auto_switch_get": return ["ok":true,"config":["enabled":false,"strategy":"priority","monitored_model":"all"]]
            case "dashboard_summary": return ["ok":true,"accounts":self.accounts.first(where:{$0["id"] as? String == self.activeId})!.merging(["activeName":"Alex","activeEmail":"alex@example.invalid","activeTier":"PRO","liveAccountEmail":"alex@example.invalid","isLiveVerified":true]) { _, new in new },"usage":["todayTokens":conservedTokens,"totalTokens":3000000000,"estimatedUsd":conservedUsd,"allTimeEstimatedUsd":410.25,"requestCount":conservedRequests,"totalRequestCount":27175,"todayPricedModels":self.models.count,"todayUnpricedModels":0,"pricedModels":self.models.count,"unpricedModels":0,"databasesScanned":343,"databasesDiscovered":343,"availability":"complete"]]
            case "usage_summary":
                let period = payload["period"] as? String ?? "today"
                return ["ok":true,"period":period,"snapshotId":"fixture-snapshot","summary":self.totals,"byModel":self.models,"todayHourly":self.todayHourly,"dailyTrends":[]]
            case "usage_events":
                let eventRows: [[String: Any]] = [
                    ["model": "gemini-4-neon", "timestamp_seconds": 1797227467, "input_tokens": 8290, "output_tokens": 374, "cached_tokens": 344104, "cache_write_tokens": 0],
                    ["model": "claude-opus-5-5", "timestamp_seconds": 1797227459, "input_tokens": 6420, "output_tokens": 428, "cached_tokens": 343720, "cache_write_tokens": 0],
                    ["model": "gemini-helium", "timestamp_seconds": 1797227455, "input_tokens": 5180, "output_tokens": 306, "cached_tokens": 240500, "cache_write_tokens": 0]
                ]
                return ["ok":true,"snapshot_id":"fixture-snapshot","rows":eventRows,"total":129,"scope":"全部 344 个会话数据库"]
            case "insights_summary":
                let isEn = L10n.shared.currentLocale == "en"
                let rangeId = payload["range"] as? String ?? "90d"
                let cardsDict: [String: Any] = [
                    "quota_value": [
                        "id": "quota_value",
                        "title": isEn ? "Quota Value" : "额度价值",
                        "subtitle": isEn ? "PRO 5h pool estimate" : "PRO 5h 池估算",
                        "headline_value": "$42.6",
                        "headline_unit": isEn ? "/ 5h cycle" : "/ 5h 周期",
                        "summary_line": isEn ? "4 valid cycles · median $42.2" : "4 个有效周期 · 中位 $42.2",
                        "narrative": [isEn ? "Estimated full-cycle compute value averages $42.6." : "近 4 个有效周期平均等效满额价值约 $42.6。"],
                        "sparkline": [36.2, 41.8, 44.5, 42.6],
                        "has_data": true,
                        "data": [
                            "status": "ready",
                            "valid_cycle_count": 4,
                            "primary_valid_cycle_count": 4,
                            "total_valid_cycle_count": 4,
                            "series": [[
                                "series_id": "claude-5h-pro",
                                "pool_key": "claude",
                                "pool_display_name": "Claude",
                                "window_kind": "5h",
                                "subscription_tier": "PRO",
                                "headline_value": "$42.6",
                                "headline_unit": isEn ? "/ 5h cycle" : "/ 5h 周期",
                                "badge": isEn ? "4 cycles" : "4 周期",
                                "avg_implied_full_usd": 42.2,
                                "metrics": [
                                    ["label": isEn ? "Valid Cycles" : "有效周期", "value": "4", "detail": "≥10%"],
                                    ["label": isEn ? "Avg Value" : "均值估算", "value": "$42.2", "detail": "PRO 5h"],
                                    ["label": isEn ? "Avg Cache" : "均值缓存", "value": "82%", "detail": "Claude"]
                                ],
                                "points": [
                                    ["date_label": "11-01", "implied_full_usd": 36.2, "max_used_pct": 80, "is_rough": false, "cache_rate_pct": 78],
                                    ["date_label": "11-12", "implied_full_usd": 41.8, "max_used_pct": 85, "is_rough": false, "cache_rate_pct": 81],
                                    ["date_label": "11-24", "implied_full_usd": 44.5, "max_used_pct": 90, "is_rough": false, "cache_rate_pct": 83],
                                    ["date_label": "12-03", "implied_full_usd": 42.6, "max_used_pct": 82, "is_rough": true, "cache_rate_pct": 84]
                                ]
                            ], [
                                "series_id": "gemini-weekly-pro",
                                "pool_key": "gemini",
                                "pool_display_name": "Gemini",
                                "window_kind": "weekly",
                                "subscription_tier": "PRO",
                                "headline_value": "$88.4",
                                "headline_unit": isEn ? "/ weekly" : "/ 每周",
                                "badge": "+6%",
                                "avg_implied_full_usd": 88.4,
                                "metrics": [
                                    ["label": isEn ? "Valid Cycles" : "有效周期", "value": "3", "detail": "≥10%"],
                                    ["label": isEn ? "Avg Value" : "均值估算", "value": "$88.4", "detail": "PRO Weekly"],
                                    ["label": isEn ? "Avg Cache" : "均值缓存", "value": "76%", "detail": "Gemini"]
                                ],
                                "points": [
                                    ["date_label": "11-10", "implied_full_usd": 84.0, "max_used_pct": 70, "is_rough": false],
                                    ["date_label": "11-17", "implied_full_usd": 89.2, "max_used_pct": 80, "is_rough": false],
                                    ["date_label": "11-24", "implied_full_usd": 92.0, "max_used_pct": 88, "is_rough": false]
                                ]
                            ]],
                            "series_summaries": [[
                                "series_id": "claude-5h-pro",
                                "pool_key": "claude",
                                "pool_display_name": "Claude",
                                "window_kind": "5h",
                                "subscription_tier": "PRO",
                                "headline_value": "$42.6",
                                "headline_unit": isEn ? "/ 5h cycle" : "/ 5h 周期",
                                "badge": isEn ? "4 cycles" : "4 周期",
                                "avg_implied_full_usd": 42.2,
                                "metrics": [
                                    ["label": isEn ? "Valid Cycles" : "有效周期", "value": "4", "detail": "≥10%"],
                                    ["label": isEn ? "Avg Value" : "均值估算", "value": "$42.2", "detail": "PRO 5h"],
                                    ["label": isEn ? "Avg Cache" : "均值缓存", "value": "82%", "detail": "Claude"]
                                ]
                            ], [
                                "series_id": "gemini-weekly-pro",
                                "pool_key": "gemini",
                                "pool_display_name": "Gemini",
                                "window_kind": "weekly",
                                "subscription_tier": "PRO",
                                "headline_value": "$88.4",
                                "headline_unit": isEn ? "/ weekly" : "/ 每周",
                                "badge": "+6%",
                                "avg_implied_full_usd": 88.4,
                                "metrics": [
                                    ["label": isEn ? "Valid Cycles" : "有效周期", "value": "3", "detail": "≥10%"],
                                    ["label": isEn ? "Avg Value" : "均值估算", "value": "$88.4", "detail": "PRO Weekly"],
                                    ["label": isEn ? "Avg Cache" : "均值缓存", "value": "76%", "detail": "Gemini"]
                                ]
                            ]]
                        ]
                    ],
                    "compute_value": [
                        "id": "compute_value",
                        "title": isEn ? "Compute Value" : "算力账单",
                        "subtitle": isEn ? "API equivalent spend & cache savings" : "等效 API 消费与上下文缓存节省",
                        "headline_value": "$410.25",
                        "headline_unit": isEn ? "Saved $184" : "已省 $184",
                        "summary_line": isEn ? "128M tokens · saved $184" : "1.28 亿 tokens · 缓存省 $184",
                        "metrics": [
                            ["label": isEn ? "Pre-Cache Cost" : "缓存前花费", "value": "$594.25", "detail": isEn ? "128M tokens" : "128M Token"],
                            ["label": isEn ? "Cache Cost Cut" : "缓存降本幅度", "value": "31.0%", "detail": isEn ? "Bill cut to 1/1.4×" : "账单压缩至 1/1.4"],
                            ["label": isEn ? "Peak Period" : "最重度周期", "value": "$61.00", "detail": "12-04 · 22.8M"]
                        ],
                        "insights": [
                            ["kind": "highlight", "title": isEn ? "Context cache cut costs by 31.0%" : "上下文缓存已为你降本 31.0%", "detail": isEn ? "Equivalent API spend reached $410.25 across this window while prompt caching saved $184.00." : "区间等效 API 消费 $410.25，上下文缓存为你节省约 $184.00（降本 31.0%）。"],
                            ["kind": "benchmark", "title": isEn ? "Peak compute period" : "算力消耗巅峰周期", "detail": isEn ? "Peak volume occurred on 12-04 at $61.00 (22.8M tokens)." : "算力消耗峰值出现在 12-04，达 $61.00（22.8M Token）。"],
                            ["kind": "tip", "title": isEn ? "Locked historical rate ledger" : "历史锁定费率核算", "detail": isEn ? "Every request is billed using the public rate active at execution time without mutating past records." : "每笔消耗按发生时刻的公开费率锁定记账，后续价格调整不篡改历史账本。"]
                        ],
                        "narrative": [isEn ? "Consistent daily usage across Claude and Gemini." : "日均算力消耗平稳，主要由 Claude 与 Gemini 贡献。"],
                        "sparkline": [24.0, 38.0, 52.0, 61.0, 49.0],
                        "has_data": true,
                        "data": [
                            "total_usd": 410.25,
                            "total_cache_saved_usd": 184.0,
                            "total_gross_usd": 594.25,
                            "cache_save_pct": 31.0,
                            "pricing_coverage": "full",
                            "priced_token_pct": 100,
                            "cost_breakdown": [
                                "output_usd": 168.0,
                                "input_usd": 112.25,
                                "cache_write_usd": 74.0,
                                "cache_read_usd": 56.0,
                                "has_breakdown": true
                            ],
                            "buckets": [
                                ["label": "11-28", "usd": 24.0, "cache_saved_usd": 12.0, "save_pct": 33.3, "tokens": 9_000_000],
                                ["label": "11-30", "usd": 38.0, "cache_saved_usd": 18.0, "save_pct": 32.1, "tokens": 14_200_000],
                                ["label": "12-02", "usd": 52.0, "cache_saved_usd": 24.0, "save_pct": 31.6, "tokens": 19_500_000],
                                ["label": "12-04", "usd": 61.0, "cache_saved_usd": 29.0, "save_pct": 32.2, "tokens": 22_800_000]
                            ]
                        ]
                    ],
                    "model_mix": [
                        "id": "model_mix",
                        "title": isEn ? "Model Mix" : "模型偏好",
                        "subtitle": isEn ? "Top model share" : "主力模型占比",
                        "headline_value": "54%",
                        "headline_unit": "Claude Opus 5.5",
                        "summary_line": isEn ? "4 models used" : "使用 4 款模型",
                        "metrics": [
                            ["label": isEn ? "Active Models" : "活跃模型数", "value": "4", "detail": isEn ? "1,480 calls" : "1,480 次调用"],
                            ["label": isEn ? "Deep Thinking" : "深度思考占比", "value": "42.0%", "detail": "HIGH / XHIGH"],
                            ["label": isEn ? "Runner-Up" : "第二主力模型", "value": "Gemini Neon", "detail": "31.0% · $127.2"]
                        ],
                        "narrative": [isEn ? "Claude Opus 5.5 leads deep coding sessions." : "Claude Opus 5.5 承担了超过半数的核心编码任务。"],
                        "sparkline": [54, 31, 15],
                        "has_data": true,
                        "data": [
                            "default_sub_mode": 0,
                            "deep_thinking_share_pct": 42.0,
                            "top_models": [
                                ["display_name": "Claude Opus 5.5", "short_name": "Opus 5.5", "share_pct": 54.0, "usd": 221.5, "requests": 790, "tokens": 69_000_000],
                                ["display_name": "Gemini Neon", "short_name": "Neon", "share_pct": 31.0, "usd": 127.2, "requests": 460, "tokens": 39_600_000],
                                ["display_name": "Gemini Helium", "short_name": "Helium", "share_pct": 15.0, "usd": 61.5, "requests": 230, "tokens": 19_400_000]
                            ],
                            "trend_models": ["claude-opus", "gemini-neon", "gemini-helium"],
                            "trend_model_labels": ["claude-opus": "Claude Opus 5.5", "gemini-neon": "Gemini Neon", "gemini-helium": "Gemini Helium"],
                            "trend_model_short_labels": ["claude-opus": "Opus 5.5", "gemini-neon": "Neon", "gemini-helium": "Helium"],
                            "trend_buckets": [
                                ["label": "2026-09", "is_empty": false, "shares": ["claude-opus": 42.0, "gemini-neon": 38.0, "gemini-helium": 20.0]],
                                ["label": "2026-10", "is_empty": false, "shares": ["claude-opus": 48.0, "gemini-neon": 35.0, "gemini-helium": 17.0]],
                                ["label": "2026-11", "is_empty": false, "shares": ["claude-opus": 56.0, "gemini-neon": 30.0, "gemini-helium": 14.0]],
                                ["label": "2026-12", "is_empty": false, "shares": ["claude-opus": 61.0, "gemini-neon": 28.0, "gemini-helium": 11.0]]
                            ],
                            "handoff_pairs": [
                                ["from_model": "gemini-helium", "from_display_name": "Gemini Helium", "to_model": "claude-opus", "to_display_name": "Claude Opus 5.5", "count": 48, "share_pct": 60.0],
                                ["from_model": "claude-opus", "from_display_name": "Claude Opus 5.5", "to_model": "gemini-neon", "to_display_name": "Gemini Neon", "count": 32, "share_pct": 40.0]
                            ],
                            "effort_breakdown": [
                                ["effort": "high", "share_pct": 42.0, "requests": 620],
                                ["effort": "medium", "share_pct": 58.0, "requests": 860]
                            ]
                        ]
                    ],
                    "cache_hit": [
                        "id": "cache_hit",
                        "title": isEn ? "Cache Hit" : "缓存效率",
                        "subtitle": isEn ? "Prompt cache ratio" : "提示缓存命中率",
                        "headline_value": "82.4%",
                        "headline_unit": isEn ? "Hit Rate" : "命中率",
                        "summary_line": isEn ? "Saved ~$184" : "约省 $184",
                        "narrative": [isEn ? "Long context reuse keeps cache efficiency above 80%." : "长上下文复用良好，缓存命中率稳定在 80% 以上。"],
                        "sparkline": [76.0, 80.5, 84.2, 82.4],
                        "has_data": true,
                        "badge": isEn ? "High Reuse" : "高复用",
                        "data": [
                            "overall_hit_rate_pct": 82.4,
                            "cached_share_pct": 82.4,
                            "write_share_pct": 10.2,
                            "uncached_share_pct": 7.4,
                            "buckets": [
                                ["label": "11-28", "hit_rate_pct": 76.0],
                                ["label": "12-01", "hit_rate_pct": 80.5],
                                ["label": "12-04", "hit_rate_pct": 82.4]
                            ],
                            "by_model": [
                                ["display_name": "Claude Opus 5.5", "short_name": "Opus 5.5", "hit_rate_pct": 85.1, "write_share_pct": 9.1, "uncached_share_pct": 5.8, "requests": 790, "low_sample": false],
                                ["display_name": "Gemini Neon", "short_name": "Neon", "hit_rate_pct": 78.4, "write_share_pct": 11.8, "uncached_share_pct": 9.8, "requests": 460, "low_sample": false],
                                ["display_name": "Gemini Helium", "short_name": "Helium", "hit_rate_pct": 71.2, "write_share_pct": 14.5, "uncached_share_pct": 14.3, "requests": 230, "low_sample": false]
                            ],
                            "prompt_size_buckets": [
                                ["id": "le_32k", "requests": 240, "share_pct": 16.2, "tokens": 4_800_000],
                                ["id": "32k_100k", "requests": 620, "share_pct": 41.9, "tokens": 39_000_000],
                                ["id": "100k_200k", "requests": 480, "share_pct": 32.4, "tokens": 62_000_000],
                                ["id": "gt_200k", "requests": 140, "share_pct": 9.5, "tokens": 31_000_000]
                            ]
                        ]
                    ],
                    "coding_rhythm": [
                        "id": "coding_rhythm",
                        "title": isEn ? "Coding Rhythm" : "编码节律",
                        "subtitle": isEn ? "Peak hour" : "高频时段",
                        "headline_value": "22:00",
                        "headline_unit": isEn ? "Peak" : "峰值",
                        "summary_line": isEn ? "42 active days" : "活跃 42 天",
                        "narrative": [isEn ? "Most intensive coding happens between 20:00 and 23:00." : "最集中的编码时段分布在 20:00 至 23:00。"],
                        "sparkline": [2, 5, 12, 24, 38, 18],
                        "has_data": true,
                        "badge": isEn ? "Night Owl" : "深夜极客",
                        "data": [
                            "peak_hour": 22,
                            "weekday_share_pct": 74,
                            "weekend_share_pct": 26,
                            "hourly_requests": [0, 0, 0, 0, 0, 0, 0, 2, 5, 12, 18, 16, 10, 14, 20, 22, 19, 15, 12, 18, 28, 34, 42, 21],
                            "heatmap_requests": [
                                [0,0,0,0,0,0,0,1,2,3,4,4,2,3,4,5,4,3,2,4,6,8,10,5],
                                [0,0,0,0,0,0,0,0,1,4,6,5,3,5,7,8,6,5,4,6,9,12,15,6],
                                [0,0,0,0,0,0,0,0,2,5,7,6,4,5,8,9,7,6,5,7,10,13,16,7],
                                [0,0,0,0,0,0,0,1,2,4,6,5,3,6,8,9,8,6,5,8,11,14,18,8],
                                [0,0,0,0,0,0,0,0,1,4,5,5,4,5,7,7,6,5,4,7,10,12,14,6],
                                [0,0,0,0,0,0,0,0,1,3,5,4,3,4,6,6,5,4,3,5,8,10,12,5],
                                [0,0,0,0,0,0,0,0,0,2,3,3,2,3,4,4,4,3,2,4,6,8,9,4]
                            ],
                            "daily": [["date": "2026-12-02", "requests": 42, "tokens": 6_400_000], ["date": "2026-12-04", "requests": 58, "tokens": 9_100_000]]
                        ]
                    ],
                    "token_velocity": [
                        "id": "token_velocity",
                        "title": isEn ? "Token Velocity" : "生成速度",
                        "subtitle": isEn ? "Weighted output speed" : "加权输出速率",
                        "headline_value": "148.6",
                        "headline_unit": "tok/s",
                        "summary_line": isEn ? "Peak 214 tok/s" : "峰值 214 tok/s",
                        "narrative": [isEn ? "Fast token streaming across recent sessions." : "近期会话输出流畅，峰值速率达 214 tok/s。"],
                        "sparkline": [128.0, 142.0, 156.0, 148.6],
                        "has_data": true,
                        "data": [
                            "avg_tps": 148.6,
                            "median_ttft_sec": 1.24,
                            "p90_ttft_sec": 3.40,
                            "buckets": [
                                ["label": "11-28", "avg_tps": 128.0, "median_ttft_sec": 1.35, "p90_ttft_sec": 3.60],
                                ["label": "12-01", "avg_tps": 142.0, "median_ttft_sec": 1.22, "p90_ttft_sec": 3.30],
                                ["label": "12-04", "avg_tps": 148.6, "median_ttft_sec": 1.18, "p90_ttft_sec": 3.10]
                            ],
                            "by_model": [
                                ["display_name": "Gemini Helium", "short_name": "Helium", "avg_tps": 214.0, "median_ttft_sec": 0.68, "p90_ttft_sec": 1.45, "sample_count": 230],
                                ["display_name": "Gemini Neon", "short_name": "Neon", "avg_tps": 152.0, "median_ttft_sec": 1.15, "p90_ttft_sec": 2.60, "sample_count": 460],
                                ["display_name": "Claude Opus 5.5", "short_name": "Opus 5.5", "avg_tps": 112.4, "median_ttft_sec": 1.86, "p90_ttft_sec": 4.20, "sample_count": 790]
                            ],
                            "by_effort": [
                                ["group": "standard", "requests": 860, "avg_tps": 168.0, "median_ttft_sec": 0.92, "p90_ttft_sec": 2.10, "speed_sample_count": 720, "ttft_sample_count": 700],
                                ["group": "deep", "requests": 620, "avg_tps": 118.4, "median_ttft_sec": 2.45, "p90_ttft_sec": 5.30, "speed_sample_count": 510, "ttft_sample_count": 490]
                            ]
                        ]
                    ],
                    "session_depth": [
                        "id": "session_depth",
                        "title": isEn ? "Session Depth" : "会话深度",
                        "subtitle": isEn ? "Turns per session" : "单会话轮次",
                        "headline_value": "18.4",
                        "headline_unit": isEn ? "turns" : "轮/会话",
                        "summary_line": isEn ? "Max 96 turns" : "最长 96 轮",
                        "narrative": [isEn ? "Balanced multi-turn engineering conversations." : "偏向多轮深度协作开发，最长单会话 96 轮。"],
                        "sparkline": [18, 46, 28, 8],
                        "has_data": true,
                        "data": [
                            "distribution": [
                                ["id": "short", "label": isEn ? "Quick" : "快速问答", "range_label": isEn ? "1–5 steps" : "1–5 步", "sessions": 18, "share_pct": 18.0],
                                ["id": "medium", "label": isEn ? "Standard" : "常规迭代", "range_label": isEn ? "6–20 steps" : "6–20 步", "sessions": 46, "share_pct": 46.0],
                                ["id": "long", "label": isEn ? "Long" : "长程推进", "range_label": isEn ? "21–60 steps" : "21–60 步", "sessions": 28, "share_pct": 28.0],
                                ["id": "deep", "label": isEn ? "Deep" : "超长深潜", "range_label": isEn ? "61+ steps" : "61+ 步", "sessions": 8, "share_pct": 8.0]
                            ],
                            "by_model": [
                                ["display_name": "Claude Opus 5.5", "sessions": 58, "avg_turns": 22.4, "median_turns": 18.0, "p90_turns": 48.0],
                                ["display_name": "Gemini Neon", "sessions": 42, "avg_turns": 12.1, "median_turns": 10.0, "p90_turns": 28.0]
                            ],
                            "environment_share": ["has_ssh": false, "local_share_pct": 100.0, "ssh_share_pct": 0.0]
                        ]
                    ],
                    "dev_profile": [
                        "id": "dev_profile",
                        "title": isEn ? "Dev Profile" : "开发画像",
                        "subtitle": isEn ? "Local signature" : "本机特征画像",
                        "headline_value": isEn ? "Night Architect" : "深夜架构师",
                        "headline_unit": "",
                        "summary_line": isEn ? "Deep focus · High cache" : "深度长会话 · 高缓存",
                        "narrative": [isEn ? "Late-evening deep dives with strong context reuse." : "擅长晚间深度攻坚并充分利用长上下文缓存。"],
                        "sparkline": [82, 74, 91, 68],
                        "has_data": true,
                        "data": [
                            "status": "ready",
                            "traits": isEn ? ["Night Owl", "Cache Master", "Deep Context"] : ["夜航选手", "缓存达人", "长上下文"],
                            "modifiers": [
                                ["id": "night_owl", "label": isEn ? "Night Owl" : "夜航选手", "detail": "22:00"],
                                ["id": "high_cache", "label": isEn ? "Cache Master" : "缓存达人", "detail": "82.4%"]
                            ],
                            "archetype_tagline": isEn ? "Compact high-reuse context with steady engineering cadence." : "上下文结构紧凑稳定，缓存复用率长期维持高位。",
                            "dimensions": [
                                ["id": "cache_reuse", "label": isEn ? "Context Reuse" : "上下文复用力", "axis_short_label": isEn ? "Cache" : "复用", "score_pct": 92.8, "value_label": "92.8%", "detail": isEn ? "Compact high-reuse context" : "上下文紧凑稳定", "is_archetype_driver": true],
                                ["id": "deep_thinking", "label": isEn ? "Deep Reasoning" : "深度思考倾向", "axis_short_label": isEn ? "Depth" : "思考", "score_pct": 42.0, "value_label": "42.0%", "detail": "HIGH / XHIGH"],
                                ["id": "session_depth", "label": isEn ? "Thread Depth" : "长会话攻坚度", "axis_short_label": isEn ? "Threads" : "深潜", "score_pct": 64.0, "value_label": "64.0%", "detail": isEn ? "21+ step threads" : "21 步以上长程攻坚"],
                                ["id": "model_agility", "label": isEn ? "Model Breadth" : "多模广度", "axis_short_label": isEn ? "Breadth" : "广度", "score_pct": 76.0, "value_label": "3", "detail": isEn ? "Multi-model synergy" : "多模型协同切换"],
                                ["id": "cadence_stability", "label": isEn ? "Cadence Consistency" : "活跃稳定度", "axis_short_label": isEn ? "Cadence" : "节律", "score_pct": 82.0, "value_label": "82%", "detail": isEn ? "42 of 51 days active" : "51 天跨度内活跃 42 天"]
                            ],
                            "highlights": [
                                ["id": "streak", "label": isEn ? "Longest Streak" : "最长连击", "value": isEn ? "14 days" : "14 天", "detail": "2026-11-18 ~ 12-01"],
                                ["id": "peak_day", "label": isEn ? "Peak Day" : "单日峰值", "value": "22.8M", "detail": "2026-12-04"],
                                ["id": "marathon", "label": isEn ? "Deepest Thread" : "最长深潜", "value": isEn ? "96 steps" : "96 步", "detail": "Claude Opus 5.5"]
                            ]
                        ]
                    ]
                ]
                return [
                    "ok": true,
                    "report": [
                        "schema_version": 2,
                        "meta": [
                            "range": rangeId,
                            "actual_start_date": "2026-09-10",
                            "actual_end_date": "2026-12-06",
                            "active_days": 42,
                            "total_requests": 1480,
                            "available_years": [2026]
                        ],
                        "filters": [
                            "selected_account_id": "all",
                            "selected_environment_id": "all",
                            "has_ssh_data": false
                        ],
                        "card_groups": [
                            ["id": "spotlight", "title": isEn ? "Spotlight" : "首屏聚焦", "cards": [["id": "dev_profile", "weight": "hero"], ["id": "model_mix", "weight": "wide"]]],
                            ["id": "efficiency_value", "title": isEn ? "Efficiency, Value & Quota" : "效率、价值与配额", "cards": [["id": "compute_value", "weight": "standard"], ["id": "cache_hit", "weight": "standard"], ["id": "quota_value", "weight": "standard"]]],
                            ["id": "rhythm_experience", "title": isEn ? "Rhythm, Depth & Feel" : "节律、深潜与体感", "cards": [["id": "coding_rhythm", "weight": "standard"], ["id": "session_depth", "weight": "standard"], ["id": "token_velocity", "weight": "standard"]]]
                        ],
                        "cards": cardsDict
                    ]
                ]
            case "annual_report":
                let isEn = L10n.shared.currentLocale == "en"
                if let reqYear = payload["year"] as? Int, reqYear == 2024 {
                    return ["ok": true, "report": ["has_data": false, "available_years": [2026], "slides": []]]
                }
                let slides: [[String: Any]] = [
                    ["id": "cover", "eyebrow": "01 / 06", "title": isEn ? "Your 2026" : "你的 2026", "headline_value": "128.0M", "headline_unit": "Tokens", "caption": isEn ? "Coverage: 2026-09-10 – 2026-12-06" : "数据覆盖：2026-09-10 – 2026-12-06", "bullets": [isEn ? "1,480 requests" : "1,480 次调用"], "data": [:]],
                    ["id": "model_journey", "eyebrow": "02 / 06", "title": isEn ? "Your Core Engine & Stack" : "最默契的主力与演进", "headline_value": "Claude Opus 5.5", "headline_unit": "54%", "caption": isEn ? "Primary engine & monthly evolution" : "本命引擎与时代演变", "bullets": [], "data": ["top_models": [["display_name": "Claude Opus 5.5", "share_pct": 54.0], ["display_name": "Gemini Neon", "share_pct": 31.0]], "months": [["month": "2026-10", "display_name": "Gemini Neon", "share_pct": 52.0], ["month": "2026-11", "display_name": "Claude Opus 5.5", "share_pct": 60.0]]]],
                    ["id": "compute_alchemy", "eyebrow": "03 / 06", "title": isEn ? "The Compound Power of Cache" : "上下文复用的复利奇迹", "headline_value": "$410.25", "headline_unit": "82.4%", "caption": isEn ? "Monthly equivalent spend & cache" : "月度等效算力与缓存节省", "bullets": [], "data": ["monthly": [["month": "2026-10", "usd": 120.0, "cache_saved_usd": 220.0], ["month": "2026-11", "usd": 180.0, "cache_saved_usd": 340.0]]]],
                    ["id": "rhythm_and_depth", "eyebrow": "04 / 06", "title": isEn ? "When Flow Runs Deep" : "心流节律与最深一役", "headline_value": "22:00", "headline_unit": isEn ? "96 steps" : "96 步", "caption": isEn ? "Hourly activity & deepest session" : "24 小时生物钟与深潜战役", "bullets": [isEn ? "Longest session: 96 steps" : "最长会话：96 步"], "data": ["hourly_requests": [0, 0, 0, 0, 0, 0, 0, 2, 5, 12, 18, 16, 10, 14, 20, 22, 19, 15, 12, 18, 28, 34, 42, 21]]],
                    ["id": "memorable_moments", "eyebrow": "05 / 06", "title": isEn ? "Timestamps Worth Keeping" : "值得铭记的时间坐标", "headline_value": "2026-10-18", "headline_unit": "130.3M", "caption": isEn ? "Three real moments from your year" : "从整年日志里打捞出的三帧真实瞬间", "bullets": [], "data": [:]],
                    ["id": "dev_profile", "eyebrow": "06 / 06", "title": isEn ? "Developer Passport" : "年度开发者档案", "headline_value": isEn ? "Midnight Architect" : "午夜星轨建筑师", "headline_unit": "2026", "caption": isEn ? "Built locally with GravityBox" : "由 GravityBox 本地生成", "bullets": [], "data": ["traits": isEn ? ["Night Owl", "Cache Master"] : ["夜航选手", "缓存达人"]]]
                ]
                return ["ok": true, "report": ["has_data": true, "available_years": [2026], "slides": slides]]
            case "insights_poster_svg":
                let isLightPoster = (payload["theme"] as? String) == "light"
                let isLongPoster = (payload["kind"] as? String) == "annual_long"
                let isEnPoster = (payload["locale"] as? String) == "en"
                let posterH = isLongPoster ? 2400 : 1440
                let bgTop = isLightPoster ? "#F7F4EC" : "#0B101D"
                let bgBottom = isLightPoster ? "#EDE7D9" : "#070B14"
                let surface = isLightPoster ? "#FFFFFF" : "#121A2C"
                let border = isLightPoster ? "rgba(18,24,38,0.10)" : "rgba(148,184,255,0.16)"
                let accent = isLightPoster ? "#2454A6" : "#7BA8FF"
                let gold = isLightPoster ? "#9B4216" : "#FFBF7A"
                let mint = isLightPoster ? "#0F766E" : "#6EE7C8"
                let fg = isLightPoster ? "#141821" : "#F4F6FB"
                let muted = isLightPoster ? "#5E6675" : "#8FA0BD"
                let subtitle = isEnPoster ? "42 days together · 186 conversations" : "并肩 42 天 · 共 186 场对话"
                let leadLabel = isEnPoster ? "LEADING MODEL" : "主力模型"
                let cacheLabel = isEnPoster ? "CACHE EFFICIENCY" : "上下文缓存复用"
                let rhythmLabel = isEnPoster ? "PEAK FLOW" : "深夜心流峰值"
                let footerLabel = isEnPoster ? "GravityBox · 100% Local Annual Replay" : "GravityBox · 本地零遥测年度回顾"
                let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1080\" height=\"\(posterH)\" viewBox=\"0 0 1080 \(posterH)\"><defs><linearGradient id=\"bg\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0%\" stop-color=\"\(bgTop)\"/><stop offset=\"100%\" stop-color=\"\(bgBottom)\"/></linearGradient><radialGradient id=\"orb\" cx=\"50%\" cy=\"42%\" r=\"46%\"><stop offset=\"0%\" stop-color=\"\(accent)\" stop-opacity=\"0.34\"/><stop offset=\"55%\" stop-color=\"\(gold)\" stop-opacity=\"0.14\"/><stop offset=\"100%\" stop-color=\"\(accent)\" stop-opacity=\"0\"/></radialGradient></defs><rect width=\"1080\" height=\"\(posterH)\" fill=\"url(#bg)\"/><circle cx=\"540\" cy=\"470\" r=\"320\" fill=\"url(#orb)\"/><ellipse cx=\"540\" cy=\"470\" rx=\"260\" ry=\"96\" transform=\"rotate(-18 540 470)\" fill=\"none\" stroke=\"\(accent)\" stroke-opacity=\"0.42\" stroke-width=\"2.5\"/><ellipse cx=\"540\" cy=\"470\" rx=\"192\" ry=\"68\" transform=\"rotate(14 540 470)\" fill=\"none\" stroke=\"\(gold)\" stroke-opacity=\"0.45\" stroke-width=\"2\"/><circle cx=\"540\" cy=\"470\" r=\"82\" fill=\"\(surface)\" stroke=\"\(accent)\" stroke-opacity=\"0.55\" stroke-width=\"3\"/><circle cx=\"752\" cy=\"398\" r=\"10\" fill=\"\(gold)\"/><circle cx=\"360\" cy=\"526\" r=\"8\" fill=\"\(mint)\"/><text x=\"540\" y=\"132\" text-anchor=\"middle\" fill=\"\(accent)\" font-family=\"-apple-system,sans-serif\" font-size=\"24\" font-weight=\"700\" letter-spacing=\"4\">ANTIGRAVITY REPLAY &apos;26</text><text x=\"540\" y=\"256\" text-anchor=\"middle\" fill=\"\(fg)\" font-family=\"-apple-system,sans-serif\" font-size=\"118\" font-weight=\"800\">2026</text><text x=\"540\" y=\"678\" text-anchor=\"middle\" fill=\"\(fg)\" font-family=\"-apple-system,sans-serif\" font-size=\"78\" font-weight=\"800\">128.0M Tokens</text><text x=\"540\" y=\"738\" text-anchor=\"middle\" fill=\"\(muted)\" font-family=\"-apple-system,sans-serif\" font-size=\"30\" font-weight=\"500\">\(subtitle)</text><rect x=\"72\" y=\"812\" width=\"936\" height=\"210\" rx=\"28\" fill=\"\(surface)\" stroke=\"\(border)\" stroke-width=\"2\"/><text x=\"112\" y=\"868\" fill=\"\(muted)\" font-family=\"-apple-system,sans-serif\" font-size=\"24\" font-weight=\"600\">\(leadLabel)</text><text x=\"112\" y=\"942\" fill=\"\(fg)\" font-family=\"-apple-system,sans-serif\" font-size=\"52\" font-weight=\"800\">Claude Opus 5.5</text><text x=\"968\" y=\"942\" text-anchor=\"end\" fill=\"\(gold)\" font-family=\"ui-monospace,monospace\" font-size=\"56\" font-weight=\"800\">54%</text><path d=\"M112 988 C260 976, 360 956, 510 968 C670 980, 780 946, 968 954\" fill=\"none\" stroke=\"\(accent)\" stroke-width=\"4\" stroke-linecap=\"round\"/><rect x=\"72\" y=\"1050\" width=\"452\" height=\"240\" rx=\"28\" fill=\"\(surface)\" stroke=\"\(border)\" stroke-width=\"2\"/><text x=\"112\" y=\"1108\" fill=\"\(muted)\" font-family=\"-apple-system,sans-serif\" font-size=\"24\" font-weight=\"600\">\(cacheLabel)</text><text x=\"112\" y=\"1192\" fill=\"\(mint)\" font-family=\"ui-monospace,monospace\" font-size=\"64\" font-weight=\"800\">82.4%</text><text x=\"112\" y=\"1246\" fill=\"\(muted)\" font-family=\"-apple-system,sans-serif\" font-size=\"26\">$410.25 · Saved $184</text><rect x=\"556\" y=\"1050\" width=\"452\" height=\"240\" rx=\"28\" fill=\"\(surface)\" stroke=\"\(border)\" stroke-width=\"2\"/><text x=\"596\" y=\"1108\" fill=\"\(muted)\" font-family=\"-apple-system,sans-serif\" font-size=\"24\" font-weight=\"600\">\(rhythmLabel)</text><text x=\"596\" y=\"1192\" fill=\"\(accent)\" font-family=\"ui-monospace,monospace\" font-size=\"64\" font-weight=\"800\">22:00</text><text x=\"596\" y=\"1246\" fill=\"\(muted)\" font-family=\"-apple-system,sans-serif\" font-size=\"26\">148.6 tok/s · 96 steps</text><text x=\"540\" y=\"\(posterH - 52)\" text-anchor=\"middle\" fill=\"\(muted)\" font-family=\"-apple-system,sans-serif\" font-size=\"22\" font-weight=\"500\">\(footerLabel)</text></svg>"
                if isLongPoster {
                    return ["ok": true, "width": 1080, "height": posterH, "svg": svg]
                }
                let sixPages: [[String: Any]] = (0..<6).map { _ in ["width": 1080, "height": 1440, "svg": svg] }
                return ["ok": true, "width": 1080, "height": 1440, "svg": svg, "pages": sixPages]
            case "maintenance_scan":
                let reqRetention = intVal(payload, "retentionDays", fallback: 7)
                var scanEntries: [[String: Any]] = [
                    ["name": "Cache", "title": "网络与静态资源缓存", "subtitle": "界面静态资源与临时网络响应数据", "icon": "tray.full", "category": "safe", "defaultSelected": true, "bytes": 524_288_000, "fileCount": 1820, "exists": true, "clearable": true],
                    ["name": "AgentBrowserCache", "title": "浏览器沙箱加速缓存", "subtitle": "Browser 沙箱的网页与编译缓存（保留站点登录与 Cookie）", "icon": "globe", "category": "safe", "defaultSelected": true, "bytes": 324_009_984, "fileCount": 1410, "exists": true, "clearable": true],
                    ["name": "PartitionsCache", "title": "内嵌视图子分区缓存", "subtitle": "内嵌浏览器与隔离分区的静态资源及编译缓存", "icon": "square.split.2x2", "category": "safe", "defaultSelected": true, "bytes": 96_468_992, "fileCount": 420, "exists": true, "clearable": true],
                    ["name": "OrphanAgentData", "title": "已删对话残留与临时文件", "subtitle": "含 6 个已删主对话遗留的孤儿记录、崩溃日志与临时媒体", "icon": "trash.slash", "category": "safe", "defaultSelected": true, "bytes": 48_234_496, "fileCount": 192, "exists": true, "clearable": true]
                ]
                let safeSum = 993_001_472
                var statefulSum = 0
                if reqRetention <= 7 {
                    scanEntries.append(contentsOf: [
                        ["name": "AgentSubagentDatabases", "title": "历史子智能体轨迹库", "subtitle": "7 天前共 142 个后台子智能体库（清理前自动归档 Token 账单）", "icon": "arrow.triangle.branch", "category": "stateful", "defaultSelected": false, "bytes": 856_686_592, "fileCount": 142, "exists": true, "clearable": true],
                        ["name": "AgentTaskStepLogs", "title": "历史任务与步骤输出日志", "subtitle": "7 天前对话的后台终端日志、步骤输出与 scratch 草稿", "icon": "terminal", "category": "stateful", "defaultSelected": false, "bytes": 218_103_808, "fileCount": 980, "exists": true, "clearable": true]
                    ])
                    statefulSum = 1_074_790_400
                }
                let latestSnap: [String: Any] = ["id": "GravityBox-缓存-1729900800000", "timestamp": 1729900800, "totalBytes": 312_475_648, "fileCount": 3180, "snapshotPath": "/tmp/gb-snap-latest"]
                return [
                    "ok": true,
                    "token": "fixture-token",
                    "retentionDays": reqRetention,
                    "entries": scanEntries,
                    "buckets": [
                        "runtimeCache": ["id": "runtime_cache", "bytes": safeSum, "clearableBytes": safeSum, "fileCount": 3842, "available": true],
                        "historyLogs": ["id": "history_logs", "bytes": statefulSum, "clearableBytes": statefulSum, "fileCount": statefulSum > 0 ? 1122 : 0, "subagentCount": statefulSum > 0 ? 142 : 0, "retentionDays": reqRetention, "available": statefulSum > 0]
                    ],
                    "safeBytes": safeSum,
                    "statefulBytes": statefulSum,
                    "totalBytes": safeSum + statefulSum,
                    "totalFiles": 4964,
                    "protectedEntries": [
                        ["id": "workspace", "title": "工作区与核心账号凭据", "subtitle": "User/globalStorage（OAuth 令牌库 state.vscdb）、Cookies、Local Storage 与工作区配置", "icon": "folder.badge.gearshape", "bytes": 87_031_808, "fileCount": 324, "exists": true],
                        ["id": "conversations", "title": "Agent 历史对话与上下文库", "subtitle": "受保护的主对话、已归档对话、正式产物与站点会话", "icon": "bubble.left.and.bubble.right", "bytes": 1_841_640_960, "fileCount": 201, "exists": true]
                    ],
                    "protectedBytes": 1_928_672_768,
                    "snapshots": [
                        ["id": "GravityBox-缓存-1729900800000", "timestamp": 1729900800, "totalBytes": 312_475_648, "fileCount": 3180, "items": ["Cache", "AgentBrowserCache", "OrphanAgentData"], "itemTitles": ["网络与静态资源缓存", "浏览器沙箱加速缓存", "已删对话残留与临时文件"], "movedCount": 3, "restorable": true, "interrupted": false],
                        ["id": "GravityBox-缓存-1729814400000", "timestamp": 1729814400, "totalBytes": 642_252_800, "fileCount": 1120, "items": ["AgentSubagentDatabases", "AgentTaskStepLogs"], "itemTitles": ["历史子智能体轨迹库", "历史任务与步骤输出日志"], "movedCount": 2, "restorable": true, "interrupted": false]
                    ],
                    "latestRestorableSnapshot": latestSnap,
                    "running": true,
                    "browserBusy": false,
                    "scannedAt": Int(Date().timeIntervalSince1970)
                ]
            case "account_switch_preflight":
                if self.preflightState == "detached_daemon" {
                    return [
                        "ok": true,
                        "safe": true,
                        "appRunning": false,
                        "stableRunning": false,
                        "uiRunning": false,
                        "insidersRunning": false,
                        "detachedDaemonCount": 1,
                        "detachedDaemonKinds": ["sidecar"],
                        "detachedDaemonPids": [84608],
                        "hasRunningTask": false
                    ]
                }
                return [
                    "ok": self.preflightState != "error",
                    "safe": self.preflightState == "safe" || self.preflightState == "running_idle",
                    "appRunning": self.preflightState == "busy" || self.preflightState == "running_idle",
                    "stableRunning": self.preflightState == "running_idle",
                    "hasRunningTask": self.preflightState == "busy",
                    "error": "隔离预检失败"
                ]
            case "account_switch": self.switches += 1; self.activeId = payload["id"] as? String ?? self.activeId; return ["ok":true,"message":"隔离事务完成"]
            case "account_recovery_info": return ["ok":true,"available":false]
            case "language_set":
                let lang = payload["language"] as? String ?? "system"
                self.lastLanguageCommand = lang
                let resolved = lang == "en" ? "en" : "zh-Hans"
                self.fixtureStatus["configuredLanguage"] = lang
                self.fixtureStatus["locale"] = resolved
                self.fixtureStatus["mode"] = "connected"
                return ["ok":true,"status":self.fixtureStatus]
            case "hud_set":
                let enabled = payload["enabled"] as? Bool ?? true
                self.lastHudCommandEnabled = enabled
                self.fixtureStatus["hudEnabled"] = enabled
                return ["ok":true,"status":self.fixtureStatus]
            default: return ["ok":true]
            }
        }

        assistant.installApplicationMenu()
        _ = assistant.baseMenuConnectedIcon()
        assistant.showPanel()
        NativeUIFixture.pump()
        guard let win = assistant.window else { fatalError("Missing window") }
        self.window = win

        win.setFrameOrigin(NSPoint(x: -24000, y: -24000))
        win.appearance = NSAppearance(named: .aqua)
        win.setFrame(NSRect(origin: win.frame.origin, size: NSSize(width: 1100, height: 760)), display: true)
        NativeUIFixture.pump()
    }
}
