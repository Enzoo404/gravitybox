import Cocoa
#if canImport(GravityBoxCore)
@testable import GravityBoxCore
#endif

private final class InMemoryProxyCredentialStore: ProxyCredentialStoring {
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

extension FixtureContext {
    func runSshAndUsageSuite() throws {
        // Standby cooling UX: auto-refresh eligibility, plain-language reset labels, and deferred single-account notices
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let standbyHost = Assistant(state: state.appendingPathComponent("standby-cooling-ux"))
            standbyHost.configuration = try ConfigurationStore(state: standbyHost.state)
            standbyHost.bridge = BackendBridge(resources: state, state: standbyHost.state)
            standbyHost.reachable = true
            standbyHost.menuTracking = true

            check(!standbyHost.isEligibleForAutoQuotaRefresh(["id": "a", "standbyRefreshStatus": ["mode": "snapshot_cooling"]]), "isEligibleForAutoQuotaRefresh must return false for snapshot_cooling")
            check(!standbyHost.isEligibleForAutoQuotaRefresh(["id": "b", "standbyRefreshStatus": ["mode": "snapshot_cooldown_elapsed"]]), "isEligibleForAutoQuotaRefresh must return false for snapshot_cooldown_elapsed")
            check(standbyHost.isEligibleForAutoQuotaRefresh(["id": "c", "standbyRefreshStatus": ["mode": "live_active"]]), "isEligibleForAutoQuotaRefresh must return true for live_active")
            check(standbyHost.isEligibleForAutoQuotaRefresh(["id": "d", "standbyRefreshStatus": ["mode": "cloud_auto"]]), "isEligibleForAutoQuotaRefresh must return true for cloud_auto")

            let overdueIso = ISO8601DateFormatter().string(from: Date(timeIntervalSinceNow: -3600))
            let futureIso = ISO8601DateFormatter().string(from: Date(timeIntervalSinceNow: 4 * 3600))
            let sampleTs = Date().timeIntervalSince1970 - 1800
            let standbyAccountsList: [[String: Any]] = [
                [
                    "id": "sb-active", "email": "active@example.invalid", "subscription_tier": "PRO",
                    "standbyRefreshStatus": ["mode": "live_active", "hasLocalOAuthClient": false, "canBackgroundRefresh": true],
                    "quota": ["last_updated": Date().timeIntervalSince1970],
                    "quotaGroups": [[
                        "key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                        "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.85, "stale": false, "resetTime": futureIso]]
                    ]]
                ],
                [
                    "id": "sb-cooling", "email": "cooling@example.invalid", "subscription_tier": "PRO",
                    "standbyRefreshStatus": ["mode": "snapshot_cooling", "hasLocalOAuthClient": false, "canBackgroundRefresh": false],
                    "quota": ["last_updated": sampleTs],
                    "quotaGroups": [[
                        "key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                        "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.72, "stale": true, "resetTime": futureIso]]
                    ]]
                ],
                [
                    "id": "sb-elapsed", "email": "elapsed@example.invalid", "subscription_tier": "PRO",
                    "standbyRefreshStatus": ["mode": "snapshot_cooldown_elapsed", "hasLocalOAuthClient": false, "canBackgroundRefresh": false, "cooldownElapsedFamilies": ["gemini"]],
                    "quota": ["last_updated": sampleTs],
                    "quotaGroups": [[
                        "key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                        "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.20, "stale": true, "resetTime": overdueIso]]
                    ]]
                ]
            ]
            let deferredNotice = L10n.t("account_cloud.err.missing_oauth_client")
            standbyHost.bridge.fixtureReply = { req in
                let cmd = req["command"] as? String ?? ""
                if cmd == "account_list" {
                    return ["ok": true, "accounts": standbyAccountsList, "activeId": "sb-active", "currentAccountId": "sb-active"]
                }
                if cmd == "quota_refresh" {
                    return ["ok": true, "standbyDeferred": true, "notice": deferredNotice]
                }
                if cmd == "auto_switch_best" {
                    return ["ok": true, "shouldSwitch": false]
                }
                return ["ok": true]
            }
            standbyHost.cachedAccounts = standbyAccountsList
            standbyHost.activeAccountId = "sb-active"
            let standbyMenu = standbyHost.ensureMenuPanelController()
            standbyMenu.selectTab(2, persist: false); pump()
            standbyHost.refreshSingleAccountQuota(id: "sb-elapsed")
            waitUntil(step: 0.01, description: "standby deferred single-account refresh notice") {
                !standbyHost.refreshingAccountIds.contains("sb-elapsed")
                    && !standbyHost.accountListInFlight
            }
            pump()
            check(standbyHost.singleAccountRefreshErrors["sb-elapsed"] == nil, "standbyDeferred must not populate singleAccountRefreshErrors")
            check(standbyHost.singleAccountRefreshNotices["sb-elapsed"] == deferredNotice, "standbyDeferred must store notice in singleAccountRefreshNotices")
            let coolingMenuCard = standbyMenu.accountsCardsStack.arrangedSubviews.compactMap { $0 as? MenuExpandableAccountCardView }.first { $0.accountId == "sb-cooling" }
            let elapsedMenuCard = standbyMenu.accountsCardsStack.arrangedSubviews.compactMap { $0 as? MenuExpandableAccountCardView }.first { $0.accountId == "sb-elapsed" }
            check(coolingMenuCard?.timestampLabel.stringValue.contains("切换后更新") == true && coolingMenuCard?.timestampLabel.textColor == .secondaryLabelColor, "Menu cooling card footer shows plain recorded timestamp in secondaryLabelColor")
            check(elapsedMenuCard?.timestampLabel.stringValue == L10n.t("accounts.standby.reset_passed") && elapsedMenuCard?.timestampLabel.textColor == Design.blue, "Menu elapsed card footer shows reset_passed in Design.blue")
            check(elapsedMenuCard?.quotaRowViews.first?.resetLabel.stringValue == L10n.t("accounts.standby.likely_reset"), "Menu elapsed card window shows compact 预计已重置 instead of 已过期")
            check(elapsedMenuCard?.warningLabel.isHidden == false && elapsedMenuCard?.warningLabel.stringValue == deferredNotice && elapsedMenuCard?.warningLabel.textColor == .secondaryLabelColor, "Menu elapsed card displays deferred notice in neutral secondaryLabelColor")

            let standbyAccountsPage = AccountsPage(app: standbyHost)
            standbyAccountsPage.fetch(["accounts": standbyAccountsList, "activeId": "sb-active", "pendingSwitch": false]); pump()
            let standbyPageTexts = allTextValues(standbyAccountsPage.cardsStack)
            check(standbyPageTexts.contains { $0.contains(L10n.t("accounts.standby.likely_reset_sync")) }, "AccountsPage wide card shows 预计已重置 · 切换后更新 for overdue standby window: \(standbyPageTexts)")
            check(standbyPageTexts.contains { $0 == L10n.t("accounts.standby.reset_passed") }, "AccountsPage wide card shows reset_passed footer")
            check(standbyPageTexts.contains { $0 == deferredNotice }, "AccountsPage wide card displays deferred notice")

            standbyHost.confirmSwitchForTesting = { _, cb in cb(true) }
            standbyHost.requestInteractiveAccountSwitch(id: "sb-elapsed", email: "elapsed@example.invalid", name: "")
            waitUntil(step: 0.01, description: "standby switch clears singleAccountRefreshNotices") {
                !standbyHost.accountSwitchInFlight && standbyHost.singleAccountRefreshNotices["sb-elapsed"] == nil
            }
            check(standbyHost.singleAccountRefreshNotices["sb-elapsed"] == nil, "Successful switch must clear singleAccountRefreshNotices for target account")

            // Manual-Only guard: quotaRefreshMinutes == 0 blocks triggerResetOverdueRefreshIfNeeded and checkAndTriggerOverdueQuotaRefreshIfNeeded even when menu/window is visible
            var autoOverdueRefreshCalls = 0
            let savedStandbyReply = standbyHost.bridge.fixtureReply
            standbyHost.bridge.fixtureReply = { req in
                let cmd = req["command"] as? String ?? ""
                if cmd == "quota_refresh" || cmd == "quota_refresh_start" {
                    autoOverdueRefreshCalls += 1
                }
                return savedStandbyReply?(req) ?? ["ok": true]
            }
            let overdueActiveAcc: [String: Any] = [
                "id": "sb-active-overdue", "email": "active-overdue@example.invalid", "subscription_tier": "PRO",
                "standbyRefreshStatus": ["mode": "live_active", "hasLocalOAuthClient": false, "canBackgroundRefresh": true],
                "quota": ["last_updated": Date().timeIntervalSince1970],
                "quotaGroups": [[
                    "key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                    "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.40, "stale": false, "resetTime": overdueIso]]
                ]]
            ]
            standbyHost.configuration?.value.quotaRefreshMinutes = 0
            standbyHost.cachedAccounts = [overdueActiveAcc]
            standbyHost.activeAccountId = "sb-active-overdue"
            standbyHost.currentPage = 0
            standbyHost.menuTracking = true
            check(standbyHost.triggerResetOverdueRefreshIfNeeded(for: overdueActiveAcc) == false, "Manual-Only mode (quotaRefreshMinutes == 0) must return false from triggerResetOverdueRefreshIfNeeded")
            standbyHost.checkAndTriggerOverdueQuotaRefreshIfNeeded()
            standbyMenu.selectTab(1, persist: false)
            pump()
            check(autoOverdueRefreshCalls == 0, "Manual-Only mode must not auto-trigger overdue quota refresh even when UI is active")

            standbyHost.configuration?.value.quotaRefreshMinutes = 30
            check(standbyHost.triggerResetOverdueRefreshIfNeeded(for: overdueActiveAcc) == true, "Scheduled auto-refresh mode (quotaRefreshMinutes == 30) must allow overdue correction for live_active account")
            waitUntil(step: 0.01, description: "scheduled overdue correction finishes") {
                !standbyHost.refreshingAccountIds.contains("sb-active-overdue")
            }
            check(autoOverdueRefreshCalls == 1, "Scheduled auto-refresh mode must issue overdue quota_refresh once")
        }

        // Milestone 1 SSH: 隔离验证 Overview / MenuPanel 远程只读上下文切换、降级态与清空自动回退
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let sshHost = Assistant(state: state.appendingPathComponent("ssh-context-ui"))
            sshHost.configuration = try ConfigurationStore(state: sshHost.state)
            sshHost.bridge = BackendBridge(resources: state, state: sshHost.state)
            sshHost.reachable = true
            let nowTs = Date().timeIntervalSince1970
            let localAccount: [String: Any] = [
                "id": "acc-local",
                "name": "LocalUser",
                "email": "local@example.invalid",
                "subscription_tier": "PRO",
                "revision": "rev-local-ssh",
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
                            ["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.84, "stale": false, "resetCountdown": "4 小时 15 分后重置"],
                            ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.90, "stale": false, "resetCountdown": "6 天 2 小时后重置"]
                        ]
                    ]
                ]
            ]
            sshHost.cachedAccounts = [localAccount]
            sshHost.activeAccountId = "acc-local"
            sshHost.statusValue = LiveStatus([
                "mode": "connected",
                "running": true,
                "runningChannel": "stable",
                "liveAccountEmail": "local@example.invalid",
                "accountsRevision": "rev-local-ssh"
            ])
            var requestedDashboardEnvs: [String] = []
            let allUsage: [String: Any] = [
                "selectedEnvironmentId": "all",
                "todayTokens": 18000,
                "totalTokens": 300000,
                "estimatedUsd": 0.20,
                "allTimeEstimatedUsd": 3.00,
                "requestCount": 7,
                "totalRequestCount": 60,
                "todayPricedModels": 1,
                "todayUnpricedModels": 0,
                "pricedModels": 1,
                "unpricedModels": 0,
                "databasesScanned": 10,
                "databasesDiscovered": 10,
                "availability": "complete",
                "environmentBreakdown": [
                    "local_tokens": 12000, "ssh_tokens": 6000,
                    "local_share_pct": 67, "ssh_share_pct": 33,
                    "has_ssh_data": true
                ],
                "todayByModel": [
                    ["model": "gemini-3.8-flash-n", "totalTokens": 18000, "requestCount": 7, "estimatedUsd": 0.20, "priced": true]
                ]
            ]
            let localOnlyUsage: [String: Any] = [
                "selectedEnvironmentId": "local",
                "todayTokens": 12000,
                "totalTokens": 240000,
                "estimatedUsd": 0.12,
                "allTimeEstimatedUsd": 2.40,
                "requestCount": 4,
                "totalRequestCount": 48,
                "todayPricedModels": 1,
                "todayUnpricedModels": 0,
                "pricedModels": 1,
                "unpricedModels": 0,
                "databasesScanned": 10,
                "databasesDiscovered": 10,
                "availability": "complete",
                "todayByModel": [
                    ["model": "gemini-3.8-flash-n", "totalTokens": 12000, "requestCount": 4, "estimatedUsd": 0.12, "priced": true]
                ]
            ]
            let sshOnlyUsage: [String: Any] = [
                "selectedEnvironmentId": "ssh:demo-env-1",
                "todayTokens": 6000,
                "totalTokens": 60000,
                "estimatedUsd": 0.08,
                "allTimeEstimatedUsd": 0.60,
                "requestCount": 3,
                "totalRequestCount": 12,
                "todayPricedModels": 1,
                "todayUnpricedModels": 0,
                "pricedModels": 1,
                "unpricedModels": 0,
                "databasesScanned": 10,
                "databasesDiscovered": 10,
                "availability": "complete",
                "todayByModel": [
                    ["model": "gemini-3.8-flash-n", "totalTokens": 6000, "requestCount": 3, "estimatedUsd": 0.08, "priced": true]
                ]
            ]
            let baseAccountsPayload = localAccount.merging([
                "activeName": "LocalUser",
                "activeEmail": "local@example.invalid",
                "activeTier": "PRO",
                "liveAccountEmail": "local@example.invalid",
                "isLiveVerified": true
            ]) { _, new in new }
            let localSummary: [String: Any] = [
                "ok": true,
                "accounts": baseAccountsPayload,
                "usage": allUsage,
                "remoteSessions": [],
                "focusedContextKey": "local"
            ]
            sshHost.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "account_list" {
                    return ["ok": true, "activeId": "acc-local", "currentAccountId": "acc-local", "accounts": [localAccount], "pendingSwitch": false]
                }
                if cmd == "dashboard_summary" {
                    let reqEnv = (payload["environmentId"] as? String) ?? "all"
                    requestedDashboardEnvs.append(reqEnv)
                    let selectedUsage: [String: Any] = reqEnv == "local" ? localOnlyUsage : (reqEnv == "ssh:demo-env-1" ? sshOnlyUsage : allUsage)
                    return [
                        "ok": true,
                        "accounts": baseAccountsPayload,
                        "usage": selectedUsage,
                        "remoteSessions": sshHost.remoteSessions,
                        "focusedContextKey": "local"
                    ]
                }
                return ["ok": true]
            }

            let sshOverview = DashboardPage(app: sshHost)
            sshHost.overview = sshOverview
            sshOverview.view.frame = NSRect(x: 0, y: 0, width: 960, height: 680)
            let sshOverviewWin = makeHeadlessHostWindow(width: 960, height: 680)
            sshOverviewWin.contentView = sshOverview.view
            sshOverview.renderSummary(localSummary, isStaleFallback: false)

            let sshMenu = sshHost.ensureMenuPanelController()
            let sshMenuWin = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            sshMenuWin.contentViewController = sshMenu
            sshMenu.panelWillOpen()
            sshMenu.selectTab(1, persist: false)
            waitUntil(step: 0.01, description: "SSH overview initial fetch settle") {
                !sshOverview.metricsLoading && !sshHost.accountListInFlight
            }
            pump()

            check(sshOverview.contextPill.isHidden && sshOverview.contextMetaLabel.isHidden && sshOverview.heroRemoteHostBadge.isHidden && sshOverview.companionMoreButton.isHidden, "SSH: Overview must hide contextPill, contextMetaLabel, heroRemoteHostBadge, and companionMoreButton when remoteSessions is empty")
            check(sshMenu.contextPill.isHidden && sshMenu.headerContextDivider.isHidden, "SSH: Menu contextPill and headerContextDivider must remain hidden when remoteSessions is empty")
            check(sshMenu.accountsLocalOnlyNoteLabel.isHidden, "SSH: Menu accountsLocalOnlyNoteLabel must remain hidden when remoteSessions is empty")

            func makeRemoteSession(
                remoteKey: String = "rk-test",
                environmentId: String = "ssh:demo-env-1",
                hostLabel: String = "demo-ssh-host",
                state: String,
                includeQuota: Bool,
                includeStandalone: Bool = false
            ) -> [String: Any] {
                var row: [String: Any] = [
                    "remoteKey": remoteKey,
                    "environmentId": environmentId,
                    "hostLabel": hostLabel,
                    "state": state,
                    "email": "remote-only@example.invalid",
                    "name": "Remote User",
                    "subscription_tier": "ULTRA",
                    "matchedLocalAccountId": NSNull(),
                    "observedAt": nowTs * 1000.0,
                    "quotaLastUpdated": nowTs,
                    "availability": includeQuota ? "available" : "unavailable"
                ]
                var groups: [[String: Any]] = includeQuota ? [
                    [
                        "key": "gemini",
                        "displayName": "Gemini",
                        "summaryLabel": "Gemini",
                        "brands": ["gemini"],
                        "isStandalone": false,
                        "availability": "available",
                        "quotaState": "known",
                        "windows": [
                            ["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.91, "stale": false, "resetCountdown": "4 小时 40 分后重置"],
                            ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.77, "stale": false, "resetCountdown": "5 天 20 小时后重置"]
                        ]
                    ]
                ] : []
                if includeStandalone {
                    groups.append([
                        "key": "standalone-argon",
                        "displayName": "Argon",
                        "summaryLabel": "Argon",
                        "brands": ["argon"],
                        "isStandalone": true,
                        "availability": "available",
                        "quotaState": "known",
                        "windows": [
                            ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.85, "stale": false, "resetCountdown": "6 天后重置"]
                        ]
                    ])
                }
                row["quotaGroups"] = groups
                return row
            }

            func findButtons(in root: NSView) -> [NSButton] {
                var out: [NSButton] = []
                if let btn = root as? NSButton { out.append(btn) }
                for sub in root.subviews { out.append(contentsOf: findButtons(in: sub)) }
                return out
            }

            // 1. 注入 1 个不同账号远端会话：总览顶栏启用 EnvironmentContextPill、Hero 显示本机微标与伴生区「查看」；菜单栏顶栏启用 EnvironmentContextPill（Tab 1 无「全部」）且固定 [刷新]/[···]
            sshHost.syncRemoteSessionsFromPayload([makeRemoteSession(state: "connected", includeQuota: true, includeStandalone: true)], focusedKey: "local")
            pump()
            sshOverviewWin.contentView?.layoutSubtreeIfNeeded()
            sshMenuWin.contentView?.layoutSubtreeIfNeeded()
            check(!sshOverview.contextPill.isHidden && sshOverview.contextPill.selectedScope == .all && !sshOverview.contextPill.isActive, "SSH: Overview default state must show unscoped EnvironmentContextPill")
            check(sshOverview.heroRemoteHostBadge.isHidden, "SSH: Overview default state must keep heroRemoteHostBadge hidden")
            check(sshHost.overviewEnvironmentKey == "all", "SSH: Overview must default to 'all' (总计) when SSH connects")
            if let heroBox = findEnclosingBox(sshOverview.refreshQuotaButton) {
                let heroTexts = allTextValues(heroBox)
                check(heroTexts.contains("demo-ssh-host"), "SSH: Overview default state must show clean hostname demo-ssh-host in companion section (got \(heroTexts))")
                check(!heroTexts.contains(where: { $0.hasPrefix("SSH:") || $0.hasPrefix("SSH ·") }), "SSH: Overview companion section must not contain SSH: or SSH · prefix (got \(heroTexts))")
                check(findButtons(in: heroBox).contains { $0.title == "查看" && $0.image != nil }, "SSH: Overview companion section must show 查看 button with chevron icon")
            } else {
                check(false, "SSH: Overview must locate Hero box")
            }
            check(!sshMenu.contextPill.isHidden && !sshMenu.headerContextDivider.isHidden, "SSH: Menu contextPill and headerContextDivider must be visible for 1 SSH host")
            check(sshMenu.contextPill.frame.width <= 154.5, "SSH: Menu contextPill width must stay <= 154pt (got \(sshMenu.contextPill.frame.width))")
            check(!sshMenu.headerRefreshButton.isHidden && sshMenu.headerRefreshButton.alphaValue == 1.0 && sshMenu.headerRefreshButton.frame.width == 78, "SSH: Menu headerRefreshButton must remain 78pt and opaque")
            check(!sshMenu.moreButton.isHidden && sshMenu.moreButton.alphaValue == 1.0 && sshMenu.moreButton.isEnabled && sshMenu.moreButton.frame.width == 28, "SSH: Menu moreButton must remain 28pt, enabled, and opaque")
            let tab1MenuTitles = sshMenu.contextPill.buildMenu().items.map { $0.attributedTitle?.string ?? $0.title }
            check(!tab1MenuTitles.contains(L10n.t("ssh.scope.all", fallback: "全部")), "SSH: Menu Tab 1 contextPill must omit 全部 item (got \(tab1MenuTitles))")
            check(tab1MenuTitles.contains { $0.contains("demo-ssh-host") } && tab1MenuTitles.allSatisfy { !$0.contains("SSH:") && !$0.contains("SSH ·") }, "SSH: Menu contextPill items must show clean hostname without SSH prefix: \(tab1MenuTitles)")
            check(sshOverview.todayTokensMetric.stringValue == "18K" && sshOverview.todayRequestsMetric.stringValue == "7", "SSH: Overview 'all' must show combined usage (18K / 7)")

            let baselineHeaderPillY = sshOverview.contextPill.frame.minY
            let baselineMetricsY = sshOverview.metricsContainer?.frame.minY ?? -1
            let baselineBentoY = sshOverview.bentoRow.frame.minY

            sshMenu.selectTab(2, persist: false); pump()
            check(!sshMenu.accountsLocalOnlyNoteLabel.isHidden, "SSH: Menu accountsLocalOnlyNoteLabel must disclose local-only scope when remoteSessions is non-empty")
            check(sshMenu.contextPill.isHidden && sshMenu.headerContextDivider.isHidden, "SSH: Menu Tab 2 must hide top bar contextPill and headerContextDivider")
            sshMenu.selectTab(1, persist: false); pump()

            // 菜单栏切换不影响总览当前视角；总览点击伴生区「查看」进入远端视角并通过顶栏 Pill 切回「全部」
            sshHost.selectQuotaContext("remote:rk-test", userInitiated: true)
            pump()
            check(sshHost.selectedContextKey == "remote:rk-test" && sshHost.activeNodeScope == .remote(environmentId: "ssh:demo-env-1"), "SSH: selectQuotaContext must activate remote:rk-test in MenuPanel")
            check(sshHost.overviewEnvironmentKey == "all", "SSH: Menu context switch must not override Overview environment selection")
            check(sshMenu.quotaEmailLabel.stringValue == "remote-only@example.invalid", "SSH: Menu quota tab must display remote email")
            check(sshMenu.quotaStatusBadge.isHidden, "SSH: Menu quotaStatusBadge must remain hidden when top EnvironmentContextPill indicates remote host")
            check(!sshMenu.quotaGroupsContainer.isHidden, "SSH: Menu quotaGroupsContainer must remain visible with remote quota groups")
            check(sshMenu.quotaFooterLabel.stringValue.contains("与本机不同账号"), "SSH: Menu footer must disclose different account from local (got \(sshMenu.quotaFooterLabel.stringValue))")

            let settleOverviewEnv: (String, String, () -> Void) -> Void = { expectedEnv, expectedTokens, trigger in
                let prevCount = requestedDashboardEnvs.count
                trigger()
                waitUntil(step: 0.01, description: "SSH Overview settle \(expectedEnv)") {
                    requestedDashboardEnvs.count > prevCount
                        && requestedDashboardEnvs.last == expectedEnv
                        && sshOverview.todayTokensMetric.stringValue == expectedTokens
                }
                pump()
                sshOverviewWin.contentView?.layoutSubtreeIfNeeded()
            }

            settleOverviewEnv("local", "12K") {
                sshHost.selectOverviewEnvironment("local")
            }
            check(requestedDashboardEnvs.contains("local"), "SSH: Switching Overview to local must query dashboard_summary with environmentId=local")
            check(sshOverview.todayTokensMetric.stringValue == "12K" && sshOverview.todayRequestsMetric.stringValue == "4", "SSH: Overview local view must isolate local usage (12K / 4), got \(sshOverview.todayTokensMetric.stringValue)/\(sshOverview.todayRequestsMetric.stringValue)")
            check(abs(sshOverview.contextPill.frame.minY - baselineHeaderPillY) < 0.5, "SSH: Overview header contextPill must not shift vertically when switching to local")
            check((sshOverview.metricsContainer?.frame.height ?? 0) > 60 && sshOverview.bentoRow.frame.height > 80, "SSH: Overview metricsContainer and bentoRow must maintain valid geometry in local view")

            settleOverviewEnv("all", "18K") {
                sshHost.selectOverviewEnvironment("all")
            }
            check(abs((sshOverview.metricsContainer?.frame.minY ?? -99) - baselineMetricsY) < 0.5 && abs(sshOverview.bentoRow.frame.minY - baselineBentoY) < 0.5, "SSH: Overview returning from local to all must restore baseline metricsContainer and bentoRow vertical alignment")
            settleOverviewEnv("ssh:demo-env-1", "6K") {
                if let heroBox = findEnclosingBox(sshOverview.refreshQuotaButton),
                   let viewBtn = findButtons(in: heroBox).first(where: { $0.title == "查看" }) {
                    viewBtn.performClick(nil)
                } else {
                    sshHost.selectOverviewEnvironment("env:ssh:demo-env-1")
                }
            }
            check(sshHost.overviewEnvironmentKey == "env:ssh:demo-env-1", "SSH: Clicking companion 查看 must enter drilldown for env:ssh:demo-env-1 (got \(sshHost.overviewEnvironmentKey))")
            check(requestedDashboardEnvs.contains("ssh:demo-env-1"), "SSH: Switching Overview to SSH must query dashboard_summary with environmentId=ssh:demo-env-1")
            check(sshOverview.todayTokensMetric.stringValue == "6K" && sshOverview.todayRequestsMetric.stringValue == "3", "SSH: Overview SSH view must isolate SSH usage (6K / 3), got \(sshOverview.todayTokensMetric.stringValue)/\(sshOverview.todayRequestsMetric.stringValue)")
            check(sshOverview.activeEmailLabel.stringValue == "remote-only@example.invalid", "SSH: Overview must display remote email in read-only hero (got \(sshOverview.activeEmailLabel.stringValue))")
            check(!sshOverview.heroRemoteHostBadge.isHidden && sshOverview.heroRemoteHostBadge.label.stringValue == "demo-ssh-host", "SSH: Overview remote focus must show heroRemoteHostBadge demo-ssh-host (got \(sshOverview.heroRemoteHostBadge.label.stringValue))")
            check(!sshOverview.contextMetaLabel.isHidden && sshOverview.contextMetaLabel.stringValue.contains(L10n.t("overview.ssh.remote_pill_meta", fallback: "远程只读")), "SSH: Overview remote focus must show 远程只读 in contextMetaLabel (got \(sshOverview.contextMetaLabel.stringValue))")
            check(sshOverview.contextPill.selectedScope == .remote(environmentId: "ssh:demo-env-1") && sshOverview.contextPill.isActive && sshOverview.contextPill.style == .headerPill && sshOverview.contextPill.pillHeight == 26 && sshOverview.contextPill.displayTitle == "demo-ssh-host" && !sshOverview.contextPill.displayTitle.contains("●") && sshOverview.contextPill.triggerButton.itemKind == .ssh, "SSH: Overview remote focus must sync contextPill selection, .headerPill 26pt style, clean host title, and active state")
            if let heroBox = findEnclosingBox(sshOverview.refreshQuotaButton) {
                check(!findButtons(in: heroBox).contains { $0.title == "查看" }, "SSH: Overview remote focus must hide companion 查看 rows")
            }
            check(abs(sshOverview.contextPill.frame.minY - baselineHeaderPillY) < 0.5, "SSH: Overview header contextPill must not shift vertically when switching to SSH")
            check((sshOverview.metricsContainer?.frame.height ?? 0) > 60 && sshOverview.bentoRow.frame.height > 80, "SSH: Overview metricsContainer and bentoRow must maintain valid geometry in SSH view")
            check(sshHost.cachedAccounts.count == 1 && sshHost.activeAccountId == "acc-local", "SSH: Remote session inspection must never mutate local cachedAccounts or activeAccountId")

            settleOverviewEnv("all", "18K") {
                if let allItem = sshOverview.contextPill.buildMenu().items.first(where: { ($0.representedObject as? String) == "all" }),
                   let action = allItem.action {
                    NSApp.sendAction(action, to: allItem.target, from: allItem)
                } else {
                    check(false, "SSH: Overview contextPill menu must include all item")
                    sshHost.selectOverviewEnvironment("all")
                }
            }
            check(sshHost.overviewEnvironmentKey == "all" && sshOverview.heroRemoteHostBadge.isHidden, "SSH: Selecting 全部 in Overview contextPill must restore Overview to 'all'")
            check(abs((sshOverview.metricsContainer?.frame.minY ?? -99) - baselineMetricsY) < 0.5 && abs(sshOverview.bentoRow.frame.minY - baselineBentoY) < 0.5, "SSH: Overview returning from SSH to all must restore baseline metricsContainer and bentoRow vertical alignment")
            check(sshOverview.todayTokensMetric.stringValue == "18K" && sshOverview.todayRequestsMetric.stringValue == "7", "SSH: Returning to Overview 'all' must restore combined usage (18K / 7)")

            // 1.5 多 SSH 主机 + 同主机多窗口去重：2 个不同主机 + 1 个同主机额外窗口 -> 顶栏 EnvironmentContextPill 分组菜单去重展示窗口数
            sshHost.syncRemoteSessionsFromPayload([
                makeRemoteSession(remoteKey: "rk-test", environmentId: "ssh:demo-env-1", hostLabel: "demo-ssh-host", state: "connected", includeQuota: true, includeStandalone: true),
                makeRemoteSession(remoteKey: "rk-test-1b", environmentId: "ssh:demo-env-1", hostLabel: "demo-ssh-host", state: "connected", includeQuota: true, includeStandalone: true),
                makeRemoteSession(remoteKey: "rk-test-2", environmentId: "ssh:demo-env-2", hostLabel: "gpu-ssh-host", state: "connected", includeQuota: true)
            ], focusedKey: "local")
            pump()
            check(!sshOverview.contextPill.isHidden, "SSH: Overview contextPill must remain visible with >=2 SSH hosts")
            check(!sshMenu.contextPill.isHidden && sshMenu.contextPill.frame.width <= 154.5, "SSH: Menu contextPill must remain visible and <= 154pt for >=2 distinct SSH hosts")
            let overflowTitles = sshMenu.contextPill.buildMenu().items.map { $0.attributedTitle?.string ?? $0.title }
            check(overflowTitles.contains(L10n.t("ssh.picker.group.online", fallback: "在线 SSH")), "SSH: Menu contextPill grouped menu must include online section header: \(overflowTitles)")
            check(overflowTitles.contains { $0.contains("demo-ssh-host") && $0.contains("2 个窗口") } && overflowTitles.contains { $0.contains("gpu-ssh-host") }, "SSH: Menu contextPill menu must deduplicate same-host windows and omit SSH prefix: \(overflowTitles)")
            check(overflowTitles.allSatisfy { !$0.contains("SSH:") && !$0.contains("SSH ·") }, "SSH: Menu contextPill menu must not contain SSH: prefix: \(overflowTitles)")

            // 2. disconnected 与 auth_expired 态：伴生区与钻取态展示专属提示，绝不回退为“尚未保存账号”，且卡片不位移
            sshHost.syncRemoteSessionsFromPayload([makeRemoteSession(state: "disconnected", includeQuota: true)], focusedKey: nil)
            pump()
            sshOverviewWin.contentView?.layoutSubtreeIfNeeded()
            if let heroBox = findEnclosingBox(sshOverview.refreshQuotaButton) {
                check(allTextValues(heroBox).contains { $0.contains("已断开") }, "SSH: Disconnected remote must show 已断开 in Overview companion row (got \(allTextValues(heroBox)))")
            }
            settleOverviewEnv("ssh:demo-env-1", "6K") {
                sshHost.selectOverviewEnvironment("env:ssh:demo-env-1")
            }
            check(sshOverview.accountStatusLabel.stringValue.contains("SSH 连接已断开"), "SSH: Disconnected remote must show SSH 连接已断开 in Overview drilldown (got \(sshOverview.accountStatusLabel.stringValue))")
            check(!sshMenu.quotaWarningLabel.isHidden && sshMenu.quotaWarningLabel.stringValue.contains("SSH 连接已断开"), "SSH: Disconnected remote must show SSH 连接已断开 in Menu (got \(sshMenu.quotaWarningLabel.stringValue))")
            check(sshMenu.quotaEmptyButton.isHidden, "SSH: Disconnected remote must not fall back to saved-account empty CTA")

            sshHost.syncRemoteSessionsFromPayload([makeRemoteSession(state: "auth_expired", includeQuota: false)], focusedKey: nil)
            settleOverviewEnv("all", "18K") {
                sshHost.selectOverviewEnvironment("all")
            }
            if let heroBox = findEnclosingBox(sshOverview.refreshQuotaButton) {
                check(allTextValues(heroBox).contains { $0.contains("登录已过期") }, "SSH: auth_expired remote must show 登录已过期 in Overview companion row (got \(allTextValues(heroBox)))")
            }
            settleOverviewEnv("ssh:demo-env-1", "6K") {
                sshHost.selectOverviewEnvironment("env:ssh:demo-env-1")
            }
            check(sshOverview.accountStatusLabel.stringValue.contains("远端登录态已过期"), "SSH: auth_expired remote must show 远端登录态已过期 in Overview drilldown (got \(sshOverview.accountStatusLabel.stringValue))")
            check(!sshMenu.quotaWarningLabel.isHidden && sshMenu.quotaWarningLabel.stringValue.contains("远端登录态已过期"), "SSH: auth_expired remote must show 远端登录态已过期 in Menu (got \(sshMenu.quotaWarningLabel.stringValue))")
            check(sshMenu.quotaEmptyButton.isHidden, "SSH: auth_expired remote must not fall back to 尚未保存账号 empty CTA")
            check(sshMenu.quotaAccountNameLabel.stringValue != L10n.t("menu_panel.quota.no_saved", fallback: "尚未保存账号"), "SSH: auth_expired remote must keep remote identity title")

            // 2b. 在线但尚未拉取配额（如默认「仅手动」模式首探只拿到邮箱）：总览与菜单栏必须显式提示「暂未获取到远端配额」
            sshHost.syncRemoteSessionsFromPayload([makeRemoteSession(state: "connected", includeQuota: false)], focusedKey: nil)
            pump()
            check(!sshOverview.accountStatusLabel.isHidden && sshOverview.accountStatusLabel.stringValue.contains("暂未获取到远端配额"), "SSH: Online remote without quota must show 暂未获取到远端配额 in Overview drilldown (got \(sshOverview.accountStatusLabel.stringValue))")
            check(!sshMenu.quotaWarningLabel.isHidden && sshMenu.quotaWarningLabel.stringValue.contains("暂未获取到远端配额"), "SSH: Online remote without quota must show 暂未获取到远端配额 in Menu (got \(sshMenu.quotaWarningLabel.stringValue))")
            check(sshMenu.quotaGroupsContainer.isHidden, "SSH: Online remote without quota must hide placeholder quotaGroupsContainer in Menu")

            // 3. 清空 remoteSessions：自动回退至 all / local 并隐藏切换器与提示
            sshHost.syncRemoteSessionsFromPayload([], focusedKey: "local")
            pump()
            check(sshHost.selectedContextKey == "local", "SSH: Clearing remoteSessions must fall back selectedContextKey to local")
            check(sshHost.overviewEnvironmentKey == "all", "SSH: Clearing remoteSessions must fall back overviewEnvironmentKey to all")
            check(sshOverview.contextPill.isHidden && sshOverview.contextMetaLabel.isHidden && sshOverview.heroRemoteHostBadge.isHidden && sshOverview.companionMoreButton.isHidden, "SSH: Clearing remoteSessions must hide Overview contextPill, contextMetaLabel, and badges")
            check(sshMenu.contextPill.isHidden && sshMenu.headerContextDivider.isHidden, "SSH: Clearing remoteSessions must hide Menu contextPill and headerContextDivider")
            sshMenu.selectTab(2, persist: false); pump()
            check(sshMenu.accountsLocalOnlyNoteLabel.isHidden, "SSH: Clearing remoteSessions must hide Menu accountsLocalOnlyNoteLabel")

            sshOverviewWin.orderOut(nil)
            sshMenuWin.orderOut(nil)
        }

        // Milestone 2 Phase 1: 多环境 / 多账号用量筛选、离线 SSH 徽标、UsageQueryIdentity、UsageLogController 与 UsageEventCard 验证
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let m2Host = Assistant(state: state.appendingPathComponent("m2-usage-env-filter"))
            m2Host.configuration = try ConfigurationStore(state: m2Host.state)
            m2Host.bridge = BackendBridge(resources: state, state: m2Host.state)
            m2Host.reachable = true
            m2Host.cachedAccounts = [
                ["id": "acc-local", "email": "local@example.invalid", "subscription_tier": "PRO"],
                ["id": "acc-remote", "email": "remote@example.invalid", "subscription_tier": "ULTRA"]
            ]
            m2Host.activeAccountId = "acc-local"

            check(LiveStatus().remoteSyncRevision == 0, "M2: LiveStatus default remoteSyncRevision must be 0")
            let revStatus = LiveStatus(["mode": "connected", "remoteSyncRevision": 5])
            check(revStatus.remoteSyncRevision == 5, "M2: LiveStatus must parse remoteSyncRevision")
            let mergedKeepRev = m2Host.mergeStatusSnapshot(["mode": "connected"], previous: revStatus)
            check(mergedKeepRev.remoteSyncRevision == 5, "M2: mergeStatusSnapshot must preserve previous remoteSyncRevision when omitted")
            let mergedNextRev = m2Host.mergeStatusSnapshot(["mode": "connected", "remoteSyncRevision": 6], previous: mergedKeepRev)
            check(mergedNextRev.remoteSyncRevision == 6, "M2: mergeStatusSnapshot must update remoteSyncRevision when present")
            m2Host.statusValue = mergedNextRev

            enum M2FixtureMode {
                case pureLocal
                case mixedSsh
                case mismatchEnv
            }
            var m2Mode: M2FixtureMode = .pureLocal
            var m2IncludeEffortVariants = false
            var summaryRequests: [[String: Any]] = []
            var eventRequests: [[String: Any]] = []
            var eventMismatchEnv: String? = nil

            let m2Models: [[String: Any]] = [
                ["model": "gemini-3.8-flash-n", "totalTokens": 10000, "promptTokens": 4000, "candidatesTokens": 1000, "cachedTokens": 5000, "requestCount": 10, "estimatedUsd": 0.42, "priced": true]
            ]
            let m2SshModels: [[String: Any]] = [
                ["model": "gemini-3.8-flash-n", "totalTokens": 3600, "promptTokens": 1200, "candidatesTokens": 400, "cachedTokens": 2000, "requestCount": 4, "estimatedUsd": 0.16, "priced": true]
            ]

            m2Host.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "usage_summary" {
                    summaryRequests.append(payload)
                    let reqPeriod = payload["period"] as? String ?? "today"
                    let reqEnv = (payload["environmentId"] as? String) ?? "all"
                    let reqAcc = (payload["accountId"] as? String) ?? "all"
                    switch m2Mode {
                    case .pureLocal:
                        return [
                            "ok": true,
                            "period": reqPeriod,
                            "snapshotId": "m2-local-snap",
                            "selectedEnvironmentId": reqEnv,
                            "selectedAccountId": reqAcc,
                            "availableEnvironments": [
                                ["id": "all", "kind": "all", "label": "全部环境"],
                                ["id": "local", "kind": "local", "label": "本机", "total_tokens": 6400, "request_count": 6, "online": true]
                            ],
                            "availableAccounts": [
                                ["id": "all", "type": "all", "label": "全部账号"],
                                ["id": "acc-local", "type": "account", "label": "local@example.invalid", "email": "local@example.invalid"]
                            ],
                            "environmentBreakdown": [
                                "local_tokens": 6400, "ssh_tokens": 0,
                                "local_requests": 6, "ssh_requests": 0,
                                "local_share_pct": 100, "ssh_share_pct": 0,
                                "has_ssh_data": false, "offline_ssh_hosts": []
                            ],
                            "summary": [
                                "availability": "complete",
                                "totalTokens": 6400, "promptTokens": 2400, "cachedTokens": 3400, "candidatesTokens": 600,
                                "requestCount": 6, "estimatedUsd": 0.26, "pricedModels": 1, "unpricedModels": 0,
                                "databasesScanned": 5, "databasesDiscovered": 5
                            ],
                            "byModel": m2Models,
                            "dailyTrends": [],
                            "todayHourly": []
                        ]
                    case .mixedSsh:
                        let isSshOnly = reqEnv == "ssh:demo"
                        let totalTok = isSshOnly ? 3600 : 10000
                        let promptTok = isSshOnly ? 1200 : 4000
                        let cachedTok = isSshOnly ? 2000 : 5000
                        let outTok = isSshOnly ? 400 : 1000
                        let reqCount = isSshOnly ? 4 : 10
                        let usdVal = isSshOnly ? 0.16 : 0.42
                        return [
                            "ok": true,
                            "period": reqPeriod,
                            "snapshotId": "m2-mixed-\(reqEnv)-\(reqAcc)-\(m2Host.statusValue.remoteSyncRevision)",
                            "selectedEnvironmentId": reqEnv,
                            "selectedAccountId": reqAcc,
                            "availableEnvironments": [
                                ["id": "all", "kind": "all", "label": "全部环境", "total_tokens": 10000, "request_count": 10],
                                ["id": "local", "kind": "local", "label": "本机", "total_tokens": 6400, "request_count": 6, "online": true],
                                ["id": "ssh:demo", "kind": "ssh", "label": "SSH: demo-ssh-host", "host_label": "demo-ssh-host", "total_tokens": 3600, "request_count": 4, "online": false]
                            ],
                            "availableAccounts": [
                                ["id": "all", "type": "all", "label": "全部账号"],
                                ["id": "acc-local", "type": "account", "label": "local@example.invalid", "email": "local@example.invalid"],
                                ["id": "acc-remote", "type": "account", "label": "remote@example.invalid", "email": "remote@example.invalid"]
                            ],
                            "environmentBreakdown": [
                                "local_tokens": 6400, "ssh_tokens": 3600,
                                "local_requests": 6, "ssh_requests": 4,
                                "local_share_pct": 64, "ssh_share_pct": 36,
                                "has_ssh_data": true, "offline_ssh_hosts": ["demo-ssh-host"]
                            ],
                            "summary": [
                                "availability": "complete",
                                "totalTokens": totalTok, "promptTokens": promptTok, "cachedTokens": cachedTok, "candidatesTokens": outTok,
                                "requestCount": reqCount, "estimatedUsd": usdVal, "pricedModels": 1, "unpricedModels": 0,
                                "databasesScanned": 5, "databasesDiscovered": 5
                            ],
                            "byModel": isSshOnly ? m2SshModels : m2Models,
                            "byModelEffort": m2IncludeEffortVariants ? [
                                ["model": "gemini-3.8-flash-n", "thinkingEffort": "high", "totalTokens": isSshOnly ? 2200 : 6200, "promptTokens": 2400, "candidatesTokens": 600, "cachedTokens": 3200, "requestCount": 6, "estimatedUsd": 0.27, "priced": true],
                                ["model": "gemini-3.8-flash-n", "thinkingEffort": "low", "totalTokens": isSshOnly ? 1400 : 3800, "promptTokens": 1600, "candidatesTokens": 400, "cachedTokens": 1800, "requestCount": 4, "estimatedUsd": 0.15, "priced": true]
                            ] : [],
                            "hasThinkingEffortVariants": m2IncludeEffortVariants,
                            "dailyTrends": [],
                            "todayHourly": []
                        ]
                    case .mismatchEnv:
                        return [
                            "ok": true,
                            "period": reqPeriod,
                            "snapshotId": "m2-mismatch",
                            "selectedEnvironmentId": "local",
                            "selectedAccountId": reqAcc,
                            "summary": ["availability": "complete", "totalTokens": 100, "requestCount": 1, "databasesScanned": 1, "databasesDiscovered": 1],
                            "byModel": [],
                            "dailyTrends": [],
                            "todayHourly": []
                        ]
                    }
                }
                if cmd == "usage_events" {
                    eventRequests.append(payload)
                    let reqPeriod = payload["period"] as? String ?? "today"
                    let reqEnv = (payload["environmentId"] as? String) ?? "all"
                    let reqAcc = (payload["accountId"] as? String) ?? "all"
                    let offset = payload["offset"] as? Int ?? 0
                    let limit = payload["limit"] as? Int ?? 200
                    if let mismatch = eventMismatchEnv {
                        return [
                            "ok": true, "period": reqPeriod,
                            "selectedEnvironmentId": mismatch, "selectedAccountId": reqAcc,
                            "snapshot_id": "m2-events-mismatch", "generated_at": 1761544300,
                            "total": 1, "rows": []
                        ]
                    }
                    if m2Mode == .pureLocal {
                        return [
                            "ok": true, "period": reqPeriod,
                            "selectedEnvironmentId": reqEnv, "selectedAccountId": reqAcc,
                            "snapshot_id": "m2-events-local", "generated_at": 1761544300,
                            "scope": "本机历史记录",
                            "total": 1,
                            "rows": [
                                ["model": "gemini-3.8-flash-n", "timestamp_seconds": 1761544267, "input_tokens": 120, "output_tokens": 30, "cached_tokens": 50, "cache_write_tokens": 0, "environment_kind": "local", "environment_id": "local", "account_email": "local@example.invalid", "account_confidence": "observed"]
                            ]
                        ]
                    }
                    let totalRows = limit >= 500 ? 650 : 250
                    let batchCount = max(0, min(limit, totalRows - offset))
                    var rows: [[String: Any]] = []
                    for i in 0..<min(3, batchCount) {
                        if reqEnv == "ssh:demo" || i != 1 {
                            rows.append([
                                "model": "gemini-3.8-flash-n",
                                "timestamp_seconds": 1761544267 - i,
                                "input_tokens": 300 + offset + i,
                                "output_tokens": 45,
                                "cached_tokens": 900,
                                "cache_write_tokens": 15,
                                "environment_kind": "ssh",
                                "environment_id": "ssh:demo",
                                "environment_label": "SSH: demo-ssh-host",
                                "account_email": (i == 2 ? "" : "remote@example.invalid"),
                                "account_confidence": (i == 2 ? "unknown" : "observed")
                            ])
                        } else {
                            rows.append([
                                "model": "claude-sonnet-4-6",
                                "timestamp_seconds": 1761544250,
                                "input_tokens": 200,
                                "output_tokens": 20,
                                "cached_tokens": 400,
                                "cache_write_tokens": 0,
                                "environment_kind": "local",
                                "environment_id": "local",
                                "environment_label": "",
                                "account_email": "local@example.invalid",
                                "account_confidence": "observed"
                            ])
                        }
                    }
                    if limit >= 500 && rows.count < batchCount {
                        for idx in rows.count..<batchCount {
                            rows.append([
                                "model": "gemini-3.8-flash-n",
                                "timestamp_seconds": 1761544000 - idx,
                                "input_tokens": 100, "output_tokens": 10, "cached_tokens": 50, "cache_write_tokens": 0,
                                "environment_kind": "ssh", "environment_id": "ssh:demo", "environment_label": "SSH: demo-ssh-host",
                                "account_email": "remote@example.invalid", "account_confidence": "observed"
                            ])
                        }
                    }
                    return [
                        "ok": true,
                        "period": reqPeriod,
                        "selectedEnvironmentId": reqEnv,
                        "selectedAccountId": reqAcc,
                        "snapshot_id": "m2-events-\(reqEnv)-\(reqAcc)",
                        "generated_at": 1761544300,
                        "scope": "本机与 SSH 记录",
                        "total": totalRows,
                        "rows": rows,
                        "availableEnvironments": [
                            ["id": "all", "kind": "all", "label": "全部环境"],
                            ["id": "local", "kind": "local", "label": "本机"],
                            ["id": "ssh:demo", "kind": "ssh", "label": "SSH: demo-ssh-host", "host_label": "demo-ssh-host", "online": false]
                        ],
                        "availableAccounts": [
                            ["id": "all", "type": "all", "label": "全部账号"],
                            ["id": "acc-local", "type": "account", "label": "local@example.invalid", "email": "local@example.invalid"],
                            ["id": "acc-remote", "type": "account", "label": "remote@example.invalid", "email": "remote@example.invalid"]
                        ]
                    ]
                }
                return ["ok": true]
            }

            let m2Window = makeHeadlessHostWindow(width: 960, height: 640)
            m2Host.window = m2Window
            let m2Usage = UsagePage(app: m2Host)
            m2Host.usagePage = m2Usage
            m2Window.contentView = m2Usage.view
            pump()
            m2Window.contentView?.layoutSubtreeIfNeeded()

            defer {
                saveUsageJSONTestHook = nil
                m2Window.contentView = nil
                m2Host.usagePage = nil
                m2Host.window = nil
                m2Window.orderOut(nil)
            }

            // 1. 纯本机单账号（无 SSH 环境、无思考变体）：单行吸顶 52pt，合并作用域胶囊隐藏，顶部保留 [刷新] 与 [导出...] 纯文字按钮且零 tooltip
            check(m2Usage.contextBarRow.isHidden == true && m2Usage.scopeButton.isHidden == true && m2Usage.environmentPill.isHidden == true && m2Usage.shareNoteLabel.isHidden == true && m2Usage.accountPopup.isHidden == true && m2Usage.effortModeSegment.isHidden == true, "M2: Pure-local single-account UsagePage must hide contextBarRow, scopeButton, environmentPill, shareNoteLabel, accountPopup, and effortModeSegment")
            check(abs(((m2Usage.view as? StickyHeaderScrollView)?.headerHost.frame.height ?? 0) - 52.0) <= 0.5, "M2: Pure-local UsagePage sticky header height must stay 52pt")
            check(
                !m2Usage.refreshButton.iconOnly
                    && m2Usage.refreshButton.title == L10n.t("common.refresh")
                    && m2Usage.refreshButton.image == nil
                    && m2Usage.refreshButton.toolTip == nil
                    && m2Usage.refreshButton.frame.size == NSSize(width: 72, height: 28)
                    && m2Usage.refreshButton.spinner.superview === m2Usage.refreshButton
                    && !(m2Usage.refreshButton.accessibilityLabel() ?? "").isEmpty,
                "M2: UsagePage refreshButton must be 72x28 text button with embedded spinner, accessibilityLabel, and nil toolTip"
            )
            check(
                m2Usage.exportButton.title == L10n.t("usage.export_btn")
                    && m2Usage.exportButton.image == nil
                    && m2Usage.exportButton.toolTip == nil
                    && m2Usage.exportButton.frame.height == 28
                    && m2Usage.exportButton.frame.width > 40
                    && !(m2Usage.exportButton.accessibilityLabel() ?? "").isEmpty,
                "M2: UsagePage exportButton must be text button with accessibilityLabel and nil toolTip"
            )
            check(!m2Usage.tokensDetail.stringValue.contains("SSH"), "M2: Pure-local UsagePage tokensDetail must not include SSH share")
            check(m2Host.cachedUsageReportsByPeriod["today"]?["snapshotId"] as? String == "m2-local-snap", "M2: Default all+all query must populate cachedUsageReportsByPeriod[today]")
            check(summaryRequests.last?["environmentId"] == nil && summaryRequests.last?["accountId"] == nil, "M2: Default all+all usage_summary IPC payload must preserve legacy keys without environmentId/accountId")

            // 纯本机下打开 UsageLogController 时环境筛选隐藏
            let pureLocalLog = UsageLogController(app: m2Host, period: "today")
            pureLocalLog.show(in: m2Window, onDismiss: {})
            pump()
            check(pureLocalLog.environmentPill.isHidden == true, "M2: Pure-local UsageLogController must hide environmentPill")
            pureLocalLog.closeSheet()
            waitForSheetDetach(on: m2Window, description: "M2 pure-local UsageLogController to detach")

            // 2. 注入混合本机 + ssh:demo（离线 demo-ssh-host）报表：v1.3.1 维持单行吸顶 52pt（无第二行上下文栏），环境与账号合并进顶栏 scopeButton，分组菜单含各环境占比与账号列表
            m2Mode = .mixedSsh
            m2Usage.fetch(force: true)
            pump()
            m2Window.contentView?.layoutSubtreeIfNeeded()

            check(m2Usage.contextBarRow.isHidden == true && !m2Usage.scopeButton.isHidden && !m2Usage.environmentPill.isHidden && !m2Usage.accountPopup.isHidden, "M2: Mixed SSH UsagePage must keep contextBarRow hidden and reveal merged scopeButton")
            if let stickyScroll = m2Usage.view as? StickyHeaderScrollView {
                check(abs(stickyScroll.headerHost.frame.height - 52.0) <= 0.5, "M2: UsagePage sticky header height must stay single-row 52pt even with SSH+accounts (got \(stickyScroll.headerHost.frame.height))")
            } else {
                check(false, "M2: UsagePage view must be StickyHeaderScrollView")
            }
            check(m2Usage.scopeButton.superview?.identifier?.rawValue == "usage-filter-cluster", "M2: Mixed SSH UsagePage must host merged scopeButton inside usage-filter-cluster")
            check(m2Usage.scopeButton.title == L10n.t("ssh.scope.all", fallback: "全部") && !m2Usage.scopeButton.isActiveState && m2Usage.scopeButton.toolTip == nil && abs(m2Usage.scopeButton.frame.height - 26.0) <= 0.5, "M2: scopeButton must be 26pt compact pill with pure 全部 title, inactive default state, and nil toolTip (title=\(m2Usage.scopeButton.title), h=\(m2Usage.scopeButton.frame.height))")
            let m2ScopeMenuTitles = m2Usage.buildScopeMenu().items.map { $0.attributedTitle?.string ?? $0.title }
            check(m2ScopeMenuTitles.contains { $0.contains("本机") && $0.contains("64%") }, "M2: scopeButton menu must show 本机 64%: \(m2ScopeMenuTitles)")
            check(m2ScopeMenuTitles.contains { $0.contains("demo-ssh-host") && $0.contains("36%") } && m2ScopeMenuTitles.allSatisfy { !$0.contains("SSH:") && !$0.contains("SSH ·") }, "M2: scopeButton menu must show clean demo-ssh-host and 36% share without SSH prefix: \(m2ScopeMenuTitles)")
            check(m2ScopeMenuTitles.contains("remote@example.invalid"), "M2: scopeButton menu must include account remote@example.invalid: \(m2ScopeMenuTitles)")
            check(m2Usage.environmentPill.style == .headerPill && m2Usage.environmentPill.pillHeight == 26 && m2Usage.environmentPill.triggerButton.toolTip == nil && m2Usage.environmentPill.triggerButton.acceptsFirstMouse(for: nil), "M2: UsagePage environmentPill must use .headerPill 26pt self-drawn triggerButton with nil toolTip and acceptsFirstMouse")
            check(m2Usage.environmentPill.displayTitle == L10n.t("ssh.scope.all", fallback: "全部") && !m2Usage.environmentPill.displayTitle.contains("100%") && !m2Usage.environmentPill.displayTitle.contains("●") && m2Usage.environmentPill.triggerButton.itemKind == .all, "M2: UsagePage environmentPill collapsed displayTitle must be pure 全部 without 100% or dot")
            check(!m2Usage.tokensDetail.stringValue.contains("本机 64%") && !m2Usage.tokensDetail.stringValue.contains("SSH 36%"), "M2: Mixed all-env UsagePage tokensDetail must deduplicate share note (got \(m2Usage.tokensDetail.stringValue))")
            let m2AccCell = m2Usage.accountPopup.cell as? DesignPopUpCell
            check(m2AccCell?.visualStyle == .headerPill && m2AccCell?.customHeight == 26 && m2AccCell?.fitsSelectedTitleOnly == true && m2AccCell?.isActiveState == false && m2Usage.accountPopup.toolTip == nil, "M2: accountPopup must use .headerPill 26pt DesignPopUpCell with fitsSelectedTitleOnly, inactive default state, and nil toolTip")
            check(m2Usage.accountPopup.constraints.first(where: { $0.identifier == "usage-popup-max-width" })?.constant == 210, "M2: accountPopup maxWidth constraint must be 210")
            check(m2Usage.accountPopup.itemTitles.contains("remote@example.invalid"), "M2: accountPopup must list available accounts")

            // 作用域简称规则单测（第一段切分、重名回退、最长 10/12 字符、隐私遮挡兼容）
            check(UsageFilterSupport.scopeAccountShortLabel("alex.chen@example.invalid", others: ["sam.lee@example.test"]) == "alex", "M2: scopeAccountShortLabel should take first token when unique")
            check(UsageFilterSupport.scopeAccountShortLabel("alex.chen@example.invalid", others: ["alex.wu@example.test"]) == "alex.chen", "M2: scopeAccountShortLabel should fall back to full local part on first-token clash")
            check(UsageFilterSupport.scopeAccountShortLabel("verylongaccountname@example.invalid", others: []).count == 10 && UsageFilterSupport.scopeAccountShortLabel("verylongaccountname@example.invalid", others: []).hasSuffix("…"), "M2: scopeAccountShortLabel must cap at 10 chars with ellipsis")
            check(UsageFilterSupport.scopeEnvironmentShortLabel("demo-ssh-host") == "demo-ssh-ho…", "M2: scopeEnvironmentShortLabel must cap at 12 chars with ellipsis")

            // 作用域账号去重与可见性规则单测（重复项、all/unattributed/空字符串排除）
            do {
                let dupPopup = NSPopUpButton(frame: .zero, pullsDown: false)
                for entry in [("全部", "all"), ("dup-a", "acc-dup"), ("dup-b", "acc-dup"), ("未关联", "unattributed"), ("空", "")] {
                    let item = NSMenuItem(title: entry.0, action: nil, keyEquivalent: "")
                    item.representedObject = entry.1
                    dupPopup.menu?.addItem(item)
                }
                check(UsageFilterSupport.realAccountIds(in: dupPopup) == Set(["acc-dup"]), "M2: realAccountIds must deduplicate duplicate account IDs and exclude all/unattributed/empty")
                check(!UsageFilterSupport.shouldShowAccountScope(in: dupPopup, selectedAccountId: "all"), "M2: shouldShowAccountScope must be false when only 1 distinct account exists and all is selected")
                check(UsageFilterSupport.shouldShowAccountScope(in: dupPopup, selectedAccountId: "acc-dup"), "M2: shouldShowAccountScope must be true when a specific account is selected")
                let secondAcc = NSMenuItem(title: "other", action: nil, keyEquivalent: "")
                secondAcc.representedObject = "acc-other"
                dupPopup.menu?.addItem(secondAcc)
                check(UsageFilterSupport.shouldShowAccountScope(in: dupPopup, selectedAccountId: "all"), "M2: shouldShowAccountScope must be true when 2 distinct accounts exist")
            }

            // 悬停柱状图回归断言：悬停仅更新柱顶胶囊（含完整日期与单位），不得新增外部行导致卡片高度或下方图表发生位移
            m2Window.contentView?.layoutSubtreeIfNeeded()
            let chartBeforeHover = m2Usage.trendChart.convert(m2Usage.trendChart.bounds, to: m2Usage.view)
            let donutBeforeHover = m2Usage.donutChart.convert(m2Usage.donutChart.bounds, to: m2Usage.view)
            let hoverFuturePt = UsageTrendChartView.Point(label: "20时", tokens: 0, tooltipLabel: "今日 20:00", isFuture: true)
            let hoverValuePt = UsageTrendChartView.Point(label: "12-04", tokens: 597_000_000, tooltipLabel: "2026-12-04", isFuture: false)
            check(UsageTrendChartView.capsuleText(for: hoverFuturePt).contains("今日 20:00"), "Chart hover capsule must include full tooltipLabel for future point")
            check(UsageTrendChartView.capsuleText(for: hoverValuePt).contains("2026-12-04") && UsageTrendChartView.capsuleText(for: hoverValuePt).contains("597M"), "Chart hover capsule must include full date and compact tokens")
            m2Usage.trendChart.onHoverPoint?(hoverFuturePt)
            pump()
            m2Window.contentView?.layoutSubtreeIfNeeded()
            let chartDuringHover = m2Usage.trendChart.convert(m2Usage.trendChart.bounds, to: m2Usage.view)
            let donutDuringHover = m2Usage.donutChart.convert(m2Usage.donutChart.bounds, to: m2Usage.view)
            check(abs(chartDuringHover.minY - chartBeforeHover.minY) <= 0.5 && abs(donutDuringHover.minY - donutBeforeHover.minY) <= 0.5, "Hovering trend bar must cause 0px vertical shift for chart and lower cards")
            m2Usage.trendChart.onHoverPoint?(nil)
            pump()
            m2Window.contentView?.layoutSubtreeIfNeeded()
            let donutAfterHover = m2Usage.donutChart.convert(m2Usage.donutChart.bounds, to: m2Usage.view)
            check(abs(donutAfterHover.minY - donutBeforeHover.minY) <= 0.5, "Leaving trend bar must keep lower cards vertically anchored")

            let findViewById: (NSView, String) -> NSView? = { root, id in
                var queue: [NSView] = [root]
                while !queue.isEmpty {
                    let cur = queue.removeFirst()
                    if cur.identifier?.rawValue == id { return cur }
                    queue.append(contentsOf: cur.subviews)
                }
                return nil
            }
            let assertCompactSingleLineHeaderLayout: (UsagePage, String) -> Void = { page, label in
                guard let headerRow = findViewById(page.view, "usage-page-header") as? NSStackView,
                      let titleView = headerRow.arrangedSubviews.first(where: { $0.identifier?.rawValue == "page-title" }) else {
                    check(false, "\(label): UsagePage must expose usage-page-header with page-title")
                    return
                }
                headerRow.superview?.layoutSubtreeIfNeeded()
                headerRow.layoutSubtreeIfNeeded()
                page.updateHeaderFold()
                headerRow.layoutSubtreeIfNeeded()
                check(page.contextBarRow.isHidden, "\(label): contextBarRow must stay permanently hidden in v1.3.1 single-row header")
                if let stickyScroll = page.view as? StickyHeaderScrollView {
                    check(abs(stickyScroll.headerHost.frame.height - 52.0) <= 0.5, "\(label): sticky header height must stay 52pt (got \(stickyScroll.headerHost.frame.height))")
                }
                let headerMidY = headerRow.bounds.midY
                var ordered: [(String, NSRect)] = [("title", titleView.convert(titleView.bounds, to: headerRow))]
                if !page.scopeButton.isHidden {
                    ordered.append(("scope", page.scopeButton.convert(page.scopeButton.bounds, to: headerRow)))
                }
                if !page.periodSegment.isHidden {
                    ordered.append(("period", page.periodSegment.convert(page.periodSegment.bounds, to: headerRow)))
                }
                ordered.append(("more", page.customRangeButton.convert(page.customRangeButton.bounds, to: headerRow)))
                ordered.append(("refresh", page.refreshButton.convert(page.refreshButton.bounds, to: headerRow)))
                ordered.append(("export", page.exportButton.convert(page.exportButton.bounds, to: headerRow)))
                for (name, rect) in ordered {
                    check(rect.width > 10 && rect.height >= 20, "\(label): \(name) must have non-zero geometry (got \(rect))")
                    check(abs(rect.midY - headerMidY) <= 4.0, "\(label): \(name) must align on single horizontal header row (midY=\(rect.midY), headerMidY=\(headerMidY))")
                }
                for idx in 1..<ordered.count {
                    let prev = ordered[idx - 1]
                    let cur = ordered[idx]
                    check(prev.1.maxX <= cur.1.minX + 0.5, "\(label): \(prev.0) must not collide with \(cur.0) (\(prev.1.maxX) vs \(cur.1.minX))")
                }
                if let last = ordered.last {
                    check(last.1.maxX <= headerRow.bounds.width + 0.5, "\(label): \(last.0) must not overflow headerRow width (\(last.1.maxX) vs \(headerRow.bounds.width))")
                }
                if !page.effortModeSegment.isHidden, let breakdownHeader = findViewById(page.view, "usage-breakdown-header") as? NSStackView {
                    breakdownHeader.layoutSubtreeIfNeeded()
                    let effortFrame = page.effortModeSegment.convert(page.effortModeSegment.bounds, to: breakdownHeader)
                    check(page.effortModeSegment.superview?.identifier?.rawValue == "usage-breakdown-header", "\(label): effortModeSegment must live inside usage-breakdown-header")
                    check(effortFrame.width > 60 && abs(effortFrame.midY - breakdownHeader.bounds.midY) <= 4.0, "\(label): effortModeSegment must stay centered in breakdownHeader (rect=\(effortFrame))")
                    check(effortFrame.maxX <= breakdownHeader.bounds.width + 0.5, "\(label): effortModeSegment must not overflow breakdownHeader (\(effortFrame.maxX) vs \(breakdownHeader.bounds.width))")
                }
            }

            // 880pt 最小窗口宽度（扣除最大 210pt 侧边栏 -> 内容区 670pt）下验证中文单行顶栏与 4 元素上下文栏零挤压/零重叠/零溢出
            m2IncludeEffortVariants = true
            m2Window.setContentSize(NSSize(width: 670, height: 580))
            m2Usage.fetch(force: true)
            waitUntil(step: 0.01, description: "M2 zh-Hans 4-element fetch") { !m2Usage.loading && !m2Usage.effortModeSegment.isHidden }
            m2Window.contentView?.layoutSubtreeIfNeeded()
            pump()
            assertCompactSingleLineHeaderLayout(m2Usage, "M2 zh-Hans 880pt-min header (4-element)")

            // 验证英文模式下 UsagePage 筛选栏、4 元素上下文栏与环境占比零中文泄漏，且在 880pt 最小窗口下保持单行顶栏零溢出
            L10n.shared.setLanguage("en", notify: false)
            let m2UsageEn = UsagePage(app: m2Host)
            m2Window.contentView = m2UsageEn.view
            m2UsageEn.fetch(force: true)
            waitUntil(step: 0.01, description: "M2 English UsagePage fetch") { !m2UsageEn.loading && !m2UsageEn.effortModeSegment.isHidden }
            m2Window.contentView?.layoutSubtreeIfNeeded()
            assertCompactSingleLineHeaderLayout(m2UsageEn, "M2 English 880pt-min header (all + 4-element)")
            check(m2UsageEn.shareNoteLabel.stringValue.contains("Local 64%") && m2UsageEn.shareNoteLabel.stringValue.contains("SSH 36%"), "M2: English UsagePage shareNoteLabel must show Local 64% · SSH 36% (got \(m2UsageEn.shareNoteLabel.stringValue))")
            check(!m2UsageEn.tokensDetail.stringValue.contains("Local 64%") && !m2UsageEn.tokensDetail.stringValue.contains("SSH 36%"), "M2: English mixed UsagePage tokensDetail must deduplicate share note (got \(m2UsageEn.tokensDetail.stringValue))")
            let m2EnLeaks = allTextValues(m2UsageEn.view).filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil }
            check(m2EnLeaks.isEmpty, "M2: English mixed UsagePage must contain zero Chinese characters: \(m2EnLeaks)")
            m2Window.contentView = m2Usage.view
            m2Window.setContentSize(NSSize(width: 960, height: 640))
            m2Window.contentView?.layoutSubtreeIfNeeded()
            L10n.shared.setLanguage("zh-Hans", notify: false)
            m2IncludeEffortVariants = false

            // 3. 通过 EnvironmentContextPill 切换到 ssh:demo（高亮态 + 隐藏全部占比）、切回 all、以及 accountPopup 切换与 MenuPanel all+all 缓存零污染
            let allCacheBeforeFilter = m2Host.cachedUsageReportsByPeriod["today"]?["snapshotId"] as? String
            if let sshItem = m2Usage.environmentPill.buildMenu().items.first(where: { ($0.representedObject as? String) == "ssh:demo" }),
               let action = sshItem.action {
                NSApp.sendAction(action, to: sshItem.target, from: sshItem)
                waitUntil(step: 0.01, description: "M2 switch pill to ssh:demo") { !m2Usage.loading && m2Usage.totalTokensMetric.stringValue == "3.6K" }
            } else {
                check(false, "M2: environmentPill menu must contain ssh:demo")
            }
            check(m2Usage.selectedEnvironmentId == "ssh:demo" && m2Host.usageSelectedEnvironment == "ssh:demo" && m2Host.usageFilterScope == .remote(environmentId: "ssh:demo"), "M2: Selecting ssh:demo in environmentPill must update selectedEnvironmentId and SSOT usageFilterScope")
            check(m2Usage.environmentPill.isActive && m2Usage.environmentPill.displayTitle == "demo-ssh-host" && !m2Usage.environmentPill.displayTitle.contains("●") && !m2Usage.environmentPill.displayTitle.contains("%") && m2Usage.environmentPill.triggerButton.itemKind == .ssh && m2Usage.shareNoteLabel.isHidden, "M2: Selecting ssh:demo must activate environmentPill with clean host title, .ssh icon kind, and hide all-env shareNoteLabel")
            check(summaryRequests.last?["environmentId"] as? String == "ssh:demo", "M2: Selecting ssh:demo must dispatch usage_summary with environmentId=ssh:demo")
            check(m2Usage.totalTokensMetric.stringValue == "3.6K", "M2: Selecting ssh:demo must refresh KPI to SSH-only 3.6K (got \(m2Usage.totalTokensMetric.stringValue))")
            check(!m2Usage.tokensDetail.stringValue.contains("本机 64%"), "M2: Filtered ssh:demo view must not show all-environments share split")
            check(m2Host.cachedUsageReportsByPeriod["today"]?["snapshotId"] as? String == allCacheBeforeFilter, "M2: Filtered ssh:demo query must never overwrite MenuPanel's all+all cachedUsageReportsByPeriod[today]")

            // 切回 all 后再次切回 ssh:demo 继续后续验证
            if m2Usage.environmentPill.selectItem(id: "all", notify: true) {
                waitUntil(step: 0.01, description: "M2 reset pill to all") { !m2Usage.loading && m2Usage.selectedEnvironmentId == "all" }
                check(m2Usage.selectedEnvironmentId == "all" && !m2Usage.environmentPill.isActive && m2Usage.environmentPill.displayTitle == L10n.t("ssh.scope.all", fallback: "全部"), "M2: Selecting all in environmentPill must reset to all with pure title")
            } else {
                check(false, "M2: environmentPill selectItem(id: all) must succeed")
            }
            if let sshItemAgain = m2Usage.environmentPill.buildMenu().items.first(where: { ($0.representedObject as? String) == "ssh:demo" }),
               let action = sshItemAgain.action {
                NSApp.sendAction(action, to: sshItemAgain.target, from: sshItemAgain)
                waitUntil(step: 0.01, description: "M2 select ssh:demo again") { !m2Usage.loading && m2Usage.selectedEnvironmentId == "ssh:demo" }
            }

            if let accIdx = m2Usage.accountPopup.menu?.items.firstIndex(where: { ($0.representedObject as? String) == "acc-remote" }) {
                m2Usage.accountPopup.selectItem(at: accIdx)
                m2Usage.accountChanged(m2Usage.accountPopup)
                waitUntil(step: 0.01, description: "M2 switch accountPopup to acc-remote") { !m2Usage.loading && summaryRequests.last?["accountId"] as? String == "acc-remote" }
                check((m2Usage.accountPopup.cell as? DesignPopUpCell)?.isActiveState == true, "M2: accountPopup selecting acc-remote must activate headerPill isActiveState")
                check(m2Usage.scopeButton.isActiveState && m2Usage.scopeButton.title == "demo-ssh-ho… · remote", "M2: scopeButton must activate and show abbreviated env·account title (got '\(m2Usage.scopeButton.title)')")
            } else {
                check(false, "M2: accountPopup must contain acc-remote option")
            }
            check(summaryRequests.last?["environmentId"] as? String == "ssh:demo" && summaryRequests.last?["accountId"] as? String == "acc-remote", "M2: Orthogonal account switch must send both environmentId and accountId")
            check(m2Usage.exportButton.isEnabled, "M2: Matching filtered report must keep exportButton enabled")

            // 880pt 最小窗口宽度（英文选中超长环境、超长账号与 4 元素并发）：验证单行顶栏自适应折叠、折叠后「更多」弹层展示「常用」分组、拉宽后自动展开
            m2IncludeEffortVariants = true
            L10n.shared.setLanguage("en", notify: false)
            let m2UsageEnLong = UsagePage(app: m2Host)
            m2Window.contentView = m2UsageEnLong.view
            m2Window.setContentSize(NSSize(width: 670, height: 580))
            m2UsageEnLong.fetch(force: true)
            waitUntil(step: 0.01, description: "M2 English long-selected UsagePage fetch") { !m2UsageEnLong.loading && !m2UsageEnLong.effortModeSegment.isHidden }
            m2Window.contentView?.layoutSubtreeIfNeeded()
            assertCompactSingleLineHeaderLayout(m2UsageEnLong, "M2 English 880pt-min header (selected long items + effort)")
            if m2UsageEnLong.isPeriodSegmentFolded {
                check(m2UsageEnLong.periodSegment.isHidden && m2UsageEnLong.customRangeButton.title == L10n.t("usage.period.today"), "M2: Folded header must hide periodSegment and show current period on customRangeButton (got '\(m2UsageEnLong.customRangeButton.title)')")
                m2UsageEnLong.openCustomRangePopover()
                if let popVC = m2UsageEnLong.customRangePopoverController {
                    popVC.view.layoutSubtreeIfNeeded()
                    check(findViewById(popVC.view, "usage-custom-common-section") != nil, "M2: Folded popover must include usage-custom-common-section")
                    m2UsageEnLong.dismissCustomRangePopover()
                } else {
                    check(false, "M2: Folded openCustomRangePopover must build popover controller")
                }
                m2Window.setContentSize(NSSize(width: 820, height: 580))
                m2Window.contentView?.layoutSubtreeIfNeeded()
                m2UsageEnLong.updateHeaderFold()
                check(!m2UsageEnLong.isPeriodSegmentFolded && !m2UsageEnLong.periodSegment.isHidden && m2UsageEnLong.customRangeButton.title == L10n.t("usage.period.more"), "M2: Widening window must unfold periodSegment and restore More title (got '\(m2UsageEnLong.customRangeButton.title)')")
            }
            m2IncludeEffortVariants = false
            m2Window.contentView = m2Usage.view
            m2Window.setContentSize(NSSize(width: 960, height: 640))
            m2Window.contentView?.layoutSubtreeIfNeeded()
            L10n.shared.setLanguage("zh-Hans", notify: false)

            // 校验 UsageQueryIdentity 错配拦截与 remoteSyncRevision 推进自动重拉
            m2Mode = .mismatchEnv
            m2Usage.fetch(force: true)
            pump()
            check(!m2Usage.exportButton.isEnabled && !m2Usage.readErrorBannerBox.isHidden, "M2: Mismatched selectedEnvironmentId must disable exportButton and show warning banner")
            check(
                m2Usage.totalTokensMetric.stringValue == "—" && m2Usage.modelRows.isEmpty && m2Usage.latestReport.isEmpty,
                "UX-4: Mismatched scope payload must clear stale KPI and model state (got tokens='\(m2Usage.totalTokensMetric.stringValue)', models=\(m2Usage.modelRows.count))"
            )
            let reqCountAfterMismatch = summaryRequests.count
            m2Usage.update(force: false)
            pump()
            check(
                summaryRequests.count == reqCountAfterMismatch,
                "UX-4: Mismatched scope payload must update metricsKey for 15s polling backoff instead of refetching every tick"
            )

            m2Mode = .mixedSsh
            let reqCountBeforeSyncRev = summaryRequests.count
            m2Host.statusValue.remoteSyncRevision = 7
            m2Usage.update(force: false)
            pump()
            check(summaryRequests.count > reqCountBeforeSyncRev, "M2: Advancing remoteSyncRevision must trigger UsagePage.update(force: false) refetch")

            var exportedUsagePayload: [String: Any]? = nil
            saveUsageJSONTestHook = { report, _ in
                exportedUsagePayload = report
                return true
            }
            m2Usage.exportUsage()
            pump()
            check(exportedUsagePayload?["environmentId"] as? String == "ssh:demo" && exportedUsagePayload?["accountId"] as? String == "acc-remote", "M2: UsagePage exportUsage must carry active environmentId and accountId")

            // 4. 打开 UsageLogController：继承用量筛选、验证 UsageEventCard (showStatusDot == false / 混排本机标)、翻页与多页导出参数透传、快照一致性校验
            m2Usage.showLog()
            pump()
            guard let m2Log = m2Usage.logController else {
                check(false, "M2: UsagePage.showLog must open UsageLogController")
                fatalError("Unreachable")
            }
            check(m2Log.selectedEnvironmentId == "ssh:demo" && m2Log.selectedAccountId == "acc-remote", "M2: UsageLogController must inherit selected environmentId and accountId from UsagePage")
            check(!m2Log.environmentPill.isHidden && !m2Log.accountPopup.isHidden, "M2: Mixed SSH UsageLogController must show both environmentPill and accountPopup")
            check(m2Log.environmentPill.style == .headerPill && m2Log.environmentPill.pillHeight == 26 && m2Log.environmentPill.triggerButton.toolTip == nil, "M2: UsageLogController environmentPill must use .headerPill 26pt style and nil toolTip")
            let m2LogAccCell = m2Log.accountPopup.cell as? DesignPopUpCell
            check(m2LogAccCell?.visualStyle == .headerPill && m2LogAccCell?.customHeight == 26 && m2LogAccCell?.fitsSelectedTitleOnly == true && m2LogAccCell?.isActiveState == true, "M2: UsageLogController accountPopup must use .headerPill 26pt with fitsSelectedTitleOnly and active state for acc-remote")
            check(eventRequests.last?["environmentId"] as? String == "ssh:demo" && eventRequests.last?["accountId"] as? String == "acc-remote", "M2: UsageLogController initial usage_events must pass environmentId and accountId")

            // 验证多页导出参数透传 (650 条 -> limit 500 翻 2 页: offset 0 与 offset 500)
            var exportedLogPayload: [String: Any]? = nil
            saveUsageJSONTestHook = { report, _ in
                exportedLogPayload = report
                return true
            }
            let eventReqsBeforeExport = eventRequests.count
            m2Log.exportRows()
            waitUntil(step: 0.01, description: "M2 UsageLog exportRows") { exportedLogPayload != nil }
            let exportReqs = Array(eventRequests.dropFirst(eventReqsBeforeExport))
            check(exportReqs.count == 2, "M2: UsageLog exportRows for 650 rows must paginate twice (got \(exportReqs.count))")
            check(exportReqs.allSatisfy { ($0["environmentId"] as? String) == "ssh:demo" && ($0["accountId"] as? String) == "acc-remote" }, "M2: All paginated exportRows usage_events requests must carry environmentId and accountId")
            check((exportedLogPayload?["environmentId"] as? String) == "ssh:demo" && (exportedLogPayload?["accountId"] as? String) == "acc-remote", "M2: Exported UsageLog JSON must persist environmentId and accountId")
            check((exportedLogPayload?["rows"] as? [[String: Any]])?.count == 650, "M2: Exported UsageLog JSON must collect all 650 rows")

            // 切到全部环境查看混合事件卡片，并测试下一页参数透传
            if let allEnvItem = m2Log.environmentPill.buildMenu().items.first(where: { ($0.representedObject as? String) == "all" }),
               let action = allEnvItem.action {
                NSApp.sendAction(action, to: allEnvItem.target, from: allEnvItem)
                waitUntil(step: 0.01, description: "M2 UsageLog switch env to all") { !m2Log.loading }
            }
            if let allAccIdx = m2Log.accountPopup.menu?.items.firstIndex(where: { ($0.representedObject as? String) == "all" }) {
                m2Log.accountPopup.selectItem(at: allAccIdx)
                m2Log.accountChanged(m2Log.accountPopup)
                waitUntil(step: 0.01, description: "M2 UsageLog switch acc to all") { !m2Log.loading }
            }
            m2Log.nextPage()
            waitUntil(step: 0.01, description: "M2 UsageLog nextPage") { !m2Log.loading }
            check(eventRequests.last?["offset"] as? Int == 200 && eventRequests.last?["environmentId"] as? String == "all" && eventRequests.last?["accountId"] as? String == "all", "M2: UsageLog nextPage must preserve current environmentId and accountId")

            m2Log.sheet.contentView?.layoutSubtreeIfNeeded()
            if let sshCard = m2Log.tableView(m2Log.table, viewFor: nil, row: 0) as? UsageEventCard,
               let localCardInMixed = m2Log.tableView(m2Log.table, viewFor: nil, row: 1) as? UsageEventCard,
               let unattributedSshCard = m2Log.tableView(m2Log.table, viewFor: nil, row: 2) as? UsageEventCard {
                func findSshTag(in view: NSView) -> SshHostTagBadge? {
                    if let tag = view as? SshHostTagBadge { return tag }
                    for sub in view.subviews {
                        if let found = findSshTag(in: sub) { return found }
                    }
                    return nil
                }
                let sshTag = findSshTag(in: sshCard)
                let localSshTag = findSshTag(in: localCardInMixed)
                let sshLocalTag = findViewById(sshCard, "usage-event-local-tag")
                let mixedLocalTag = findViewById(localCardInMixed, "usage-event-local-tag")
                check(sshTag != nil && sshTag?.isHidden == false && sshTag?.showStatusDot == false && sshTag?.label.stringValue == "demo-ssh-host" && (sshLocalTag == nil || sshLocalTag?.isHidden == true), "M2: SSH UsageEventCard must display SshHostTagBadge(showStatusDot: false) demo-ssh-host without SSH prefix and hide local tag (got \(sshTag?.label.stringValue ?? "nil"))")
                check(!sshCard.accountLabel.isHidden && sshCard.accountLabel.stringValue == "remote@example.invalid", "M2: SSH UsageEventCard must display account_email (got \(sshCard.accountLabel.stringValue))")
                check(mixedLocalTag != nil && mixedLocalTag?.isHidden == false && (localSshTag == nil || localSshTag?.isHidden == true), "M2: Mixed-list local UsageEventCard must display UsageLocalTagBadge and hide SshHostTagBadge")
                check(!unattributedSshCard.accountLabel.isHidden && unattributedSshCard.accountLabel.stringValue == "未关联账号", "M2: Unattributed SSH UsageEventCard must display 未关联账号")
                sshCard.frame = NSRect(x: 0, y: 0, width: 640, height: 64)
                sshCard.layoutSubtreeIfNeeded()
                check(sshCard.fittingSize.height <= 64, "M2: UsageEventCard with badges must fit within 64pt row height (got \(sshCard.fittingSize.height))")
                check(sshCard.fittingSize.width <= 640, "M2: UsageEventCard with badges must fit within 640pt table width without overflow (got \(sshCard.fittingSize.width))")
            } else {
                check(false, "M2: UsageLog tableView must render UsageEventCard rows")
            }

            let pureLocalCard = UsageEventCard(frame: NSRect(x: 0, y: 0, width: 640, height: 64))
            pureLocalCard.configure(["model": "gemini-3.8-flash-n", "timestamp_seconds": 1761544267, "input_tokens": 100, "output_tokens": 20, "cached_tokens": 50, "cache_write_tokens": 0, "environment_kind": "local"], showLocalEnvironmentBadge: false)
            check(pureLocalCard.sshTag.isHidden && (findViewById(pureLocalCard, "usage-event-local-tag")?.isHidden ?? true) && pureLocalCard.accountLabel.isHidden, "M2: Pure-local UsageEventCard without email must hide sshTag, localBadge, and accountLabel")

            // 验证 UsageLogController 快照筛选一致性校验（返回环境与当前选中不一致时拦截）
            if let sshItem = m2Log.environmentPill.buildMenu().items.first(where: { ($0.representedObject as? String) == "ssh:demo" }),
               let action = sshItem.action {
                eventMismatchEnv = "local"
                NSApp.sendAction(action, to: sshItem.target, from: sshItem)
                pump()
                check(!m2Log.exportButton.isEnabled && m2Log.rows.isEmpty && m2Log.status.stringValue == L10n.t("usage.error.period_mismatch"), "M2: UsageLogController must reject mismatched returned environmentId")
                eventMismatchEnv = nil
            }

            m2Log.closeSheet()
            waitForSheetDetach(on: m2Window, description: "M2 mixed UsageLogController to detach")

            // 5. 切回 all 与无 SSH 报表后，首张卡正上方上下文栏自动重新隐藏
            m2Mode = .pureLocal
            if let allAccIdx = m2Usage.accountPopup.menu?.items.firstIndex(where: { ($0.representedObject as? String) == "all" }) {
                m2Usage.accountPopup.selectItem(at: allAccIdx)
                m2Usage.accountChanged(m2Usage.accountPopup)
            }
            m2Usage.applyExternalFilter(environmentId: "all")
            waitUntil(step: 0.01, description: "M2 return to pure-local report") { !m2Usage.loading && m2Usage.scopeButton.isHidden }
            check(m2Usage.scopeButton.isHidden == true && m2Usage.contextBarRow.isHidden == true && m2Usage.environmentPill.isHidden == true && m2Usage.shareNoteLabel.isHidden == true && m2Usage.accountPopup.isHidden == true && m2Usage.effortModeSegment.isHidden == true, "M2: Returning to pure-local single-account report must hide scopeButton, contextBarRow, environmentPill, shareNoteLabel, accountPopup, and effortModeSegment again")
            check(abs(((m2Usage.view as? StickyHeaderScrollView)?.headerHost.frame.height ?? 0) - 52.0) <= 0.5, "M2: Returning to pure-local report must keep sticky header at 52pt")
        }

        // UsagePage & UsageLogController: Token card bottom context chips (<=2 SSH inline, >=3 SSH [+N 台] overflow), fitsSelectedTitleOnly accountPopup, unattributed option & zero-record notice
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let u3Host = Assistant(state: state.appendingPathComponent("usage-v12-filter-polish"))
            u3Host.configuration = try ConfigurationStore(state: u3Host.state)
            u3Host.bridge = BackendBridge(resources: state, state: u3Host.state)
            u3Host.reachable = true
            u3Host.cachedAccounts = [
                ["id": "acc-local", "name": "Local", "email": "local@example.invalid", "subscription_tier": "PRO"],
                ["id": "acc-remote", "name": "Remote", "email": "remote@example.invalid", "subscription_tier": "FREE"]
            ]
            u3Host.statusValue = LiveStatus([
                "mode": "connected",
                "running": true,
                "runningChannel": "stable",
                "remoteSyncRevision": 1
            ])
            let u3Window = makeHeadlessHostWindow(width: 920, height: 640)
            u3Host.window = u3Window
            defer {
                u3PageCleanup: do {
                    u3Host.bridge.fixtureReply = nil
                    u3Host.window = nil
                    u3Window.orderOut(nil)
                }
            }

            var envCountMode = 2
            var unavailableNoticeCheck = false
            var summaryCalls: [[String: Any]] = []
            var eventCalls: [[String: Any]] = []

            let buildEnvs: () -> [[String: Any]] = {
                var list: [[String: Any]] = [
                    ["id": "all", "kind": "all", "label": "全部环境", "online": true, "total_tokens": 25_000, "request_count": 5],
                    ["id": "local", "kind": "local", "label": "本机", "online": true, "total_tokens": 10_000, "request_count": 2]
                ]
                if envCountMode == 2 {
                    list.append(["id": "ssh:demo", "kind": "ssh", "label": "demo-ssh-host", "online": true, "total_tokens": 15_000, "request_count": 3])
                } else {
                    for i in 1...5 {
                        list.append(["id": "ssh:demo\(i)", "kind": "ssh", "label": "demo-ssh-\(i)", "online": true, "total_tokens": 3_000, "request_count": 1])
                    }
                }
                return list
            }
            let buildAccs: () -> [[String: Any]] = {
                [
                    ["id": "all", "email": "全部账号", "label": "全部账号", "total_tokens": 25_000, "request_count": 5],
                    ["id": "acc-local", "email": "local@example.invalid", "label": "local@example.invalid", "total_tokens": 10_000, "request_count": 2],
                    ["id": "acc-remote", "email": "remote@example.invalid", "label": "remote@example.invalid", "total_tokens": 0, "request_count": 0]
                ]
            }

            u3Host.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "usage_summary" {
                    summaryCalls.append(payload)
                    let reqPeriod = payload["period"] as? String ?? "today"
                    let reqEnv = payload["environmentId"] as? String ?? "all"
                    let reqAcc = payload["accountId"] as? String ?? "all"
                    let envs = buildEnvs()
                    let accs = buildAccs()
                    let isUnattr = reqAcc == "unattributed"
                    let isAccInSshZero = reqEnv == "ssh:demo" && reqAcc == "acc-local"
                    let tokens = isUnattr ? 15_000 : (isAccInSshZero ? 0 : 25_000)
                    let reqs = isUnattr ? 3 : (isAccInSshZero ? 0 : 5)
                    let availability = unavailableNoticeCheck ? "unavailable" : "available"
                    return [
                        "ok": true,
                        "period": reqPeriod,
                        "snapshotId": "u3-snap-\(reqEnv)-\(reqAcc)-\(envCountMode)-\(availability)",
                        "selectedEnvironmentId": reqEnv,
                        "selectedAccountId": reqAcc,
                        "unattributedRequests": 3,
                        "unattributedTokens": 15_000,
                        "availableEnvironments": envs,
                        "availableAccounts": accs,
                        "environmentBreakdown": [
                            "local_tokens": 10_000,
                            "ssh_tokens": 15_000,
                            "local_requests": 2,
                            "ssh_requests": 3,
                            "local_share_pct": 40,
                            "ssh_share_pct": 60,
                            "has_ssh_data": true,
                            "offline_ssh_hosts": []
                        ],
                        "summary": [
                            "availability": availability,
                            "totalTokens": tokens,
                            "promptTokens": tokens,
                            "candidatesTokens": 0,
                            "cachedTokens": 0,
                            "cacheWriteTokens": 0,
                            "requestCount": reqs,
                            "estimatedUsd": isAccInSshZero ? 0.0 : 0.12,
                            "unattributedRequests": 3,
                            "unattributedTokens": 15_000
                        ],
                        "byModel": [],
                        "hourly": [],
                        "daily": [],
                        "generatedAt": Int(Date().timeIntervalSince1970)
                    ]
                }
                if cmd == "usage_events" {
                    eventCalls.append(payload)
                    let reqPeriod = payload["period"] as? String ?? "today"
                    let reqEnv = payload["environmentId"] as? String ?? "all"
                    let reqAcc = payload["accountId"] as? String ?? "all"
                    let rows: [[String: Any]] = reqAcc == "unattributed" ? [
                        [
                            "model": "gemini-3.8-flash-n",
                            "timestamp_seconds": Int(Date().timeIntervalSince1970) - 60,
                            "input_tokens": 5_000,
                            "output_tokens": 0,
                            "cached_tokens": 0,
                            "cache_write_tokens": 0,
                            "total_tokens": 5_000,
                            "environment_kind": "ssh",
                            "environment_id": "ssh:demo",
                            "environment_label": "demo-ssh-host",
                            "account_confidence": "unknown"
                        ]
                    ] : []
                    return [
                        "ok": true,
                        "snapshot_id": "u3-ev-snap",
                        "generated_at": Int(Date().timeIntervalSince1970),
                        "period": reqPeriod,
                        "selectedEnvironmentId": reqEnv,
                        "selectedAccountId": reqAcc,
                        "scope": "",
                        "total": rows.count,
                        "rows": rows,
                        "availableEnvironments": buildEnvs(),
                        "availableAccounts": buildAccs()
                    ]
                }
                return ["ok": true]
            }

            let u3Page = UsagePage(app: u3Host)
            _ = u3Page.view
            u3Host.usagePage = u3Page
            u3Window.contentView = u3Page.view
            u3Page.view.layoutSubtreeIfNeeded()
            u3Page.update(force: true)
            waitUntil(step: 0.01, description: "UsagePage v5 merged scope initial fetch") { !u3Page.loading && !u3Page.scopeButton.isHidden && !u3Page.environmentPill.isHidden && !u3Page.accountPopup.isHidden }

            // 1. 1 台 SSH 时，维持单行顶栏（contextBarRow 永久隐藏），合并作用域胶囊展示全部、菜单内含 [本机 40% / demo-ssh-host 60%] 与账号列表，彻底移除「未关联账号」选项与提示横幅
            check(u3Page.contextBarRow.isHidden, "UsagePage v1.3.1 must keep contextBarRow hidden")
            let u3ScopeTitles = u3Page.buildScopeMenu().items.map { $0.attributedTitle?.string ?? $0.title }
            check(u3ScopeTitles.contains { $0.contains("本机") && $0.contains("40%") }, "UsagePage scopeButton menu must include 本机 40%: \(u3ScopeTitles)")
            check(u3ScopeTitles.contains { $0.contains("demo-ssh-host") && $0.contains("60%") } && u3ScopeTitles.allSatisfy { !$0.contains("SSH:") }, "UsagePage scopeButton menu must list clean hostname demo-ssh-host with 60% without SSH prefix: \(u3ScopeTitles)")
            check(u3Page.scopeButton.title == L10n.t("ssh.scope.all", fallback: "全部") && !u3Page.scopeButton.isActiveState, "UsagePage scopeButton must show pure 全部 when unfiltered (got '\(u3Page.scopeButton.title)')")
            check(u3Page.environmentPill.style == .headerPill && u3Page.environmentPill.pillHeight == 26 && u3Page.environmentPill.displayTitle == L10n.t("ssh.scope.all", fallback: "全部") && !u3Page.environmentPill.displayTitle.contains("100%"), "UsagePage environmentPill must use .headerPill 26pt and pure 全部 collapsed title")
            check(u3Page.shareNoteLabel.stringValue.contains("本机 40%") && u3Page.shareNoteLabel.stringValue.contains("SSH 60%"), "UsagePage shareNoteLabel must show 本机 40% · SSH 60% (got \(u3Page.shareNoteLabel.stringValue))")
            let u3AccCell = u3Page.accountPopup.cell as? DesignPopUpCell
            check(u3Page.accountPopup.controlSize == .regular && u3AccCell != nil, "UsagePage accountPopup must use .regular size and DesignPopUpCell")
            check(u3AccCell?.visualStyle == .headerPill && u3AccCell?.customHeight == 26 && u3AccCell?.fitsSelectedTitleOnly == true && u3AccCell?.isActiveState == false && u3Page.accountPopup.toolTip == nil, "UsagePage accountPopup must use .headerPill 26pt DesignPopUpCell with fitsSelectedTitleOnly, inactive default state, and nil toolTip")
            check(u3Page.accountPopup.constraints.first(where: { $0.identifier == "design-control-height" })?.constant == 26, "UsagePage accountPopup design-control-height constraint must be 26")
            check(u3Page.accountPopup.constraints.first(where: { $0.identifier == "usage-popup-max-width" })?.constant == 210, "UsagePage accountPopup maxWidth constraint must be 210")
            check(u3Page.accountPopup.subviews.contains { $0 is DesignPopUpHoverOverlay }, "UsagePage accountPopup must attach DesignPopUpHoverOverlay")
            let u3AccountIds = (u3Page.accountPopup.menu?.items ?? []).compactMap { $0.representedObject as? String }
            check(u3AccountIds == ["all", "acc-local", "acc-remote"] && !u3Page.accountPopup.itemTitles.contains(L10n.t("usage.account.unattributed")), "UsagePage accountPopup must only include all and real accounts, never unattributed even when unattributedRequests > 0 (got \(u3AccountIds))")

            // 2. 选中 ssh:demo 并切换 accountPopup 到 acc-local -> 激活态切换正常，且无任何未关联引导提示条
            if let sshItem = u3Page.environmentPill.buildMenu().items.first(where: { ($0.representedObject as? String) == "ssh:demo" }),
               let action = sshItem.action {
                NSApp.sendAction(action, to: sshItem.target, from: sshItem)
            } else {
                check(false, "UsagePage environmentPill menu must contain ssh:demo")
            }
            if let localAccIdx = u3Page.accountPopup.menu?.items.firstIndex(where: { ($0.representedObject as? String) == "acc-local" }) {
                u3Page.accountPopup.selectItem(at: localAccIdx)
                u3Page.accountChanged(u3Page.accountPopup)
            } else {
                check(false, "UsagePage accountPopup must contain acc-local")
            }
            waitUntil(step: 0.01, description: "UsagePage ssh:demo + acc-local filter") { !u3Page.loading && u3Page.selectedAccountId == "acc-local" && u3Page.selectedEnvironmentId == "ssh:demo" }
            check((u3Page.accountPopup.cell as? DesignPopUpCell)?.isActiveState == true, "UsagePage accountPopup selecting acc-local must set isActiveState = true")
            check(!allTextValues(u3Page.view).contains { $0.contains("未关联") }, "UsagePage must not render any unattributed notice banner")

            // 3. 验证历史遗留 "unattributed" 传入 syncAccountPopup / UsagePage / UsageLogController 时自动归一化回 "all"，且单真实账号 + unattributedRequests > 0 时隐藏 accountPopup
            let legacyPopup = NSPopUpButton(frame: .zero, pullsDown: false)
            let normalizedLegacyId = UsageFilterSupport.syncAccountPopup(
                legacyPopup,
                accounts: buildAccs(),
                selectedId: "unattributed",
                allTitle: L10n.t("usage.account.all")
            )
            let legacyCell = legacyPopup.cell as? DesignPopUpCell
            let legacyPopupIds = (legacyPopup.menu?.items ?? []).compactMap { $0.representedObject as? String }
            check(normalizedLegacyId == "all" && legacyCell?.visualStyle == .headerPill && legacyCell?.customHeight == 26 && legacyCell?.fitsSelectedTitleOnly == true && legacyCell?.isActiveState == false, "UsageFilterSupport.syncAccountPopup must normalize legacy unattributed to all and configure .headerPill 26pt cell")
            check(legacyPopupIds == ["all", "acc-local", "acc-remote"] && !legacyPopup.itemTitles.contains(L10n.t("usage.account.unattributed")), "UsageFilterSupport.syncAccountPopup must exclude unattributed item")

            u3Host.usageSelectedAccount = "unattributed"
            let legacyUsagePage = UsagePage(app: u3Host)
            check(legacyUsagePage.selectedAccountId == "all" && u3Host.usageSelectedAccount == "all", "UsagePage init must normalize legacy usageSelectedAccount=unattributed back to all")
            let singleRealPopup = NSPopUpButton(frame: .zero, pullsDown: false)
            _ = UsageFilterSupport.syncAccountPopup(
                singleRealPopup,
                accounts: [
                    ["id": "all", "email": "全部账号", "label": "全部账号"],
                    ["id": "acc-local", "email": "local@example.invalid", "label": "local@example.invalid"],
                    ["id": "unattributed", "email": "未关联账号", "label": "未关联账号"]
                ],
                selectedId: "unattributed",
                allTitle: L10n.t("usage.account.all")
            )
            let singleRealIds = (singleRealPopup.menu?.items ?? []).compactMap { $0.representedObject as? String }
            check(singleRealIds == ["all", "acc-local"], "syncAccountPopup must strip unattributed entries even if supplied in accounts payload (got \(singleRealIds))")

            // 4. availability == unavailable 时仍保持正常不可用态，无任何未关联提示
            if let allAccIdx = u3Page.accountPopup.menu?.items.firstIndex(where: { ($0.representedObject as? String) == "all" }) {
                unavailableNoticeCheck = true
                u3Page.accountPopup.selectItem(at: allAccIdx)
                u3Page.accountChanged(u3Page.accountPopup)
                u3Page.update(force: true)
                waitUntil(step: 0.01, description: "UsagePage unavailable state") { !u3Page.loading && u3Page.totalTokensMetric.stringValue == "—" }
                unavailableNoticeCheck = false
            }

            // 5. >= 3 台 SSH 时：EnvironmentContextPill 分组菜单列出全部 5 台 SSH 主机并支持选中第 4 台激活高亮
            envCountMode = 6
            u3Page.applyExternalFilter(environmentId: "all")
            u3Page.fetch(force: true, interruptInFlight: true)
            waitUntil(step: 0.01, description: "UsagePage >=3 SSH grouped pill") {
                !u3Page.loading
                    && u3Page.selectedAccountId == "all"
                    && u3Page.environmentPill.items.filter { $0.kind == .ssh }.count == 5
            }
            let multiPillMenu = u3Page.environmentPill.buildMenu()
            let multiPillTitles = multiPillMenu.items.map { $0.attributedTitle?.string ?? $0.title }
            check(multiPillTitles.contains(L10n.t("ssh.picker.group.online", fallback: "在线 SSH")), "UsagePage >=3 SSH menu must include online section header: \(multiPillTitles)")
            check((1...5).allSatisfy { idx in multiPillTitles.contains { $0.contains("demo-ssh-\(idx)") } }, "UsagePage >=3 SSH menu must list all 5 SSH hosts cleanly: \(multiPillTitles)")
            u3Page.applyExternalFilter(environmentId: "ssh:demo4")
            waitUntil(step: 0.01, description: "UsagePage 4th SSH host selected") {
                !u3Page.loading && u3Page.selectedEnvironmentId == "ssh:demo4"
            }
            check(u3Page.environmentPill.selectedScope == .remote(environmentId: "ssh:demo4") && u3Page.environmentPill.isActive, "UsagePage selecting ssh:demo4 must activate environmentPill with selectedScope == .remote(ssh:demo4)")

            // 6. 打开 UsageLogController 验证 EnvironmentContextPill (.headerPill 26pt) 与 accountPopup (.headerPill 26pt / fitsSelectedTitleOnly)、以及传入历史 "unattributed" 归一化回 "all"
            let legacyLog = UsageLogController(app: u3Host, period: "today", environmentId: "ssh:demo4", accountId: "unattributed")
            check(legacyLog.selectedAccountId == "all", "UsageLogController init must normalize legacy accountId=unattributed back to all")
            let legacyLogAccIds = (legacyLog.accountPopup.menu?.items ?? []).compactMap { $0.representedObject as? String }
            check(legacyLogAccIds == ["all", "acc-local", "acc-remote"] && !legacyLog.accountPopup.itemTitles.contains(L10n.t("usage.account.unattributed")), "UsageLogController accountPopup must exclude unattributed (got \(legacyLogAccIds))")
            legacyLog.show(in: u3Window) {}
            waitUntil(step: 0.01, description: "UsageLogController normalized fetch") { !legacyLog.loading }
            check(legacyLog.environmentPill.style == .headerPill && legacyLog.environmentPill.pillHeight == 26, "UsageLogController environmentPill must use .headerPill 26pt")
            let u3LogAccCell = legacyLog.accountPopup.cell as? DesignPopUpCell
            check(legacyLog.accountPopup.controlSize == .regular && u3LogAccCell?.visualStyle == .headerPill && u3LogAccCell?.customHeight == 26 && u3LogAccCell?.fitsSelectedTitleOnly == true && u3LogAccCell?.isActiveState == false, "UsageLogController accountPopup must use .headerPill 26pt DesignPopUpCell with fitsSelectedTitleOnly and inactive state for all")
            check(legacyLog.accountPopup.constraints.first(where: { $0.identifier == "design-control-height" })?.constant == 26, "UsageLogController accountPopup design-control-height must be 26")
            check(eventCalls.last?["accountId"] as? String == "all", "UsageLogController normalized from unattributed must query usage_events with accountId=all")
            legacyLog.closeSheet()
            waitForSheetDetach(on: u3Window, description: "UsageLogController normalized sheet detach")
        }

        // MenuPanelController Tab 0 (Usage): 条件显隐环境切换栏（无账号选择器、<=3 紧凑分段 / >3 玻璃下拉、396pt 宽度与英文零泄漏、主窗口环境同步）
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let m4Host = Assistant(state: state.appendingPathComponent("menu-usage-env-filter"))
            m4Host.configuration = try ConfigurationStore(state: m4Host.state)
            m4Host.bridge = BackendBridge(resources: state, state: m4Host.state)
            m4Host.reachable = true
            m4Host.statusValue = LiveStatus([
                "mode": "connected",
                "running": true,
                "runningChannel": "stable",
                "remoteSyncRevision": 1
            ])
            defer {
                m4Host.bridge.fixtureReply = nil
                m4Host.window?.orderOut(nil)
            }

            enum M4EnvMode { case pureLocal, oneSsh, multiSsh }
            var m4Mode: M4EnvMode = .pureLocal
            var m4SummaryCalls: [[String: Any]] = []

            m4Host.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "usage_summary" {
                    m4SummaryCalls.append(payload)
                    let reqPeriod = payload["period"] as? String ?? "today"
                    let reqEnv = payload["environmentId"] as? String ?? "all"
                    switch m4Mode {
                    case .pureLocal:
                        return [
                            "ok": true,
                            "period": reqPeriod,
                            "snapshotId": "m4-local-\(reqPeriod)-\(reqEnv)",
                            "selectedEnvironmentId": reqEnv,
                            "selectedAccountId": "all",
                            "availableEnvironments": [
                                ["id": "all", "kind": "all", "label": "全部环境", "online": true, "total_tokens": 100_000, "request_count": 4],
                                ["id": "local", "kind": "local", "label": "本机", "online": true, "total_tokens": 100_000, "request_count": 4]
                            ],
                            "environmentBreakdown": [
                                "local_tokens": 100_000,
                                "ssh_tokens": 0,
                                "has_ssh_data": false
                            ],
                            "summary": [
                                "availability": "available",
                                "totalTokens": 100_000,
                                "promptTokens": 80_000,
                                "candidatesTokens": 20_000,
                                "cachedTokens": 0,
                                "cacheWriteTokens": 0,
                                "requestCount": 4,
                                "estimatedUsd": 0.45
                            ],
                            "byModel": [["model": "gemini-3.8-flash-n", "totalTokens": 100_000, "requestCount": 4, "estimatedUsd": 0.45, "priced": true]],
                            "todayHourly": [],
                            "dailyTrends": []
                        ]
                    case .oneSsh:
                        let isSsh = (reqEnv == "ssh:very-long-remote-dev-hostname-oracle-phx.internal")
                        let isLocal = (reqEnv == "local")
                        let tokens = isSsh ? 91_200 : (isLocal ? 100_000 : 191_200)
                        let reqs = isSsh ? 7 : (isLocal ? 4 : 11)
                        return [
                            "ok": true,
                            "period": reqPeriod,
                            "snapshotId": "m4-onessh-\(reqPeriod)-\(reqEnv)",
                            "selectedEnvironmentId": reqEnv,
                            "selectedAccountId": "all",
                            "availableEnvironments": [
                                ["id": "all", "kind": "all", "label": "全部环境", "online": true, "total_tokens": 191_200, "request_count": 11],
                                ["id": "local", "kind": "local", "label": "本机", "online": true, "total_tokens": 100_000, "request_count": 4],
                                ["id": "ssh:very-long-remote-dev-hostname-oracle-phx.internal", "kind": "ssh", "label": "very-long-remote-dev-hostname-oracle-phx.internal", "online": true, "total_tokens": 91_200, "request_count": 7]
                            ],
                            "environmentBreakdown": [
                                "local_tokens": 100_000,
                                "ssh_tokens": 91_200,
                                "local_share_pct": 52,
                                "ssh_share_pct": 48,
                                "has_ssh_data": true
                            ],
                            "summary": [
                                "availability": "available",
                                "totalTokens": tokens,
                                "promptTokens": tokens,
                                "candidatesTokens": 0,
                                "cachedTokens": 0,
                                "cacheWriteTokens": 0,
                                "requestCount": reqs,
                                "estimatedUsd": isSsh ? 0.04 : 0.49
                            ],
                            "byModel": [["model": "gemini-3.8-flash-n", "totalTokens": tokens, "requestCount": reqs, "estimatedUsd": isSsh ? 0.04 : 0.49, "priced": true]],
                            "todayHourly": [],
                            "dailyTrends": []
                        ]
                    case .multiSsh:
                        let isOffline = (reqEnv == "ssh:offline-demo")
                        let tokens = isOffline ? 30_000 : 221_200
                        return [
                            "ok": true,
                            "period": reqPeriod,
                            "snapshotId": "m4-multi-\(reqPeriod)-\(reqEnv)",
                            "selectedEnvironmentId": reqEnv,
                            "selectedAccountId": "all",
                            "availableEnvironments": [
                                ["id": "all", "kind": "all", "label": "全部环境", "online": true, "total_tokens": 221_200, "request_count": 13],
                                ["id": "local", "kind": "local", "label": "本机", "online": true, "total_tokens": 100_000, "request_count": 4],
                                ["id": "ssh:online-demo", "kind": "ssh", "label": "online-demo", "online": true, "total_tokens": 91_200, "request_count": 7],
                                ["id": "ssh:offline-demo", "kind": "ssh", "label": "offline-demo", "online": false, "total_tokens": 30_000, "request_count": 2]
                            ],
                            "environmentBreakdown": [
                                "local_tokens": 100_000,
                                "ssh_tokens": 121_200,
                                "local_share_pct": 45,
                                "ssh_share_pct": 55,
                                "has_ssh_data": true,
                                "offline_ssh_hosts": ["offline-demo"]
                            ],
                            "summary": [
                                "availability": "available",
                                "totalTokens": tokens,
                                "promptTokens": tokens,
                                "candidatesTokens": 0,
                                "cachedTokens": 0,
                                "cacheWriteTokens": 0,
                                "requestCount": isOffline ? 2 : 13,
                                "estimatedUsd": 0.55
                            ],
                            "byModel": [],
                            "todayHourly": [],
                            "dailyTrends": []
                        ]
                    }
                }
                return ["ok": true]
            }

            let m4Panel = MenuPanelController(app: m4Host)
            m4Host.menuPanelController = m4Panel
            _ = m4Panel.view
            m4Panel.selectTab(0, persist: false)
            m4Panel.panelWillOpen()
            waitUntil(step: 0.01, description: "MenuPanel Tab 0 pure-local fetch") { m4Host.cachedUsageReportsByPeriod["today"] != nil }
            pump()

            // 1. 纯本机模式下隐藏 contextPill 与 headerContextDivider，且零静态 tooltip；顶栏固定 424pt 与 [刷新]/[···]
            let m4PanelWin = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            m4PanelWin.contentViewController = m4Panel
            defer { m4PanelWin.orderOut(nil) }
            m4PanelWin.contentView?.layoutSubtreeIfNeeded()
            check(MenuPanelController.panelWidth == 424, "MenuPanelController.panelWidth must be 424pt (got \(MenuPanelController.panelWidth))")
            check(m4Panel.contextPill.isHidden == true && m4Panel.headerContextDivider.isHidden == true, "MenuPanel Tab 0 in pure-local mode must hide contextPill and headerContextDivider")
            let baselineRefreshX = m4Panel.headerRefreshButton.frame.minX
            let baselineMoreX = m4Panel.moreButton.frame.minX

            // 2. 存在 1 台长主机名 SSH 时：顶栏 contextPill 宽度 <= 154pt 防裁切、[刷新]/[···] 恒定原位不偏移/不遮挡、占比轻融合到 usageFooterLabel，且零静态 tooltip
            m4Mode = .oneSsh
            m4Host.fetchUsageSummary(period: "today", environmentId: "all", force: true)
            waitUntil(step: 0.01, description: "MenuPanel Tab 0 one-SSH fetch") { !m4Panel.contextPill.isHidden }
            m4Panel.view.layoutSubtreeIfNeeded()
            check(!m4Panel.contextPill.isHidden && !m4Panel.headerContextDivider.isHidden && !m4Panel.contextPill.isActive, "MenuPanel Tab 0 in default 'all' must show unscoped contextPill and headerContextDivider")
            check(m4Panel.contextPill.style == .menuHeaderPill && m4Panel.contextPill.pillHeight == 24 && m4Panel.contextPill.displayTitle == L10n.t("ssh.scope.all", fallback: "全部") && !m4Panel.contextPill.displayTitle.contains("100%") && m4Panel.contextPill.triggerButton.itemKind == .all, "MenuPanel contextPill must use .menuHeaderPill 24pt and pure 全部 collapsed title")
            check(m4Panel.contextPill.frame.width <= 154.5, "MenuPanel contextPill width must stay <= 154pt even with long hostname (got \(m4Panel.contextPill.frame.width))")
            check(!m4Panel.headerRefreshButton.isHidden && m4Panel.headerRefreshButton.alphaValue == 1.0 && m4Panel.headerRefreshButton.isEnabled && m4Panel.headerRefreshButton.frame.width == 78 && abs(m4Panel.headerRefreshButton.frame.minX - baselineRefreshX) <= 0.5, "MenuPanel headerRefreshButton must stay fixed at 78pt, opaque, and enabled")
            check(!m4Panel.moreButton.isHidden && m4Panel.moreButton.alphaValue == 1.0 && m4Panel.moreButton.isEnabled && m4Panel.moreButton.frame.width == 28 && abs(m4Panel.moreButton.frame.minX - baselineMoreX) <= 0.5, "MenuPanel moreButton must stay fixed at 28pt, opaque, and enabled")
            check(m4Panel.contextPill.frame.maxX <= m4Panel.headerRefreshButton.frame.minX + 0.5, "MenuPanel contextPill must not overlap headerRefreshButton")
            check(m4Panel.usageFooterLabel.stringValue.contains("本机 52% · SSH 48%"), "MenuPanel usageFooterLabel must include 本机 52% · SSH 48% (got \(m4Panel.usageFooterLabel.stringValue))")
            check(m4Panel.usageScopeLabel.isHidden && m4Panel.usageScopeLabel.stringValue.isEmpty, "MenuPanel normal Tab 0 state must hide duplicate usageScopeLabel line")
            let longMenuTitles = m4Panel.contextPill.buildMenu().items.map { $0.attributedTitle?.string ?? $0.title }
            check(longMenuTitles.contains { $0.contains("very-long-remote-dev-hostname-oracle-phx.internal") } && longMenuTitles.allSatisfy { !$0.contains("SSH:") && !$0.contains("SSH ·") }, "MenuPanel contextPill menu must show full clean hostname without SSH prefix: \(longMenuTitles)")
            func viewTreeHasNoTooltip(_ root: NSView) -> Bool {
                if let tip = root.toolTip, !tip.isEmpty { return false }
                return root.subviews.allSatisfy(viewTreeHasNoTooltip)
            }
            check(viewTreeHasNoTooltip(m4Panel.contextPill), "MenuPanel contextPill must have zero static tooltips")

            // 3. 切换至 SSH 环境（通过 contextPill.buildMenu() 菜单项动作）：请求不带 accountId、刷新为 91.2K、持久化 configuration、顶栏变为 active 状态、不偏移刷新按钮且不覆盖默认 all 缓存
            let allCacheSnap = m4Host.cachedUsageReportsByPeriod["today"]?["snapshotId"] as? String
            if let sshItem = m4Panel.contextPill.buildMenu().items.first(where: { ($0.representedObject as? String) == "ssh:very-long-remote-dev-hostname-oracle-phx.internal" }),
               let action = sshItem.action {
                NSApp.sendAction(action, to: sshItem.target, from: sshItem)
            } else {
                check(false, "MenuPanel contextPill menu must include ssh:very-long-remote-dev-hostname-oracle-phx.internal")
                m4Panel.selectUsageEnvironment("ssh:very-long-remote-dev-hostname-oracle-phx.internal", persist: true)
            }
            waitUntil(step: 0.01, description: "MenuPanel switch to SSH environment") { m4Host.cachedUsageReportsByPeriod["today|env=ssh:very-long-remote-dev-hostname-oracle-phx.internal|acc=all"] != nil && m4Panel.tokensTile.valueLabel.stringValue == "91.2K" }
            m4Panel.view.layoutSubtreeIfNeeded()
            check(m4SummaryCalls.last?["environmentId"] as? String == "ssh:very-long-remote-dev-hostname-oracle-phx.internal" && m4SummaryCalls.last?["accountId"] == nil, "MenuPanel environment switch must send environmentId without accountId")
            check(m4Host.configuration?.value.menuUsageEnvironmentId == "ssh:very-long-remote-dev-hostname-oracle-phx.internal", "MenuPanel environment switch must persist menuUsageEnvironmentId")
            check(m4Host.cachedUsageReportsByPeriod["today"]?["snapshotId"] as? String == allCacheSnap, "MenuPanel filtered environment fetch must preserve default all cachedUsageReportsByPeriod[today]")
            check(m4Panel.contextPill.isActive && m4Panel.contextPill.triggerButton.itemKind == .ssh && !m4Panel.contextPill.displayTitle.contains("●") && m4Panel.contextPill.frame.width <= 154.5, "MenuPanel scoped contextPill must activate with .ssh kind, clean hostname, and cap width <= 154pt (got \(m4Panel.contextPill.frame.width))")
            check(abs(m4Panel.headerRefreshButton.frame.minX - baselineRefreshX) <= 0.5 && abs(m4Panel.moreButton.frame.minX - baselineMoreX) <= 0.5, "MenuPanel [刷新] and [···] must remain fixed after selecting long SSH host")
            check(!m4Panel.usageFooterLabel.stringValue.contains("本机 52%"), "MenuPanel viewing specific online SSH env must hide share note from footer")
            check(m4Panel.usageScopeLabel.isHidden && m4Panel.usageScopeLabel.stringValue.isEmpty, "MenuPanel scoped Tab 0 state must hide duplicate usageScopeLabel line")

            // 4. 从菜单栏深链跳转到主窗口用量页时，透传当前选中的环境筛选
            m4Host.openMainWindowFromMenuPanel(tab: 0, usagePeriod: 0, usageEnvironmentId: m4Panel.selectedEnvironmentId)
            pump()
            check(m4Host.currentPage == 2 && m4Host.usagePage?.selectedEnvironmentId == "ssh:very-long-remote-dev-hostname-oracle-phx.internal" && m4Host.usagePage?.selectedAccountId == "all", "openMainWindowFromMenuPanel must carry selectedEnvironmentId to UsagePage")

            // 5. > 3 环境（多台 SSH）：contextPill 弹出分组 NSMenu，选中离线主机在页脚显示「离线快照」
            m4Panel.selectUsageEnvironment("all", persist: true)
            m4Mode = .multiSsh
            m4Host.fetchUsageSummary(period: "today", environmentId: "all", force: true)
            waitUntil(step: 0.01, description: "MenuPanel >3 environments grouped pill menu") { m4Panel.contextPill.buildMenu().items.contains { ($0.representedObject as? String) == "ssh:offline-demo" } }
            check(!m4Panel.contextPill.isHidden, "MenuPanel Tab 0 with >3 environments must show contextPill")
            if let offlineItem = m4Panel.contextPill.buildMenu().items.first(where: { ($0.representedObject as? String) == "ssh:offline-demo" }),
               let action = offlineItem.action {
                NSApp.sendAction(action, to: offlineItem.target, from: offlineItem)
                waitUntil(step: 0.01, description: "MenuPanel select offline SSH host") { m4Panel.usageFooterLabel.stringValue.contains(L10n.t("menu_panel.env.offline_hint")) }
                check(m4Panel.usageFooterLabel.stringValue.contains("离线快照"), "MenuPanel selecting offline SSH host must display 离线快照 in usageFooterLabel (got \(m4Panel.usageFooterLabel.stringValue))")
                check(m4Panel.usageScopeLabel.isHidden, "MenuPanel offline SSH state must hide duplicate usageScopeLabel line")
            } else {
                check(false, "MenuPanel contextPill menu must include ssh:offline-demo")
            }

            // 6. 英文语言验证：无中文泄漏且面板内容不溢出
            L10n.shared.setLanguage("en", notify: false)
            m4Panel.selectUsageEnvironment("all", persist: true)
            m4Mode = .oneSsh
            let m4PanelEn = MenuPanelController(app: m4Host)
            m4Host.menuPanelController = m4PanelEn
            _ = m4PanelEn.view
            m4PanelEn.panelWillOpen()
            m4Host.fetchUsageSummary(period: "today", environmentId: "all", force: true)
            waitUntil(step: 0.01, description: "MenuPanel English one-SSH layout") { m4PanelEn.usageFooterLabel.stringValue.contains("Local 52%") }
            m4PanelEn.view.layoutSubtreeIfNeeded()
            let m4EnMenuTitles = m4PanelEn.contextPill.buildMenu().items.map { $0.attributedTitle?.string ?? $0.title }
            let m4EnTexts = allTextValues(m4PanelEn.view) + m4EnMenuTitles
            let m4EnLeaks = m4EnTexts.filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil }
            check(m4EnLeaks.isEmpty, "English MenuPanel must contain zero Chinese characters: \(m4EnLeaks)")

            // 7. 恢复中文并验证无 SSH 纯本机回退时自动清回 all 并隐藏 contextPill 与竖线
            L10n.shared.setLanguage("zh-Hans", notify: false)
            m4Host.menuPanelController = m4Panel
            m4Panel.selectUsageEnvironment("ssh:offline-demo", persist: true)
            waitUntil(step: 0.01, description: "MenuPanel select stale ssh before fallback") { m4Panel.selectedEnvironmentId == "ssh:offline-demo" }
            m4Mode = .pureLocal
            m4Host.fetchUsageSummary(period: "today", environmentId: "ssh:offline-demo", force: true)
            waitUntil(step: 0.01, description: "MenuPanel stale SSH auto-fallback to all") { m4Panel.selectedEnvironmentId == "all" && m4Panel.contextPill.isHidden }
            check(m4Panel.selectedEnvironmentId == "all" && m4Panel.contextPill.isHidden && m4Panel.headerContextDivider.isHidden, "MenuPanel must auto-fallback stale SSH selection to all and hide contextPill and divider on pure-local report")
            check(viewTreeHasNoTooltip(m4Panel.view), "MenuPanel in pure-local mode must leave zero static tooltips")
        }

        // Antigravity System Proxy: SystemProxyResolver + ConfigurationStore + PreferencesController UI
        do {
            defer {
                SystemProxyResolver.testSystemProxySettingsOverride = nil
                SystemProxyResolver.testRunningProxyStateOverride = nil
                L10n.shared.setLanguage("zh-Hans", notify: false)
            }

            // 1. SystemProxyResolver parsing & environment generation
            let httpHttpsRaw: [String: Any] = [
                kCFNetworkProxiesHTTPEnable as String: 1,
                kCFNetworkProxiesHTTPProxy as String: "127.0.0.1",
                kCFNetworkProxiesHTTPPort as String: 7890,
                kCFNetworkProxiesHTTPSEnable as String: 1,
                kCFNetworkProxiesHTTPSProxy as String: "127.0.0.1",
                kCFNetworkProxiesHTTPSPort as String: 7891,
                kCFNetworkProxiesExceptionsList as String: ["*.local", "169.254/16", "127.0.0.1", "localhost"]
            ]
            let snapHttpHttps = SystemProxyResolver.readSystemProxySnapshot(rawSettings: httpHttpsRaw)
            check(snapHttpHttps.httpUrl == "http://127.0.0.1:7890", "SystemProxyResolver must parse HTTP proxy URL (got \(String(describing: snapHttpHttps.httpUrl)))")
            check(snapHttpHttps.httpsUrl == "http://127.0.0.1:7891", "SystemProxyResolver must parse HTTPS proxy URL (got \(String(describing: snapHttpHttps.httpsUrl)))")
            let resSystemActive = SystemProxyResolver.resolve(mode: .system, manualUrl: "", snapshot: snapHttpHttps)
            if case .active(let httpUrl, let httpsUrl, let noProxy, let displayUrl) = resSystemActive {
                check(httpUrl == "http://127.0.0.1:7890", "System resolution httpUrl mismatch: \(httpUrl)")
                check(httpsUrl == "http://127.0.0.1:7891", "System resolution httpsUrl mismatch: \(httpsUrl)")
                check(!displayUrl.isEmpty, "System resolution displayUrl must not be empty")
                let noProxyParts = noProxy.split(separator: ",").map { String($0) }
                check(noProxyParts.prefix(3) == ["127.0.0.1", "localhost", "::1"], "NO_PROXY must always start with mandatory loopback exclusions (got \(noProxy))")
                check(noProxyParts.contains("*.local") && noProxyParts.contains("169.254/16"), "NO_PROXY must merge macOS ExceptionsList (got \(noProxy))")
                check(Set(noProxyParts).count == noProxyParts.count, "NO_PROXY must deduplicate entries (got \(noProxy))")
            } else {
                check(false, "Expected .active for HTTP+HTTPS system proxy, got \(resSystemActive)")
            }
            let launchEnv = SystemProxyResolver.launchEnvironment(for: resSystemActive)
            check(launchEnv["HTTP_PROXY"] == "http://127.0.0.1:7890" && launchEnv["http_proxy"] == "http://127.0.0.1:7890", "launchEnvironment must set HTTP_PROXY and http_proxy")
            check(launchEnv["HTTPS_PROXY"] == "http://127.0.0.1:7891" && launchEnv["https_proxy"] == "http://127.0.0.1:7891", "launchEnvironment must set HTTPS_PROXY and https_proxy")
            check(launchEnv["NO_PROXY"]?.hasPrefix("127.0.0.1,localhost,::1") == true && launchEnv["no_proxy"] == launchEnv["NO_PROXY"], "launchEnvironment must set NO_PROXY and no_proxy with loopback bypass")
            check(launchEnv["NODE_USE_ENV_PROXY"] == "1", "launchEnvironment must set NODE_USE_ENV_PROXY=1")
            check(SystemProxyResolver.launchEnvironment(for: .disabled).isEmpty, "Disabled proxy resolution must yield empty launchEnvironment")

            let pacRaw: [String: Any] = [
                kCFNetworkProxiesProxyAutoConfigEnable as String: 1,
                kCFNetworkProxiesProxyAutoConfigURLString as String: "http://127.0.0.1:8080/proxy.pac"
            ]
            let resPac = SystemProxyResolver.resolve(mode: .system, manualUrl: "", snapshot: SystemProxyResolver.readSystemProxySnapshot(rawSettings: pacRaw))
            if case .systemUnsupported(.pac(let url)) = resPac {
                check(url == "http://127.0.0.1:8080/proxy.pac", "PAC unsupported kind must preserve PAC URL")
            } else {
                check(false, "Expected .systemUnsupported(.pac), got \(resPac)")
            }
            check(SystemProxyResolver.launchEnvironment(for: resPac).isEmpty, "Unsupported PAC resolution must yield empty launchEnvironment")

            let socksRaw: [String: Any] = [
                kCFNetworkProxiesSOCKSEnable as String: 1,
                kCFNetworkProxiesSOCKSProxy as String: "127.0.0.1",
                kCFNetworkProxiesSOCKSPort as String: 1080
            ]
            let resSocks = SystemProxyResolver.resolve(mode: .system, manualUrl: "", snapshot: SystemProxyResolver.readSystemProxySnapshot(rawSettings: socksRaw))
            if case .systemUnsupported(.socksOnly(let url)) = resSocks {
                check(url.contains("127.0.0.1") && url.contains("1080"), "SOCKS-only unsupported kind must include host/port (got \(url))")
            } else {
                check(false, "Expected .systemUnsupported(.socksOnly), got \(resSocks)")
            }

            let resEmpty = SystemProxyResolver.resolve(mode: .system, manualUrl: "", snapshot: SystemProxyResolver.readSystemProxySnapshot(rawSettings: [:]))
            check(resEmpty == .systemNotConfigured, "Empty system proxy settings must resolve to .systemNotConfigured (got \(resEmpty))")

            // 2. normalizeManualProxyUrl validation
            if case .success(let norm1) = SystemProxyResolver.normalizeManualProxyUrl("http://127.0.0.1:7222") {
                check(norm1 == "http://127.0.0.1:7222", "Valid http URL must normalize cleanly")
            } else {
                check(false, "Expected http://127.0.0.1:7222 to succeed")
            }
            if case .success(let norm2) = SystemProxyResolver.normalizeManualProxyUrl("  127.0.0.1:7890  ") {
                check(norm2 == "http://127.0.0.1:7890", "Bare host:port must normalize to http://host:port (got \(norm2))")
            } else {
                check(false, "Expected bare 127.0.0.1:7890 to succeed")
            }
            if case .success(let norm3) = SystemProxyResolver.normalizeManualProxyUrl("https://proxy.local:8443") {
                check(norm3 == "https://proxy.local:8443", "Valid https URL must normalize cleanly")
            } else {
                check(false, "Expected https://proxy.local:8443 to succeed")
            }
            for invalidInput in [
                "socks5://127.0.0.1:1080",
                "javascript:1234",
                "data:1234",
                "ws:127.0.0.1:8080",
                "socks5h:127.0.0.1:1080",
                "http:7890",
                "https:8443",
                "http://127.0.0.1:7890\u{0000}",
                "http://127.0.0.1:7890\u{001F}",
                "not a url",
                "http://127.0.0.1:99999",
                "",
            ] {
                if case .success(let unexpected) = SystemProxyResolver.normalizeManualProxyUrl(invalidInput) {
                    check(false, "Invalid manual proxy '\(invalidInput)' must fail validation (unexpectedly got \(unexpected))")
                }
            }
            check(SshEnvironmentResolver.cleanHostLabel("SSH - prod-01 (Offline)") == "prod-01", "cleanHostLabel must strip SSH - prefix and (Offline) suffix")
            check(SshEnvironmentResolver.cleanHostLabel("host: gpu-02（离线）") == "gpu-02", "cleanHostLabel must strip host: prefix and Chinese offline suffix")
            check(SshEnvironmentResolver.cleanHostLabel("ssh") == "", "cleanHostLabel must return empty for bare ssh")
            check(SshEnvironmentResolver.cleanHostLabel("ssh-demo") == "ssh-demo", "cleanHostLabel must preserve hyphenated hostnames like ssh-demo")

            // 3. ConfigurationStore round-trip persistence
            let proxyStateDir = state.appendingPathComponent("proxy-config-test", isDirectory: true)
            try? FileManager.default.removeItem(at: proxyStateDir)
            let store1 = try ConfigurationStore(state: proxyStateDir)
            check(store1.value.antigravityProxyMode == "off" && store1.value.antigravityProxyManualUrl == "", "Fresh ConfigurationStore must default proxy mode to off and manualUrl to empty")
            store1.value.antigravityProxyMode = "manual"
            store1.value.antigravityProxyManualUrl = "http://127.0.0.1:7890"
            try store1.save()
            let store2 = try ConfigurationStore(state: proxyStateDir)
            check(store2.value.antigravityProxyMode == "manual" && store2.value.antigravityProxyManualUrl == "http://127.0.0.1:7890", "ConfigurationStore must round-trip antigravityProxyMode and antigravityProxyManualUrl")

            // 4. PreferencesController UI controls in zh-Hans & en
            let previousProxyCredStore = SystemProxyResolver.credentialStore
            let proxyCredStore = InMemoryProxyCredentialStore()
            SystemProxyResolver.credentialStore = proxyCredStore
            defer { SystemProxyResolver.credentialStore = previousProxyCredStore }
            let proxyUiStateDir = state.appendingPathComponent("proxy-ui-test", isDirectory: true)
            try? FileManager.default.removeItem(at: proxyUiStateDir)
            let proxyHost = Assistant(state: proxyUiStateDir)
            proxyHost.configuration = try ConfigurationStore(state: proxyUiStateDir)
            proxyHost.configuration.value.navigationVersion = 6
            proxyHost.configuration.value.appLanguage = "zh-Hans"
            proxyHost.bridge = BackendBridge(resources: state, state: proxyUiStateDir)
            proxyHost.reachable = true
            proxyHost.statusValue = LiveStatus(fixtureStatus)
            var proxySetCalls: [[String: Any]] = []
            proxyHost.bridge.fixtureReply = { payload in
                if (payload["command"] as? String) == "proxy_set" {
                    proxySetCalls.append(payload)
                    return ["ok": true]
                }
                return ["ok": true]
            }

            L10n.shared.setLanguage("zh-Hans", notify: false)
            SystemProxyResolver.testSystemProxySettingsOverride = [:]
            SystemProxyResolver.testRunningProxyStateOverride = .notRunning

            let prefs = PreferencesController(app: proxyHost)
            check(prefs.proxyModePopup.numberOfItems == 3, "proxyModePopup must have 3 options (off/system/manual)")
            check(prefs.proxyModePopup.itemTitles == ["关闭", "跟随系统代理", "手动指定"], "proxyModePopup zh-Hans titles mismatch: \(prefs.proxyModePopup.itemTitles)")
            check((prefs.proxyModePopup.selectedItem?.representedObject as? String) == "off", "Initial proxyModePopup must select off")
            check((prefs.proxyModePopup.cell as? DesignPopUpCell)?.fitsSelectedTitleOnly == true, "Settings proxyModePopup must tightly fit selected option per Apple macOS HIG")
            let offProxyWidth = Design.fittedPopUpWidth(prefs.proxyModePopup)
            check(offProxyWidth >= 60 && offProxyWidth <= 72, "Selected '关闭' proxyModePopup must stay compact without long trailing void (got \(offProxyWidth))")
            check(prefs.proxyManualContainer.isHidden, "proxyManualContainer must be hidden in off mode")
            check(prefs.proxyRelaunchBtn.isHidden, "proxyRelaunchBtn must be hidden in off mode")
            check(prefs.proxySubtitleLabel.stringValue.contains("TUN"), "Disabled proxy subtitle must mention no-TUN benefit")

            // Switch to system mode (empty system proxy)
            prefs.proxyModePopup.selectItem(at: 1)
            prefs.proxyModeChanged()
            pump()
            check(Design.fittedPopUpWidth(prefs.proxyModePopup) > offProxyWidth + 24, "Switching proxyModePopup to '跟随系统代理' must expand width to fit selected title")
            check(proxyHost.configuration.value.antigravityProxyMode == "system", "Selecting system mode must persist antigravityProxyMode=system")
            check(proxySetCalls.last?["mode"] as? String == "system", "Selecting system mode must sync proxy_set to backend")
            check(prefs.proxyManualContainer.isHidden, "proxyManualContainer must remain hidden in system mode")
            check(prefs.proxyRelaunchBtn.isHidden, "proxyRelaunchBtn must remain hidden when system proxy not configured")
            check(prefs.proxySubtitleLabel.stringValue.contains("未检测到"), "Empty system proxy must show not-configured hint")

            // PAC unsupported state
            SystemProxyResolver.testSystemProxySettingsOverride = pacRaw
            prefs.update()
            check(prefs.proxyRelaunchBtn.isHidden && prefs.proxySubtitleLabel.stringValue.contains("PAC"), "PAC state must explain Go backend PAC limitation and hide relaunch button")

            // SOCKS-only unsupported state
            SystemProxyResolver.testSystemProxySettingsOverride = socksRaw
            prefs.update()
            check(prefs.proxyRelaunchBtn.isHidden && prefs.proxySubtitleLabel.stringValue.contains("SOCKS5"), "SOCKS-only state must explain SOCKS5 limitation and hide relaunch button")

            // Active system proxy + notRunning / matched / missing / mismatch / overriddenByShell
            SystemProxyResolver.testSystemProxySettingsOverride = httpHttpsRaw
            SystemProxyResolver.testRunningProxyStateOverride = .notRunning
            prefs.update()
            check(prefs.proxyRelaunchBtn.isHidden && prefs.proxySubtitleLabel.stringValue.contains("下次通过 GravityBox 启动生效"), "Active + notRunning must show next-launch subtitle and hide relaunch button")

            SystemProxyResolver.testRunningProxyStateOverride = .matched(activeUrl: "http://127.0.0.1:7891")
            prefs.update()
            check(prefs.proxyRelaunchBtn.isHidden && prefs.proxySubtitleLabel.stringValue.contains("当前生效") && prefs.proxySubtitleLabel.stringValue.contains("7891"), "Active + matched must show active URL and hide relaunch button")

            SystemProxyResolver.testRunningProxyStateOverride = .missing
            prefs.update()
            check(!prefs.proxyRelaunchBtn.isHidden && prefs.proxyRelaunchBtn.title == "安全重启生效", "Active + missing must show proxyRelaunchBtn")
            check(prefs.proxySubtitleLabel.stringValue.contains("未加载代理"), "Active + missing must show missing proxy prompt")

            SystemProxyResolver.testRunningProxyStateOverride = .mismatch(actualUrl: "http://127.0.0.1:1087", expectedUrl: "http://127.0.0.1:7891")
            prefs.update()
            check(!prefs.proxyRelaunchBtn.isHidden, "Active + mismatch must show proxyRelaunchBtn")
            check(prefs.proxySubtitleLabel.stringValue.contains("7891") && prefs.proxySubtitleLabel.stringValue.contains("1087"), "Active + mismatch must show expected and actual URLs")

            SystemProxyResolver.testRunningProxyStateOverride = .overriddenByShell(lsActualUrl: "http://127.0.0.1:9999", appInjectedUrl: "http://127.0.0.1:7891", expectedUrl: "http://127.0.0.1:7891")
            prefs.update()
            check(prefs.proxyRelaunchBtn.isHidden, "Active + overriddenByShell must hide proxyRelaunchBtn")
            check(prefs.proxySubtitleLabel.stringValue.contains("Shell") && prefs.proxySubtitleLabel.stringValue.contains("9999"), "Active + overriddenByShell must explain shell override")

            SystemProxyResolver.testRunningProxyStateOverride = .unknown
            prefs.update()
            check(prefs.proxyRelaunchBtn.isHidden, "Active + unknown must conservatively hide proxyRelaunchBtn")
            check(
                prefs.proxySubtitleLabel.stringValue.contains("7891") && !prefs.proxySubtitleLabel.stringValue.contains("点击安全重启"),
                "UX-5: Active + unknown must display target proxy URL and manual restart guidance without promising hidden relaunch button (got '\(prefs.proxySubtitleLabel.stringValue)')"
            )

            // Switch to manual mode (empty field -> shows manual input container without snapping back)
            autoreleasepool {
                let prefsHostWin = makeHeadlessHostWindow(width: 780, height: 640)
                prefsHostWin.contentView = prefs.view
                // Simulate initial window layout while still in non-manual (system) mode (proxyManualContainer detached & unlaid-out)
                prefs.view.layoutSubtreeIfNeeded()
                check(prefs.proxyManualContainer.isHidden, "proxyManualContainer must be hidden before first manual reveal")

                prefs.proxyModePopup.selectItem(at: 2)
                prefs.proxyModeChanged()
                check(!prefs.proxyManualContainer.isHidden, "Selecting manual mode must reveal proxyManualContainer")
                check((prefs.proxyModePopup.selectedItem?.representedObject as? String) == "manual", "proxyModePopup must stay on manual while entering URL")
                let manualPopupConstraintW = prefs.proxyModePopup.constraints.first(where: { $0.identifier == "design-control-width" })?.constant ?? 0
                let expectedManualPopupW = Design.fittedPopUpWidth(prefs.proxyModePopup)
                check(abs(manualPopupConstraintW - expectedManualPopupW) < 0.5 && manualPopupConstraintW > offProxyWidth + 12, "Selecting manual mode must immediately sync proxyModePopup width constraint (got \(manualPopupConstraintW), expected \(expectedManualPopupW))")
                check(prefs.proxyManualField.frame.width > 200 && prefs.proxyManualField.frame.height >= 28, "First reveal of manual proxy input must synchronously lay out non-zero proxyManualField frame before focus (got \(prefs.proxyManualField.frame))")
                if let textCell = prefs.proxyManualField.cell as? DesignTextCell {
                    let bounds = prefs.proxyManualField.bounds
                    let drawRect = textCell.drawingRect(forBounds: bounds)
                    let titleRect = textCell.titleRect(forBounds: bounds)
                    check(abs(drawRect.minX - 6.0) < 0.01 && abs(drawRect.width - (bounds.width - 12.0)) < 0.01 && drawRect.minY >= 5.0 && abs(drawRect.midY - bounds.midY) < 1.0, "DesignTextCell.drawingRect must inset horizontally by 6pt once and center vertically without double-insetting (got \(drawRect) in bounds \(bounds))")
                    check(drawRect == titleRect, "DesignTextCell.titleRect must match drawingRect (got \(titleRect) vs \(drawRect))")
                } else {
                    check(false, "proxyManualField must use DesignTextCell")
                }
                _ = prefsHostWin.makeFirstResponder(prefs.proxyManualField)
                if let editor = prefs.proxyManualField.currentEditor() {
                    let editorRectInField = prefs.proxyManualField.convert(editor.bounds, from: editor)
                    check(abs(editorRectInField.minX - 6.0) < 0.5 && abs(editorRectInField.width - (prefs.proxyManualField.bounds.width - 12.0)) < 1.0 && editorRectInField.minY >= 5.0, "Active field editor in proxyManualField must lock to single 6pt inset and centered Y without jumping or double-insetting (got \(editorRectInField), bounds=\(prefs.proxyManualField.bounds))")
                } else {
                    check(false, "makeFirstResponder(proxyManualField) must attach active field editor")
                }
                _ = prefsHostWin.makeFirstResponder(nil)
                prefsHostWin.endEditing(for: nil)
                pump()
                prefsHostWin.contentView = nil
                prefsHostWin.orderOut(nil)
            }

            // Invalid manual URL shows error and keeps manual container visible
            prefs.proxyManualField.stringValue = "socks5://127.0.0.1:1080"
            prefs.applyManualProxy()
            check(!prefs.proxyManualContainer.isHidden, "Invalid manual URL must keep proxyManualContainer visible")
            check(proxyHost.configuration.value.antigravityProxyMode == "system", "Invalid manual URL must not overwrite persisted proxy mode")
            check(!prefs.proxySubtitleLabel.stringValue.isEmpty, "Invalid manual URL must display validation error")

            // Valid manual URL normalizes, persists, syncs backend, and updates UI
            SystemProxyResolver.testRunningProxyStateOverride = .missing
            prefs.proxyManualField.stringValue = "127.0.0.1:7890"
            prefs.applyManualProxy()
            pump()
            check(proxyHost.configuration.value.antigravityProxyMode == "manual", "Valid manual URL must persist manual mode")
            check(proxyHost.configuration.value.antigravityProxyManualUrl == "http://127.0.0.1:7890", "Valid bare manual URL must persist normalized http:// URL")
            check(prefs.proxyManualField.stringValue == "http://127.0.0.1:7890", "proxyManualField must reflect normalized URL")
            check(proxySetCalls.last?["mode"] as? String == "manual" && proxySetCalls.last?["manualUrl"] as? String == "http://127.0.0.1:7890", "Applying manual proxy must sync proxy_set to backend")
            check(!prefs.proxyManualContainer.isHidden && !prefs.proxyRelaunchBtn.isHidden, "Manual mode + missing running state must show both manual input and relaunch button")

            // Switch back to off hides manual container & relaunch button
            prefs.proxyModePopup.selectItem(at: 0)
            prefs.proxyModeChanged()
            pump()
            check(prefs.proxyManualContainer.isHidden && prefs.proxyRelaunchBtn.isHidden, "Switching back to off must hide manual container and relaunch button")
            check(proxySetCalls.last?["mode"] as? String == "off", "Switching back to off must sync proxy_set mode=off")

            // 01 / B02-01: Credentialed manual proxy URL must store user:pass in Keychain only,
            // keep config.json + UI free of plaintext credentials, reject [REDACTED], support rotation/migration/write-failure recovery
            let proxyConfigFile = proxyUiStateDir.appendingPathComponent("config.json")
            prefs.proxyModePopup.selectItem(at: 2)
            prefs.proxyModeChanged()
            prefs.proxyManualField.stringValue = "http://alice:secret@127.0.0.1:7890"
            prefs.applyManualProxy()
            pump()
            check(proxyHost.configuration.value.antigravityProxyManualUrl == "http://127.0.0.1:7890", "01: config manualUrl must store sanitized endpoint only (got \(proxyHost.configuration.value.antigravityProxyManualUrl))")
            let initialAuthRef = proxyHost.configuration.value.antigravityProxyAuthRef ?? ""
            check(!initialAuthRef.isEmpty && proxyCredStore.read(account: initialAuthRef) == "alice:secret", "01: proxy auth userInfo must be stored in Keychain store under opaque ref")
            let rawConfigAfterSave = (try? String(contentsOf: proxyConfigFile, encoding: .utf8)) ?? ""
            check(!rawConfigAfterSave.contains("alice") && !rawConfigAfterSave.contains("secret"), "01: config.json on disk must never contain plaintext proxy username or password")
            check(proxyHost.effectiveManualProxyUrl() == "http://alice:secret@127.0.0.1:7890", "01: effectiveManualProxyUrl must assemble endpoint + Keychain secret in memory")
            check(proxySetCalls.last?["manualUrl"] as? String == "http://alice:secret@127.0.0.1:7890", "01: proxy_set sync must pass effective credentialed URL to backend")
            check(prefs.proxyManualField.stringValue == "http://127.0.0.1:7890", "01: proxyManualField must display scheme://host:port only without exposing saved username/password (got \(prefs.proxyManualField.stringValue))")
            check(!prefs.proxySubtitleLabel.stringValue.contains("alice") && !prefs.proxySubtitleLabel.stringValue.contains("secret"), "01: proxySubtitleLabel must never expose saved credentials")

            let reopenedPrefs = PreferencesController(app: proxyHost)
            check(reopenedPrefs.proxyManualField.stringValue == "http://127.0.0.1:7890", "01: reopening preferences must not fill saved username/password into proxyManualField")
            reopenedPrefs.proxyModePopup.selectItem(at: 0)
            reopenedPrefs.proxyModeChanged()
            reopenedPrefs.proxyModePopup.selectItem(at: 2)
            reopenedPrefs.proxyModeChanged()
            check(proxyHost.effectiveManualProxyUrl() == "http://alice:secret@127.0.0.1:7890", "01: toggling off -> manual without editing field must preserve Keychain credentials")
            reopenedPrefs.applyManualProxy()
            check(proxyHost.effectiveManualProxyUrl() == "http://alice:secret@127.0.0.1:7890", "01: clicking Apply without editing field must preserve Keychain credentials")
            check(reopenedPrefs.proxyManualField.stringValue == "http://127.0.0.1:7890", "01: proxyManualField must stay credential-free after re-applying")

            reopenedPrefs.proxyManualField.stringValue = "http://alice:[REDACTED]@127.0.0.1:7890"
            reopenedPrefs.applyManualProxy()
            check(proxyHost.effectiveManualProxyUrl() == "http://alice:secret@127.0.0.1:7890", "01: [REDACTED] placeholder must be rejected without overwriting credentials")
            reopenedPrefs.proxyManualField.stringValue = "http://alice:%5BREDACTED%5D@127.0.0.1:7890"
            reopenedPrefs.applyManualProxy()
            check(proxyHost.effectiveManualProxyUrl() == "http://alice:secret@127.0.0.1:7890", "01: %5BREDACTED%5D placeholder must be rejected without overwriting credentials")

            // Explicit password rotation replaces Keychain ref cleanly and keeps config.json credential-free
            reopenedPrefs.proxyManualField.stringValue = "http://alice:newpass@127.0.0.1:7890"
            reopenedPrefs.applyManualProxy()
            let rotatedAuthRef = proxyHost.configuration.value.antigravityProxyAuthRef ?? ""
            check(!rotatedAuthRef.isEmpty && rotatedAuthRef != initialAuthRef, "01: rotating proxy credentials must issue new Keychain ref")
            check(proxyCredStore.read(account: initialAuthRef) == nil && proxyCredStore.read(account: rotatedAuthRef) == "alice:newpass", "01: rotating proxy credentials must clean old Keychain entry and store new secret")
            let rawConfigAfterRotate = (try? String(contentsOf: proxyConfigFile, encoding: .utf8)) ?? ""
            check(!rawConfigAfterRotate.contains("alice") && !rawConfigAfterRotate.contains("newpass"), "01: config.json must stay free of plaintext credentials after rotation")

            // Keychain write failure must preserve existing ref and effective credentials
            proxyCredStore.failNextWriteError = BackendFailure(message: "Injected Keychain failure")
            reopenedPrefs.proxyManualField.stringValue = "http://alice:failpass@127.0.0.1:7890"
            reopenedPrefs.applyManualProxy()
            check(proxyHost.configuration.value.antigravityProxyAuthRef == rotatedAuthRef && proxyHost.effectiveManualProxyUrl() == "http://alice:newpass@127.0.0.1:7890", "01: Keychain write failure must preserve previous working credentials")

            // Legacy inline credential migration (with write failure recovery)
            proxyHost.configuration.value.antigravityProxyManualUrl = "http://legacy:oldpass@127.0.0.1:7891"
            proxyHost.configuration.value.antigravityProxyAuthRef = nil
            try proxyHost.configuration.save()
            proxyCredStore.failNextWriteError = BackendFailure(message: "Injected migration Keychain failure")
            check(proxyHost.migrateLegacyProxyCredentialsIfNeeded() == false, "01: failed legacy migration must return false")
            check(proxyHost.effectiveManualProxyUrl() == "http://legacy:oldpass@127.0.0.1:7891", "01: failed legacy migration must retain working legacy credentials")
            check(proxyHost.migrateLegacyProxyCredentialsIfNeeded() == true, "01: retrying legacy migration after fault clears must succeed")
            let migratedRef = proxyHost.configuration.value.antigravityProxyAuthRef ?? ""
            check(proxyHost.configuration.value.antigravityProxyManualUrl == "http://127.0.0.1:7891" && !migratedRef.isEmpty, "01: migrated config must store clean endpoint + ref")
            check(proxyHost.effectiveManualProxyUrl() == "http://legacy:oldpass@127.0.0.1:7891", "01: migrated proxy must remain authenticated via Keychain")
            let rawConfigAfterMigration = (try? String(contentsOf: proxyConfigFile, encoding: .utf8)) ?? ""
            check(!rawConfigAfterMigration.contains("legacy") && !rawConfigAfterMigration.contains("oldpass"), "01: config.json must no longer contain legacy plaintext credentials after migration")

            // Editing to a non-credentialed endpoint must remove Keychain entry and clear authRef
            try proxyHost.applyProxyConfiguration(mode: .manual, manualUrl: "http://127.0.0.1:8080", preserveCredentials: false)
            check(proxyHost.configuration.value.antigravityProxyAuthRef == nil && proxyCredStore.read(account: migratedRef) == nil, "01: replacing with unauthenticated endpoint must delete Keychain entry and clear authRef")

            // Restore clean proxy mode before English locale checks
            prefs.proxyModePopup.selectItem(at: 0)
            prefs.proxyModeChanged()
            pump()

            // English locale verification across states (zero Han leakage)
            L10n.shared.setLanguage("en", notify: false)
            let enPrefs = PreferencesController(app: proxyHost)
            check(enPrefs.proxyModePopup.itemTitles == ["Off", "Follow System Proxy", "Manual Proxy"], "English proxyModePopup titles mismatch: \(enPrefs.proxyModePopup.itemTitles)")
            check(enPrefs.proxyManualApplyBtn.title == "Apply", "English apply button title mismatch")
            check(enPrefs.proxyRelaunchBtn.title == "Relaunch to Apply", "English relaunch button title mismatch")
            let hanRegex = "[\\u4E00-\\u9FFF]"
            func assertNoHan(_ text: String, _ context: String) {
                check(text.range(of: hanRegex, options: .regularExpression) == nil, "English \(context) leaked Chinese characters: \(text)")
            }
            assertNoHan(enPrefs.proxySubtitleLabel.stringValue, "disabled subtitle")
            enPrefs.proxyModePopup.selectItem(at: 1)
            enPrefs.proxyModeChanged()
            for (label, rawMap, runState): (String, [String: Any], RunningAntigravityProxyState) in [
                ("systemNotConfigured", [:], .notRunning),
                ("pac", pacRaw, .notRunning),
                ("socksOnly", socksRaw, .notRunning),
                ("notRunning", httpHttpsRaw, .notRunning),
                ("matched", httpHttpsRaw, .matched(activeUrl: "http://127.0.0.1:7891")),
                ("missing", httpHttpsRaw, .missing),
                ("mismatch", httpHttpsRaw, .mismatch(actualUrl: "http://127.0.0.1:1087", expectedUrl: "http://127.0.0.1:7891")),
                ("overriddenByShell", httpHttpsRaw, .overriddenByShell(lsActualUrl: "http://127.0.0.1:9999", appInjectedUrl: "http://127.0.0.1:7891", expectedUrl: "http://127.0.0.1:7891")),
                ("unknown", httpHttpsRaw, .unknown)
            ] {
                SystemProxyResolver.testSystemProxySettingsOverride = rawMap
                SystemProxyResolver.testRunningProxyStateOverride = runState
                enPrefs.update()
                assertNoHan(enPrefs.proxySubtitleLabel.stringValue, "state=\(label)")
            }
            check(enPrefs.proxyRelaunchBtn.isHidden, "English unknown must hide relaunch button")
            check(
                !enPrefs.proxySubtitleLabel.stringValue.contains("Relaunch to ensure"),
                "UX-5: English unknown must instruct manual restart instead of promising hidden relaunch button (got '\(enPrefs.proxySubtitleLabel.stringValue)')"
            )
            enPrefs.proxyModePopup.selectItem(at: 2)
            enPrefs.proxyModeChanged()
            assertNoHan(enPrefs.proxySubtitleLabel.stringValue, "manual prompt")
            enPrefs.proxyManualField.stringValue = "socks5://127.0.0.1:1080"
            enPrefs.applyManualProxy()
            assertNoHan(enPrefs.proxySubtitleLabel.stringValue, "invalid manual error")

            // Startup automation switch: default off, legacy compatibility, persistence, zh-Hans & en copy
            let lifecycleCfgState = state.appendingPathComponent("lifecycle-prefs-state")
            try FileManager.default.createDirectory(at: lifecycleCfgState, withIntermediateDirectories: true)
            let legacyConfigJSON = #"{"schema":2,"syncAntigravityLifecycle":true}"#
            try legacyConfigJSON.write(to: lifecycleCfgState.appendingPathComponent("config.json"), atomically: true, encoding: .utf8)
            let lifecycleHost = Assistant(state: lifecycleCfgState)
            lifecycleHost.configuration = try ConfigurationStore(state: lifecycleCfgState)
            check(
                lifecycleHost.configuration.value.launchAntigravityOnStart == false,
                "launchAntigravityOnStart must default to false even when legacy syncAntigravityLifecycle was true"
            )
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let lifecyclePrefsZh = PreferencesController(app: lifecycleHost)
            check(PreferencesController.refreshIntervals == [0, 5, 10, 15, 30, 60], "PreferencesController must keep [0, 5, 10, 15, 30, 60] refresh intervals")
            check(lifecyclePrefsZh.refresh.numberOfItems == 6 && lifecyclePrefsZh.refresh.itemTitle(at: 0) == "仅手动", "zh-Hans refresh popup first option must be 仅手动")
            check(lifecyclePrefsZh.launchAntigravityOnStartSwitch.state == .off, "launchAntigravityOnStartSwitch must initialize to .off")
            let zhPrefTexts = allTextValues(lifecyclePrefsZh.view)
            check(
                zhPrefTexts.contains("启动时自动打开 Antigravity") &&
                !zhPrefTexts.contains("原生冷启动自动开启调试端口"),
                "Preferences must show startup launch title and omit removed native cold-launch switch"
            )
            lifecyclePrefsZh.launchAntigravityOnStartSwitch.state = .on
            lifecyclePrefsZh.toggleLaunchAntigravityOnStart()
            let reloadedLifecycleCfg = try ConfigurationStore(state: lifecycleCfgState)
            check(
                reloadedLifecycleCfg.value.launchAntigravityOnStart == true,
                "Toggling launchAntigravityOnStartSwitch must persist launchAntigravityOnStart"
            )
            L10n.shared.setLanguage("en", notify: false)
            let lifecyclePrefsEn = PreferencesController(app: lifecycleHost)
            check(lifecyclePrefsEn.refresh.numberOfItems == 6 && lifecyclePrefsEn.refresh.itemTitle(at: 0) == "Manual Only", "English refresh popup first option must be Manual Only")
            let enPrefTexts = allTextValues(lifecyclePrefsEn.view)
            check(
                enPrefTexts.contains("Auto-Open Antigravity on Launch") &&
                !enPrefTexts.contains("Auto-Enable Debug Port on Native Launch"),
                "English Preferences must display localized startup launch title and omit removed switch"
            )
            L10n.shared.setLanguage("zh-Hans", notify: false)
            pump()
        }

        // 按对话一级卡片、排序胶囊样式、三态导航与轻量化下钻上下文栏回归验证
        do {
            let convState = state.appendingPathComponent("usage-conv-drill-state")
            try FileManager.default.createDirectory(at: convState, withIntermediateDirectories: true)
            let convHost = Assistant(state: convState)
            convHost.configuration = try ConfigurationStore(state: convHost.state)
            convHost.bridge = BackendBridge(resources: state, state: convHost.state)
            convHost.reachable = true
            convHost.cachedAccounts = [
                ["id": "acc-a", "email": "alpha@example.invalid"],
                ["id": "acc-b", "email": "beta@example.invalid"]
            ]
            var sentCommands: [[String: Any]] = []
            convHost.bridge.fixtureReply = { payload in
                sentCommands.append(payload)
                let cmd = (payload["command"] as? String) ?? ""
                if cmd == "usage_snapshot_release" {
                    return ["ok": true]
                }
                if cmd == "usage_conversations" {
                    return [
                        "ok": true,
                        "period": payload["period"] ?? "today",
                        "selected_environment_id": payload["environmentId"] ?? "all",
                        "selected_account_id": payload["accountId"] ?? "all",
                        "snapshot_id": "snap-conv-1",
                        "scope": "本机索引用量总账（含已离线记录）",
                        "total": 4,
                        "rows": [
                            [
                                "conversation_id": "conv-alpha-111111",
                                "short_code": "A11111",
                                "title": "Old And New Loop Status Review",
                                "workspace_name": "gravitybox",
                                "source_kind": "ide",
                                "first_timestamp_seconds": 1766372460,
                                "last_timestamp_seconds": 1766396040,
                                "turn_count": 7,
                                "request_count": 325,
                                "total_tokens": 88_300_000,
                                "priced": true,
                                "estimated_usd": 23.46,
                                "environment_kind": "local",
                                "environment_id": "local"
                            ],
                            [
                                "conversation_id": "conv-beta-222222",
                                "short_code": "B22222",
                                "title": "External Browser Loop Results Review",
                                "workspace_name": "gravitybox",
                                "source_kind": "ide",
                                "first_timestamp_seconds": 1766366640,
                                "last_timestamp_seconds": 1766371680,
                                "turn_count": 5,
                                "request_count": 300,
                                "total_tokens": 81_300_000,
                                "priced": true,
                                "estimated_usd": 20.16,
                                "environment_kind": "local",
                                "environment_id": "local"
                            ],
                            [
                                "conversation_id": "conv-gamma-333333",
                                "short_code": "C33333",
                                "title": "ImmortalWrt 24.10.7 Upgrade Issues",
                                "workspace_name": "运维专家",
                                "source_kind": "ide",
                                "first_timestamp_seconds": 1766364420,
                                "last_timestamp_seconds": 1766367600,
                                "turn_count": 5,
                                "request_count": 27,
                                "total_tokens": 2_240_000,
                                "priced": true,
                                "estimated_usd": 1.07,
                                "environment_kind": "local",
                                "environment_id": "local"
                            ],
                            [
                                "conversation_id": "conv-delta-444444",
                                "short_code": "D44444",
                                "title": "Mac Chrome 账号切换与数据同步",
                                "workspace_name": "极客空间",
                                "source_kind": "ide",
                                "first_timestamp_seconds": 1766382000,
                                "last_timestamp_seconds": 1766383320,
                                "turn_count": 10,
                                "request_count": 35,
                                "total_tokens": 2_230_000,
                                "priced": true,
                                "estimated_usd": 0.67,
                                "environment_kind": "local",
                                "environment_id": "local"
                            ]
                        ]
                    ]
                }
                if cmd == "usage_events" {
                    let isDrilled = ((payload["conversationId"] as? String) ?? "").isEmpty == false
                    return [
                        "ok": true,
                        "period": payload["period"] ?? "today",
                        "selected_environment_id": payload["environmentId"] ?? "all",
                        "selected_account_id": payload["accountId"] ?? "all",
                        "snapshot_id": "snap-conv-1",
                        "scope": "本机索引用量总账（含已离线记录）",
                        "total": isDrilled ? 325 : 687,
                        "rows": [
                            [
                                "model": "Gemini Neon",
                                "model_id": "gemini-3-pro-high",
                                "thinking_effort": "high",
                                "account_email": "alpha@example.invalid",
                                "output_tps": 165.1,
                                "timestamp_seconds": 1766396062,
                                "input_tokens": 2685,
                                "output_tokens": 951,
                                "cached_tokens": 254076,
                                "cache_write_tokens": 0
                            ],
                            [
                                "model": "Gemini Neon",
                                "model_id": "gemini-3-pro-high",
                                "thinking_effort": "high",
                                "account_email": "alpha@example.invalid",
                                "output_tps": 267.9,
                                "timestamp_seconds": 1766396051,
                                "input_tokens": 2340,
                                "output_tokens": 615,
                                "cached_tokens": 253785,
                                "cache_write_tokens": 0
                            ],
                            [
                                "model": "Gemini Neon",
                                "model_id": "gemini-3-pro-high",
                                "thinking_effort": "high",
                                "account_email": "alpha@example.invalid",
                                "output_tps": 251.4,
                                "timestamp_seconds": 1766396036,
                                "input_tokens": 2965,
                                "output_tokens": 114,
                                "cached_tokens": 251479,
                                "cache_write_tokens": 0
                            ]
                        ]
                    ]
                }
                return ["ok": true]
            }

            let convWin = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 920, height: 640), styleMask: [.titled, .closable], backing: .buffered, defer: false)
            convWin.appearance = NSAppearance(named: .aqua)
            convWin.makeKeyAndOrderFront(nil)
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let convLog = UsageLogController(app: convHost, period: "today")
            convLog.availableAccounts = convHost.cachedAccounts
            convLog.availableEnvironments = [
                ["id": "local", "kind": "local", "label": "本机"],
                ["id": "ssh:demo", "kind": "ssh", "label": "prod-box"]
            ]
            convLog.show(in: convWin) {}
            waitUntil(step: 0.01, description: "UsageLogController initial events fetch") { !convLog.loading }
            pump(0.06)

            // 校验 sortPopup 在 applyControls 之后已完成 .headerPill 26pt 初始化
            let sortCell = convLog.sortPopup.cell as? DesignPopUpCell
            check(
                sortCell?.visualStyle == .headerPill && sortCell?.customHeight == 26 && sortCell?.fitsSelectedTitleOnly == true,
                "UsageLogController sortPopup must configure .headerPill 26pt after Design.applyControls"
            )
            check(convLog.viewMode.selectedSegment == 0 && !convLog.isConversationTab && !convLog.isConversationMode, "Initial viewMode must be events")

            let captureDirPath = ProcessInfo.processInfo.environment["GRAVITYBOX_CAPTURE_USAGE_CONV_DIR"]
            let captureDir = captureDirPath.flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0, isDirectory: true) }
            if let captureDir {
                try FileManager.default.createDirectory(at: captureDir, withIntermediateDirectories: true)
                convLog.sheet.appearance = NSAppearance(named: .aqua)
                convLog.sheet.contentView?.layoutSubtreeIfNeeded()
                try capture(convLog.sheet.contentView!, captureDir.appendingPathComponent("light-events.png"))
            }

            // 切换到「按对话」一级列表
            convLog.viewMode.selectedSegment = 1
            convLog.viewModeChanged()
            waitUntil(step: 0.01, description: "UsageLogController conversations fetch") { !convLog.loading }
            pump(0.06)
            check(convLog.isConversationTab && convLog.isConversationMode && !convLog.isConversationDrilldown, "Switching to conversations tab must enter conversation list mode")
            check(!convLog.sortPopup.isHidden && convLog.drillContextView.isHidden, "Conversation list mode must show sortPopup and hide drillContextView")
            check(!convLog.exportButton.isEnabled, "Conversation list mode must keep export disabled")
            if let captureDir {
                convLog.sheet.appearance = NSAppearance(named: .aqua)
                convLog.sheet.contentView?.layoutSubtreeIfNeeded()
                try capture(convLog.sheet.contentView!, captureDir.appendingPathComponent("light-conversations.png"))
                convLog.sheet.appearance = NSAppearance(named: .darkAqua)
                convLog.sheet.contentView?.layoutSubtreeIfNeeded()
                try capture(convLog.sheet.contentView!, captureDir.appendingPathComponent("dark-conversations.png"))
                convLog.sheet.appearance = NSAppearance(named: .aqua)
            }

            // 进入具体对话下钻：顶部胶囊必须留在「按对话」，且返回按钮非实心蓝、标题不硬截 21 字
            convLog.search.stringValue = "Review"
            convLog.openConversationDrilldown(id: "conv-alpha-111111", code: "A11111", title: "Old And New Loop Status Review", workspace: "gravitybox")
            waitUntil(step: 0.01, description: "UsageLogController conversation drilldown fetch") { !convLog.loading }
            pump(0.06)
            check(convLog.viewMode.selectedSegment == 1, "Conversation drilldown must keep top segmented pill on Conversations (segment 1)")
            check(convLog.isConversationTab && convLog.isConversationDrilldown && !convLog.isConversationMode, "Drilldown state flags must distinguish tab vs list mode")
            check(!convLog.drillContextView.isHidden && convLog.sortPopup.isHidden, "Drilldown must show drillContextView and hide sortPopup")
            check(convLog.drillPillButton.bezelColor == nil, "Drilldown back button must use secondary chrome instead of solid primary blue")
            check(convLog.drillContextView.titleLabel.stringValue == "Old And New Loop Status Review", "Drilldown context must preserve full title for layout truncation")
            check(convLog.exportButton.isEnabled, "Conversation drilldown must keep export enabled for scoped events")
            check(sentCommands.last?["command"] as? String == "usage_events" && sentCommands.last?["conversationId"] as? String == "conv-alpha-111111", "Drilldown must fetch scoped usage_events")
            if let captureDir {
                convLog.sheet.appearance = NSAppearance(named: .aqua)
                convLog.sheet.contentView?.layoutSubtreeIfNeeded()
                try capture(convLog.sheet.contentView!, captureDir.appendingPathComponent("light-drilldown.png"))
                convLog.sheet.appearance = NSAppearance(named: .darkAqua)
                convLog.sheet.contentView?.layoutSubtreeIfNeeded()
                try capture(convLog.sheet.contentView!, captureDir.appendingPathComponent("dark-drilldown.png"))
                convLog.sheet.appearance = NSAppearance(named: .aqua)
            }

            // 下钻态下点击已选中的「按对话」Tab 应返回一级对话列表并恢复搜索词
            convLog.viewMode.selectedSegment = 1
            convLog.viewModeChanged()
            waitUntil(step: 0.01, description: "UsageLogController return to conversations via tab click") { !convLog.loading }
            check(convLog.viewMode.selectedSegment == 1 && convLog.isConversationMode && !convLog.isConversationDrilldown, "Clicking Conversations tab while drilled down must return to conversation list")
            check(convLog.search.stringValue == "Review", "Returning to conversation list must restore saved query")

            // 再次下钻并切换回「按请求」Tab 应退出下钻进入全量事件列表
            convLog.openConversationDrilldown(id: "conv-alpha-111111", code: "A11111", title: "Old And New Loop Status Review", workspace: "gravitybox")
            waitUntil(step: 0.01, description: "UsageLogController second drilldown fetch") { !convLog.loading }
            convLog.viewMode.selectedSegment = 0
            convLog.viewModeChanged()
            waitUntil(step: 0.01, description: "UsageLogController switch to all events") { !convLog.loading }
            check(convLog.viewMode.selectedSegment == 0 && !convLog.isConversationTab && convLog.drillConversationId == nil && convLog.drillContextView.isHidden, "Switching to Requests tab must clear drilldown")

            convLog.closeSheet()
            waitForSheetDetach(on: convWin, description: "UsageLogController conv drill sheet detach")
            convWin.close()
        }

    }
}
