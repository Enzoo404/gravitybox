import Cocoa

extension Assistant {
    func syncUsageFilterScopeFromConfiguration() {
        let raw = configuration?.value.menuUsageEnvironmentId ?? "all"
        let scope = EnvironmentScope(rawEnvironmentId: raw)
        usageFilterScope = scope
        usageSelectedEnvironment = scope.rawEnvironmentId
    }

    var isMenuQuotaFollowingFocus: Bool {
        guard !userPinnedContext, case .remote(let activeEnvId) = activeNodeScope else { return false }
        if focusedEnvironmentId != "local" && focusedEnvironmentId == activeEnvId {
            return true
        }
        let focusedKey = statusValue.focusedContextKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard focusedKey.hasPrefix("remote:") else { return false }
        let focusedRemoteKey = String(focusedKey.dropFirst("remote:".count))
        if let matchedSession = remoteSessions.first(where: { ($0["remoteKey"] as? String) == focusedRemoteKey }) {
            return remoteEnvironmentId(for: matchedSession) == activeEnvId
        }
        return false
    }

    func remoteEnvironmentId(for session: [String: Any]) -> String {
        if let envId = ((session["environmentId"] as? String) ?? (session["id"] as? String))?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !envId.isEmpty {
            return envId
        }
        let rawHost = (session["hostLabel"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let cleaned = SshEnvironmentResolver.cleanHostLabel(rawHost)
        return cleaned.isEmpty ? "ssh:remote" : "ssh:\(cleaned.lowercased())"
    }

    func canonicalAllEnvironments(includeLocal: Bool = false, includeHistorical: Bool = true) -> [CanonicalHostEnvironment] {
        let merged = SshEnvironmentResolver.mergeEnvironments(
            primaryNodes: hasAuthoritativeEnvironmentsPayload ? backendEnvironmentNodes : [],
            legacyRemoteSessions: remoteSessions,
            availableEnvironments: usageAvailableEnvironments,
            usageShareByEnvId: usageEnvironmentShareById
        )
        return merged.filter { node in
            if !includeLocal && node.isLocal { return false }
            if !includeHistorical && !node.isLocal && node.state == .historicalOnly { return false }
            return true
        }
    }

    func canonicalRemoteHosts() -> [CanonicalHostEnvironment] {
        canonicalAllEnvironments(includeLocal: false, includeHistorical: false)
    }

    func usageRemoteEnvironments() -> [CanonicalHostEnvironment] {
        canonicalAllEnvironments(includeLocal: false, includeHistorical: true)
    }

    func environmentNode(for environmentId: String) -> CanonicalHostEnvironment? {
        let normalized = EnvironmentScope(rawEnvironmentId: environmentId).rawEnvironmentId
        if normalized == "all" { return nil }
        return canonicalAllEnvironments(includeLocal: true, includeHistorical: true)
            .first { $0.environmentId == normalized }
    }

    func selectedActiveNodeHost() -> CanonicalHostEnvironment? {
        guard case .remote(let envId) = activeNodeScope else { return nil }
        return canonicalRemoteHosts().first { $0.environmentId == envId }
    }

    func quotaFreshness(forHost host: CanonicalHostEnvironment, now: Date = Date()) -> QuotaFreshness {
        SshEnvironmentResolver.resolveQuotaFreshness(
            forHost: host,
            staleThresholdSeconds: quotaStaleThresholdSeconds,
            now: now
        )
    }

    func quotaFreshness(forAccount account: [String: Any], now: Date = Date()) -> QuotaFreshness {
        SshEnvironmentResolver.resolveQuotaFreshness(
            forAccount: account,
            staleThresholdSeconds: quotaStaleThresholdSeconds,
            now: now
        )
    }

    func accountQuotaDisplayState(
        forAccount account: [String: Any],
        remoteHosts: [CanonicalHostEnvironment]? = nil,
        isCurrentLocalAccount: Bool = false,
        now: Date = Date()
    ) -> AccountQuotaDisplayState {
        let hosts = remoteHosts ?? canonicalRemoteHosts()
        let matching = hosts.isEmpty ? [] : SshEnvironmentResolver.matchingHosts(forAccount: account, hosts: hosts)
        return SshEnvironmentResolver.resolveAccountQuotaDisplayState(
            forAccount: account,
            matchingHosts: matching,
            sourceEnvironment: quotaSourceEnvironment(forAccount: account),
            isCurrentLocalAccount: isCurrentLocalAccount,
            staleThresholdSeconds: quotaStaleThresholdSeconds,
            now: now
        )
    }

    func fusedAccount(_ account: [String: Any]) -> [String: Any] {
        SshEnvironmentResolver.fuseAccountQuota(account: account, hosts: canonicalRemoteHosts())
    }

    func fusedAccountsForDisplay() -> [[String: Any]] {
        SshEnvironmentResolver.fuseAccountsQuota(accounts: cachedAccounts, hosts: canonicalRemoteHosts())
    }

    func quotaSourceEnvironment(forAccount account: [String: Any]) -> CanonicalHostEnvironment? {
        guard let sourceId = (account["quotaSourceEnvironmentId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !sourceId.isEmpty,
              sourceId != "local" else { return nil }
        return environmentNode(for: sourceId)
    }

    func overviewRemoteEnvironments() -> [(environmentId: String, hostLabel: String, session: [String: Any])] {
        canonicalRemoteHosts().map {
            (environmentId: $0.environmentId, hostLabel: $0.hostLabel, session: $0.rawSession)
        }
    }

    func selectedOverviewRemoteSession() -> [String: Any]? {
        guard overviewEnvironmentKey.hasPrefix("env:") else { return nil }
        let targetEnvId = String(overviewEnvironmentKey.dropFirst("env:".count))
        return overviewRemoteEnvironments().first { $0.environmentId == targetEnvId }?.session
    }

    func selectOverviewEnvironment(_ environmentKey: String) {
        let nextScope = EnvironmentScope(rawEnvironmentId: environmentKey)
        let liveOrHistHosts = canonicalAllEnvironments(includeLocal: false, includeHistorical: true)
        let hasAnySsh = !liveOrHistHosts.isEmpty
        let resolvedScope: EnvironmentScope
        switch nextScope {
        case .all:
            resolvedScope = .all
        case .local:
            resolvedScope = hasAnySsh ? .local : .all
        case .remote(let envId):
            resolvedScope = liveOrHistHosts.contains(where: { $0.environmentId == envId }) ? .remote(environmentId: envId) : .all
        }
        overviewEnvironmentKey = resolvedScope.overviewKey
        usageFilterScope = resolvedScope
        usageSelectedEnvironment = resolvedScope.rawEnvironmentId
        overview?.handleOverviewEnvironmentChanged()
        updateQuotaRefreshControls()
    }

    func syncEnvironmentsFromPayload(_ payload: [String: Any], notifyUI: Bool = true, notifyMenuPanel: Bool = true) {
        let parsedRev = (payload["environmentsRevision"] as? NSNumber)?.intValue ?? (payload["environmentsRevision"] as? Int)
        if let rev = parsedRev {
            environmentsRevision = rev
        }
        if let rawNodes = payload["environments"] as? [[String: Any]] {
            hasAuthoritativeEnvironmentsPayload = true
            backendEnvironmentNodes = SshEnvironmentResolver.parseEnvironments(from: rawNodes)
            if let rev = parsedRev {
                lastEnvironmentsPayloadRevision = rev
            }
        }
        if let sessions = payload["remoteSessions"] as? [[String: Any]] {
            remoteSessions = sessions
        }
        if let focusedKey = payload["focusedContextKey"] as? String {
            statusValue.focusedContextKey = focusedKey
        }

        if let explicitFocusedEnv = (payload["focusedEnvironmentId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !explicitFocusedEnv.isEmpty {
            focusedEnvironmentId = explicitFocusedEnv
        } else if let focusedNode = backendEnvironmentNodes.first(where: { $0.focused }) {
            focusedEnvironmentId = focusedNode.environmentId
        } else {
            let focusedKey = statusValue.focusedContextKey.trimmingCharacters(in: .whitespacesAndNewlines)
            if focusedKey.hasPrefix("remote:") {
                let rk = String(focusedKey.dropFirst("remote:".count))
                if let matched = remoteSessions.first(where: { ($0["remoteKey"] as? String) == rk }) {
                    focusedEnvironmentId = remoteEnvironmentId(for: matched)
                } else if let matchedNode = backendEnvironmentNodes.first(where: { $0.primaryRemoteKey == rk }) {
                    focusedEnvironmentId = matchedNode.environmentId
                } else {
                    focusedEnvironmentId = "local"
                }
            } else {
                focusedEnvironmentId = "local"
            }
        }

        reconcileActiveNodeAndOverviewScopes()

        if notifyUI {
            overview?.syncRemoteSessionsUI()
            if notifyMenuPanel {
                menuPanelController?.syncFromAssistant()
            }
            NotificationCenter.default.post(name: Self.remoteSessionsDidChangeNotification, object: self)
        }
    }

    func syncRemoteSessionsFromPayload(_ sessions: [[String: Any]]?, focusedKey: String?, notifyUI: Bool = true) {
        if let sessions {
            // Explicit legacy/test session injection supersedes prior authoritative environments list
            // unless the caller invokes `syncEnvironmentsFromPayload`.
            hasAuthoritativeEnvironmentsPayload = false
            backendEnvironmentNodes = []
            remoteSessions = sessions
        }
        if let focusedKey {
            statusValue.focusedContextKey = focusedKey
        }
        var payload: [String: Any] = [:]
        if let sessions {
            payload["remoteSessions"] = sessions
        }
        if let focusedKey {
            payload["focusedContextKey"] = focusedKey
        }
        syncEnvironmentsFromPayload(payload, notifyUI: notifyUI)
    }

    func syncUsageEnvironmentsFromReport(_ report: [String: Any]) {
        let summary = report["summary"] as? [String: Any]
        let incomingInstanceId = ((report["environmentsInstanceId"] as? String) ?? (summary?["environmentsInstanceId"] as? String))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let instanceChanged = incomingInstanceId.map { !$0.isEmpty && $0 != statusEnvironmentInstanceId } ?? false
        let incomingRev = (report["environmentsRevision"] as? NSNumber)?.intValue ?? (report["environmentsRevision"] as? Int)
        let shouldApplyNodes = instanceChanged
            || (incomingRev.map { $0 >= environmentsRevision } ?? !hasAuthoritativeEnvironmentsPayload)
        if shouldApplyNodes,
           let envNodes = (report["environments"] as? [[String: Any]]) ?? (summary?["environments"] as? [[String: Any]]),
           !envNodes.isEmpty {
            hasAuthoritativeEnvironmentsPayload = true
            backendEnvironmentNodes = SshEnvironmentResolver.parseEnvironments(from: envNodes)
            if instanceChanged, let incomingInstanceId {
                statusEnvironmentInstanceId = incomingInstanceId
            }
            if let rev = incomingRev {
                lastEnvironmentsPayloadRevision = instanceChanged ? rev : max(lastEnvironmentsPayloadRevision, rev)
            }
        }
        if let rev = incomingRev {
            environmentsRevision = instanceChanged ? rev : max(environmentsRevision, rev)
        }
        let avail = (report["availableEnvironments"] as? [[String: Any]])
            ?? (report["available_environments"] as? [[String: Any]])
            ?? (summary?["availableEnvironments"] as? [[String: Any]])
            ?? (summary?["available_environments"] as? [[String: Any]])
        if let avail {
            usageAvailableEnvironments = avail
            for item in avail {
                let id = ((item["environmentId"] as? String) ?? (item["id"] as? String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !id.isEmpty, let pct = QuotaPresentation.number(item["sharePct"] ?? item["usageSharePct"]) {
                    usageEnvironmentShareById[id] = pct
                }
            }
        }
        if let breakdown = (report["environmentBreakdown"] as? [String: Any])
            ?? (report["environment_breakdown"] as? [String: Any])
            ?? (summary?["environmentBreakdown"] as? [String: Any])
            ?? (summary?["environment_breakdown"] as? [String: Any]) {
            if let localPct = QuotaPresentation.number(breakdown["localSharePct"] ?? breakdown["local_share_pct"]) {
                usageEnvironmentShareById["local"] = localPct
            }
            if let byEnv = (breakdown["byEnvironment"] as? [[String: Any]]) ?? (breakdown["by_environment"] as? [[String: Any]]) {
                for entry in byEnv {
                    let id = ((entry["environmentId"] as? String) ?? (entry["id"] as? String) ?? "")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if !id.isEmpty, let pct = QuotaPresentation.number(entry["sharePct"] ?? entry["share_pct"]) {
                        usageEnvironmentShareById[id] = pct
                    }
                }
            }
        }
    }

    func reconcileActiveNodeAndOverviewScopes() {
        let liveHosts = canonicalRemoteHosts()
        let liveById = Dictionary(uniqueKeysWithValues: liveHosts.map { ($0.environmentId, $0) })

        // Reconnect port changes preserve the lock because matching is strictly by stable `environmentId`.
        if case .remote(let envId) = activeNodeScope, liveById[envId] == nil {
            activeNodeScope = .local
            userPinnedContext = false
        }

        if !userPinnedContext {
            if focusedEnvironmentId != "local", liveById[focusedEnvironmentId] != nil {
                activeNodeScope = .remote(environmentId: focusedEnvironmentId)
            } else {
                activeNodeScope = .local
            }
        }

        syncLegacySelectedContextKey(using: liveById)

        let allHosts = canonicalAllEnvironments(includeLocal: false, includeHistorical: true)
        if allHosts.isEmpty {
            overviewEnvironmentKey = "all"
        } else if overviewEnvironmentKey.hasPrefix("env:") {
            let envId = String(overviewEnvironmentKey.dropFirst("env:".count))
            if !allHosts.contains(where: { $0.environmentId == envId }) {
                overviewEnvironmentKey = "all"
            }
        }
    }

    func syncLegacySelectedContextKey(using liveById: [String: CanonicalHostEnvironment]? = nil) {
        switch activeNodeScope {
        case .all, .local:
            selectedContextKey = "local"
        case .remote(let envId):
            let host = liveById?[envId] ?? canonicalRemoteHosts().first(where: { $0.environmentId == envId })
            if let rk = host?.primaryRemoteKey, !rk.isEmpty {
                selectedContextKey = "remote:\(rk)"
            } else {
                selectedContextKey = "remote:\(envId)"
            }
        }
    }

    func setActiveNodeScope(_ scope: EnvironmentScope, userInitiated: Bool = true, notifyUI: Bool = true) {
        let normalizedScope: EnvironmentScope
        let liveHosts = canonicalRemoteHosts()
        let liveById = Dictionary(uniqueKeysWithValues: liveHosts.map { ($0.environmentId, $0) })

        switch scope {
        case .all, .local:
            normalizedScope = .local
        case .remote(let envId):
            normalizedScope = liveById[envId] != nil ? .remote(environmentId: envId) : .local
        }

        activeNodeScope = normalizedScope
        if normalizedScope == .local && !userInitiated {
            userPinnedContext = false
        } else if userInitiated {
            userPinnedContext = true
        }
        syncLegacySelectedContextKey(using: liveById)

        if notifyUI {
            overview?.syncRemoteSessionsUI()
            menuPanelController?.syncFromAssistant()
            updateQuotaRefreshControls()
        }
    }

    func setUsageFilterScope(
        _ scope: EnvironmentScope,
        persist: Bool = true,
        syncOverview: Bool = true,
        syncUsagePage: Bool = true,
        syncMenuPanel: Bool = true
    ) {
        usageFilterScope = scope
        let envId = scope.rawEnvironmentId
        usageSelectedEnvironment = envId
        if persist, configuration?.value.menuUsageEnvironmentId != envId {
            configuration?.value.menuUsageEnvironmentId = envId
            scheduleConfigurationSave()
        }
        if syncOverview {
            overviewEnvironmentKey = scope.overviewKey
            overview?.handleOverviewEnvironmentChanged()
        }
        if syncUsagePage, let usagePage, usagePage.selectedEnvironmentId != envId {
            usagePage.applyExternalFilter(period: usageSelectedPeriod, environmentId: envId)
        }
        if syncMenuPanel {
            menuPanelController?.syncFromAssistant()
        }
        updateQuotaRefreshControls()
    }

    /// Projects MenuPanel Tab 0 (`usageFilterScope`) to Tab 1 (`activeNodeScope`):
    /// - `.local` -> `.local`
    /// - `.remote(X)` -> `.remote(X)` if live/recent; if `historical_only` or missing -> safe fallback to `.local`
    /// - `.all` -> keeps current `activeNodeScope`
    func projectUsageFilterScopeToActiveNode(from usageScope: EnvironmentScope) -> (scope: EnvironmentScope, fellBackFromHistorical: Bool) {
        let liveHosts = canonicalRemoteHosts()
        switch usageScope {
        case .all:
            return (activeNodeScope, false)
        case .local:
            return (.local, false)
        case .remote(let envId):
            if liveHosts.contains(where: { $0.environmentId == envId }) {
                return (.remote(environmentId: envId), false)
            }
            return (.local, true)
        }
    }

    /// Projects MenuPanel Tab 1 (`activeNodeScope`) back to Tab 0 (`usageFilterScope`).
    func projectActiveNodeScopeToUsageFilter(from nodeScope: EnvironmentScope, wasUserPinned: Bool) -> EnvironmentScope? {
        switch nodeScope {
        case .remote(let envId):
            return wasUserPinned ? .remote(environmentId: envId) : nil
        case .local:
            // Symmetrical fix: if user pinned back to `.local` in Tab 1 while Tab 0 was viewing a remote host, reflect `.local` in Tab 0.
            if wasUserPinned && usageFilterScope.isRemote {
                return .local
            }
            return nil
        case .all:
            return nil
        }
    }

    /// Performs symmetrical environment synchronization between MenuPanel Tab 0 (Usage) and Tab 1 (Quota).
    /// Returns `true` if a `historical_only` selection safely fell back to `.local`.
    @discardableResult
    func syncMenuTabEnvironmentTransition(from prevTab: Int, to nextTab: Int) -> Bool {
        switch (prevTab, nextTab) {
        case (0, 1):
            let projection = projectUsageFilterScopeToActiveNode(from: usageFilterScope)
            if projection.fellBackFromHistorical {
                setActiveNodeScope(.local, userInitiated: true, notifyUI: false)
                return true
            }
            if usageFilterScope != .all {
                setActiveNodeScope(projection.scope, userInitiated: true, notifyUI: false)
            }
            return false
        case (1, 0):
            if let nextUsage = projectActiveNodeScopeToUsageFilter(from: activeNodeScope, wasUserPinned: userPinnedContext) {
                setUsageFilterScope(nextUsage, persist: true, syncOverview: false, syncUsagePage: false, syncMenuPanel: false)
            }
            return false
        default:
            return false
        }
    }

    /// Builds unified `EnvironmentContextPill` items for any UI touchpoint.
    func buildContextPillItems(
        includeAll: Bool,
        includeHistorical: Bool,
        includeSharePct: Bool = false
    ) -> [EnvironmentContextPill.Item] {
        var result: [EnvironmentContextPill.Item] = []
        let allTitle = L10n.t("ssh.scope.all", fallback: "全部")
        let localTitle = L10n.t("ssh.scope.local", fallback: "本机")

        func formatShare(_ pct: Double?) -> String? {
            guard includeSharePct, let pct, pct.isFinite else { return nil }
            if pct > 0 && pct < 1 { return "<1%" }
            return "\(Int(pct.rounded()))%"
        }

        if includeAll {
            let totalSec: String? = includeSharePct && !usageEnvironmentShareById.isEmpty ? "100%" : nil
            result.append(EnvironmentContextPill.Item(
                scope: .all,
                hostLabel: allTitle,
                secondaryText: totalSec
            ))
        }
        result.append(EnvironmentContextPill.Item(
            scope: .local,
            hostLabel: localTitle,
            secondaryText: formatShare(usageEnvironmentShareById["local"])
        ))

        let hosts = canonicalAllEnvironments(includeLocal: false, includeHistorical: includeHistorical)
        for host in hosts {
            let secondary: String?
            if includeSharePct {
                secondary = formatShare(host.usageSharePct ?? usageEnvironmentShareById[host.environmentId])
            } else if host.windowCount > 1 {
                secondary = L10n.t("accounts.ssh.remote_window_count", ["count": host.windowCount], fallback: "\(host.windowCount) 个窗口")
            } else {
                secondary = nil
            }
            result.append(EnvironmentContextPill.Item(
                scope: .remote(environmentId: host.environmentId),
                hostLabel: host.cleanHostLabel,
                state: host.state,
                windowCount: host.windowCount,
                email: host.email.isEmpty ? nil : host.email,
                secondaryText: secondary
            ))
        }
        return result
    }

    func selectedMenuQuotaHost() -> CanonicalHostEnvironment? {
        if let direct = selectedActiveNodeHost() {
            return direct
        }
        guard selectedContextKey.hasPrefix("remote:") else { return nil }
        let targetKey = String(selectedContextKey.dropFirst("remote:".count))
        let hosts = canonicalRemoteHosts()
        if let direct = hosts.first(where: { $0.primaryRemoteKey == targetKey }) {
            return direct
        }
        guard let matchedSession = remoteSessions.first(where: { ($0["remoteKey"] as? String) == targetKey }) else {
            return nil
        }
        let envId = remoteEnvironmentId(for: matchedSession)
        return hosts.first { $0.environmentId == envId }
    }

    func selectMenuQuotaHost(_ environmentId: String, userInitiated: Bool = true) {
        let scope = EnvironmentScope(rawEnvironmentId: environmentId)
        setActiveNodeScope(scope == .all ? .local : scope, userInitiated: userInitiated, notifyUI: true)
    }

    func selectQuotaContext(_ contextKey: String, userInitiated: Bool = true) {
        if contextKey.hasPrefix("remote:") {
            let rk = String(contextKey.dropFirst("remote:".count))
            if let host = canonicalRemoteHosts().first(where: { $0.primaryRemoteKey == rk || $0.environmentId == rk }) {
                setActiveNodeScope(.remote(environmentId: host.environmentId), userInitiated: userInitiated, notifyUI: true)
                return
            }
            if let matched = remoteSessions.first(where: { ($0["remoteKey"] as? String) == rk }) {
                let envId = remoteEnvironmentId(for: matched)
                setActiveNodeScope(.remote(environmentId: envId), userInitiated: userInitiated, notifyUI: true)
                return
            }
        }
        setActiveNodeScope(.local, userInitiated: userInitiated, notifyUI: true)
    }

    @objc func refreshAllQuotasIncludingRemotes() {
        refreshAccountQuotas()
        guard reachable else { return }
        let onlineHosts = canonicalRemoteHosts().filter { $0.state.isOnlineOrAuthExpired }
        guard !onlineHosts.isEmpty else { return }
        refreshRemoteQuota(remoteKey: nil, environmentId: nil)
    }

    func refreshRemoteQuota(remoteKey: String? = nil, environmentId: String? = nil, completion: (() -> Void)? = nil, onError: ((String?) -> Void)? = nil) {
        guard !remoteQuotaRefreshing, reachable else {
            let errMsg = reachable ? L10n.t("assistant_account.refresh_in_progress") : L10n.t("assistant_account.service_not_ready")
            onError?(errMsg)
            completion?()
            return
        }
        remoteQuotaRefreshing = true
        updateQuotaRefreshControls()
        menuPanelController?.syncHeaderRefreshState()
        var payload: [String: Any] = ["command": "remote_quota_refresh"]
        if let remoteKey, !remoteKey.isEmpty {
            payload["remoteKey"] = remoteKey
        }
        if let environmentId, !environmentId.isEmpty {
            payload["environmentId"] = environmentId
            if payload["remoteKey"] == nil,
               let matchedKey = environmentNode(for: environmentId)?.primaryRemoteKey,
               !matchedKey.isEmpty {
                payload["remoteKey"] = matchedKey
            }
        }
        bridge.send(payload) { [weak self] response in
            guard let self else { return }
            self.remoteQuotaRefreshing = false
            var errMsg: String?
            switch response {
            case .failure(let error):
                errMsg = error.localizedDescription
            case .success(let value):
                if let rev = value["remoteObservedVersion"] as? Int {
                    self.statusValue.remoteObservedVersion = rev
                }
                if let focused = value["focusedContextKey"] as? String {
                    self.statusValue.focusedContextKey = focused
                }
                self.syncEnvironmentsFromPayload(value, notifyUI: true)
                if value["ok"] as? Bool == false {
                    let rawErr = (value["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    errMsg = rawErr.isEmpty ? L10n.t("accounts.err.refresh_failed_retry") : rawErr
                }
            }
            self.updateQuotaRefreshControls()
            self.menuPanelController?.syncFromAssistant()
            onError?(errMsg)
            completion?()
        }
    }
    func presentSheetAlert(_ alert: NSAlert, completion: @escaping (NSApplication.ModalResponse) -> Void) {
        if isMenuPanelShown {
            closeMenuPopover(animated: false)
        }
        if window == nil || window?.isVisible != true {
            showPanel()
        }
        guard let rootWindow = self.window else {
            #if !NATIVE_UI_TEST
            Design.activateApplicationForcingFront()
            #endif
            completion(alert.runModal())
            return
        }
        var parent = rootWindow
        while let sheet = parent.activeSheetWindow { parent = sheet }
        #if NATIVE_UI_TEST
        Assistant.configureHeadlessWindowIfNeeded(parent)
        Assistant.configureHeadlessWindowIfNeeded(alert.window)
        #else
        Design.activateApplicationForcingFront()
        #endif
        alert.beginSheetModal(for: parent) { [weak self] response in
            completion(response)
            DispatchQueue.main.async { [weak self] in
                self?.flushPendingLocalizedRebuildIfReady()
            }
        }
    }
}
