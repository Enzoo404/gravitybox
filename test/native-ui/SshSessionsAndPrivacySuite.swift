import Cocoa
#if canImport(GravityBoxCore)
@testable import GravityBoxCore
#endif

extension FixtureContext {
    func runSshSessionsAndPrivacySuite() throws {
        // Wave 1-2 SSH 全端适配契约测试（多窗口去重、picker 0/1/2 自适应、总览伴生条、账号占用/只读区/并发刷新、切号共享提示、菜单栏微标/跟随焦点/Tab2跳转）
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            defer { L10n.shared.setLanguage("zh-Hans", notify: false) }
            let nowTs = Date().timeIntervalSince1970

            func collectViews<T: NSView>(_ root: NSView, as type: T.Type) -> [T] {
                var out: [T] = []
                if let match = root as? T { out.append(match) }
                for sub in root.subviews { out.append(contentsOf: collectViews(sub, as: type)) }
                return out
            }
            func firstEmptyTooltipViolation(_ v: NSView) -> String? {
                if let tip = v.toolTip, !tip.isEmpty { return "\(type(of: v)): \(tip)" }
                for sub in v.subviews {
                    if let found = firstEmptyTooltipViolation(sub) { return found }
                }
                return nil
            }
            func makeSshSession(
                remoteKey: String,
                envId: String,
                hostLabel: String,
                state: String,
                email: String,
                name: String = "",
                tier: String = "PRO",
                matchedLocalAccountId: String? = nil,
                lastFocusedAt: Double = 100,
                observedAt: Double = 1000,
                windowCount: Int? = nil,
                lastError: String = "",
                geminiPct: Double? = 88.0
            ) -> [String: Any] {
                var groups: [[String: Any]] = []
                if let geminiPct {
                    groups.append([
                        "key": "gemini",
                        "displayName": "Gemini",
                        "summaryLabel": "Gemini",
                        "brands": ["gemini"],
                        "isStandalone": false,
                        "availability": "available",
                        "quotaState": "known",
                        "windows": [
                            ["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": geminiPct / 100.0, "stale": false, "resetCountdown": "3 小时后重置"],
                            ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.85, "stale": false, "resetCountdown": "5 天后重置"]
                        ]
                    ])
                }
                var row: [String: Any] = [
                    "remoteKey": remoteKey,
                    "environmentId": envId,
                    "hostLabel": hostLabel,
                    "state": state,
                    "email": email,
                    "name": name,
                    "subscription_tier": tier,
                    "matchedLocalAccountId": matchedLocalAccountId ?? NSNull(),
                    "lastFocusedAt": lastFocusedAt,
                    "observedAt": observedAt,
                    "quotaLastUpdated": nowTs,
                    "lastError": lastError,
                    "quotaGroups": groups
                ]
                if let windowCount {
                    row["windowCount"] = windowCount
                }
                return row
            }

            // 1. SshEnvironmentResolver 契约：同主机多窗口去重与窗口数累加、大小写无关匹配、未纳管宿主分离、同号判断
            let resolverSessions: [[String: Any]] = [
                makeSshSession(remoteKey: "rk-alpha-1", envId: "host:alpha", hostLabel: "alpha-gpu", state: "offline_recent", email: "old@example.invalid", lastFocusedAt: 500, observedAt: 5000),
                makeSshSession(remoteKey: "rk-alpha-2", envId: "host:alpha", hostLabel: "alpha-gpu", state: "connected", email: "Alice@Example.INVALID", lastFocusedAt: 200, observedAt: 2000),
                makeSshSession(remoteKey: "rk-alpha-3", envId: "host:alpha", hostLabel: "alpha-gpu", state: "connected", email: "Alice@Example.INVALID", lastFocusedAt: 400, observedAt: 4000),
                makeSshSession(remoteKey: "rk-beta", envId: "host:beta", hostLabel: "beta-box", state: "auth_expired", email: "unmanaged@example.invalid", lastFocusedAt: 900, observedAt: 9000),
                makeSshSession(remoteKey: "rk-gamma", envId: "host:gamma", hostLabel: "gamma-hist", state: "historical_only", email: "hist@example.invalid", lastFocusedAt: 999, observedAt: 9999)
            ]
            let aggregated = SshEnvironmentResolver.aggregateHosts(from: resolverSessions) { row in
                (row["environmentId"] as? String) ?? ""
            }
            check(aggregated.count == 3, "SshEnvironmentResolver.aggregateHosts must deduplicate same-environmentId windows (got \(aggregated.count))")
            check(aggregated[0].environmentId == "host:alpha" && aggregated[0].windowCount == 2 && aggregated[0].primaryRemoteKey == "rk-alpha-3", "aggregateHosts must rank online host first, win by lastFocusedAt, and sum active windowCount (got id=\(aggregated[0].environmentId), win=\(aggregated[0].windowCount), key=\(aggregated[0].primaryRemoteKey))")
            check(aggregated[1].environmentId == "host:beta" && aggregated[1].state == .authExpired, "aggregateHosts must rank authExpired before historicalOnly")
            check(aggregated[2].environmentId == "host:gamma" && aggregated[2].state == .historicalOnly && aggregated[2].windowCount == 0, "aggregateHosts historicalOnly must have 0 active windows")

            let localAccs: [[String: Any]] = [
                ["id": "acc-alice", "email": "alice@example.invalid"],
                ["id": "acc-bob", "email": "bob@example.invalid"]
            ]
            let matchedAlice = SshEnvironmentResolver.matchingHosts(forAccount: localAccs[0], hosts: aggregated)
            check(matchedAlice.count == 1 && matchedAlice[0].environmentId == "host:alpha", "matchingHosts must match email case-insensitively")
            let idOnlyMatch = SshEnvironmentResolver.matchingHosts(forAccount: ["id": "acc-id-match", "email": "other@example.invalid"], hosts: [
                SshEnvironmentResolver.aggregateHosts(from: [
                    makeSshSession(remoteKey: "rk-id", envId: "host:id", hostLabel: "id-box", state: "connected", email: "diff@example.invalid", matchedLocalAccountId: "acc-id-match")
                ]) { ($0["environmentId"] as? String) ?? "" }[0]
            ])
            check(idOnlyMatch.count == 1, "matchingHosts must match via matchedLocalAccountId")
            let unmanaged = SshEnvironmentResolver.unmanagedHosts(accounts: localAccs, hosts: aggregated)
            check(unmanaged.count == 1 && unmanaged[0].environmentId == "host:beta", "unmanagedHosts must exclude matched local accounts and historicalOnly hosts (got \(unmanaged.map(\.environmentId)))")
            check(SshEnvironmentResolver.isSameAccountAsLocal(host: aggregated[0], localEmail: "alice@example.invalid") == true, "isSameAccountAsLocal must compare case-insensitively")
            check(SshEnvironmentResolver.isSameAccountAsLocal(host: aggregated[1], localEmail: "alice@example.invalid") == false, "isSameAccountAsLocal must return false for different email")
            check(SshEnvironmentResolver.isSameAccountAsLocal(host: aggregated[1], localEmail: "") == nil, "isSameAccountAsLocal must return nil when localEmail is empty")

            // 1.5 SshTerminalIcon 缓存一致性 & DesignPopUpCell.fitsSelectedTitleOnly 宽度契约
            let icon12a = SshTerminalIcon.image(pointSize: 12.5)
            let icon12b = SshTerminalIcon.image(pointSize: 12.5)
            let icon12Rounded = SshTerminalIcon.image(pointSize: 12.4)
            let icon16 = SshTerminalIcon.image(pointSize: 16.0)
            check(icon12a === icon12b && icon12a === icon12Rounded, "SshTerminalIcon.image(pointSize:) must return cached identical NSImage instance for matching 0.5pt keys")
            check(icon12a !== icon16 && icon12a.isTemplate && icon16.isTemplate, "SshTerminalIcon.image(pointSize:) must cache distinct template instances across pointSizes")

            let fitPopup = NSPopUpButton(frame: .zero, pullsDown: false)
            fitPopup.addItems(withTitles: [
                "本机",
                "very-long-remote-cluster-hostname-01.us-west.internal.example.com"
            ])
            fitPopup.selectItem(at: 0)
            Design.applyControls(fitPopup)
            let fullAllOptionsWidth = Design.fittedPopUpWidth(fitPopup)
            if let fitCell = fitPopup.cell as? DesignPopUpCell {
                fitCell.fitsSelectedTitleOnly = true
                let selectedOnlyNoIconWidth = Design.fittedPopUpWidth(fitPopup)
                let cellSizeNoIcon = fitCell.cellSize(forBounds: NSRect(x: 0, y: 0, width: 400, height: 28))
                check(selectedOnlyNoIconWidth < fullAllOptionsWidth - 120, "DesignPopUpCell.fitsSelectedTitleOnly must yield significantly narrower fitted width than longest option (got selected=\(selectedOnlyNoIconWidth), full=\(fullAllOptionsWidth))")
                check(cellSizeNoIcon.width < fullAllOptionsWidth - 120, "DesignPopUpCell.cellSize(forBounds:) must also shrink to selected title when fitsSelectedTitleOnly is true (got \(cellSizeNoIcon.width))")
                fitCell.leadingImage = icon12a
                let selectedOnlyWithIconWidth = Design.fittedPopUpWidth(fitPopup)
                let cellSizeWithIcon = fitCell.cellSize(forBounds: NSRect(x: 0, y: 0, width: 400, height: 28))
                check(selectedOnlyWithIconWidth >= selectedOnlyNoIconWidth, "Design.fittedPopUpWidth must account for leadingImage width")
                check(cellSizeWithIcon.width >= cellSizeNoIcon.width, "DesignPopUpCell.cellSize must account for leadingImage width")
            } else {
                check(false, "Design.applyControls must install DesignPopUpCell on fitPopup")
            }

            // 2. EnvironmentContextPill, EnvironmentScope, SshEnvironmentVisuals, SshHostTagBadge(showStatusDot:), QuotaFreshness, and fuseAccountQuota contracts
            let ctxPill = EnvironmentContextPill(compact: true, minWidth: 72, maxWidth: 154, height: 24)
            var pillSelectedScopes: [EnvironmentScope] = []
            ctxPill.onSelectScope = { pillSelectedScopes.append($0) }
            ctxPill.update(items: [
                .init(scope: .all, hostLabel: "全部"),
                .init(scope: .local, hostLabel: "本机")
            ], selectedScope: .all)
            check(ctxPill.isHidden == true, "EnvironmentContextPill with 0 SSH items must be hidden")

            ctxPill.update(items: [
                .init(scope: .all, hostLabel: "总计"),
                .init(scope: .local, hostLabel: "本机"),
                .init(scope: .remote(environmentId: "host:alpha"), hostLabel: "alpha-gpu", state: .online, windowCount: 2),
                .init(scope: .remote(environmentId: "host:beta"), hostLabel: "beta-box", state: .offlineRecent, windowCount: 0)
            ], selectedScope: .remote(environmentId: "host:alpha"))
            let groupedPillTitles = ctxPill.buildMenu().items.map { $0.attributedTitle?.string ?? $0.title }
            check(groupedPillTitles.contains(L10n.t("ssh.picker.group.online", fallback: "在线 SSH")) && groupedPillTitles.contains(L10n.t("ssh.picker.group.offline", fallback: "离线 / 历史 SSH")), "Grouped EnvironmentContextPill menu must render online and offline section headers: \(groupedPillTitles)")
            check(groupedPillTitles.contains { $0.contains("alpha-gpu") } && groupedPillTitles.contains { $0.contains("beta-box") && $0.contains(L10n.t("ssh.picker.state.offline_recent", fallback: "离线快照")) }, "Grouped EnvironmentContextPill menu must list online alpha-gpu and offline beta-box items: \(groupedPillTitles)")
            ctxPill.selectItem(id: "all", notify: true)
            check(pillSelectedScopes.last == .all, "EnvironmentContextPill selection must invoke onSelectScope")

            ctxPill.update(items: [
                .init(scope: .all, hostLabel: "全部"),
                .init(scope: .local, hostLabel: "本机"),
                .init(scope: .remote(environmentId: "ssh:very-long-cluster"), hostLabel: "SSH: very-long-cluster-hostname.us-west.internal.example.com", state: .online, windowCount: 2, email: "alice@example.invalid", secondaryText: "36%")
            ], selectedScope: .remote(environmentId: "ssh:very-long-cluster"))
            check(!ctxPill.isHidden && ctxPill.isActive && ctxPill.selectedScope == .remote(environmentId: "ssh:very-long-cluster"), "EnvironmentContextPill with SSH item must be visible and active")
            check(ctxPill.intrinsicContentSize.width <= 154.0, "EnvironmentContextPill intrinsic width must cap at maxWidth 154pt (got \(ctxPill.intrinsicContentSize.width))")
            let ctxMenuTitles = ctxPill.buildMenu().items.map { $0.attributedTitle?.string ?? $0.title }
            check(ctxMenuTitles.contains { $0.contains("very-long-cluster-hostname.us-west.internal.example.com") && $0.contains("36%") } && ctxMenuTitles.allSatisfy { !$0.contains("SSH:") }, "EnvironmentContextPill menu must strip SSH prefix and preserve full clean hostname + secondaryText: \(ctxMenuTitles)")

            check(SshEnvironmentVisuals.statusDotChar(for: .online) == "●" && SshEnvironmentVisuals.isStatusDotFilled(for: .online), "online state dot must be filled ●")
            check(SshEnvironmentVisuals.statusDotChar(for: .authExpired) == "●" && SshEnvironmentVisuals.isStatusDotFilled(for: .authExpired), "authExpired state dot must be filled ●")
            check(SshEnvironmentVisuals.statusDotChar(for: .offlineRecent) == "○" && !SshEnvironmentVisuals.isStatusDotFilled(for: .offlineRecent), "offlineRecent state dot must be hollow ○")
            check(SshEnvironmentVisuals.statusDotChar(for: .historicalOnly) == "○" && !SshEnvironmentVisuals.isStatusDotFilled(for: .historicalOnly), "historicalOnly state dot must be hollow ○")

            let tagWithDot = SshHostTagBadge(hostLabel: "SSH: alpha-node", state: .offlineRecent, showStatusDot: true)
            let tagWithoutDot = SshHostTagBadge(hostLabel: "SSH · alpha-node", state: .offlineRecent, scale: .compact, showStatusDot: false)
            check(tagWithDot.hostLabel == "alpha-node" && tagWithoutDot.hostLabel == "alpha-node", "SshHostTagBadge must strip SSH prefix")
            check(tagWithoutDot.showStatusDot == false && tagWithoutDot.intrinsicContentSize.width < tagWithDot.intrinsicContentSize.width, "SshHostTagBadge(showStatusDot: false) must omit dot width for historical rows")

            // 3. DashboardPage + AccountsPage + AssistantAccountUsage + MenuPanelController 集成契约
            let w3State = state.appendingPathComponent("wave3-ssh-contracts", isDirectory: true)
            try? FileManager.default.removeItem(at: w3State)
            let w3Host = Assistant(state: w3State)
            w3Host.configuration = try ConfigurationStore(state: w3State)
            w3Host.bridge = BackendBridge(resources: state, state: w3State)
            w3Host.reachable = true
            let w3Accounts: [[String: Any]] = [
                [
                    "id": "acc-a", "name": "Alice", "email": "alice@example.invalid", "subscription_tier": "PRO", "revision": "r-a",
                    "quota": ["last_updated": nowTs - 3600],
                    "quotaGroups": [["key": "gemini", "displayName": "Gemini", "summaryLabel": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known", "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.35, "stale": false, "resetCountdown": "4 小时后重置"]]]]
                ],
                [
                    "id": "acc-b", "name": "Bob", "email": "bob@example.invalid", "subscription_tier": "PRO", "revision": "r-b",
                    "quota": ["last_updated": nowTs],
                    "quotaGroups": [["key": "gemini", "displayName": "Gemini", "summaryLabel": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known", "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.70, "stale": false, "resetCountdown": "3 小时后重置"]]]]
                ]
            ]
            w3Host.cachedAccounts = w3Accounts
            w3Host.activeAccountId = "acc-a"
            w3Host.statusValue = LiveStatus([
                "mode": "connected",
                "running": true,
                "runningChannel": "stable",
                "activeAccountEmail": "alice@example.invalid",
                "liveAccountEmail": "alice@example.invalid",
                "accountsRevision": "r-w3"
            ])

            var w3Commands: [[String: Any]] = []
            let w3BaseAccount = w3Accounts[0].merging([
                "activeName": "Alice",
                "activeEmail": "alice@example.invalid",
                "activeTier": "PRO",
                "liveAccountEmail": "alice@example.invalid",
                "isLiveVerified": true
            ]) { _, new in new }
            let w3Usage: [String: Any] = [
                "selectedEnvironmentId": "all",
                "todayTokens": 5000, "totalTokens": 10000,
                "estimatedUsd": 0.05, "allTimeEstimatedUsd": 0.10,
                "requestCount": 2, "totalRequestCount": 5,
                "todayPricedModels": 1, "todayUnpricedModels": 0,
                "pricedModels": 1, "unpricedModels": 0,
                "databasesScanned": 1, "databasesDiscovered": 1,
                "availability": "complete",
                "todayByModel": [["model": "gemini-3.8-flash-n", "totalTokens": 5000, "requestCount": 2, "estimatedUsd": 0.05, "priced": true]]
            ]
            w3Host.bridge.fixtureReply = { payload in
                w3Commands.append(payload)
                let cmd = payload["command"] as? String ?? ""
                switch cmd {
                case "account_list":
                    return ["ok": true, "activeId": "acc-a", "currentAccountId": "acc-a", "accounts": w3Accounts, "pendingSwitch": false]
                case "auto_switch_get":
                    return ["ok": true, "config": ["enabled": false, "strategy": "priority", "monitored_model": "all"]]
                case "dashboard_summary":
                    let envId = (payload["environmentId"] as? String) ?? "all"
                    var usg = w3Usage
                    usg["selectedEnvironmentId"] = envId
                    return ["ok": true, "accounts": w3BaseAccount, "usage": usg, "remoteSessions": w3Host.remoteSessions, "focusedContextKey": w3Host.statusValue.focusedContextKey]
                case "quota_refresh_start":
                    return ["ok": true, "taskId": "w3-task-1"]
                case "remote_quota_refresh":
                    return ["ok": true, "remoteObservedVersion": w3Host.statusValue.remoteObservedVersion + 1, "focusedContextKey": w3Host.statusValue.focusedContextKey, "remoteSessions": w3Host.remoteSessions]
                case "account_switch_preflight":
                    return ["ok": true, "safe": true, "appRunning": true, "stableRunning": true, "hasRunningTask": false, "activeSshWindowsCount": 1, "activeSshHosts": ["bob-host-1"]]
                default:
                    return ["ok": true]
                }
            }

            autoreleasepool {
            let w3Win = makeHeadlessHostWindow(width: 960, height: 680)
            w3Host.window = w3Win
            let w3Overview = DashboardPage(app: w3Host)
            w3Host.overview = w3Overview
            let w3AccountsPage = AccountsPage(app: w3Host)
            w3Host.accountsPage = w3AccountsPage
            let w3Menu = w3Host.ensureMenuPanelController()
            let w3MenuWin = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            w3MenuWin.contentViewController = w3Menu
            w3Menu.panelWillOpen()
            defer {
                w3Host.failPendingQuotaRefresh("", cancelBackendTask: false)
                w3Host.bridge.fixtureReply = nil
                w3Host.accountsPage = nil
                w3Host.overview = nil
                w3Host.menuPanelController = nil
                w3Host.window = nil
                w3Win.contentView = nil
                w3Win.orderOut(nil)
                w3MenuWin.contentViewController = nil
                w3MenuWin.orderOut(nil)
            }

            w3Win.contentView = w3Overview.view
            w3Overview.renderSummary(["ok": true, "accounts": w3BaseAccount, "usage": w3Usage, "remoteSessions": [], "focusedContextKey": "local"], isStaleFallback: false)
            w3AccountsPage.fetch(["accounts": w3Accounts, "activeId": "acc-a", "pendingSwitch": false])
            pump()

            // A. 无 SSH 基线：四端全隐藏、无残留 tooltip
            check(w3Overview.contextPill.isHidden && w3Overview.contextMetaLabel.isHidden && w3Overview.heroRemoteHostBadge.isHidden && w3Overview.companionMoreButton.isHidden, "Wave3: Pure-local Overview must hide contextPill, contextMetaLabel, heroRemoteHostBadge, and companionMoreButton")
            check(w3AccountsPage.localSectionHeaderRow.isHidden && w3AccountsPage.remoteSectionStack.isHidden && w3AccountsPage.cardsStack.arrangedSubviews.count == 2, "Wave3: Pure-local AccountsPage must hide localSectionHeaderRow and remoteSectionStack")
            check(!visibleTextValues(w3AccountsPage.cardsStack).contains(L10n.t("ssh.presence.active_locally", fallback: "本机使用中")), "Wave3: Pure-local AccountsPage must hide 本机使用中 badge when no SSH exists")
            check(firstEmptyTooltipViolation(w3AccountsPage.view) == nil, "Wave3: Pure-local AccountsPage must have zero static tooltips")
            check(w3Menu.contextPill.isHidden && w3Menu.headerContextDivider.isHidden && w3Menu.accountsLocalOnlyNoteLabel.isHidden && w3Menu.accountsRemoteSectionStack.isHidden, "Wave3: Pure-local MenuPanel must hide contextPill, divider, local-only note, and remote section")
            check(firstEmptyTooltipViolation(w3Menu.view) == nil, "Wave3: Pure-local MenuPanel must have zero static tooltips (found: \(firstEmptyTooltipViolation(w3Menu.view) ?? ""))")

            // B. 同号健康场景 A：总览顶栏挂载 EnvironmentContextPill，伴生区展示「查看」按钮；点击进入远端视角，选「全部」恢复
            let sceneASessions = [
                makeSshSession(remoteKey: "rk-same-1", envId: "host:same-a", hostLabel: "same-a", state: "connected", email: "Alice@Example.INVALID", matchedLocalAccountId: "acc-a", lastFocusedAt: 300, geminiPct: 92)
            ]
            w3Host.syncRemoteSessionsFromPayload(sceneASessions, focusedKey: "remote:rk-same-1")
            pump()
            w3Win.contentView?.layoutSubtreeIfNeeded()
            check(!w3Overview.contextPill.isHidden && w3Overview.contextPill.selectedScope == .all && !w3Overview.contextPill.isActive, "Wave3 Scene A: Overview must show unscoped EnvironmentContextPill")
            if let heroBox = findEnclosingBox(w3Overview.refreshQuotaButton) {
                let heroTexts = visibleTextValues(heroBox)
                check(heroTexts.contains("same-a") && heroTexts.contains("查看"), "Wave3 Scene A: Overview default state must show companion row with clean same-a and 查看 even for healthy same-account SSH (got \(heroTexts))")
                let viewBtn = collectViews(heroBox, as: NSButton.self).first { $0.title == "查看" }
                viewBtn?.performClick(nil)
                pump()
                w3Win.contentView?.layoutSubtreeIfNeeded()
                check(w3Host.overviewEnvironmentKey == "env:host:same-a" && !w3Overview.heroRemoteHostBadge.isHidden && w3Overview.heroRemoteHostBadge.label.stringValue == "same-a", "Wave3 Scene A: Clicking 查看 must enter remote view for host:same-a with heroRemoteHostBadge")
                check(!visibleTextValues(heroBox).contains("查看"), "Wave3 Scene A: Remote view must hide companion 查看 rows")
                if let allItem = w3Overview.contextPill.buildMenu().items.first(where: { ($0.representedObject as? String) == "all" }),
                   let action = allItem.action {
                    NSApp.sendAction(action, to: allItem.target, from: allItem)
                    pump()
                } else {
                    check(false, "Wave3 Scene A: Overview contextPill menu must include all item")
                    w3Host.selectOverviewEnvironment("all")
                    pump()
                }
                w3Win.contentView?.layoutSubtreeIfNeeded()
                check(w3Host.overviewEnvironmentKey == "all" && w3Overview.heroRemoteHostBadge.isHidden && visibleTextValues(heroBox).contains("查看"), "Wave3 Scene A: Selecting 全部 in Overview contextPill must restore default overview with companion rows")
            } else {
                check(false, "Wave3 Scene A: Overview must locate hero box")
            }

            // C. 菜单栏 424pt 顶栏 EnvironmentContextPill 在单主机/中主机名/超长主机名下恒定 <=154pt、[刷新]/[···] 恒定原位、跟随焦点页脚、以及重连换端口保留锁定
            w3Menu.selectTab(1, persist: false)
            pump()
            w3MenuWin.contentView?.layoutSubtreeIfNeeded()
            let w3RefreshBaseX = w3Menu.headerRefreshButton.frame.minX
            let w3MoreBaseX = w3Menu.moreButton.frame.minX
            check(!w3Menu.contextPill.isHidden && !w3Menu.headerContextDivider.isHidden && w3Menu.contextPill.isActive && w3Menu.contextPill.selectedScope == .remote(environmentId: "host:same-a"), "Wave3: MenuPanel Tab 1 with focused SSH host must activate contextPill")
            check(w3Menu.contextPill.frame.width <= 154.5, "Wave3: MenuPanel Tab 1 contextPill width must stay <= 154pt (got \(w3Menu.contextPill.frame.width))")
            check(w3Menu.quotaStatusBadge.isHidden, "Wave3: MenuPanel Tab 1 must hide redundant quotaStatusBadge when contextPill shows SSH host")
            check(w3Menu.quotaFooterLabel.stringValue.contains(L10n.t("menu_panel.ssh.following_focus_footer", fallback: "跟随当前窗口")), "Wave3: MenuPanel Tab 1 footer must show 跟随当前窗口 when auto-following focused SSH window (got \(w3Menu.quotaFooterLabel.stringValue))")
            check(!w3Menu.headerRefreshButton.isHidden && w3Menu.headerRefreshButton.alphaValue == 1.0 && w3Menu.headerRefreshButton.isEnabled && abs(w3Menu.headerRefreshButton.frame.minX - w3RefreshBaseX) <= 0.5, "Wave3: headerRefreshButton must remain fixed, enabled, and opaque")
            check(!w3Menu.moreButton.isHidden && w3Menu.moreButton.alphaValue == 1.0 && w3Menu.moreButton.isEnabled && abs(w3Menu.moreButton.frame.minX - w3MoreBaseX) <= 0.5, "Wave3: moreButton must remain fixed, enabled, and opaque")

            // 手动切换后清除「跟随当前窗口」
            w3Host.setActiveNodeScope(.remote(environmentId: "host:same-a"), userInitiated: true)
            pump()
            check(!w3Menu.quotaFooterLabel.stringValue.contains(L10n.t("menu_panel.ssh.following_focus_footer", fallback: "跟随当前窗口")), "Wave3: MenuPanel Tab 1 must clear 跟随当前窗口 after user manually pins host")

            // 后端 SSOT `environments` 下发 + 重连换端口（primaryRemoteKey 变化但 environmentId 不变）保留 activeNodeScope 锁定
            let reconnectEnvV1: [[String: Any]] = [
                ["environmentId": "local", "kind": "local", "hostLabel": "本机", "lifecycleState": "online", "focused": true],
                ["environmentId": "host:port-lock", "kind": "ssh", "hostLabel": "port-lock-node", "primaryRemoteKey": "127.0.0.1:9101", "lifecycleState": "online", "windowCount": 1, "focused": false, "accountEmail": "remote-port@example.invalid", "lastQuotaObservedAt": nowTs - 10]
            ]
            w3Host.syncEnvironmentsFromPayload(["environments": reconnectEnvV1, "environmentsRevision": 10, "focusedEnvironmentId": "local"], notifyUI: true)
            w3Host.setActiveNodeScope(.remote(environmentId: "host:port-lock"), userInitiated: true)
            pump()
            check(w3Host.activeNodeScope == .remote(environmentId: "host:port-lock") && w3Host.selectedContextKey == "remote:127.0.0.1:9101", "Wave3: Locking host:port-lock must track initial primaryRemoteKey")
            let reconnectEnvV2: [[String: Any]] = [
                ["environmentId": "local", "kind": "local", "hostLabel": "本机", "lifecycleState": "online", "focused": true],
                ["environmentId": "host:port-lock", "kind": "ssh", "hostLabel": "port-lock-node", "primaryRemoteKey": "127.0.0.1:9202", "lifecycleState": "online", "windowCount": 1, "focused": false, "accountEmail": "remote-port@example.invalid", "lastQuotaObservedAt": nowTs]
            ]
            w3Host.syncEnvironmentsFromPayload(["environments": reconnectEnvV2, "environmentsRevision": 11, "focusedEnvironmentId": "local"], notifyUI: true)
            pump()
            check(w3Host.activeNodeScope == .remote(environmentId: "host:port-lock") && w3Host.selectedContextKey == "remote:127.0.0.1:9202", "Wave3: Reconnecting on a new SSH port must preserve activeNodeScope lock by environmentId")

            // 中等 & 超宽单主机名：424pt 顶栏恒定防挤压/防偏移
            for (envId, hostName) in [("host:med-a", "alpha-node-01"), ("host:ultra-a", "alpha-cluster-node01-01-very-long.internal")] {
                w3Host.syncRemoteSessionsFromPayload([
                    makeSshSession(remoteKey: "rk-\(envId)", envId: envId, hostLabel: hostName, state: "connected", email: "Alice@Example.INVALID", matchedLocalAccountId: "acc-a", lastFocusedAt: 300, geminiPct: 90)
                ], focusedKey: "local")
                w3Menu.selectTab(0, persist: false)
                pump()
                w3MenuWin.contentView?.layoutSubtreeIfNeeded()
                check(!w3Menu.contextPill.isHidden && w3Menu.contextPill.frame.width <= 154.5, "Wave3: contextPill for \(hostName) must stay <= 154pt (got \(w3Menu.contextPill.frame.width))")
                check(w3Menu.contextPill.frame.maxX <= w3Menu.headerRefreshButton.frame.minX + 0.5, "Wave3: contextPill for \(hostName) must not overlap headerRefreshButton")
                check(abs(w3Menu.headerRefreshButton.frame.minX - w3RefreshBaseX) <= 0.5 && w3Menu.headerRefreshButton.alphaValue == 1.0 && w3Menu.headerRefreshButton.isEnabled, "Wave3: headerRefreshButton must remain fixed and enabled for \(hostName)")
                check(abs(w3Menu.moreButton.frame.minX - w3MoreBaseX) <= 0.5 && w3Menu.moreButton.alphaValue == 1.0 && w3Menu.moreButton.isEnabled, "Wave3: moreButton must remain fixed and enabled for \(hostName)")
            }

            // D. 场景 B + >=2 台主机 + 多窗口去重 + 伴生区 +3 可点菜单 + 同号配额融合 + 3+ 台远端折叠 + 菜单栏 Tab 0/1/2 对称联动 + 历史主机回退
            let sceneBSessions = [
                makeSshSession(remoteKey: "rk-alice-w1", envId: "host:alice-dev", hostLabel: "alice-dev", state: "connected", email: "ALICE@example.invalid", matchedLocalAccountId: "acc-a", lastFocusedAt: 200, observedAt: (nowTs - 10) * 1000.0, geminiPct: 85),
                makeSshSession(remoteKey: "rk-alice-w2", envId: "host:alice-dev", hostLabel: "alice-dev", state: "connected", email: "ALICE@example.invalid", matchedLocalAccountId: "acc-a", lastFocusedAt: 400, observedAt: (nowTs - 20) * 1000.0, geminiPct: 85),
                makeSshSession(remoteKey: "rk-bob-1", envId: "host:bob-1", hostLabel: "bob-1", state: "connected", email: "bob@example.invalid", matchedLocalAccountId: "acc-b", lastFocusedAt: 350, geminiPct: 80),
                makeSshSession(remoteKey: "rk-bob-2", envId: "host:bob-2", hostLabel: "bob-2", state: "connected", email: "bob@example.invalid", matchedLocalAccountId: "acc-b", lastFocusedAt: 340, geminiPct: 75),
                makeSshSession(remoteKey: "rk-bob-3", envId: "host:bob-3", hostLabel: "bob-3", state: "offline_recent", email: "bob@example.invalid", matchedLocalAccountId: "acc-b", lastFocusedAt: 100, geminiPct: 60),
                makeSshSession(remoteKey: "rk-unmanaged-1", envId: "host:gpu-err", hostLabel: "gpu-err", state: "auth_expired", email: "guest1@example.invalid", name: "Guest1", tier: "ULTRA", matchedLocalAccountId: nil, lastFocusedAt: 900, windowCount: 2, geminiPct: 15),
                makeSshSession(remoteKey: "rk-unmanaged-2", envId: "host:gpu-extra-1", hostLabel: "gpu-extra-1", state: "connected", email: "guest2@example.invalid", name: "Guest2", tier: "PRO", matchedLocalAccountId: nil, lastFocusedAt: 800, windowCount: 1, geminiPct: 62),
                makeSshSession(remoteKey: "rk-unmanaged-3", envId: "host:gpu-extra-2", hostLabel: "gpu-extra-2", state: "offline_recent", email: "guest3@example.invalid", name: "Guest3", tier: "PRO", matchedLocalAccountId: nil, lastFocusedAt: 700, windowCount: 1, geminiPct: 48)
            ]
            w3Host.syncRemoteSessionsFromPayload(sceneBSessions, focusedKey: "local")
            pump()
            w3Win.contentView?.layoutSubtreeIfNeeded()
            check(firstEmptyTooltipViolation(w3Overview.view) == nil, "Wave3 Scene B: Overview with active SSH hosts must have zero hover tooltips (found: \(firstEmptyTooltipViolation(w3Overview.view) ?? ""))")
            check(firstEmptyTooltipViolation(w3AccountsPage.view) == nil, "Wave3 Scene B: AccountsPage with active SSH hosts and remote cards must have zero hover tooltips (found: \(firstEmptyTooltipViolation(w3AccountsPage.view) ?? ""))")
            for tabIdx in 0...2 {
                w3Menu.selectTab(tabIdx, persist: false)
                pump()
                check(firstEmptyTooltipViolation(w3Menu.view) == nil, "Wave3 Scene B: MenuPanel tab \(tabIdx) with active SSH hosts must have zero hover tooltips (found: \(firstEmptyTooltipViolation(w3Menu.view) ?? ""))")
            }

            // 总览：顶栏挂载 EnvironmentContextPill，伴生区显示最多 2 行 + 可点击 "+5 台主机" 菜单按钮，点击「查看」进入远端视角
            check(!w3Overview.contextPill.isHidden, "Wave3 Scene B: Overview must display contextPill")
            check(!w3Overview.companionMoreButton.isHidden && w3Overview.companionMoreButton.isEnabled && w3Overview.companionMoreButton.title == "+5 台主机" && w3Overview.companionMoreButton.image != nil && w3Overview.companionMoreButton.target != nil && w3Overview.companionMoreButton.action != nil, "Wave3 Scene B: Overview companionMoreButton must be clickable with +5 台主机 and chevron icon (got title=\(w3Overview.companionMoreButton.title))")
            if let heroBox = findEnclosingBox(w3Overview.refreshQuotaButton) {
                let viewBtns = collectViews(heroBox, as: NSButton.self).filter { $0.title == "查看" }
                check(viewBtns.count == 2, "Wave3 Scene B: Overview companion section must show at most 2 jump buttons (got \(viewBtns.count))")
                viewBtns.first?.performClick(nil)
                pump()
                w3Win.contentView?.layoutSubtreeIfNeeded()
                check(w3Host.overviewEnvironmentKey.hasPrefix("env:"), "Wave3 Scene B: Clicking companion 查看 must jump Overview to target SSH env (got \(w3Host.overviewEnvironmentKey))")
                if w3Host.overviewEnvironmentKey == "env:host:gpu-err" {
                    check(!w3Overview.heroRemoteHostBadge.isHidden && w3Overview.heroRemoteHostBadge.label.stringValue == "gpu-err", "Wave3 Scene B: Multi-window SSH host heroRemoteHostBadge must show gpu-err")
                    check(w3Overview.contextMetaLabel.stringValue.contains("2 窗口"), "Wave3 Scene B: Multi-window SSH host contextMetaLabel must show 2 窗口 (got \(w3Overview.contextMetaLabel.stringValue))")
                }
                w3Host.selectOverviewEnvironment("all")
                pump()
                check(w3Host.overviewEnvironmentKey == "all", "Wave3 Scene B: Returning to all must reset Overview to all")
            }

            // 账号页：本机分区头 + 本机使用中微标 + 同号跨机配额新鲜度融合(85% + 同步自 alice-dev) + 去重复「远程只读」 + 3+ 台远端第 3 台默认折叠
            check(!w3AccountsPage.localSectionHeaderRow.isHidden && w3AccountsPage.localSectionTitleLabel.stringValue == "本机已保存账号" && w3AccountsPage.localSectionMetaLabel.stringValue.contains("仅作用于本机"), "Wave3: AccountsPage must show localSectionHeaderRow with local-only hint")
            check(w3AccountsPage.cardsStack.arrangedSubviews.count == 2, "Wave3: AccountsPage cardsStack must only hold local accounts")
            let accStackTexts = visibleTextValues(w3AccountsPage.cardsStack)
            check(accStackTexts.contains(L10n.t("ssh.presence.active_locally", fallback: "本机使用中")), "Wave3: AccountsPage active card must display 本机使用中 micro badge when SSH hosts exist (got \(accStackTexts))")
            check(accStackTexts.contains { $0.contains("同步自 alice-dev") }, "Wave3: Alice card must fuse fresher remote quota and display 同步自 alice-dev (got \(accStackTexts))")
            if let aliceCardView = w3AccountsPage.cardsStack.arrangedSubviews.first {
                let aliceQuotaBars = collectViews(aliceCardView, as: QuotaBarView.self)
                let aliceQuotaText = aliceQuotaBars.map { "\($0.titleLabel.stringValue):\($0.percentage)" }
                check(aliceQuotaBars.contains { $0.percentage == 85 }, "Wave3: Alice card must display fused fresher remote quota 85% instead of stale local 35% (got \(aliceQuotaText))")
            }
            let localCardHostBadges = collectViews(w3AccountsPage.cardsStack, as: SshHostTagBadge.self).filter { !$0.isHidden }
            check(localCardHostBadges.count == 2 && localCardHostBadges.allSatisfy { $0.scale == .regular && $0.intrinsicContentSize.height == 19.0 }, "Wave3: AccountsPage local cards must render regular SshHostTagBadge (19pt height)")
            check(localCardHostBadges.contains { $0.label.stringValue == "alice-dev" }, "Wave3: Alice card SshHostTagBadge must display clean alice-dev without SSH prefix: \(localCardHostBadges.map(\.label.stringValue))")
            check(localCardHostBadges.contains { $0.label.stringValue == "bob-1 +2" }, "Wave3: Bob card SshHostTagBadge must collapse 3 SSH hosts to bob-1 +2: \(localCardHostBadges.map(\.label.stringValue))")

            check(!w3AccountsPage.remoteSectionStack.isHidden && w3AccountsPage.remoteCardsStack.arrangedSubviews.count == 3, "Wave3: AccountsPage must show 3 unmanaged remote cards in remoteSectionStack")
            check(w3AccountsPage.remoteSectionMetaLabel.stringValue.contains(L10n.t("accounts.ssh.remote_section_readonly_note", fallback: "仅只读查看")), "Wave3: AccountsPage remoteSectionMetaLabel must disclose 仅只读查看 (got \(w3AccountsPage.remoteSectionMetaLabel.stringValue))")
            let remoteBadges = collectViews(w3AccountsPage.remoteCardsStack, as: SshHostTagBadge.self).filter { !$0.isHidden }
            check(remoteBadges.count == 3 && remoteBadges.allSatisfy { $0.scale == .regular }, "Wave3: Unmanaged remote cards must render regular SshHostTagBadge")
            let remoteTexts = visibleTextValues(w3AccountsPage.remoteCardsStack)
            check(!remoteTexts.contains(L10n.t("ssh.context.remote_readonly_badge", fallback: "远程只读")), "Wave3: Unmanaged remote cards must NOT repeat 远程只读 pill")
            check(remoteTexts.contains { $0.contains("2 个窗口") }, "Wave3: Unmanaged remote card with windowCount=2 must show 2 个窗口")
            check(!remoteTexts.contains(L10n.t("accounts.switch_btn")), "Wave3: Unmanaged remote card must NOT expose switch button")

            // 第 3 台未保存远端默认单行折叠，点击展开后记忆展开态
            check(!w3AccountsPage.collapsedRemoteEnvIds.contains("host:gpu-err") && !w3AccountsPage.collapsedRemoteEnvIds.contains("host:gpu-extra-1") && w3AccountsPage.collapsedRemoteEnvIds.contains("host:gpu-extra-2"), "Wave3: 3+ unmanaged remote cards must expand first 2 and collapse 3rd by default (got \(w3AccountsPage.collapsedRemoteEnvIds))")
            if w3AccountsPage.remoteCardsStack.arrangedSubviews.count >= 3 {
                let thirdCard = w3AccountsPage.remoteCardsStack.arrangedSubviews[2]
                let thirdRefreshBtn = collectViews(thirdCard, as: InlineRefreshButton.self).first
                check(thirdRefreshBtn?.isHidden == true, "Wave3: Collapsed 3rd remote card must hide singleRefreshBtn")
                check(visibleTextValues(thirdCard).contains { $0.contains("48%") }, "Wave3: Collapsed 3rd remote card must display inline quota summary 48% (got \(visibleTextValues(thirdCard)))")
                if let toggleBtn = collectViews(thirdCard, as: NSButton.self).first(where: { $0.identifier?.rawValue == "host:gpu-extra-2" }) {
                    toggleBtn.performClick(nil)
                    pump()
                    check(!w3AccountsPage.collapsedRemoteEnvIds.contains("host:gpu-extra-2") && thirdRefreshBtn?.isHidden == false, "Wave3: Clicking 3rd remote card collapse button must expand it and reveal refresh button")
                } else {
                    check(false, "Wave3: 3rd remote card must expose collapse button with identifier host:gpu-extra-2")
                }
            }

            w3Commands.removeAll()
            if let remoteRefreshBtn = collectViews(w3AccountsPage.remoteCardsStack.arrangedSubviews[1], as: InlineRefreshButton.self).first {
                remoteRefreshBtn.performClick(nil)
                waitUntil(step: 0.01, description: "Wave3 single remote card refresh") {
                    !w3Host.remoteQuotaRefreshing && w3Commands.contains { ($0["command"] as? String) == "remote_quota_refresh" }
                }
                let remoteReq = w3Commands.last { ($0["command"] as? String) == "remote_quota_refresh" }
                check(remoteReq?["remoteKey"] as? String == "rk-unmanaged-1", "Wave3: Remote card refresh must pass host.primaryRemoteKey (got \(String(describing: remoteReq)))")
            } else {
                check(false, "Wave3: Unmanaged remote card gpu-err must mount InlineRefreshButton")
            }

            w3Commands.removeAll()
            w3AccountsPage.refreshAllQuotas()
            waitUntil(step: 0.01, description: "Wave3 refreshAllQuotas concurrent local + remote") {
                w3Commands.contains { ($0["command"] as? String) == "quota_refresh_start" }
                    && w3Commands.contains { ($0["command"] as? String) == "remote_quota_refresh" }
            }
            let allRemoteReq = w3Commands.last { ($0["command"] as? String) == "remote_quota_refresh" }
            check(allRemoteReq?["remoteKey"] == nil, "Wave3: refreshAllQuotasIncludingRemotes must trigger global remote_quota_refresh without single remoteKey")

            // 切号确认弹窗：目标账号被在线 SSH 占用时追加共享提示
            w3Host.confirmSwitchForTesting = nil
            w3Host.requestInteractiveAccountSwitch(id: "acc-b", email: "bob@example.invalid", name: "Bob")
            waitUntil(step: 0.01, description: "Wave3 shared switch confirmation sheet") {
                w3Win.attachedSheet != nil
            }
            if let sheetWin = w3Win.attachedSheet, let sheetContent = sheetWin.contentView {
                let sheetTexts = allTextValues(sheetContent).joined(separator: "\n")
                check(sheetTexts.contains("bob-1") && sheetTexts.contains("不会修改远端登录态"), "Wave3: Switch confirmation alert must append shared SSH usage note (got: \(sheetTexts))")
                w3Win.endSheet(sheetWin, returnCode: .alertSecondButtonReturn)
                waitForSheetDetach(on: w3Win, description: "Wave3 shared switch confirmation sheet detach")
            }

            // 菜单栏：多主机顶栏 EnvironmentContextPill 分组菜单 + Tab 0 <-> Tab 1 对称联动 + 历史主机回退 + Tab 2 隐藏顶栏 Pill / 同号融合 / 跳转行 & +N台按钮跳 Tab 1
            w3Menu.selectTab(0, persist: false); pump()
            check(!w3Menu.contextPill.isHidden && !w3Menu.headerContextDivider.isHidden && w3Menu.contextPill.frame.width <= 154.5, "Wave3: MenuPanel Tab 0 with 8 SSH hosts must show contextPill <= 154pt")
            let multiOverflowTitles = w3Menu.contextPill.buildMenu().items.map { $0.attributedTitle?.string ?? $0.title }
            check(multiOverflowTitles.contains(L10n.t("ssh.picker.group.online", fallback: "在线 SSH")) && multiOverflowTitles.contains(L10n.t("ssh.picker.group.offline", fallback: "离线 / 历史 SSH")), "Wave3: Multi-host MenuPanel contextPill NSMenu must contain online and offline group headers: \(multiOverflowTitles)")
            check(multiOverflowTitles.allSatisfy { !$0.contains("SSH:") && !$0.contains("SSH ·") }, "Wave3: Multi-host MenuPanel contextPill NSMenu must strip SSH prefix: \(multiOverflowTitles)")

            // Tab 0 选 gpu-err -> 切到 Tab 1 自动同步 host:gpu-err
            w3Menu.selectUsageEnvironment("host:gpu-err", persist: false); pump()
            w3Menu.selectTab(1, persist: false); pump()
            check(w3Host.selectedMenuQuotaHost()?.environmentId == "host:gpu-err", "Wave3: Switching from Tab 0 (host:gpu-err) to Tab 1 must sync quota host to host:gpu-err (got \(w3Host.selectedMenuQuotaHost()?.environmentId ?? "nil"))")
            check(w3Menu.quotaFooterLabel.stringValue.contains("2 个窗口"), "Wave3: MenuPanel Tab 1 must show multi-window count in footer (got \(w3Menu.quotaFooterLabel.stringValue))")

            // Tab 1 选 host:alice-dev -> 切到 Tab 0 同步 selectedEnvironmentId；Tab 1 切回 local -> Tab 0 对称切回 local
            w3Host.selectMenuQuotaHost("host:alice-dev", userInitiated: true); pump()
            w3Menu.selectTab(0, persist: false); pump()
            check(w3Menu.selectedEnvironmentId == "host:alice-dev", "Wave3: Switching from Tab 1 (pinned host:alice-dev) to Tab 0 must sync selectedEnvironmentId to host:alice-dev (got \(w3Menu.selectedEnvironmentId))")
            w3Menu.selectTab(1, persist: false); pump()
            w3Host.setActiveNodeScope(.local, userInitiated: true); pump()
            w3Menu.selectTab(0, persist: false); pump()
            check(w3Menu.selectedEnvironmentId == "local", "Wave3: Switching from Tab 1 (pinned local) to Tab 0 must symmetrically sync selectedEnvironmentId to local (got \(w3Menu.selectedEnvironmentId))")

            // Tab 0 切回 all -> 切到 Tab 1 回落本机
            w3Menu.selectUsageEnvironment("all", persist: false); pump()
            w3Menu.selectTab(1, persist: false); pump()
            check(w3Host.selectedMenuQuotaHost() == nil && w3Host.selectedContextKey == "local", "Wave3: Switching from Tab 0 (all) to Tab 1 must fall back to local when focusedContextKey is local (got \(w3Host.selectedContextKey))")

            // Tab 0 选中 historical_only 主机 -> 切到 Tab 1 安全回退到本机并展示 fallback 提示
            w3Menu.selectTab(0, persist: false); pump()
            w3Host.setUsageFilterScope(.remote(environmentId: "host:hist-legacy"), persist: false, syncOverview: false, syncUsagePage: false, syncMenuPanel: true)
            pump()
            w3Menu.selectTab(1, persist: false); pump()
            check(w3Host.activeNodeScope == .local && !w3Menu.quotaWarningLabel.isHidden && w3Menu.quotaWarningLabel.stringValue.contains(L10n.t("usage.env.historical_fallback_notice", fallback: "历史主机暂无实时配额，已切回本机配额。")), "Wave3: Switching from Tab 0 (historical_only) to Tab 1 must fall back to local with historical_fallback_notice (got \(w3Menu.quotaWarningLabel.stringValue))")

            // Tab 2：顶栏隐藏 Pill 与竖线 + 同号融合配额(85%) + 本机当前微标 + SshHostTagBadge(.compact) + 前 2 台跳转行 + 第 3 台 accountsRemoteMoreHostsButton 可达
            w3Menu.selectTab(2, persist: false); pump()
            check(w3Menu.contextPill.isHidden && w3Menu.headerContextDivider.isHidden, "Wave3: MenuPanel Tab 2 must hide top bar contextPill and headerContextDivider")
            check(!w3Menu.accountsLocalOnlyNoteLabel.isHidden && w3Menu.accountsLocalOnlyNoteLabel.stringValue == "· 切换仅作用于本机", "Wave3: MenuPanel Tab 2 must show compact single-line local-only note")
            check(w3Menu.expandedAccountIds.isEmpty, "Wave3: MenuPanel Tab 2 must start with all accounts collapsed")
            w3Menu.toggleAccountExpanded("acc-a"); pump()
            let menuCards = w3Menu.accountsCardsStack.arrangedSubviews.compactMap { $0 as? MenuExpandableAccountCardView }
            let menuAlice = menuCards.first { $0.accountId == "acc-a" }
            let menuBob = menuCards.first { $0.accountId == "acc-b" }
            check(menuAlice?.sshPresenceBadge.isHidden == false && menuAlice?.sshPresenceBadge.scale == .compact && menuAlice?.sshPresenceBadge.title == "alice-dev", "Wave3: MenuPanel Tab 2 Alice card must show compact SshHostTagBadge alice-dev (got \(menuAlice?.sshPresenceBadge.title ?? "nil"))")
            check(menuAlice.map { visibleTextValues($0).contains { $0.contains("85%") } } == true, "Wave3: MenuPanel Tab 2 Alice card must show fused fresher remote quota 85%")
            check(menuAlice.map { visibleTextValues($0).contains(L10n.t("ssh.presence.current_local", fallback: "本机当前")) } == true, "Wave3: MenuPanel Tab 2 active card must show 本机当前 badge")
            check(menuBob?.sshPresenceBadge.isHidden == false && menuBob?.sshPresenceBadge.scale == .compact && menuBob?.sshPresenceBadge.title == "bob-1 +2", "Wave3: MenuPanel Tab 2 Bob card must collapse 3 active/offlineRecent SSH hosts to bob-1 +2 (got \(menuBob?.sshPresenceBadge.title ?? "nil"))")

            check(!w3Menu.accountsRemoteSectionStack.isHidden, "Wave3: MenuPanel Tab 2 must show accountsRemoteSectionStack for unmanaged hosts")
            let jumpRows = collectViews(w3Menu.accountsRemoteSectionStack, as: MenuRemoteHostJumpRow.self)
            check(jumpRows.count == 2 && jumpRows.map(\.environmentId) == ["host:gpu-extra-1", "host:gpu-err"], "Wave3: MenuPanel Tab 2 must render 2 MenuRemoteHostJumpRow items sorted by state priority (got \(jumpRows.map(\.environmentId)))")
            check(!w3Menu.accountsRemoteMoreHostsButton.isHidden && w3Menu.accountsRemoteMoreHostsButton.title.contains("+1"), "Wave3: MenuPanel Tab 2 must render accountsRemoteMoreHostsButton for 3rd+ unmanaged host (got \(w3Menu.accountsRemoteMoreHostsButton.title))")
            let moreHostsMenu = w3Menu.accountsRemoteMoreHostsButton.buildMenu()
            if let extraItem = moreHostsMenu.items.first(where: { ($0.representedObject as? String) == "host:gpu-extra-2" }),
               let action = extraItem.action {
                NSApp.sendAction(action, to: extraItem.target, from: extraItem)
                pump()
                check(w3Menu.selectedTab == 1 && w3Host.selectedMenuQuotaHost()?.environmentId == "host:gpu-extra-2", "Wave3: Selecting 3rd+ unmanaged host from accountsRemoteMoreHostsButton must jump to Tab 1 and select host:gpu-extra-2")
            } else {
                check(false, "Wave3: accountsRemoteMoreHostsButton menu must include 3rd unmanaged host host:gpu-extra-2")
            }

            w3Menu.selectTab(2, persist: false); pump()
            let jumpRowsAfter = collectViews(w3Menu.accountsRemoteSectionStack, as: MenuRemoteHostJumpRow.self)
            if let gpuErrJump = jumpRowsAfter.first(where: { $0.environmentId == "host:gpu-err" }),
               let jumpBtn = collectViews(gpuErrJump, as: NSButton.self).first {
                jumpBtn.performClick(nil); pump()
                check(w3Menu.selectedTab == 1 && w3Host.selectedMenuQuotaHost()?.environmentId == "host:gpu-err", "Wave3: Clicking MenuRemoteHostJumpRow must jump to Tab 1 and select host:gpu-err")
            } else {
                check(false, "Wave3: MenuPanel Tab 2 must expose MenuRemoteHostJumpRow button for host:gpu-err after returning from Tab 1")
            }

            // 断开全部 SSH 后恢复单机干净状态（无残留控件、无残留 tooltip）
            w3Host.syncRemoteSessionsFromPayload([], focusedKey: "local")
            pump()
            w3Win.contentView?.layoutSubtreeIfNeeded()
            check(w3Overview.contextPill.isHidden && w3Overview.contextMetaLabel.isHidden && w3Overview.heroRemoteHostBadge.isHidden && w3Overview.companionMoreButton.isHidden, "Wave3: Disconnecting all SSH must hide Overview contextPill, meta, and badges")
            if let heroBox = findEnclosingBox(w3Overview.refreshQuotaButton) {
                check(!visibleTextValues(heroBox).contains("查看"), "Wave3: Disconnecting all SSH must hide Overview companion rows")
            }
            check(w3AccountsPage.localSectionHeaderRow.isHidden && w3AccountsPage.remoteSectionStack.isHidden, "Wave3: Disconnecting all SSH must hide AccountsPage local section header and remote section")
            check(!visibleTextValues(w3AccountsPage.cardsStack).contains(L10n.t("ssh.presence.active_locally", fallback: "本机使用中")), "Wave3: Disconnecting all SSH must hide 本机使用中 badge")
            check(firstEmptyTooltipViolation(w3AccountsPage.view) == nil, "Wave3: Disconnecting all SSH must leave zero static tooltips on AccountsPage")
            check(w3Menu.contextPill.isHidden && w3Menu.headerContextDivider.isHidden && w3Menu.accountsLocalOnlyNoteLabel.isHidden && w3Menu.accountsRemoteSectionStack.isHidden, "Wave3: Disconnecting all SSH must hide MenuPanel SSH controls")
            check(firstEmptyTooltipViolation(w3Menu.view) == nil, "Wave3: Disconnecting all SSH must leave zero static tooltips on MenuPanel (found: \(firstEmptyTooltipViolation(w3Menu.view) ?? ""))")
            }
            pump()
        }

        // P1-4 & P0-1 回归验证：菜单栏配额页 SSH 主机「打开总览页」同步环境 + 缓存合成总览不误用今日值填充累计字段
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let p14State = state.appendingPathComponent("p14-p01-contracts", isDirectory: true)
            try? FileManager.default.removeItem(at: p14State)
            let p14Host = Assistant(state: p14State)
            p14Host.configuration = try ConfigurationStore(state: p14State)
            p14Host.bridge = BackendBridge(resources: state, state: p14State)
            p14Host.reachable = true
            p14Host.cachedAccounts = accounts
            p14Host.activeAccountId = "a"
            p14Host.statusValue = LiveStatus([
                "mode": "connected",
                "running": true,
                "runningChannel": "stable",
                "activeAccountEmail": "alex@example.invalid",
                "liveAccountEmail": "alex@example.invalid",
                "accountsRevision": "r-p14"
            ])
            let remoteSession: [String: Any] = [
                "remoteKey": "rk-p14",
                "environmentId": "host:p14-gpu",
                "hostLabel": "p14-gpu",
                "state": "connected",
                "email": "remote-p14@example.invalid",
                "name": "RemoteGPU",
                "tier": "PRO",
                "quotaGroups": [
                    ["key": "gemini", "displayName": "Gemini", "summaryLabel": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known", "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.72, "stale": false, "resetCountdown": "2 小时后重置"]]]
                ]
            ]
            p14Host.syncRemoteSessionsFromPayload([remoteSession], focusedKey: "local", notifyUI: false)
            p14Host.cachedUsageReportsByPeriod["today|env=host:p14-gpu|acc=all"] = [
                "ok": true,
                "period": "today",
                "summary": [
                    "totalTokens": 6000,
                    "estimatedUsd": 0.08,
                    "requestCount": 3,
                    "pricedModels": 1,
                    "unpricedModels": 0,
                    "databasesScanned": 1,
                    "databasesDiscovered": 1,
                    "availability": "complete"
                ],
                "byModel": [["model": "gemini-3.8-flash-n", "totalTokens": 6000, "requestCount": 3, "estimatedUsd": 0.08, "priced": true]],
                "todayHourly": []
            ]
            p14Host.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "dashboard_summary" {
                    // Return usageError when explicitly queried later only if needed; for synchronous synthetic check we assert before async update arrives
                    return [
                        "ok": true,
                        "accounts": self.accounts[0].merging(["activeName": "Alex", "activeEmail": "alex@example.invalid", "activeTier": "PRO", "isLiveVerified": true]) { _, n in n },
                        "usageError": "simulated pending",
                        "remoteSessions": p14Host.remoteSessions,
                        "focusedContextKey": "local"
                    ]
                }
                return ["ok": true]
            }

            // 1. P1-4: 菜单栏配额 Tab 选中 SSH 主机，点击「打开总览页 ↗」后 overviewEnvironmentKey 应切至 env:host:p14-gpu（即使 overview 尚未创建）
            autoreleasepool {
            let p14Menu = p14Host.ensureMenuPanelController()
            let p14MenuWin = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            p14MenuWin.contentViewController = p14Menu
            p14Menu.panelWillOpen()
            defer {
                p14Host.bridge.fixtureReply = nil
                p14Host.accountsPage = nil
                p14Host.overview = nil
                p14Host.menuPanelController = nil
                p14Host.window?.orderOut(nil)
                p14Host.window = nil
                p14MenuWin.contentViewController = nil
                p14MenuWin.orderOut(nil)
            }
            p14Menu.selectTab(1, persist: false)
            p14Host.selectMenuQuotaHost("host:p14-gpu", userInitiated: true)
            pump()
            check(p14Menu.openMainBtn.title == L10n.t("menu_panel.footer.open_overview", fallback: "打开总览页 ↗"), "P1-4: Quota tab footer button must show 打开总览页 ↗")
            p14Menu.openMainBtn.performClick(nil)
            check(p14Host.overviewEnvironmentKey == "env:host:p14-gpu", "P1-4: Clicking 打开总览页 from Quota tab with SSH host selected must set overviewEnvironmentKey to env:host:p14-gpu (got \(p14Host.overviewEnvironmentKey))")
            check(p14Host.currentPage == 0, "P1-4: Clicking 打开总览页 must switch main window to Overview page 0")

            // 2. P0-1: 仅有 today 缓存而无 all 缓存时，syntheticSummaryFromUsageCache 不得将今日值填入累计字段
            let p14Overview = p14Host.overview ?? DashboardPage(app: p14Host)
            p14Host.overview = p14Overview
            p14Overview.handleOverviewEnvironmentChanged()
            check(p14Overview.todayTokensMetric.stringValue == "6K", "P0-1: Synthetic cache fallback must still render today tokens (6K, got \(p14Overview.todayTokensMetric.stringValue))")
            check(p14Overview.usageMetric.stringValue == "$0.08", "P0-1: Synthetic cache fallback must still render today cost ($0.08, got \(p14Overview.usageMetric.stringValue))")
            check(p14Overview.todayRequestsMetric.stringValue == "3", "P0-1: Synthetic cache fallback must still render today requests (3, got \(p14Overview.todayRequestsMetric.stringValue))")
            check(p14Overview.todayTokensDetail.stringValue == "累计 — Token" && !p14Overview.todayTokensDetail.stringValue.contains("6K"), "P0-1: Missing all-time cache must show pending '累计 — Token' instead of today's 6K (got \(p14Overview.todayTokensDetail.stringValue))")
            check(p14Overview.usageDetail.stringValue == "累计 —" && !p14Overview.usageDetail.stringValue.contains("0.08"), "P0-1: Missing all-time cache must show pending '累计 —' instead of today's $0.08 (got \(p14Overview.usageDetail.stringValue))")
            check(p14Overview.todayRequestsDetail.stringValue == "累计 — 次" && !p14Overview.todayRequestsDetail.stringValue.contains("3"), "P0-1: Missing all-time cache must show pending '累计 — 次' instead of today's 3 (got \(p14Overview.todayRequestsDetail.stringValue))")

            // 3. P0-1: 补充真实 all 缓存后（且验证 max(total, today)），应正确渲染真实累计数值
            p14Host.cachedUsageReportsByPeriod["all|env=host:p14-gpu|acc=all"] = [
                "ok": true,
                "period": "all",
                "summary": [
                    "totalTokens": 120000,
                    "estimatedUsd": 1.50,
                    "requestCount": 2, // intentionally < today(3) to test max(total, today)
                    "pricedModels": 1,
                    "unpricedModels": 0
                ]
            ]
            p14Overview.handleOverviewEnvironmentChanged()
            check(p14Overview.todayTokensDetail.stringValue == "累计 120K Token", "P0-1: With all-time cache present, total tokens detail must show 累计 120K Token (got \(p14Overview.todayTokensDetail.stringValue))")
            check(p14Overview.usageDetail.stringValue == "累计 $1.50", "P0-1: With all-time cache present, total cost detail must show 累计 $1.50 (got \(p14Overview.usageDetail.stringValue))")
            check(p14Overview.todayRequestsDetail.stringValue == "累计 3 次", "P0-1: Total requests must clamp to max(total, today) = 3 (got \(p14Overview.todayRequestsDetail.stringValue))")

            // 4. P1-4: 存在 SSH 时切回本机配额再点「打开总览页 ↗」应沿用本机视角（carryLocalToOverview=true）；断开 SSH 后自动回落 all
            p14Host.setActiveNodeScope(.local, userInitiated: true)
            p14Menu.openMainBtn.performClick(nil)
            check(p14Host.overviewEnvironmentKey == "local", "P1-4: Clicking 打开总览页 from Quota tab with local selected while SSH exists must carry local scope to Overview (got \(p14Host.overviewEnvironmentKey))")
            p14Host.syncRemoteSessionsFromPayload([], focusedKey: "local")
            check(p14Host.overviewEnvironmentKey == "all", "P1-4: Disconnecting SSH must reset Overview overviewEnvironmentKey back to all (got \(p14Host.overviewEnvironmentKey))")
            }
            pump()
        }

        // Wave 1 专项验收：EnvironmentContextPill 自绘胶囊/菜单保留、MenuFloatingPanel & First-Mouse、顶栏三控件显隐保活、以及 UsagePage/UsageLogController 单账号+未关联自动隐藏
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)

            // 1. EnvironmentContextPill .headerPill (26pt) vs .menuHeaderPill (24pt)、displayTitle 纯净度、菜单保留百分比和邮箱、selectItem(id:notify:) 与 buildMenu() 动作触发
            let headerPill = EnvironmentContextPill(style: .headerPill, compact: false, minWidth: 68, maxWidth: 168)
            let menuPill = EnvironmentContextPill(style: .menuHeaderPill, compact: true, minWidth: 68, maxWidth: 154)
            check(headerPill.style == .headerPill && headerPill.pillHeight == 26, "Wave1: headerPill default height must be 26pt (got \(headerPill.pillHeight))")
            check(menuPill.style == .menuHeaderPill && menuPill.pillHeight == 24, "Wave1: menuHeaderPill default height must be 24pt (got \(menuPill.pillHeight))")

            let pillItems: [EnvironmentContextPill.Item] = [
                EnvironmentContextPill.Item(scope: .all, hostLabel: "全部", secondaryText: "100%"),
                EnvironmentContextPill.Item(scope: .local, hostLabel: "本机", secondaryText: "64%"),
                EnvironmentContextPill.Item(
                    scope: .remote(environmentId: "ssh:gpu-node"),
                    hostLabel: "SSH · gpu-node-01",
                    state: .online,
                    windowCount: 2,
                    email: "alice@example.com",
                    secondaryText: "36%"
                )
            ]
            var scopeEvents: [EnvironmentScope] = []
            var idEvents: [String] = []
            menuPill.onSelectScope = { scopeEvents.append($0) }
            menuPill.onSelectId = { idEvents.append($0) }

            menuPill.update(items: pillItems, selectedScope: .all, isActive: false)
            check(menuPill.displayTitle == "全部" && !menuPill.displayTitle.contains("100%") && !menuPill.displayTitle.contains("●"), "Wave1: Selecting 全部 with secondaryText=100% must keep displayTitle == 全部 (got \(menuPill.displayTitle))")
            check(menuPill.triggerButton.itemKind == .all && menuPill.triggerButton.acceptsFirstMouse(for: nil), "Wave1: all-scope TriggerButton must use .all kind and acceptsFirstMouse")

            let builtMenu = menuPill.buildMenu()
            let builtTitles = builtMenu.items.map { $0.attributedTitle?.string ?? $0.title }
            check(builtTitles.contains { $0.contains("全部") && $0.contains("100%") }, "Wave1: buildMenu() must retain 100% secondary text for 全部: \(builtTitles)")
            check(builtTitles.contains { $0.contains("gpu-node-01") && $0.contains("alice@example.com") && $0.contains("36%") }, "Wave1: buildMenu() must retain email and 36% for SSH item: \(builtTitles)")

            if let sshMenuItem = builtMenu.items.first(where: { ($0.representedObject as? String) == "ssh:gpu-node" }),
               let action = sshMenuItem.action {
                NSApp.sendAction(action, to: sshMenuItem.target, from: sshMenuItem)
            } else {
                check(false, "Wave1: buildMenu() must expose actionable ssh:gpu-node menu item")
            }
            check(menuPill.selectedScope == .remote(environmentId: "ssh:gpu-node") && menuPill.isActive, "Wave1: buildMenu() item action must select ssh:gpu-node and activate pill")
            check(menuPill.displayTitle == "gpu-node-01" && !menuPill.displayTitle.contains("●") && !menuPill.displayTitle.contains("alice@example.com") && !menuPill.displayTitle.contains("36%"), "Wave1: SSH collapsed displayTitle must be pure hostname gpu-node-01 without dot/email/pct (got \(menuPill.displayTitle))")
            check(menuPill.triggerButton.itemKind == .ssh, "Wave1: SSH TriggerButton must have itemKind == .ssh")
            check(scopeEvents == [.remote(environmentId: "ssh:gpu-node")] && idEvents == ["ssh:gpu-node"], "Wave1: buildMenu() action must notify onSelectScope and onSelectId")

            check(menuPill.selectItem(id: "local", notify: false), "Wave1: selectItem(id: local, notify: false) must succeed")
            check(menuPill.selectedScope == .local && menuPill.displayTitle == "本机" && scopeEvents.count == 1 && idEvents.count == 1, "Wave1: selectItem(notify: false) must update displayTitle without firing callbacks")
            check(menuPill.selectItem(id: "all", notify: true), "Wave1: selectItem(id: all, notify: true) must succeed")
            check(menuPill.selectedScope == .all && !menuPill.isActive && menuPill.displayTitle == "全部" && scopeEvents.last == .all && idEvents.last == "all", "Wave1: selectItem(notify: true) must reset to all and fire callbacks")

            // 2. First-Mouse 全控件校验 + MenuFloatingPanel.worksWhenModal + 菜单栏顶栏三控件在 Tab 切换与显隐后全部 isEnabled == true && alphaValue == 1.0
            let testDesignBtn = DesignButton(title: "Test", target: nil, action: nil)
            let testSegTabs = MenuSegmentedTabsView(items: ["A", "B"], style: .primaryTabs, accessibilityLabel: "Wave1TestTabs")
            let segButtons = findButtons(testSegTabs).compactMap { $0 as? MenuSegmentedTabsView.SegmentItemButton }
            let testPlainBtn = MenuPlainClickButton(frame: .zero)
            check(testDesignBtn.acceptsFirstMouse(for: nil), "Wave1: DesignButton must return acceptsFirstMouse == true")
            check(!segButtons.isEmpty && segButtons.allSatisfy { $0.acceptsFirstMouse(for: nil) }, "Wave1: SegmentItemButton must return acceptsFirstMouse == true")
            check(testPlainBtn.acceptsFirstMouse(for: nil), "Wave1: MenuPlainClickButton must return acceptsFirstMouse == true")

            let w1Host = Assistant(state: state.appendingPathComponent("wave1-menu-topbar-audit"))
            w1Host.configuration = try ConfigurationStore(state: w1Host.state)
            w1Host.bridge = BackendBridge(resources: state, state: w1Host.state)
            w1Host.reachable = true
            w1Host.cachedAccounts = [
                ["id": "acc-1", "name": "User", "email": "user@example.invalid", "subscription_tier": "PRO"]
            ]
            w1Host.activeAccountId = "acc-1"
            w1Host.statusValue = LiveStatus(["mode": "connected", "running": true, "runningChannel": "stable", "remoteSyncRevision": 1])
            w1Host.cachedUsageReportsByPeriod["today"] = [
                "ok": true,
                "period": "today",
                "selectedEnvironmentId": "all",
                "selectedAccountId": "all",
                "availableEnvironments": [
                    ["id": "all", "kind": "all", "label": "全部", "online": true, "total_tokens": 2000],
                    ["id": "local", "kind": "local", "label": "本机", "online": true, "total_tokens": 1000],
                    ["id": "ssh:w1-host", "kind": "ssh", "label": "w1-host", "online": true, "total_tokens": 1000]
                ],
                "summary": ["availability": "complete", "totalTokens": 2000, "requestCount": 2, "estimatedUsd": 0.02],
                "byModel": []
            ]
            w1Host.syncRemoteSessionsFromPayload([
                [
                    "remoteKey": "rk-w1",
                    "environmentId": "ssh:w1-host",
                    "hostLabel": "w1-host",
                    "state": "connected",
                    "email": "user@example.invalid",
                    "matchedLocalAccountId": "acc-1",
                    "focused": true,
                    "quota": ["models": ["gemini": ["remaining": 90]]]
                ]
            ], focusedKey: "remote:rk-w1", notifyUI: false)

            let w1Ctrl = w1Host.ensureMenuPanelController()
            let w1Panel = w1Host.ensureMenuPanel(hosting: w1Ctrl)
            Assistant.configureHeadlessWindowIfNeeded(w1Panel)
            defer {
                w1Host.bridge.fixtureReply = nil
                w1Host.menuPanelController = nil
                w1Panel.contentView = nil
                w1Panel.orderOut(nil)
                w1Host.window?.orderOut(nil)
            }
            check(w1Panel.worksWhenModal, "Wave1: MenuFloatingPanel must set worksWhenModal == true")
            check(w1Ctrl.headerRefreshButton.acceptsFirstMouse(for: nil) && w1Ctrl.moreButton.acceptsFirstMouse(for: nil) && w1Ctrl.contextPill.triggerButton.acceptsFirstMouse(for: nil), "Wave1: MenuPanel top bar 3 controls must all accept first mouse")

            w1Ctrl.panelWillOpen()
            pump()
            for tab in [0, 2, 0, 1, 2, 0] {
                w1Ctrl.selectTab(tab, persist: false)
                pump()
                check(w1Ctrl.headerRefreshButton.isEnabled && w1Ctrl.headerRefreshButton.alphaValue == 1.0 && !w1Ctrl.headerRefreshButton.isHidden, "Wave1: Tab \(tab) must keep headerRefreshButton enabled and alphaValue == 1.0")
                check(w1Ctrl.moreButton.isEnabled && w1Ctrl.moreButton.alphaValue == 1.0 && !w1Ctrl.moreButton.isHidden, "Wave1: Tab \(tab) must keep moreButton enabled and alphaValue == 1.0")
                check(w1Ctrl.contextPill.isEnabled && w1Ctrl.contextPill.alphaValue == 1.0, "Wave1: Tab \(tab) must keep contextPill enabled and alphaValue == 1.0")
                if tab == 2 {
                    check(w1Ctrl.contextPill.isHidden, "Wave1: Tab 2 must hide contextPill without disabling it")
                } else {
                    check(!w1Ctrl.contextPill.isHidden, "Wave1: Tab \(tab) with SSH present must show contextPill")
                }
            }

            // 3. UsagePage 与 UsageLogController 在仅单真实账号且 unattributedRequests > 0 时自动隐藏 accountPopup，且彻底无未关联账号项
            let w1UsageHost = Assistant(state: state.appendingPathComponent("wave1-single-account-hide"))
            w1UsageHost.configuration = try ConfigurationStore(state: w1UsageHost.state)
            w1UsageHost.bridge = BackendBridge(resources: state, state: w1UsageHost.state)
            w1UsageHost.reachable = true
            w1UsageHost.cachedAccounts = [
                ["id": "acc-only", "name": "Only", "email": "only@example.invalid", "subscription_tier": "PRO"]
            ]
            w1UsageHost.usageSelectedAccount = "unattributed"
            w1UsageHost.statusValue = LiveStatus(["mode": "connected", "running": true, "runningChannel": "stable"])
            let w1UsageWin = makeHeadlessHostWindow(width: 900, height: 600)
            w1UsageHost.window = w1UsageWin
            defer {
                w1UsageHost.bridge.fixtureReply = nil
                w1UsageHost.window = nil
                w1UsageWin.orderOut(nil)
            }
            w1UsageHost.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                let singleAccs: [[String: Any]] = [
                    ["id": "all", "email": "全部账号", "label": "全部账号", "total_tokens": 5000, "request_count": 2],
                    ["id": "acc-only", "email": "only@example.invalid", "label": "only@example.invalid", "total_tokens": 2000, "request_count": 1]
                ]
                let envs: [[String: Any]] = [
                    ["id": "all", "kind": "all", "label": "全部", "online": true, "total_tokens": 5000, "request_count": 2],
                    ["id": "local", "kind": "local", "label": "本机", "online": true, "total_tokens": 3000, "request_count": 1],
                    ["id": "ssh:only-ssh", "kind": "ssh", "label": "only-ssh", "online": true, "total_tokens": 2000, "request_count": 1]
                ]
                if cmd == "usage_summary" {
                    return [
                        "ok": true,
                        "period": "today",
                        "snapshotId": "w1-single-acc",
                        "selectedEnvironmentId": payload["environmentId"] as? String ?? "all",
                        "selectedAccountId": payload["accountId"] as? String ?? "all",
                        "unattributedRequests": 5,
                        "unattributedTokens": 3000,
                        "availableEnvironments": envs,
                        "availableAccounts": singleAccs,
                        "environmentBreakdown": ["local_tokens": 3000, "ssh_tokens": 2000, "local_share_pct": 60, "ssh_share_pct": 40, "has_ssh_data": true],
                        "summary": ["availability": "complete", "totalTokens": 5000, "requestCount": 2, "estimatedUsd": 0.05, "unattributedRequests": 5, "unattributedTokens": 3000],
                        "byModel": [],
                        "hourly": [],
                        "daily": []
                    ]
                }
                if cmd == "usage_events" {
                    return [
                        "ok": true,
                        "snapshot_id": "w1-single-ev",
                        "generated_at": Int(Date().timeIntervalSince1970),
                        "period": "today",
                        "selectedEnvironmentId": payload["environmentId"] as? String ?? "all",
                        "selectedAccountId": payload["accountId"] as? String ?? "all",
                        "total": 0,
                        "rows": [],
                        "availableEnvironments": envs,
                        "availableAccounts": singleAccs
                    ]
                }
                return ["ok": true]
            }

            let w1UsagePage = UsagePage(app: w1UsageHost)
            _ = w1UsagePage.view
            w1UsageHost.usagePage = w1UsagePage
            w1UsageWin.contentView = w1UsagePage.view
            w1UsagePage.update(force: true)
            waitUntil(step: 0.01, description: "Wave1 single-account UsagePage fetch") { !w1UsagePage.loading && !w1UsagePage.environmentPill.isHidden }
            check(w1UsagePage.selectedAccountId == "all" && w1UsageHost.usageSelectedAccount == "all", "Wave1: Legacy unattributed in UsagePage must normalize to all")
            let w1PageAccIds = (w1UsagePage.accountPopup.menu?.items ?? []).compactMap { $0.representedObject as? String }
            check(w1PageAccIds == ["all", "acc-only"] && !w1UsagePage.accountPopup.itemTitles.contains(L10n.t("usage.account.unattributed")), "Wave1: Single-account UsagePage accountPopup must only have all + real account without unattributed (got \(w1PageAccIds))")
            check(w1UsagePage.accountPopup.isHidden, "Wave1: UsagePage with only 1 real account must hide accountPopup even when unattributedRequests > 0")
            let w1PageCell = w1UsagePage.accountPopup.cell as? DesignPopUpCell
            check(w1PageCell?.visualStyle == .headerPill && w1PageCell?.customHeight == 26 && w1PageCell?.fitsSelectedTitleOnly == true, "Wave1: Single-account UsagePage accountPopup cell must still configure .headerPill 26pt fitsSelectedTitleOnly")

            let w1LogCtrl = UsageLogController(app: w1UsageHost, period: "today", environmentId: "all", accountId: "unattributed")
            w1LogCtrl.show(in: w1UsageWin) {}
            waitUntil(step: 0.01, description: "Wave1 single-account UsageLogController fetch") { !w1LogCtrl.loading }
            check(w1LogCtrl.selectedAccountId == "all", "Wave1: UsageLogController with accountId=unattributed must normalize to all")
            let w1LogAccIds = (w1LogCtrl.accountPopup.menu?.items ?? []).compactMap { $0.representedObject as? String }
            check(w1LogAccIds == ["all", "acc-only"] && !w1LogCtrl.accountPopup.itemTitles.contains(L10n.t("usage.account.unattributed")), "Wave1: Single-account UsageLogController accountPopup must exclude unattributed (got \(w1LogAccIds))")
            check(w1LogCtrl.accountPopup.isHidden, "Wave1: UsageLogController with only 1 real account must hide accountPopup even when unattributedRequests > 0")
            let w1LogCell = w1LogCtrl.accountPopup.cell as? DesignPopUpCell
            check(w1LogCell?.visualStyle == .headerPill && w1LogCell?.customHeight == 26 && w1LogCell?.fitsSelectedTitleOnly == true, "Wave1: Single-account UsageLogController accountPopup cell must configure .headerPill 26pt fitsSelectedTitleOnly")
            w1LogCtrl.closeSheet()
            waitForSheetDetach(on: w1UsageWin, description: "Wave1 single-account UsageLogController detach")
        }

        // 4. Online SSH standby account must never leak "切换后同步 / 切换后更新 / 预计已重置 · 切换后更新"
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let remoteQuotaGroups: [[String: Any]] = [[
                "key": "gemini", "displayName": "Gemini", "summaryLabel": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                "windows": [[
                    "id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.97, "stale": false,
                    "resetTime": ISO8601DateFormatter().string(from: Date().addingTimeInterval(-600)),
                    "resetCountdown": "已过"
                ]]
            ]]
            let equalStamp = Double(Int(Date().timeIntervalSince1970))
            let rawSshStandbyAccount: [String: Any] = [
                "id": "acc-ssh-standby",
                "name": "SSH Standby User",
                "email": "ssh-standby@example.invalid",
                "subscription_tier": "FREE",
                "quota_last_updated": equalStamp,
                "quota": ["last_updated": equalStamp],
                "quotaGroups": remoteQuotaGroups,
                "standbyRefreshStatus": ["mode": "snapshot_cooling"]
            ]
            let onlineSshHost = CanonicalHostEnvironment(
                environmentId: "ssh:remote-ssh-node",
                hostLabel: "SSH: remote-ssh-node",
                primaryRemoteKey: "rk-node",
                windowCount: 1,
                state: .online,
                email: "ssh-standby@example.invalid",
                name: "SSH Standby User",
                tier: "FREE",
                matchedLocalAccountId: "acc-ssh-standby",
                lastError: "",
                quotaLastUpdated: equalStamp,
                observedAt: equalStamp,
                lastFocusedAt: equalStamp,
                rawSession: ["quotaGroups": remoteQuotaGroups, "quota_last_updated": equalStamp, "quota": ["last_updated": equalStamp]],
                quotaFreshness: .fresh
            )
            let fusedTie = SshEnvironmentResolver.fuseAccountQuota(account: rawSshStandbyAccount, hosts: [onlineSshHost])
            check(fusedTie["standbyRefreshStatus"] == nil, "fuseAccountQuota tie-break with online SSH must strip standbyRefreshStatus")
            check((fusedTie["quotaSourceEnvironmentId"] as? String) == "ssh:remote-ssh-node", "fuseAccountQuota tie-break must attach remote quotaSourceEnvironmentId (got \(String(describing: fusedTie["quotaSourceEnvironmentId"])))")

            var contractWithActiveRemote = rawSshStandbyAccount
            contractWithActiveRemote["standbyRefreshStatus"] = ["mode": "snapshot_cooldown_elapsed"]
            contractWithActiveRemote["activeRemoteEnvIds"] = ["ssh:remote-ssh-node"]
            let suppressedContract = QuotaPresentation.contract(contractWithActiveRemote)
            check(suppressedContract.standbyMode == nil, "QuotaPresentation.contract with activeRemoteEnvIds must suppress standbyMode")
            let overdueResetText = suppressedContract.displayGroups.first?.windows.first?.effectiveResetText(at: Date(), compact: false) ?? ""
            check(!overdueResetText.contains("切换后更新") && !overdueResetText.contains("预计已重置"), "Overdue window on online SSH account must not show 预计已重置 · 切换后更新 (got \(overdueResetText))")

            let sshMenuCard = MenuExpandableAccountCardView(accountId: "acc-ssh-standby")
            sshMenuCard.apply(
                account: rawSshStandbyAccount,
                isCurrent: false,
                isLiveVerified: false,
                isRecommended: false,
                isExpanded: true,
                reachable: true,
                switchInFlight: false,
                globalBusy: false,
                singleBusy: false,
                singleError: nil,
                matchingSshHosts: [onlineSshHost],
                hasSshHosts: true
            )
            check(sshMenuCard.timestampLabel.stringValue.contains("同步自 remote-ssh-node"), "MenuExpandableAccountCardView for online SSH standby must display 同步自 remote-ssh-node (got \(sshMenuCard.timestampLabel.stringValue))")
            check(!sshMenuCard.timestampLabel.stringValue.contains("切换后同步") && !sshMenuCard.timestampLabel.stringValue.contains("切换后更新"), "MenuExpandableAccountCardView for online SSH standby must not show 切换后同步/更新 (got \(sshMenuCard.timestampLabel.stringValue))")

            let offlineMenuCard = MenuExpandableAccountCardView(accountId: "acc-ssh-standby")
            offlineMenuCard.apply(
                account: rawSshStandbyAccount,
                isCurrent: false,
                isLiveVerified: false,
                isRecommended: false,
                isExpanded: true,
                reachable: true,
                switchInFlight: false,
                globalBusy: false,
                singleBusy: false,
                singleError: nil,
                matchingSshHosts: [],
                hasSshHosts: true
            )
            check(offlineMenuCard.timestampLabel.stringValue.contains("切换后更新"), "MenuExpandableAccountCardView for truly offline standby must retain 切换后更新 (got \(offlineMenuCard.timestampLabel.stringValue))")
        }

        // 5. Unified AccountQuotaDisplayState: per-window observedAt fallback, sourceHost/activeRemoteEnvIds standby suppression, and freshness.isStaleOrDegraded + forceStale consistency
        do {
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let nowRef = Date(timeIntervalSince1970: 1_770_000_000)
            let futureIso = ISO8601DateFormatter().string(from: nowRef.addingTimeInterval(3 * 3600))
            let winObsFreshMs = (nowRef.timeIntervalSince1970 - 120) * 1000.0
            let winObsStaleSec = nowRef.timeIntervalSince1970 - 1800

            // 5a) Per-window observedAt / observed_at fallback when top-level timestamps are missing or <= 0
            let windowFallbackFreshAcc: [String: Any] = [
                "id": "acc-win-obs-fresh",
                "email": "obs-fresh@example.invalid",
                "quota_last_updated": 0,
                "quota": ["last_updated": 0],
                "quotaGroups": [[
                    "key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                    "windows": [
                        ["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.85, "stale": false, "observedAt": winObsFreshMs, "resetTime": futureIso],
                        ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.70, "stale": false, "observed_at": winObsStaleSec, "resetTime": futureIso]
                    ]
                ]]
            ]
            let freshFallbackState = SshEnvironmentResolver.resolveAccountQuotaDisplayState(
                forAccount: windowFallbackFreshAcc,
                staleThresholdSeconds: 900,
                now: nowRef
            )
            check(abs(freshFallbackState.timestamp - (nowRef.timeIntervalSince1970 - 120)) < 0.01, "Unified resolver must pick latest per-window observedAt (ms normalized) when top-level timestamps <= 0 (got \(freshFallbackState.timestamp))")
            check(freshFallbackState.freshness == .fresh && !freshFallbackState.forceAllStale, "Fresh per-window observedAt fallback must resolve to .fresh without forceAllStale")

            let windowFallbackStaleAcc: [String: Any] = [
                "id": "acc-win-obs-stale",
                "email": "obs-stale@example.invalid",
                "quota": [
                    "quota_groups": [[
                        "key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                        "windows": [[
                            "id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.80, "stale": false,
                            "observed_at": winObsStaleSec, "resetTime": futureIso
                        ]]
                    ]]
                ]
            ]
            let staleFallbackState = SshEnvironmentResolver.resolveAccountQuotaDisplayState(
                forAccount: windowFallbackStaleAcc,
                staleThresholdSeconds: 900,
                now: nowRef
            )
            check(abs(staleFallbackState.timestamp - winObsStaleSec) < 0.01, "Unified resolver must fallback to nested quota.quota_groups[].windows[].observed_at (got \(staleFallbackState.timestamp))")
            check(staleFallbackState.freshness == .stale && staleFallbackState.freshness.isStaleOrDegraded && staleFallbackState.forceAllStale, "Expired per-window observed_at fallback must mark both freshness=.stale and forceAllStale=true")

            // 5b) activeRemoteEnvIds and sourceHost suppress standbyMode consistently across resolver & MenuExpandableAccountCardView
            let activeRemoteIdsAcc: [String: Any] = [
                "id": "acc-remote-ids-standby",
                "email": "remote-ids@example.invalid",
                "quota_last_updated": nowRef.timeIntervalSince1970 - 60,
                "activeRemoteEnvIds": ["ssh:gpu-box"],
                "standbyRefreshStatus": ["mode": "snapshot_cooling"],
                "quotaGroups": [[
                    "key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                    "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.90, "stale": false, "resetTime": futureIso]]
                ]]
            ]
            let activeIdsState = SshEnvironmentResolver.resolveAccountQuotaDisplayState(
                forAccount: activeRemoteIdsAcc,
                matchingHosts: [],
                staleThresholdSeconds: 900,
                now: nowRef
            )
            check(activeIdsState.isRemoteActive && activeIdsState.standbyMode == nil && activeIdsState.contract.standbyMode == nil, "activeRemoteEnvIds alone must suppress standbyMode even when matchingHosts is empty")

            let cardWithActiveIds = MenuExpandableAccountCardView(accountId: "acc-remote-ids-standby")
            cardWithActiveIds.apply(
                account: activeRemoteIdsAcc,
                isCurrent: false,
                isLiveVerified: false,
                isRecommended: false,
                isExpanded: true,
                reachable: true,
                switchInFlight: false,
                globalBusy: false,
                singleBusy: false,
                singleError: nil,
                matchingSshHosts: [],
                hasSshHosts: true,
                staleThresholdSeconds: 900
            )
            check(!cardWithActiveIds.timestampLabel.stringValue.contains("切换后更新"), "MenuExpandableAccountCardView must suppress standby copy when activeRemoteEnvIds is non-empty (got \(cardWithActiveIds.timestampLabel.stringValue))")

            let sourceEnvNode = CanonicalHostEnvironment(
                environmentId: "ssh:dev-arm",
                hostLabel: "dev-arm",
                primaryRemoteKey: "rk-arm",
                windowCount: 1,
                state: .offlineRecent,
                email: "source-host@example.invalid",
                name: "Source Host User",
                tier: "PRO",
                matchedLocalAccountId: "acc-source-host",
                lastError: "",
                quotaLastUpdated: nowRef.timeIntervalSince1970 - 60,
                observedAt: nowRef.timeIntervalSince1970 - 60,
                lastFocusedAt: 0,
                rawSession: [:]
            )
            let sourceHostAcc: [String: Any] = [
                "id": "acc-source-host",
                "email": "source-host@example.invalid",
                "quota_last_updated": nowRef.timeIntervalSince1970 - 60,
                "quotaSourceEnvironmentId": "ssh:dev-arm",
                "standbyRefreshStatus": ["mode": "snapshot_cooldown_elapsed"],
                "quotaGroups": [[
                    "key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                    "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.65, "stale": false, "resetTime": futureIso]]
                ]]
            ]
            let sourceHostState = SshEnvironmentResolver.resolveAccountQuotaDisplayState(
                forAccount: sourceHostAcc,
                matchingHosts: [],
                sourceEnvironment: sourceEnvNode,
                staleThresholdSeconds: 900,
                now: nowRef
            )
            check(sourceHostState.sourceHost?.environmentId == "ssh:dev-arm" && sourceHostState.displayRemoteHost?.environmentId == "ssh:dev-arm" && sourceHostState.standbyMode == nil, "Explicit sourceEnvironment must set sourceHost/displayRemoteHost and suppress standbyMode")

            let localSourceStandbyAcc: [String: Any] = [
                "id": "acc-local-standby",
                "email": "local-standby@example.invalid",
                "quota_last_updated": nowRef.timeIntervalSince1970 - 60,
                "quotaSourceEnvironmentId": "local",
                "standbyRefreshStatus": ["mode": "snapshot_cooling"]
            ]
            let localSourceState = SshEnvironmentResolver.resolveAccountQuotaDisplayState(
                forAccount: localSourceStandbyAcc,
                matchingHosts: [],
                staleThresholdSeconds: 900,
                now: nowRef
            )
            check(!localSourceState.isRemoteActive && localSourceState.standbyMode == "snapshot_cooling", "quotaSourceEnvironmentId == local must not suppress standbyMode")

            // 5c) freshness.isStaleOrDegraded consistency (.offlineSnapshot / .errorFallback / .authExpired / partial stale_groups) & AccountsPage forceStale propagation
            let freshStamp = Date().timeIntervalSince1970 - 30
            let futureLiveIso = ISO8601DateFormatter().string(from: Date().addingTimeInterval(3 * 3600))
            let degradedCases: [(name: String, expected: QuotaFreshness, extra: [String: Any])] = [
                ("offlineSnapshot", .offlineSnapshot, ["quotaFreshness": "offline_snapshot"]),
                ("errorFallback", .errorFallback, ["quota_refresh_error": "network timeout"]),
                ("authExpired", .authExpired, ["credentialReadiness": ["state": "needs_authorization"]])
            ]
            for itemCase in degradedCases {
                var acc: [String: Any] = [
                    "id": "acc-\(itemCase.name)",
                    "email": "\(itemCase.name)@example.invalid",
                    "quota_last_updated": freshStamp,
                    "quotaGroups": [[
                        "key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                        "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.75, "stale": false, "resetTime": futureLiveIso]]
                    ]]
                ]
                for (k, v) in itemCase.extra { acc[k] = v }
                let st = SshEnvironmentResolver.resolveAccountQuotaDisplayState(
                    forAccount: acc,
                    staleThresholdSeconds: 900,
                    now: Date()
                )
                check(st.freshness == itemCase.expected && st.freshness.isStaleOrDegraded && st.forceAllStale, "Unified state for \(itemCase.name) must have freshness=\(itemCase.expected.rawValue), isStaleOrDegraded=true, forceAllStale=true")
            }

            let partialStaleAcc: [String: Any] = [
                "id": "acc-partial-stale",
                "email": "partial@example.invalid",
                "quota": ["last_updated": freshStamp, "stale_groups": [["name": "Claude/GPT", "observed_at": freshStamp - 600]]]
            ]
            let partialState = SshEnvironmentResolver.resolveAccountQuotaDisplayState(
                forAccount: partialStaleAcc,
                staleThresholdSeconds: 900,
                now: Date()
            )
            check(partialState.freshness == .stale && partialState.freshness.isStaleOrDegraded && !partialState.forceAllStale, "Partial stale_groups must mark freshness=.stale without forcing fresh windows stale")

            let degradedHost = Assistant(state: state.appendingPathComponent("degraded-freshness-accounts"))
            degradedHost.configuration = try ConfigurationStore(state: degradedHost.state)
            degradedHost.bridge = BackendBridge(resources: state, state: degradedHost.state)
            degradedHost.reachable = true
            let offlineSnapAcc: [String: Any] = [
                "id": "acc-offline-card",
                "email": "offline-card@example.invalid",
                "subscription_tier": "PRO",
                "quotaFreshness": "offline_snapshot",
                "quota_last_updated": freshStamp,
                "quotaGroups": [[
                    "key": "gemini", "displayName": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known",
                    "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.88, "stale": false, "resetTime": futureLiveIso]]
                ]]
            ]
            degradedHost.bridge.fixtureReply = { req in
                let cmd = req["command"] as? String ?? ""
                if cmd == "account_list" {
                    return ["ok": true, "accounts": [offlineSnapAcc], "activeId": "acc-offline-card", "pendingSwitch": false]
                }
                return ["ok": true]
            }
            let degradedAccountsPage = AccountsPage(app: degradedHost)
            degradedAccountsPage.fetch(["accounts": [offlineSnapAcc], "activeId": "acc-offline-card", "pendingSwitch": false]); pump()
            if let offlineCard = degradedAccountsPage.cardViewsById["acc-offline-card"] {
                let staleSuffixWord = L10n.t("accounts.updated_at_stale", ["time": "T"]).replacingOccurrences(of: "T", with: "")
                check(offlineCard.updateLabel.stringValue.contains("待刷新") || offlineCard.updateLabel.stringValue.contains(staleSuffixWord), "AccountsLocalCards must mark offline_snapshot footer as stale (got \(offlineCard.updateLabel.stringValue))")
                func collectQuotaBars(_ root: NSView) -> [QuotaBarView] {
                    var res: [QuotaBarView] = []
                    if let bar = root as? QuotaBarView { res.append(bar) }
                    for sub in root.subviews { res.append(contentsOf: collectQuotaBars(sub)) }
                    return res
                }
                let bars = collectQuotaBars(offlineCard.coreQuotaStack)
                check(!bars.isEmpty && bars.allSatisfy { $0.staleData }, "AccountsLocalCards must propagate forceAllStale to QuotaBarView bars for offline_snapshot")
            } else {
                check(false, "Expected degraded offline_snapshot card in AccountsPage")
            }
        }

        // MARK: - P0-1 & P0-6 Regression Guards (Breathing Pulse Reduce-Motion Safety & Proxy URL Redaction)
        do {
            // P0-1: startBreathingPulse must never infinitely recurse when animations are disabled or button has no window
            let detachedStatusBtn = NSButton(frame: NSRect(x: 0, y: 0, width: 22, height: 22))
            detachedStatusBtn.alphaValue = 0.55
            assistant.triggerBreathingPulseForTesting(baseAlpha: 1.0, button: detachedStatusBtn)
            check(!assistant.isBreathing, "P0-1: startBreathingPulse must reset isBreathing when button has no window or animations are disabled")
            check(abs(detachedStatusBtn.alphaValue - 1.0) < 0.001, "P0-1: startBreathingPulse must restore baseAlpha on non-animated exit (got \(detachedStatusBtn.alphaValue))")

            let attachedStatusBtn = NSButton(frame: NSRect(x: 0, y: 0, width: 22, height: 22))
            attachedStatusBtn.alphaValue = 0.40
            window.contentView?.addSubview(attachedStatusBtn)
            defer { attachedStatusBtn.removeFromSuperview() }
            assistant.triggerBreathingPulseForTesting(baseAlpha: 0.85, button: attachedStatusBtn)
            check(!assistant.isBreathing, "P0-1: startBreathingPulse must not recurse when Design.shouldAnimate is false")
            check(abs(attachedStatusBtn.alphaValue - 0.85) < 0.001, "P0-1: attached button must restore baseAlpha when Design.shouldAnimate is false (got \(attachedStatusBtn.alphaValue))")

            // P0-6: Proxy URL redaction for UI display while preserving launchEnvironment credentials
            check(SystemProxyResolver.redactProxyUrl("http://127.0.0.1:7890") == "http://127.0.0.1:7890", "P0-6: credential-free HTTP proxy must remain unchanged")
            check(SystemProxyResolver.redactProxyUrl("https://proxy.local:8443") == "https://proxy.local:8443", "P0-6: credential-free HTTPS proxy must remain unchanged")
            check(SystemProxyResolver.redactProxyUrl("http://[::1]:7890") == "http://[::1]:7890", "P0-6: IPv6 credential-free proxy must remain unchanged")
            check(SystemProxyResolver.redactProxyUrl("http://alice:s3cr3t@127.0.0.1:7890") == "http://[REDACTED]@127.0.0.1:7890", "P0-6: user:pass must redact full userinfo")
            check(SystemProxyResolver.redactProxyUrl("http://alice:p@ss:123@127.0.0.1:8080") == "http://[REDACTED]@127.0.0.1:8080", "P0-6: password containing @ and : must redact cleanly")
            check(SystemProxyResolver.redactProxyUrl("http://tok_xyz@127.0.0.1:7890") == "http://[REDACTED]@127.0.0.1:7890", "P0-6: bare token userinfo must be redacted")
            check(SystemProxyResolver.redactProxyUrl("http://:secret@127.0.0.1:7890") == "http://[REDACTED]@127.0.0.1:7890", "P0-6: empty-user password must be redacted")
            check(SystemProxyResolver.redactProxyUrl("socks5://bob:pw@127.0.0.1:1080") == "socks5://[REDACTED]@127.0.0.1:1080", "P0-6: socks5 credentials must be redacted")
            check(SystemProxyResolver.redactProxyUrl("http://user:pa/ss@127.0.0.1:7890") == "http://[REDACTED]@127.0.0.1:7890", "P0-6: password containing unencoded / must redact cleanly")
            check(SystemProxyResolver.redactProxyUrl("http://user:pa?ss@127.0.0.1:7890") == "http://[REDACTED]@127.0.0.1:7890", "P0-6: password containing unencoded ? must redact cleanly")
            check(SystemProxyResolver.redactProxyUrl("http://user:pa#ss@127.0.0.1:7890") == "http://[REDACTED]@127.0.0.1:7890", "P0-6: password containing unencoded # must redact cleanly")
            check(SystemProxyResolver.redactProxyUrl("http://user:p@ss/123@127.0.0.1:7890") == "http://[REDACTED]@127.0.0.1:7890", "P0-6: password containing @ and / must redact cleanly")
            check(SystemProxyResolver.redactProxyUrl("http://user:pa/ss@127.0.0.1:7890/proxy.pac?tok=1", preservePath: true) == "http://[REDACTED]@127.0.0.1:7890/proxy.pac", "P0-6: preservePath must survive unencoded / in password")
            check(SystemProxyResolver.redactProxyUrl("http://127.0.0.1:7890/path?email=a@example.test") == "http://127.0.0.1:7890", "P0-6: @ inside query of credential-free proxy URL must not be treated as userinfo")
            check(SystemProxyResolver.redactProxyUrl("http://secret/token@example.invalid/proxy.pac", preservePath: true) == "http://[REDACTED]@example.invalid/proxy.pac", "P0-6: portless token-with-slash PAC URL must redact cleanly")
            check(SystemProxyResolver.redactProxyUrl("http://user:1234/secret@example.invalid") == "http://[REDACTED]@example.invalid", "P0-6: portless numeric password prefix with slash must redact cleanly")
            check(SystemProxyResolver.redactProxyUrl("http://user:1234?secret@example.invalid") == "http://[REDACTED]@example.invalid", "P0-6: portless numeric password prefix with query must redact cleanly")
            check(SystemProxyResolver.redactProxyUrl("http://user:1234#secret@example.invalid") == "http://[REDACTED]@example.invalid", "P0-6: portless numeric password prefix with hash must redact cleanly")
            check(SystemProxyResolver.redactProxyUrl("http://alice:p/ss@") == "http://[REDACTED]", "P0-6: dangling @ with broken userinfo must fail closed")
            check(SystemProxyResolver.redactProxyUrl("http://proxy.example.test/proxy.pac?email=a@example.test", preservePath: true) == "http://proxy.example.test/proxy.pac", "P0-6: credential-free portless PAC URL with @ in query must stay intact")
            check(SystemProxyResolver.hasEmbeddedCredentials("http://user:pa/ss@127.0.0.1:7890"), "P0-6: hasEmbeddedCredentials must detect password with unencoded /")
            check(SystemProxyResolver.hasEmbeddedCredentials("http://secret/token@example.invalid/proxy.pac"), "P0-6: hasEmbeddedCredentials must detect portless token-with-slash")
            check(SystemProxyResolver.hasEmbeddedCredentials("http://user:1234/secret@example.invalid"), "P0-6: hasEmbeddedCredentials must detect portless numeric password prefix")
            check(!SystemProxyResolver.hasEmbeddedCredentials("http://proxy.example.test/proxy.pac?email=a@example.test"), "P0-6: hasEmbeddedCredentials must ignore @ in PAC query")
            check(SystemProxyResolver.manualDisplayEndpoint("http://user:pa/ss@127.0.0.1:7890") == "http://127.0.0.1:7890", "P0-6: manualDisplayEndpoint must strip password with unencoded /")

            let emptySnap = SystemProxyResolver.readSystemProxySnapshot(rawSettings: [:])
            let credRes = SystemProxyResolver.resolve(mode: .manual, manualUrl: "http://alice:s3cr3t@127.0.0.1:7890", snapshot: emptySnap)
            if case .active(let httpUrl, let httpsUrl, _, let displayUrl) = credRes {
                check(httpUrl == "http://alice:s3cr3t@127.0.0.1:7890" && httpsUrl == "http://alice:s3cr3t@127.0.0.1:7890", "P0-6: launch URLs must preserve full credentials for env injection")
                check(displayUrl == "http://[REDACTED]@127.0.0.1:7890" && !displayUrl.contains("s3cr3t") && !displayUrl.contains("alice"), "P0-6: displayUrl must redact full userinfo (got \(displayUrl))")
                let env = SystemProxyResolver.launchEnvironment(for: credRes)
                check(env["HTTP_PROXY"] == "http://alice:s3cr3t@127.0.0.1:7890" && env["HTTPS_PROXY"] == "http://alice:s3cr3t@127.0.0.1:7890", "P0-6: launchEnvironment must keep real credentials")
            } else {
                check(false, "P0-6: expected .active resolution for manual proxy with credentials (got \(credRes))")
            }

            let matchedState = SystemProxyResolver.classifyRunningProxyState(
                expectedHttp: "http://alice:s3cr3t@127.0.0.1:7890",
                expectedHttps: "http://alice:s3cr3t@127.0.0.1:7890",
                appEnv: ["HTTPS_PROXY": "http://alice:s3cr3t@127.0.0.1:7890"],
                languageServerEnvs: [["HTTPS_PROXY": "http://alice:s3cr3t@127.0.0.1:7890"]]
            )
            if case .matched(let activeUrl) = matchedState {
                check(activeUrl == "http://[REDACTED]@127.0.0.1:7890" && !activeUrl.contains("s3cr3t") && !activeUrl.contains("alice"), "P0-6: .matched activeUrl must redact full userinfo (got \(activeUrl))")
            } else {
                check(false, "P0-6: expected .matched state (got \(matchedState))")
            }

            let overrideState = SystemProxyResolver.classifyRunningProxyState(
                expectedHttp: "http://alice:s3cr3t@127.0.0.1:7890",
                expectedHttps: "http://alice:s3cr3t@127.0.0.1:7890",
                appEnv: ["HTTPS_PROXY": "http://alice:s3cr3t@127.0.0.1:7890"],
                languageServerEnvs: [["HTTPS_PROXY": "http://shelluser:shellpass@127.0.0.1:9999"]]
            )
            if case .overriddenByShell(let lsActualUrl, let appInjectedUrl, let expectedUrl) = overrideState {
                check(!lsActualUrl.contains("shellpass") && lsActualUrl.contains("[REDACTED]"), "P0-6: overriddenByShell lsActualUrl must be redacted (got \(lsActualUrl))")
                check(!appInjectedUrl.contains("s3cr3t") && appInjectedUrl.contains("[REDACTED]"), "P0-6: overriddenByShell appInjectedUrl must be redacted (got \(appInjectedUrl))")
                check(!expectedUrl.contains("s3cr3t") && expectedUrl.contains("[REDACTED]"), "P0-6: overriddenByShell expectedUrl must be redacted (got \(expectedUrl))")
            } else {
                check(false, "P0-6: expected .overriddenByShell state (got \(overrideState))")
            }

            // [8-01] SystemProxy aggregation & unreadable env distinction
            let expectedProxy = "http://127.0.0.1:7890"
            let unreadableAppOnly = SystemProxyResolver.classifyRunningProxyState(
                expectedHttp: expectedProxy,
                expectedHttps: expectedProxy,
                appEnv: nil,
                languageServerEnvs: []
            )
            check(unreadableAppOnly == .unknown, "8-01: app=nil(unreadable) with no ls must classify as .unknown (got \(unreadableAppOnly))")

            let unreadableAppWithMatchedLs = SystemProxyResolver.classifyRunningProxyState(
                expectedHttp: expectedProxy,
                expectedHttps: expectedProxy,
                appEnv: nil,
                languageServerEnvs: [["HTTPS_PROXY": expectedProxy]]
            )
            check(unreadableAppWithMatchedLs == .unknown, "8-01: app=nil(unreadable) + ls=.matched must classify as .unknown (got \(unreadableAppWithMatchedLs))")

            let matchedAppWithUnreadableLs = SystemProxyResolver.classifyRunningProxyState(
                expectedHttp: expectedProxy,
                expectedHttps: expectedProxy,
                appEnv: ["HTTPS_PROXY": expectedProxy],
                languageServerEnvs: [nil]
            )
            check(matchedAppWithUnreadableLs == .unknown, "8-01: app=.matched + ls=nil(unreadable) must classify as .unknown (got \(matchedAppWithUnreadableLs))")

            let missingAppWithMatchedLs = SystemProxyResolver.classifyRunningProxyState(
                expectedHttp: expectedProxy,
                expectedHttps: expectedProxy,
                appEnv: [:],
                languageServerEnvs: [["HTTPS_PROXY": expectedProxy]]
            )
            check(missingAppWithMatchedLs == .missing, "8-01: app=.missing + ls=.matched must classify as .missing (got \(missingAppWithMatchedLs))")

            let mismatchAppWithMissingLs = SystemProxyResolver.classifyRunningProxyState(
                expectedHttp: expectedProxy,
                expectedHttps: expectedProxy,
                appEnv: ["HTTPS_PROXY": "http://127.0.0.1:1087"],
                languageServerEnvs: [[:]]
            )
            check(
                mismatchAppWithMissingLs == .mismatch(actualUrl: "http://127.0.0.1:1087", expectedUrl: expectedProxy),
                "8-01: app=.mismatch + ls=.missing must classify as .mismatch (got \(mismatchAppWithMissingLs))"
            )

            let bothMatched = SystemProxyResolver.classifyRunningProxyState(
                expectedHttp: expectedProxy,
                expectedHttps: expectedProxy,
                appEnv: ["HTTPS_PROXY": expectedProxy],
                languageServerEnvs: [["HTTPS_PROXY": expectedProxy]]
            )
            check(bothMatched == .matched(activeUrl: expectedProxy), "8-01: app=.matched + ls=.matched must classify as .matched (got \(bothMatched))")

            let noProcesses = SystemProxyResolver.classifyRunningProxyState(
                expectedHttp: expectedProxy,
                expectedHttps: expectedProxy,
                appEnv: nil,
                languageServerEnvs: [],
                hasMainProcess: false
            )
            check(noProcesses == .notRunning, "8-01: no main process and no ls must classify as .notRunning (got \(noProcesses))")
            check(SystemProxyResolver.parseProcArgs2Environment([]) == nil, "8-01: empty procargs2 buffer must return nil instead of empty env")

            // [3-01] DashboardPage dashboard_summary must pass skipLiveQuotaProbe aligned with quotaRefreshMinutes
            let dashManualState = state.appendingPathComponent("dash-skip-live-probe-state")
            try FileManager.default.createDirectory(at: dashManualState, withIntermediateDirectories: true)
            let dashManualHost = Assistant(state: dashManualState)
            dashManualHost.configuration = try ConfigurationStore(state: dashManualState)
            dashManualHost.bridge = BackendBridge(resources: state, state: dashManualState)
            dashManualHost.reachable = true
            var dashSummaryPayloads: [[String: Any]] = []
            dashManualHost.bridge.fixtureReply = { payload in
                if (payload["command"] as? String) == "dashboard_summary" {
                    dashSummaryPayloads.append(payload)
                }
                return ["ok": true]
            }
            let dashManualPage = DashboardPage(app: dashManualHost)
            dashManualHost.configuration.value.quotaRefreshMinutes = 0
            dashManualPage.update(force: true)
            pump()
            check(
                (dashSummaryPayloads.last?["skipLiveQuotaProbe"] as? Bool) == true,
                "3-01: dashboard_summary must pass skipLiveQuotaProbe=true when quotaRefreshMinutes == 0"
            )
            dashManualHost.configuration.value.quotaRefreshMinutes = 15
            dashManualPage.update(force: true)
            pump()
            check(
                (dashSummaryPayloads.last?["skipLiveQuotaProbe"] as? Bool) == false,
                "3-01: dashboard_summary must pass skipLiveQuotaProbe=false when quotaRefreshMinutes > 0"
            )
        }

        // MARK: - P1-16 ~ P1-29 Regression Guards (Menu Consistency, Focus Rings, Accessibility, Error States & Update State)
        do {
            // P1-16: Disabled / validation_blocked account card must disable stateButton and block clicks
            let disabledCard = MenuExpandableAccountCardView(accountId: "acc-disabled-p1")
            var triggeredDisabledSwitch = false
            disabledCard.onSwitchAccount = { _ in triggeredDisabledSwitch = true }
            disabledCard.apply(
                account: ["id": "acc-disabled-p1", "email": "disabled@example.invalid", "disabled": true],
                isCurrent: false,
                isLiveVerified: false,
                isRecommended: false,
                isExpanded: true,
                reachable: true,
                switchInFlight: false,
                globalBusy: false,
                singleBusy: false,
                singleError: nil
            )
            check(!disabledCard.stateButton.isEnabled && !disabledCard.switchButton.isEnabled, "P1-16: disabled account must disable both stateButton and switchButton")
            disabledCard.stateButton.performClick(nil)
            check(!triggeredDisabledSwitch, "P1-16: clicking stateButton on disabled account must not trigger switch")

            let blockedCard = MenuExpandableAccountCardView(accountId: "acc-blocked-p1")
            var triggeredBlockedSwitch = false
            blockedCard.onSwitchAccount = { _ in triggeredBlockedSwitch = true }
            blockedCard.apply(
                account: ["id": "acc-blocked-p1", "email": "blocked@example.invalid", "validation_blocked": true],
                isCurrent: false,
                isLiveVerified: false,
                isRecommended: false,
                isExpanded: true,
                reachable: true,
                switchInFlight: false,
                globalBusy: false,
                singleBusy: false,
                singleError: nil
            )
            check(!blockedCard.stateButton.isEnabled && !blockedCard.switchButton.isEnabled, "P1-16: validation_blocked account must disable both stateButton and switchButton")
            blockedCard.stateButton.performClick(nil)
            check(!triggeredBlockedSwitch, "P1-16: clicking stateButton on validation_blocked account must not trigger switch")

            // P1-17: Shared UsageMetricsPresentation contract (empty cache hit, folded unpriced cost, missing priced fallback)
            check(UsageMetricsPresentation.formatCacheHitRate(denom: 0, cacheHitRate: 0) == "—", "P1-17: zero-denominator cache hit rate must format as —")
            check(UsageMetricsPresentation.formatCacheHitRate(denom: 100, cacheHitRate: 42.5) == "42.5%", "P1-17: positive-denominator cache hit rate must format with 1 decimal")
            check(!UsageMetricsPresentation.isModelRowPriced(["model": "m1", "estimatedUsd": 0.0]), "P1-17: missing priced key with 0 USD must evaluate unpriced")
            check(UsageMetricsPresentation.isModelRowPriced(["model": "m1", "estimatedUsd": 1.25]), "P1-17: missing priced key with positive USD must evaluate priced")
            let foldedCost = UsageMetricsPresentation.evaluateCost(
                foldedModels: [["model": "m1", "priced": false, "estimatedUsd": 0.0]],
                pricedCount: 0,
                unpricedCount: 0,
                usd: 0.0
            )
            check(foldedCost.displayUnpricedCount == 1 && foldedCost.isAllUnpriced && !foldedCost.isPartialCost, "P1-17: evaluateCost must derive isAllUnpriced from folded models even when summary unpricedCount is 0")
            let zeroTotalUnpriced = UsageMetricsPresentation.evaluateCost(
                foldedModels: [],
                pricedCount: 0,
                unpricedCount: 1,
                usd: 0.0
            )
            check(zeroTotalUnpriced.isAllUnpriced && !zeroTotalUnpriced.isPartialCost, "P1-17: unpricedCount>0 with pricedCount==0 and usd==0 must be isAllUnpriced, not partial")

            // P1-19: MenuSegmentedTabsView VoiceOver children & MenuPanel focus rings
            let p19Tabs = MenuSegmentedTabsView(items: ["Usage", "Quota", "Accounts"], style: .primaryTabs, accessibilityLabel: "P19Tabs")
            check(!p19Tabs.isAccessibilityElement(), "P1-19: MenuSegmentedTabsView container must not block VoiceOver traversal of child buttons")
            let a11yChildren = p19Tabs.accessibilityChildren() ?? []
            check(a11yChildren.count == 3, "P1-19: MenuSegmentedTabsView accessibilityChildren must expose all 3 tab buttons (got \(a11yChildren.count))")
            check(disabledCard.headerButton.focusRingType == .exterior && disabledCard.stateButton.focusRingType == .exterior, "P1-19: account card headerButton and stateButton must use .exterior focus rings")

            // P1-24: DesignSwitch exterior focus ring inside bounds, NSPopUpButton single focus ring, custom button accessibilityPerformPress
            let p24Switch = DesignSwitch(frame: NSRect(x: 0, y: 0, width: 34, height: 20))
            check(p24Switch.focusRingType == .exterior, "P1-24: DesignSwitch must use .exterior focusRingType")
            check(p24Switch.bounds.contains(p24Switch.focusRingMaskBounds), "P1-24: DesignSwitch focusRingMaskBounds must stay within bounds (got \(p24Switch.focusRingMaskBounds))")

            let p24Popup = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 120, height: 28), pullsDown: false)
            p24Popup.addItems(withTitles: ["One", "Two"])
            Design.applyControls(p24Popup)
            check(p24Popup.focusRingType == .none && p24Popup.cell?.focusRingType == NSFocusRingType.none, "P1-24: Design.applyControls must disable system square focus ring on NSPopUpButton")

            final class P24PressTarget: NSObject {
                var pressed = false
                @objc func handlePress(_ sender: Any?) { pressed = true }
            }
            let pressTarget = P24PressTarget()
            let p24Card = MetricCardBox()
            p24Card.clickTarget = pressTarget
            p24Card.clickAction = #selector(P24PressTarget.handlePress(_:))
            check(p24Card.accessibilityPerformPress() && pressTarget.pressed, "P1-24: MetricCardBox.accessibilityPerformPress must forward click action")

            var groupActivated = false
            let p24Group = MaintenanceInteractiveGroup(content: NSView(), accessibilityLabel: "P24Group") { _ in
                groupActivated = true
            }
            check(p24Group.focusRingType == .exterior && p24Group.accessibilityPerformPress() && groupActivated, "P1-24: MaintenanceInteractiveGroup must support .exterior focus ring and accessibilityPerformPress")
            let p24InfoBtn = MaintenanceInfoButton(accessibilityLabel: "P24Info", target: pressTarget, action: #selector(P24PressTarget.handlePress(_:)))
            check(p24InfoBtn.focusRingType == .exterior, "P1-24: MaintenanceInfoButton must use .exterior focus ring")

            // P1-25: AccountsPage must keep error banner visible at top when cached accounts are non-empty
            let p25State = state.appendingPathComponent("p25-accounts-error", isDirectory: true)
            try? FileManager.default.removeItem(at: p25State)
            let p25Host = Assistant(state: p25State)
            p25Host.configuration = try ConfigurationStore(state: p25State)
            p25Host.bridge = BackendBridge(resources: state, state: p25State)
            p25Host.reachable = true
            var p25ShouldFail = false
            p25Host.bridge.fixtureReply = { payload in
                if (payload["command"] as? String) == "account_list" {
                    if p25ShouldFail {
                        return ["ok": false, "error": "Simulated read failure"]
                    }
                    return ["ok": true, "accounts": [["id": "acc-p25", "email": "cached@example.invalid", "name": "Cached"]], "activeId": "acc-p25", "currentAccountId": "acc-p25"]
                }
                return ["ok": true]
            }
            let p25Page = AccountsPage(app: p25Host)
            p25Page.fetch()
            pump(0.05)
            check(p25Page.cardsStack.arrangedSubviews.count == 1, "P1-25: initial cached account list must render 1 account card")
            p25ShouldFail = true
            p25Page.fetch()
            pump(0.05)
            check(p25Page.cardsStack.arrangedSubviews.count == 2, "P1-25: AccountsPage with cached accounts + read error must keep error card AND account card (got \(p25Page.cardsStack.arrangedSubviews.count))")
            if let firstCard = p25Page.cardsStack.arrangedSubviews.first {
                func collectLabels(_ v: NSView) -> [String] {
                    let own = (v as? NSTextField).map { [$0.stringValue] } ?? []
                    return own + v.subviews.flatMap { collectLabels($0) }
                }
                let errTexts = collectLabels(firstCard)
                check(errTexts.contains(where: { $0.contains("Simulated read failure") }), "P1-25: first card in cardsStack must display accountReadError (got \(errTexts))")
            }

            // P1-26: Silent checkForUpdates must preserve valid .readyToInstall state on failure
            let p26State = state.appendingPathComponent("p26-update-ready", isDirectory: true)
            try? FileManager.default.removeItem(at: p26State)
            try FileManager.default.createDirectory(at: p26State, withIntermediateDirectories: true)
            let p26Host = Assistant(state: p26State)
            p26Host.configuration = try ConfigurationStore(state: p26State)
            p26Host.bridge = BackendBridge(resources: state, state: p26State)
            let p26Mgr = AppUpdateManager(app: p26Host)
            let fakeDmg = p26State.appendingPathComponent("GravityBox-9.9.9-arm64.dmg")
            try Data("dmg".utf8).write(to: fakeDmg)
            let fakeRelease = AppReleaseInfo(
                version: "9.9.9",
                tagName: "v9.9.9",
                title: "GravityBox 9.9.9",
                changelog: "Test",
                publishedDate: "2026-11-22",
                htmlURL: AppUpdateManager.releasesPageURL,
                dmgURL: nil,
                sha256URL: nil
            )
            p26Mgr.simulateReadyToInstall(fakeRelease, dmgURL: fakeDmg)
            var sawCheckingState = false
            p26Mgr.onStateChanged = { [weak p26Mgr] in
                if let s = p26Mgr?.state, case .checking = s {
                    sawCheckingState = true
                }
            }
            p26Mgr.checkTransport = { _, completion in
                completion(nil, nil, NSError(domain: NSURLErrorDomain, code: NSURLErrorNotConnectedToInternet))
            }
            p26Mgr.checkForUpdates(silent: true)
            pump(0.05)
            check(!sawCheckingState, "P1-26: silent checkForUpdates must not transition to .checking when valid .readyToInstall is active")
            if case .readyToInstall(let rel, let dmg) = p26Mgr.state {
                check(rel.version == "9.9.9" && dmg.path == fakeDmg.path, "P1-26: silent failure must preserve .readyToInstall state")
            } else {
                check(false, "P1-26: expected .readyToInstall to be preserved after silent check failure (got \(p26Mgr.state))")
            }

            // UI-6: Silent background check must never enter .checking, close an open UpdateSheetController, or drop .failed error context
            let ui6HostWin = makeHeadlessHostWindow(width: 880, height: 580)
            p26Host.window = ui6HostWin
            let ui6Mgr = p26Host.updateManager
            ui6Mgr.simulateRelease(fakeRelease)
            ui6Mgr.simulateFailed("下载校验失败")
            let ui6Sheet = UpdateSheetController(app: p26Host)
            p26Host.updateSheetController = ui6Sheet
            ui6Sheet.show(in: ui6HostWin)
            pump()
            check(ui6Sheet.isShown && !ui6Sheet.isClosed, "UI-6: UpdateSheetController must stay open on .failed release state before silent check")
            var ui6SawChecking = false
            ui6Mgr.onStateChanged = { [weak ui6Mgr, weak ui6Sheet] in
                if let s = ui6Mgr?.state, case .checking = s {
                    ui6SawChecking = true
                }
                ui6Sheet?.refreshState(animatedResize: false)
            }
            ui6Mgr.checkTransport = { _, completion in
                completion(nil, nil, NSError(domain: NSURLErrorDomain, code: NSURLErrorNotConnectedToInternet))
            }
            ui6Mgr.checkForUpdates(silent: true)
            pump(0.05)
            check(!ui6SawChecking, "UI-6: silent checkForUpdates must never transition to .checking when UpdateSheetController is open")
            check(ui6Sheet.isShown && !ui6Sheet.isClosed, "UI-6: silent checkForUpdates must not close an open UpdateSheetController")
            if case .failed(let preservedErr) = ui6Mgr.state {
                check(preservedErr == "下载校验失败", "UI-6: silent check failure must preserve existing .failed error context (got \(preservedErr))")
            } else {
                check(false, "UI-6: expected .failed state to remain intact after silent check failure (got \(ui6Mgr.state))")
            }
            ui6Mgr.onStateChanged = nil
            ui6Mgr.checkTransport = nil
            ui6Sheet.closeSheet()
            waitForSheetDetach(on: ui6HostWin, description: "UI-6 UpdateSheetController close")
            p26Host.updateSheetController = nil
            p26Host.window = nil
            ui6HostWin.orderOut(nil)

            // MARK: - P2-10 ~ P2-16 Regression Guards (Dynamic a11y labels, ms timestamp normalization, Sidebar badge a11y)
            let dynBtn = button("初始标题", target: nil, action: #selector(Assistant.quit))
            check(dynBtn.accessibilityLabel() == "初始标题", "P2-10: DesignButton accessibilityLabel must reflect initial title")
            dynBtn.title = "动态更新标题"
            check(dynBtn.accessibilityLabel() == "动态更新标题", "P2-10: DesignButton accessibilityLabel must track dynamic title changes (got \(String(describing: dynBtn.accessibilityLabel())))")

            let sidebarUpdateBtn = SidebarLaunchButton(title: "安装更新", symbolName: "arrow.down.circle", isUpdatePrompt: true, target: nil, action: #selector(Assistant.quit))
            sidebarUpdateBtn.badgeText = "v1.2.0"
            check(sidebarUpdateBtn.accessibilityLabel()?.contains("v1.2.0") == true, "P2-10: SidebarLaunchButton accessibilityLabel must include badgeText (got \(String(describing: sidebarUpdateBtn.accessibilityLabel())))")

            let p212State = state.appendingPathComponent("p212-ms-stamp", isDirectory: true)
            try? FileManager.default.removeItem(at: p212State)
            let p212Host = Assistant(state: p212State)
            p212Host.configuration = try ConfigurationStore(state: p212State)
            p212Host.bridge = BackendBridge(resources: state, state: p212State)
            let nowSec = Date().timeIntervalSince1970
            p212Host.cachedAccounts = [[
                "id": "acc-ms",
                "email": "ms@example.invalid",
                "persisted_quota_last_updated": (nowSec - 120.0) * 1000.0
            ]]
            if let oldest = p212Host.oldestEnabledAccountQuotaTimestamp() {
                check(abs(oldest - (nowSec - 120.0)) < 2.0, "P2-12: oldestEnabledAccountQuotaTimestamp must normalize millisecond timestamps to seconds (got \(oldest))")
            } else {
                check(false, "P2-12: oldestEnabledAccountQuotaTimestamp must return normalized timestamp")
            }

            // MARK: - Batch D Regression Guards (#16, #21, #22, #23)
            // P1-16: Ultra 账号无模型证据时不得臆造 Argon/Carbon
            L10n.shared.setLanguage("zh-Hans", notify: false)
            let ultraNoEvidence: [String: Any] = ["id": "u1", "email": "ultra@example.invalid", "subscription_tier": "ULTRA", "models": []]
            let subAll = QuotaPresentation.monitoredScopeSubtitle(for: "all", activeAccount: ultraNoEvidence)
            let subGem = QuotaPresentation.monitoredScopeSubtitle(for: "gemini", activeAccount: ultraNoEvidence)
            check(!subAll.contains("Argon") && !subAll.contains("Carbon"), "P1-16: Ultra without model evidence must not claim Argon/Carbon (got \(subAll))")
            check(!subGem.contains("Argon") && !subGem.contains("Carbon"), "P1-16: Ultra gemini without model evidence must not claim Argon/Carbon (got \(subGem))")

            // P1-21 & P1-22: 菜单栏 cache-miss 清旧值 + 失败后冷却到期自动恢复 + Usage.swift 跨 scope 失败清旧值
            let batchDState = state.appendingPathComponent("batch-d-state", isDirectory: true)
            try? FileManager.default.removeItem(at: batchDState)
            let dHost = Assistant(state: batchDState)
            dHost.configuration = try ConfigurationStore(state: batchDState)
            dHost.bridge = BackendBridge(resources: state, state: batchDState)
            dHost.reachable = true
            var failUsageCall = false
            var dUsageCalls = 0
            var dAccountListCalls = 0
            dHost.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String
                if cmd == "account_list" {
                    dAccountListCalls += 1
                    return ["ok": true, "activeId": "", "accounts": [], "pendingSwitch": false]
                }
                if cmd == "usage_summary" {
                    dUsageCalls += 1
                    if failUsageCall {
                        return ["ok": false, "error": "temporary rpc failure"]
                    }
                    let period = payload["period"] as? String ?? "today"
                    let envId = payload["environmentId"] as? String ?? "all"
                    let accId = payload["accountId"] as? String ?? "all"
                    return [
                        "ok": true,
                        "period": period,
                        "selectedEnvironmentId": envId,
                        "selectedAccountId": accId,
                        "snapshotId": "snap-\(period)-\(envId)-\(accId)",
                        "summary": [
                            "totalTokens": envId == "local" ? 1000 : 2000,
                            "promptTokens": 400,
                            "cachedTokens": envId == "local" ? 500 : 1500,
                            "candidatesTokens": 100,
                            "requestCount": envId == "local" ? 5 : 10,
                            "estimatedUsd": 0.5,
                            "pricedModels": 1,
                            "unpricedModels": 0,
                            "availability": "complete",
                        ],
                        "byModel": [["model": "gemini-3.8-flash-n", "totalTokens": envId == "local" ? 1000 : 2000, "requestCount": 5, "estimatedUsd": 0.5, "priced": true]],
                        "todayHourly": [],
                        "dailyTrends": [],
                    ]
                }
                return ["ok": true]
            }

            let dMenu = dHost.ensureMenuPanelController()
            let dMenuWin = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            dMenuWin.contentViewController = dMenu
            dHost.menuTracking = true
            dMenu.selectTab(0, persist: false)
            dMenu.panelWillOpen()
            pump(0.05)
            check(dMenu.tokensTile.valueLabel.stringValue == "2K", "P1-21 setup: today cache should populate 2K")

            // 模拟切周期出现 cache miss，验证旧值被立刻清空为 "—" 而非保留上周期值
            failUsageCall = true
            dHost.usageInFlightByPeriod["7d"] = true // 阻止立刻落地成功，保留在线 cache-miss 态检查
            dMenu.selectPeriod(1, persist: false)
            pump(0.02)
            check(dMenu.tokensTile.valueLabel.stringValue == "—", "P1-21: online cache-miss must clear previous tokensTile to — (got \(dMenu.tokensTile.valueLabel.stringValue))")
            dHost.usageInFlightByPeriod["7d"] = false

            // 触发失败后检查 15s 冷却期内不重复拉取，冷却过期且恢复正常后自动恢复
            let callsBeforeFail = dUsageCalls
            dMenu.syncFromAssistant(updateSize: false)
            pump(0.05)
            check(dUsageCalls == callsBeforeFail + 1, "P1-22: should issue one failing usage_summary request")
            check(dHost.usageNextRetryAtByPeriod["7d"] != nil, "P1-22: failure must set 15s usageNextRetryAtByPeriod")
            dMenu.syncFromAssistant(updateSize: false)
            pump(0.02)
            check(dUsageCalls == callsBeforeFail + 1, "P1-22: must respect 15s retry cooldown before retrying")

            failUsageCall = false
            dHost.usageNextRetryAtByPeriod["7d"] = Date(timeIntervalSinceNow: -1)
            dMenu.syncFromAssistant(updateSize: false)
            pump(0.05)
            check(dUsageCalls >= callsBeforeFail + 2, "P1-22: expired cooldown with open menu must auto-retry usage_summary")
            check(dHost.usageFetchErrorsByPeriod["7d"] == nil && dMenu.tokensTile.valueLabel.stringValue == "2K", "P1-22: auto-retry success must clear error and restore 2K metrics")

            // Usage.swift 跨 scope 失败清旧值（P1-21）
            let dUsagePage = UsagePage(app: dHost)
            let dUsageWin = makeHeadlessHostWindow(width: 900, height: 680)
            dUsageWin.contentView = dUsagePage.view
            dUsagePage.update(force: true)
            pump(0.05)
            check(dUsagePage.totalTokensMetric.stringValue == "2K", "P1-21 setup: UsagePage initial scope (all) loads 2K")

            failUsageCall = true
            dUsagePage.selectedEnvironmentId = "ssh-remote-b"
            dUsagePage.fetch(force: true, interruptInFlight: true)
            pump(0.05)
            check(dUsagePage.totalTokensMetric.stringValue == "—", "P1-21: cross-scope failure in UsagePage must clear previous environment metrics to — (got \(dUsagePage.totalTokensMetric.stringValue))")
            check(dUsagePage.latestReport.isEmpty && dUsagePage.latestReportIdentity == nil, "P1-21: cross-scope failure must reset latestReport and latestReportIdentity")

            // P1-23: 空号池首次加载置 hasLoadedAccountsOnce=true 不在 3s refresh 循环内重复狂刷
            dHost.fetchAccountList(notifyPage: false)
            pump(0.05)
            check(dHost.hasLoadedAccountsOnce == true && dHost.cachedAccounts.isEmpty, "P1-23: empty account_list must still mark hasLoadedAccountsOnce=true")
            let callsAfterFirstEmpty = dAccountListCalls
            let fakeStatusPayload: [String: Any] = ["accountsRevision": "", "liveAccountEmail": "", "remoteSyncRevision": 0]
            dHost.statusValue = LiveStatus(fakeStatusPayload)
            if (!dHost.hasLoadedAccountsOnce && !dHost.accountListInFlight) {
                dHost.fetchAccountList(notifyPage: true)
            }
            check(dAccountListCalls == callsAfterFirstEmpty, "P1-23: empty pool after first load must not re-fetch on unchanged status")

            // P1-23: 慢响应期间即使触发 pendingRefetch，首个有效返回仍先更新 UI 与 waiters，绝不活锁丢弃
            var slowAccountWaiterCount = 0
            dHost.fetchAccountList(notifyPage: false) { res in
                if case .success = res { slowAccountWaiterCount += 1 }
            }
            check(dHost.accountListInFlight == true, "P1-23: slow account_list should enter in-flight")
            dHost.fetchAccountList(notifyPage: false) // 排队 pendingRefetch
            waitUntil(timeout: 2.0, step: 0.01, description: "slow account_list and queued refetch to finish") {
                !dHost.accountListInFlight && !dHost.accountListPendingRefetch
            }
            check(slowAccountWaiterCount == 1, "P1-23: original waiter must receive response before queued refetch instead of being dropped")
        }

        // 1.2.0 按钮点击无响应根因回归防护：First-Mouse 全覆盖、PopUpMenu 追踪保护、禁止裸协作激活 NSApp.activate()
        do {
            let fmHost = Assistant(state: state.appendingPathComponent("first-mouse-and-activation-regression"))
            fmHost.configuration = try ConfigurationStore(state: fmHost.state)
            fmHost.bridge = BackendBridge(resources: state, state: fmHost.state)
            fmHost.reachable = true
            fmHost.statusValue = LiveStatus(["mode": "connected", "running": true, "runningChannel": "stable"])

            let fmPrefs = PreferencesController(app: fmHost)
            check(fmPrefs.languagePopup.acceptsFirstMouse(for: nil), "Regression: Preferences languagePopup must accept first mouse")
            check(fmPrefs.proxyModePopup.acceptsFirstMouse(for: nil), "Regression: Preferences proxyModePopup must accept first mouse")
            check(fmPrefs.refresh.acceptsFirstMouse(for: nil), "Regression: Preferences refresh popup must accept first mouse")

            let fmUsage = UsagePage(app: fmHost)
            check(fmUsage.accountPopup.acceptsFirstMouse(for: nil), "Regression: UsagePage accountPopup must accept first mouse")
            let fmPeriodSegButtons = findButtons(fmUsage.periodSegment)
            check(!fmPeriodSegButtons.isEmpty && fmPeriodSegButtons.allSatisfy { $0.acceptsFirstMouse(for: nil) }, "Regression: DesignSegmentedControl SegmentButton must accept first mouse")

            let fmCache = CachePage(app: fmHost)
            check(fmCache.retentionPopup.acceptsFirstMouse(for: nil), "Regression: CachePage retentionPopup must accept first mouse")
            check(fmCache.runtimeInfoButton.acceptsFirstMouse(for: nil) && fmCache.historyInfoButton.acceptsFirstMouse(for: nil), "Regression: MaintenanceInfoButton must accept first mouse")

            let fmSshPill = EnvironmentContextPill()
            check(fmSshPill.triggerButton.acceptsFirstMouse(for: nil), "Regression: EnvironmentContextPill triggerButton must accept first mouse")

            let fmSidebarBtn = SidebarLaunchButton(title: "打开 Antigravity", target: nil, action: #selector(Assistant.openAntigravity))
            check(fmSidebarBtn.acceptsFirstMouse(for: nil), "Regression: SidebarLaunchButton must accept first mouse")
            let fmInlineBtn = DesignInlineButton(title: "查看", target: nil, action: #selector(Assistant.openAntigravity))
            check(fmInlineBtn.acceptsFirstMouse(for: nil), "Regression: DesignInlineButton must accept first mouse")

            let fmOverview = DashboardPage(app: fmHost)
            check(fmOverview.companionMoreButton.acceptsFirstMouse(for: nil), "Regression: DashboardPage companionMoreButton must accept first mouse")

            let fmPolicySheet = AccountPolicySheet(app: fmHost, config: [:]) { }
            check(fmPolicySheet.strategyPopup.acceptsFirstMouse(for: nil) && fmPolicySheet.modelPopup.acceptsFirstMouse(for: nil), "Regression: AccountPolicySheet popups must accept first mouse")

            let fmUsageLog = UsageLogController(app: fmHost, period: "today")
            check(fmUsageLog.accountPopup.acceptsFirstMouse(for: nil), "Regression: UsageLogController accountPopup must accept first mouse")

            check(!Design.isTrackingPopUpMenu, "Regression: Design.isTrackingPopUpMenu must default to false")
            check(Assistant.shouldSuppressMenuPopoverDismiss(isTrackingPopUpMenu: true), "Regression: MenuFloatingPanel dismissal must be suppressed while tracking popup menu")
            check(!Assistant.shouldSuppressMenuPopoverDismiss(isTrackingPopUpMenu: false), "Regression: MenuFloatingPanel dismissal must be allowed when no popup menu is tracking")
            check(Assistant.shouldSuppressMenuPopoverDismiss() == Design.isTrackingPopUpMenu, "Regression: default shouldSuppressMenuPopoverDismiss must mirror Design.isTrackingPopUpMenu")

            // 跨 Space / 全屏空间下 NSMenu 弹窗子窗口挂载与层级保持回归保护
            let hostForPopup = NSWindow(contentRect: NSRect(x: -24000, y: -24000, width: 320, height: 220), styleMask: [.titled], backing: .buffered, defer: false)
            Assistant.configureHeadlessWindowIfNeeded(hostForPopup)
            hostForPopup.level = .statusBar
            hostForPopup.orderFront(nil)

            let fakePopupContainer = NSWindow(contentRect: NSRect(x: -24000, y: -24000, width: 120, height: 90), styleMask: [.borderless], backing: .buffered, defer: false)
            Assistant.configureHeadlessWindowIfNeeded(fakePopupContainer)
            fakePopupContainer.level = .popUpMenu
            fakePopupContainer.orderFront(nil)

            let fakePopupGlassChild = NSWindow(contentRect: NSRect(x: -24000, y: -24000, width: 140, height: 110), styleMask: [.borderless], backing: .buffered, defer: false)
            Assistant.configureHeadlessWindowIfNeeded(fakePopupGlassChild)
            fakePopupContainer.addChildWindow(fakePopupGlassChild, ordered: .above)
            fakePopupGlassChild.level = .popUpMenu

            let fakeStatusBarWin = NSWindow(contentRect: NSRect(x: -24000, y: -24000, width: 28, height: 24), styleMask: [.borderless], backing: .buffered, defer: false)
            Assistant.configureHeadlessWindowIfNeeded(fakeStatusBarWin)
            fakeStatusBarWin.level = .statusBar
            fakeStatusBarWin.orderFront(nil)

            check(Design.isTrackedPopUpContainerWindow(fakePopupContainer, excluding: hostForPopup), "Regression: visible .popUpMenu container window must match popup anchoring")
            check(!Design.isTrackedPopUpContainerWindow(hostForPopup, excluding: hostForPopup), "Regression: hostWindow must never be treated as its own popup window")
            check(!Design.isTrackedPopUpContainerWindow(fakeStatusBarWin, excluding: hostForPopup), "Regression: .statusBar windows must not be captured as popup containers")

            var anchoredList: [NSWindow] = []
            let newlyAnchored = Design.anchorTrackedPopUpWindows(to: hostForPopup, in: [hostForPopup, fakeStatusBarWin, fakePopupContainer, fakePopupGlassChild], alreadyAnchored: &anchoredList)
            check(newlyAnchored.count == 1 && newlyAnchored.first === fakePopupContainer, "Regression: anchorTrackedPopUpWindows must attach the popup container window to hostWindow")
            check(fakePopupContainer.parent === hostForPopup, "Regression: popup container window must become child of hostWindow so WindowServer syncs its Space")
            check(fakePopupContainer.level == .popUpMenu, "Regression: popup container window must keep .popUpMenu level above statusBar host")
            check(fakePopupGlassChild.level == .popUpMenu, "Regression: popup glass child window must keep .popUpMenu level above statusBar host")

            let repeatAnchored = Design.anchorTrackedPopUpWindows(to: hostForPopup, in: [hostForPopup, fakeStatusBarWin, fakePopupContainer, fakePopupGlassChild], alreadyAnchored: &anchoredList)
            check(repeatAnchored.isEmpty, "Regression: already-anchored popup container must not be re-anchored repeatedly")

            Design.detachTrackedPopUpWindows(anchoredList, from: hostForPopup)
            check(fakePopupContainer.parent == nil, "Regression: detachTrackedPopUpWindows must cleanly remove popup child from hostWindow")
            fakePopupContainer.removeChildWindow(fakePopupGlassChild)
            fakePopupGlassChild.orderOut(nil)
            fakePopupContainer.orderOut(nil)
            fakeStatusBarWin.orderOut(nil)
            hostForPopup.orderOut(nil)

            let nativeDir = URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .appendingPathComponent("native", isDirectory: true)
            var nativeFiles: [URL] = []
            if let enumerator = FileManager.default.enumerator(at: nativeDir, includingPropertiesForKeys: nil) {
                for case let url as URL in enumerator where url.pathExtension == "swift" {
                    nativeFiles.append(url)
                }
            }
            nativeFiles.sort { $0.path < $1.path }
            check(!nativeFiles.isEmpty, "Regression: must locate native/**/*.swift files for activation guard")
            for swiftFile in nativeFiles {
                let source = try String(contentsOf: swiftFile, encoding: .utf8)
                check(!source.contains("NSApp.activate()"), "Regression: bare cooperative NSApp.activate() is forbidden in \(swiftFile.lastPathComponent); use Design.activateApplicationForcingFront()")
                if swiftFile.lastPathComponent != "Design.swift" {
                    check(!source.contains("NSApp.activate(ignoringOtherApps:"), "Regression: direct NSApp.activate(ignoringOtherApps:) outside Design.swift is forbidden in \(swiftFile.lastPathComponent); use Design.activateApplicationForcingFront()")
                }
            }
        }

        // 1.2.2 账号邮箱隐私遮挡与就地小眼睛、快捷键回归验证
        do {
            defer { AccountIdentity.isPrivacyMaskEnabled = false }
            check(AccountIdentity.maskEmail("") == "", "maskEmail empty")
            check(AccountIdentity.maskEmail("a@example.test") == "•••@e•••.test", "maskEmail 1-char local")
            check(AccountIdentity.maskEmail("ab@example.invalid") == "a•••@e•••.invalid", "maskEmail 2-char local")
            let multiLevelCorpEmail = "foo@" + "corp.company.example.invalid"
            let aliceCorpEmail = "alice@" + "corp.example.invalid"
            check(AccountIdentity.maskEmail(multiLevelCorpEmail) == "f•••@c•••.invalid", "maskEmail 3-char local and multi-level domain must hide corporate domain")
            check(AccountIdentity.maskEmail("zhangsan@example.invalid") == "zh•••n@e•••.invalid", "maskEmail >=4-char local keeps 2 head + 1 tail")
            check(AccountIdentity.maskEmail("localonly") == "lo•••y", "maskEmail without @")

            check(AccountIdentity.maskDisplayName("A") == "••••", "maskDisplayName 1-char uses 4 bullets")
            check(AccountIdentity.maskDisplayName("甲") == "••••", "maskDisplayName 1-char CJK uses 4 bullets")
            check(AccountIdentity.maskDisplayName("甲乙") == "甲•••", "maskDisplayName 2-char CJK uses 3 bullets")
            check(AccountIdentity.maskDisplayName("丙丁") == "丙•••", "maskDisplayName 2-char CJK alt uses 3 bullets")
            check(AccountIdentity.maskDisplayName("甲乙丙") == "甲•••", "maskDisplayName 3-char CJK uses 3 bullets")
            check(AccountIdentity.maskDisplayName("Alex Sample User") == "A•••", "maskDisplayName >=4-char Latin hides spaces and full initials")
            check(AccountIdentity.maskDisplayName("主力工作号") == "主•••", "maskDisplayName >=4-char CJK")
            check(AccountIdentity.maskDisplayName("zhangsan@example.invalid") == "zh•••n@e•••.invalid", "maskDisplayName delegates email-shaped names")
            check(AccountIdentity.displayName(name: "主力工作号", email: "zhangsan@example.invalid", masked: true) == "主•••", "Custom nickname must be masked when privacy mask is enabled")
            check(AccountIdentity.displayName(name: "zhangsan@example.invalid", email: "zhangsan@example.invalid", masked: true) == "zh•••n@e•••.invalid", "Email-shaped name must still be masked")
            check(AccountIdentity.displayName(name: "", email: "zhangsan@example.invalid", masked: true) == "zh•••n", "Fallback prefix without custom name must be masked")
            check(AccountIdentity.displayName(name: "", email: "", masked: true) == "", "Empty identity must stay empty")
            check(
                AccountIdentity.displayTarget(name: "甲乙", email: "zhangsan@example.invalid", masked: true, isEnglish: false)
                    == "甲•••（zh•••n@e•••.invalid）",
                "displayTarget must mask both nickname and email"
            )
            check(
                AccountIdentity.maskEmailsInText("Switch to \(aliceCorpEmail) (80%)", knownEmails: [aliceCorpEmail], masked: true)
                    == "Switch to al•••e@c•••.invalid (80%)",
                "maskEmailsInText must mask emails inside prose"
            )

            let maskStateDir = state.appendingPathComponent("privacy-mask-regression")
            try? FileManager.default.removeItem(at: maskStateDir)
            try FileManager.default.createDirectory(at: maskStateDir, withIntermediateDirectories: true)
            try Data(#"{"schema":2,"lastPage":0}"#.utf8).write(to: maskStateDir.appendingPathComponent("config.json"))

            let maskHost = Assistant(state: maskStateDir)
            maskHost.configuration = try ConfigurationStore(state: maskStateDir)
            check(maskHost.configuration.value.privacyMaskAccounts == false, "Legacy config without privacyMaskAccounts must default to false")
            AccountIdentity.isPrivacyMaskEnabled = maskHost.configuration.value.privacyMaskAccounts
            maskHost.bridge = BackendBridge(resources: state, state: maskStateDir)
            maskHost.reachable = true
            maskHost.installApplicationMenu()

            check(maskHost.privacyMaskMenuItem?.keyEquivalent == "m", "View menu privacy toggle must bind keyEquivalent 'm'")
            check(maskHost.privacyMaskMenuItem?.keyEquivalentModifierMask == [.command, .shift], "View menu privacy toggle must use Shift+Cmd+M")

            let dash = DashboardPage(app: maskHost)
            maskHost.overview = dash
            let accPage = AccountsPage(app: maskHost)
            maskHost.accountsPage = accPage
            let uPage = UsagePage(app: maskHost)
            maskHost.usagePage = uPage
            let mPanel = maskHost.ensureMenuPanelController()

            let maskedTestAccounts: [[String: Any]] = [
                ["id": "acc1", "name": "主力工作号", "email": "zhangsan@example.invalid", "subscription_tier": "PRO"],
                ["id": "acc2", "name": "", "email": aliceCorpEmail, "subscription_tier": "FREE"]
            ]
            maskHost.cachedAccounts = maskedTestAccounts
            maskHost.activeAccountId = "acc1"
            dash.renderSummary([
                "accounts": ["activeEmail": "zhangsan@example.invalid", "activeName": "主力工作号", "activeTier": "PRO", "isLiveVerified": true, "liveAccountEmail": "zhangsan@example.invalid"],
                "usage": ["availability": "complete", "todayTokens": 100, "requestCount": 1, "estimatedUsd": 0.01, "totalTokens": 100, "totalRequestCount": 1, "allTimeEstimatedUsd": 0.01]
            ], isStaleFallback: false)
            accPage.fetch(["accounts": maskedTestAccounts, "activeId": "acc1"])
            _ = UsageFilterSupport.syncAccountPopup(uPage.accountPopup, accounts: maskedTestAccounts, selectedId: "all", allTitle: "全部")
            mPanel.selectTab(1, persist: true); mPanel.panelWillOpen(); pump()

            check(dash.activeAccountLabel.stringValue == "主力工作号" && dash.activeEmailLabel.stringValue == "zhangsan@example.invalid", "Unmasked overview shows raw email")
            func hasRealSymbolImage(_ btn: NSButton) -> Bool {
                guard let img = btn.image else { return false }
                return img.isTemplate && img.size.width > 2 && img.size.height > 2
            }
            check(
                hasRealSymbolImage(dash.privacyEyeButton)
                    && hasRealSymbolImage(accPage.privacyEyeButton)
                    && hasRealSymbolImage(mPanel.quotaPrivacyEyeButton)
                    && hasRealSymbolImage(mPanel.accountsPrivacyEyeButton),
                "All privacy eye buttons must hold a real template SF Symbol image rather than AppKit 1x1 placeholder on initial render"
            )
            check(!dash.privacyEyeButton.isHidden && (dash.privacyEyeButton.accessibilityValue() as? Int) == 0, "Unmasked overview eye button shows unmasked state")
            check(!dash.privacyEyeButton.isBordered && !accPage.privacyEyeButton.isBordered && !mPanel.quotaPrivacyEyeButton.isBordered && !mPanel.accountsPrivacyEyeButton.isBordered, "All privacy eye buttons must remain borderless")
            check(dash.privacyEyeButton.hidesQuietHoverBackground && accPage.privacyEyeButton.hidesQuietHoverBackground && mPanel.quotaPrivacyEyeButton.hidesQuietHoverBackground && mPanel.accountsPrivacyEyeButton.hidesQuietHoverBackground, "All privacy eye buttons must suppress hover background box")
            check(dash.privacyEyeButton.contentTintColor == nil && accPage.privacyEyeButton.contentTintColor == nil && mPanel.quotaPrivacyEyeButton.contentTintColor == nil && mPanel.accountsPrivacyEyeButton.contentTintColor == nil, "Unmasked quiet eye buttons must clear active tint")
            mPanel.quotaPrivacyEyeButton.hovered = true
            mPanel.panelDidClose()
            check(!mPanel.quotaPrivacyEyeButton.hovered && mPanel.quotaPrivacyEyeButton.hoverProgress == 0, "MenuPanel close must reset privacy eye hover state")
            if let titleRow = dash.privacyEyeButton.superview as? NSStackView {
                let views = titleRow.arrangedSubviews
                check(
                    dash.privacyEyeButton.superview !== dash.refreshQuotaButton.superview
                        && views.last !== dash.privacyEyeButton
                        && (views.firstIndex(where: { $0 === dash.privacyEyeButton }) ?? -1) == ((views.firstIndex(where: { $0 === dash.heroRemoteHostBadge }) ?? -2) + 1),
                    "Overview Hero privacyEyeButton must sit inline right after account badges before spacer"
                )
            } else {
                check(false, "Overview Hero privacyEyeButton must live inside titleRow NSStackView")
            }
            check(
                accPage.privacyEyeButton.superview !== accPage.manageAccountsButton.superview
                    && (accPage.privacyEyeButton.superview?.subviews.contains(where: { $0.identifier?.rawValue == "page-title" }) == true),
                "AccountsPage privacyEyeButton must sit inline next to the page title"
            )
            if let quotaNameRow = mPanel.quotaPrivacyEyeButton.superview as? NSStackView {
                let views = quotaNameRow.arrangedSubviews
                check(
                    views.last !== mPanel.quotaPrivacyEyeButton
                        && (views.firstIndex(where: { $0 === mPanel.quotaPrivacyEyeButton }) ?? -1) == ((views.firstIndex(where: { $0 === mPanel.quotaStatusBadge }) ?? -2) + 1),
                    "MenuPanel quotaPrivacyEyeButton must sit inline right after status badge before spacer"
                )
            } else {
                check(false, "MenuPanel quotaPrivacyEyeButton must live inside an NSStackView row")
            }
            if let accountsTopRow = mPanel.accountsPrivacyEyeButton.superview as? NSStackView {
                let views = accountsTopRow.arrangedSubviews
                check(
                    views.count >= 3 && views[1] === mPanel.accountsPrivacyEyeButton,
                    "MenuPanel accountsPrivacyEyeButton must sit inline right after section title"
                )
            } else {
                check(false, "MenuPanel accountsPrivacyEyeButton must live inside an NSStackView row")
            }

            maskHost.togglePrivacyMaskAccounts()
            pump()
            check(maskHost.privacyMaskAccounts == true && AccountIdentity.isPrivacyMaskEnabled == true, "togglePrivacyMaskAccounts must enable privacy masking")
            let reloadedCfg = try ConfigurationStore(state: maskStateDir)
            check(reloadedCfg.value.privacyMaskAccounts == true, "privacyMaskAccounts must persist to config.json")
            check(dash.activeAccountLabel.stringValue == "主•••", "Masked overview masks custom nickname")
            check(dash.activeEmailLabel.stringValue == "zh•••n@e•••.invalid", "Masked overview masks active email")
            check((dash.privacyEyeButton.accessibilityValue() as? Int) == 1, "Masked overview eye button updates accessibility state")
            check(
                hasRealSymbolImage(dash.privacyEyeButton)
                    && hasRealSymbolImage(accPage.privacyEyeButton)
                    && hasRealSymbolImage(mPanel.quotaPrivacyEyeButton)
                    && hasRealSymbolImage(mPanel.accountsPrivacyEyeButton),
                "All privacy eye buttons must retain real template SF Symbol images after toggling mask state"
            )
            check(dash.privacyEyeButton.contentTintColor == nil && accPage.privacyEyeButton.contentTintColor == nil && mPanel.quotaPrivacyEyeButton.contentTintColor == nil && mPanel.accountsPrivacyEyeButton.contentTintColor == nil, "Masked eye buttons must keep quiet neutral deference without high-saturation blue tint")
            if let copyItem = dash.activeEmailLabel.menu?.items.first, let target = copyItem.target, let action = copyItem.action {
                _ = target.perform(action, with: copyItem)
                check(NSPasteboard.general.string(forType: .string) == "zhangsan@example.invalid", "Context copy menu must still copy unmasked raw email")
            } else {
                check(false, "Dashboard activeEmailLabel must retain copy menu when masked")
            }
            let accTextsMasked = allTextValues(accPage.cardsStack)
            check(accTextsMasked.contains("主•••") && accTextsMasked.contains("zh•••n@e•••.invalid") && accTextsMasked.contains("al•••e@c•••.invalid") && accTextsMasked.contains("al•••e"), "AccountsPage must mask custom nicknames, emails, and unnamed local parts")
            check(!accTextsMasked.contains("主力工作号") && !accTextsMasked.contains("zhangsan@example.invalid") && !accTextsMasked.contains(aliceCorpEmail), "AccountsPage must not leak raw nicknames or emails when masked")
            func allButtons(_ v: NSView) -> [NSButton] { (v as? NSButton).map { [$0] } ?? v.subviews.flatMap { allButtons($0) } }
            let accButtons = allButtons(accPage.cardsStack)
            check(accButtons.count >= 4, "AccountsPage must render card action buttons for privacy check")
            for btn in accButtons {
                let a11y = btn.accessibilityLabel() ?? ""
                check(!a11y.contains("主力工作号") && !a11y.contains("zhangsan@example.invalid") && !a11y.contains(aliceCorpEmail), "AccountsPage button accessibilityLabel must stay masked: \(a11y)")
            }
            mPanel.selectTab(2, persist: false); pump()
            check(mPanel.accountsCardsStack.arrangedSubviews.count >= 2, "MenuPanel must render account cards before accessibility check")
            for btn in allButtons(mPanel.accountsCardsStack) {
                let a11y = btn.accessibilityLabel() ?? ""
                check(!a11y.contains("主力工作号") && !a11y.contains("zhangsan@example.invalid") && !a11y.contains(aliceCorpEmail), "MenuPanel account card accessibilityLabel must stay masked: \(a11y)")
            }
            let menuAccTexts = allTextValues(mPanel.accountsCardsStack)
            check(menuAccTexts.contains { $0.contains("主•••") } && menuAccTexts.contains { $0.contains("zh•••n@e•••.invalid") }, "MenuPanel accounts cards must mask both nickname and email")
            check(!menuAccTexts.contains { $0.contains("主力工作号") || $0.contains("zhangsan@example.invalid") || $0.contains(aliceCorpEmail) }, "MenuPanel accounts cards must not leak raw nickname or email")
            let popupTitles = (uPage.accountPopup.menu?.items ?? []).map(\.title)
            check(popupTitles.contains("主••• (zh•••n@e•••.invalid)") && popupTitles.contains("al•••e@c•••.invalid") && !popupTitles.contains(where: { $0.contains("主力工作号") }), "Usage accountPopup must mask both nickname and email")
            let evCard = UsageEventCard(frame: NSRect(x: 0, y: 0, width: 520, height: 64))
            evCard.configure(["model": "gemini-test", "account_email": "zhangsan@example.invalid", "input_tokens": 10, "output_tokens": 5, "total_tokens": 15, "estimated_usd": 0.001], showLocalEnvironmentBadge: false)
            check(evCard.accountLabel.stringValue == "zh•••n@e•••.invalid", "UsageEventCard must mask event account email")
            check(mPanel.quotaAccountNameLabel.stringValue == "主•••" && mPanel.quotaEmailLabel.stringValue == "zh•••n@e•••.invalid", "MenuPanel quota header must mask both nickname and email")
            maskHost.showMessage("Refresh failed for zhangsan@example.invalid", error: true)
            check(maskHost.lastOperationError == "Refresh failed for zh•••n@e•••.invalid", "showMessage must mask emails when privacy mask is enabled")
            maskHost.showMessage("", error: false)

            maskHost.togglePrivacyMaskAccounts()
            pump()
            check(maskHost.privacyMaskAccounts == false && dash.activeAccountLabel.stringValue == "主力工作号" && dash.activeEmailLabel.stringValue == "zhangsan@example.invalid" && mPanel.quotaAccountNameLabel.stringValue == "主力工作号" && mPanel.quotaEmailLabel.stringValue == "zhangsan@example.invalid", "Second toggle must restore unmasked nicknames and emails everywhere")

            // Verify SSH-only hosts in `all` scope keep overview privacyEyeButton visible while `local` scope hides it when no local account exists
            let sshOnlyHost = Assistant(state: maskStateDir)
            sshOnlyHost.configuration = try ConfigurationStore(state: maskStateDir)
            AccountIdentity.isPrivacyMaskEnabled = sshOnlyHost.configuration.value.privacyMaskAccounts
            sshOnlyHost.bridge = BackendBridge(resources: state, state: maskStateDir)
            sshOnlyHost.reachable = true
            sshOnlyHost.syncRemoteSessionsFromPayload([
                [
                    "environmentId": "ssh:remote-only.example.test",
                    "remoteKey": "remote-only.example.test",
                    "hostLabel": "remote-only.example.test",
                    "state": "connected",
                    "email": "remote@example.invalid",
                    "name": "Remote Dev",
                ]
            ], focusedKey: "all", notifyUI: false)
            let sshOnlyDash = DashboardPage(app: sshOnlyHost)
            sshOnlyHost.overview = sshOnlyDash
            let emptyLocalSummary: [String: Any] = [
                "accounts": ["activeEmail": "", "activeName": "", "activeTier": ""],
                "usage": ["selectedEnvironmentId": "all", "availability": "complete", "todayTokens": 0, "requestCount": 0, "estimatedUsd": 0.0, "totalTokens": 0, "totalRequestCount": 0, "allTimeEstimatedUsd": 0.0]
            ]
            sshOnlyHost.overviewEnvironmentKey = "all"
            sshOnlyDash.renderSummary(emptyLocalSummary, isStaleFallback: false)
            check(!sshOnlyDash.privacyEyeButton.isHidden && hasRealSymbolImage(sshOnlyDash.privacyEyeButton), "Overview in all scope with SSH-only hosts must keep privacyEyeButton visible with SF Symbol")
            sshOnlyHost.overviewEnvironmentKey = "local"
            sshOnlyDash.renderSummary([
                "accounts": ["activeEmail": "", "activeName": "", "activeTier": ""],
                "usage": ["selectedEnvironmentId": "local", "availability": "complete", "todayTokens": 0, "requestCount": 0, "estimatedUsd": 0.0, "totalTokens": 0, "totalRequestCount": 0, "allTimeEstimatedUsd": 0.0]
            ], isStaleFallback: false)
            check(sshOnlyDash.privacyEyeButton.isHidden, "Overview in local scope without local account must keep privacyEyeButton hidden even when SSH hosts exist")

            // Verify DashboardPage preserves fetch error banners across routine syncRemoteSessionsUI & privacy toggles and gates lastSuccessfulSummary by envId
            sshOnlyHost.overviewEnvironmentKey = "all"
            sshOnlyDash.lastSuccessfulSummary = emptyLocalSummary
            sshOnlyDash.cachedSummariesByEnv["all"] = emptyLocalSummary
            sshOnlyHost.overviewEnvironmentKey = "env:ssh:remote-only.example.test"
            sshOnlyDash.activeFetchErrorByEnv["ssh:remote-only.example.test"] = "ssh timeout for remote@example.invalid"
            sshOnlyDash.applyStandaloneFetchErrorBanner("ssh timeout for remote@example.invalid")
            check(!sshOnlyDash.dataTimestampLabel.isHidden && sshOnlyDash.dataTimestampLabel.stringValue.contains("remote@example.invalid"), "Remote fetch error banner precondition must show error")
            sshOnlyDash.syncRemoteSessionsUI()
            check(!sshOnlyDash.dataTimestampLabel.isHidden && sshOnlyDash.dataTimestampLabel.stringValue.contains("remote@example.invalid"), "Routine syncRemoteSessionsUI must NOT clear active remote fetch error banner or cross-fallback to all-scope lastSuccessfulSummary")
            sshOnlyHost.togglePrivacyMaskAccounts()
            pump()
            check(!sshOnlyDash.dataTimestampLabel.isHidden && !sshOnlyDash.dataTimestampLabel.stringValue.contains("remote@example.invalid"), "refreshPrivacyMaskState must preserve active fetch error banner while masking sensitive email: \(sshOnlyDash.dataTimestampLabel.stringValue)")
            sshOnlyHost.togglePrivacyMaskAccounts()
            pump()
        }

    }
}
