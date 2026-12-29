import Cocoa
import QuartzCore

extension DashboardPage {
    func renderRemoteHeroSection(_ remote: [String: Any], preserveErrorBanner: Bool = false) {
        clearCompanionSection()
        let currentEnvId = currentOverviewEnvironmentId()
        let canonicalHost = app.environmentNode(for: currentEnvId)
            ?? app.canonicalRemoteHosts().first { $0.environmentId == currentEnvId }
        let state = remote["state"] as? String ?? "connected"
        let hostState = canonicalHost?.state ?? SshHostState(rawSessionState: state)
        let hostRaw = (remote["hostLabel"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawResolvedHost = hostRaw.isEmpty ? (canonicalHost?.hostLabel ?? "") : hostRaw
        let host = SshEnvironmentResolver.displayHostLabel(
            rawResolvedHost,
            environmentId: currentEnvId.isEmpty ? nil : currentEnvId,
            masked: app.privacyMaskAccounts
        )
        let email = (canonicalHost?.email.isEmpty == false ? canonicalHost?.email : nil)
            ?? ((remote["email"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
        let name = (canonicalHost?.name.isEmpty == false ? canonicalHost?.name : nil)
            ?? ((remote["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
        let tierRaw = (canonicalHost?.tier.isEmpty == false ? canonicalHost?.tier : nil)
            ?? ((remote["subscription_tier"] as? String) ?? (remote["tier"] as? String) ?? "")
        let normalizedTier = AccountIdentity.normalizeTier(tierRaw)
        let lastErr = (canonicalHost?.lastError.isEmpty == false ? canonicalHost?.lastError : nil)
            ?? ((remote["lastError"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")

        let masked = app.privacyMaskAccounts
        if !email.isEmpty {
            applyPrivacyEyeButtonState(privacyEyeButton, masked: masked, symbolSize: 13)
            privacyEyeButton.isHidden = false
            self.activeAccountLabel.stringValue = AccountIdentity.displayName(name: name, email: email, masked: masked)
            self.activeEmailLabel.stringValue = AccountIdentity.displayEmail(email, masked: masked)
            enableTextCopy(self.activeEmailLabel, value: email, title: L10n.t("common.copy_full_email"))
        } else {
            applyPrivacyEyeButtonState(privacyEyeButton, masked: masked, symbolSize: 13)
            privacyEyeButton.isHidden = name.isEmpty && host.isEmpty
            self.activeAccountLabel.stringValue = !name.isEmpty
                ? (masked ? AccountIdentity.maskDisplayName(name) : name)
                : host
            self.activeEmailLabel.stringValue = L10n.t("ssh.context.remote_switch_hint", fallback: "远程主机账号由远端独立管理，此处仅供只读查看与刷新。")
            self.activeEmailLabel.menu = nil
        }
        self.activeEmailLabel.toolTip = nil
        self.tierBadge.title = normalizedTier.isEmpty ? tierRaw : normalizedTier
        self.tierBadge.isHidden = email.isEmpty || (normalizedTier.isEmpty && tierRaw.isEmpty)

        heroLocalScopeBadge.isHidden = true
        heroRemoteHostBadge.update(
            hostLabel: canonicalHost?.cleanHostLabel(masked: masked) ?? host,
            environmentId: canonicalHost?.environmentId ?? (currentEnvId.isEmpty ? nil : currentEnvId),
            state: hostState,
            windowCount: canonicalHost?.windowCount ?? 1,
            showStatusDot: true,
            masked: masked
        )
        heroRemoteHostBadge.isHidden = false

        let quotaContract = QuotaPresentation.contract(remote)
        let hasQuotaGroups = quotaContract.hasReportedQuota
        if hasQuotaGroups {
            Self.syncCoreGroupBars(quotaContract.coreGroups, into: coreQuotaStack, compact: true)
            let standaloneGroups = quotaContract.standaloneGroups
            standaloneDivider.isHidden = standaloneGroups.isEmpty
            Self.syncStandaloneGroupBars(standaloneGroups, into: standaloneQuotaStack, compact: true)
        } else {
            Self.syncCoreGroupBars(QuotaPresentation.contract([:]).coreGroups, into: coreQuotaStack, compact: true)
            standaloneDivider.isHidden = true
            Self.syncStandaloneGroupBars([], into: standaloneQuotaStack, compact: true)
        }

        let freshness = canonicalHost.map { app.quotaFreshness(forHost: $0) } ?? .unknown
        var statuses: [String] = []
        var hasWarning = false
        if hostState == .offlineRecent || hostState == .historicalOnly {
            statuses.append(L10n.t("ssh.context.remote_disconnected", fallback: "SSH 连接已断开（暂示上次快照）"))
            hasWarning = true
        } else if hostState == .authExpired || freshness == .authExpired {
            statuses.append(L10n.t("ssh.context.remote_auth_expired", fallback: "远端登录态已过期，请在 SSH 窗口重新登录"))
            hasWarning = true
        } else if !lastErr.isEmpty || freshness == .errorFallback {
            statuses.append(L10n.t("ssh.context.remote_probe_error", fallback: "远端配额刷新失败，暂示上次快照"))
            hasWarning = true
        }
        if !hasQuotaGroups {
            statuses.append(L10n.t("ssh.context.remote_no_quota", fallback: "暂未获取到远端配额"))
            hasWarning = true
        }
        let contractWarn = QuotaPresentation.warningSummary(quotaContract)
        if !contractWarn.isEmpty {
            statuses.append(contractWarn)
            hasWarning = true
        }

        applyStatusLine(warnings: statuses, hasWarning: hasWarning)

        if !preserveErrorBanner {
            let rawTs = canonicalHost?.effectiveQuotaTimestamp
                ?? QuotaPresentation.number(remote["quotaLastUpdated"])
                ?? QuotaPresentation.number(remote["observedAt"])
                ?? 0
            let obsTs = rawTs > 10_000_000_000 ? rawTs / 1000.0 : rawTs
            if obsTs > 0 {
                let obsDate = Date(timeIntervalSince1970: obsTs)
                dataTimestampLabel.isHidden = false
                dataTimestampLabel.stringValue = L10n.t("accounts.updated_at", ["time": Self.quotaObservedFormatter.string(from: obsDate)])
                dataTimestampLabel.textColor = (freshness == .stale) ? accessibleWarningColor() : .secondaryLabelColor
            } else {
                dataTimestampLabel.isHidden = false
                dataTimestampLabel.stringValue = L10n.t("ssh.context.no_timestamp", fallback: "暂无采样时间")
                dataTimestampLabel.textColor = .tertiaryLabelColor
            }
        }
    }

    /// 当轻量 `account_list` 快路径先于重型 `dashboard_summary` 返回时，立刻将最新账号配额同步到总览英雄卡，
    /// 避免用户盯着旧缓存的「过期」状态干等账本聚合完成。
    func applyFreshAccountsBootstrapIfNeeded() {
        guard app.selectedOverviewRemoteSession() == nil else { return }
        guard let boot = app.cachedDashboardBootstrapSummary, boot["accounts"] != nil else { return }
        let envId = currentOverviewEnvironmentId()
        let hasActiveError = activeFetchErrorByEnv[envId] != nil
        if let existing = cachedSummariesByEnv[envId] ?? scopedLastSuccessfulSummary(for: envId),
           let existingUsage = existing["usage"] as? [String: Any],
           boot["usage"] == nil {
            var merged = existing
            merged["accounts"] = boot["accounts"]
            merged.removeValue(forKey: "accountsError")
            merged.removeValue(forKey: "accounts_error")
            merged["usage"] = existingUsage
            renderSummary(merged, isStaleFallback: hasActiveError, isBootstrapPreview: metricsLoading)
        } else if envId == "all" {
            renderSummary(boot, isStaleFallback: hasActiveError, isBootstrapPreview: metricsLoading)
        }
    }

    func fetch() {
        update(force: true)
    }

    func update(force: Bool = false) {
        if force { bentoFingerprint = "" }
        syncDebugPortBanner()
        updateReadinessMatrix()
        let status = app.statusValue
        guard app.reachable else {
            if app.bridge?.isOwnedProcessRunning != true {
                accountStatusLabel.stringValue = L10n.t("overview.status.offline")
                accountStatusLabel.isHidden = false; accountStatusLabel.textColor = accessibleWarningColor()
            }
            return
        }
        let requestedEnvId = currentOverviewEnvironmentId()
        let activeCache = cachedSummariesByEnv[requestedEnvId] ?? scopedLastSuccessfulSummary(for: requestedEnvId)
        let hasDashboardBentoData = (activeCache?["usage"] as? [String: Any])?["todayByModel"] != nil
        if activeCache != nil && !hasDashboardBentoData {
            app.fetchUsageSummary(period: "today", environmentId: requestedEnvId == "all" ? nil : requestedEnvId, force: force) { [weak self] _ in
                self?.updateReadinessMatrix()
            }
        }
        if metricsLoading && activeRequestEnvId == requestedEnvId && !force {
            return
        }

        let now = Date()
        let lastAt = cachedSummaryFetchTimeByEnv[requestedEnvId] ?? (requestedEnvId == "all" ? lastMetricsFetchTime : .distantPast)
        let interval = now.timeIntervalSince(lastAt)
        let timeExpired = interval >= 15.0

        let currentKey = "\(app.activeAccountId)_\(status.accountsRevision)_\(status.activeAccountEmail)_\(status.activeFiveHourQuota ?? -1)_\(status.liveAccountEmail)_\(status.remoteObservedVersion)_\(status.remoteSyncRevision)_\(requestedEnvId)_\(app.privacyMaskAccounts)"
        if !force && !timeExpired && currentKey == metricsKey { return }
        if requestedEnvId == "all",
           !app.accountListInFlight,
           (!app.hasLoadedAccountsOnce || now.timeIntervalSince(app.lastAccountListFetchAt) >= 30.0) {
            app.fetchAccountList(notifyPage: false)
        }
        metricsLoading = true
        activeRequestEnvId = requestedEnvId
        requestGeneration += 1
        let gen = requestGeneration

        var payload: [String: Any] = [
            "command": "dashboard_summary",
            "skipLiveQuotaProbe": (app.configuration?.value.quotaRefreshMinutes ?? 0) == 0
        ]
        if requestedEnvId != "all" {
            payload["environmentId"] = requestedEnvId
        }
        app.bridge.send(payload) { [weak self] response in
            guard let self else { return }
            let isLatestGen = (gen == self.requestGeneration)
            if isLatestGen {
                self.metricsLoading = false
                self.activeRequestEnvId = nil
            }
            let isCurrentReq = (isLatestGen && self.currentOverviewEnvironmentId() == requestedEnvId)
            switch response {
            case .failure(let error):
                guard isCurrentReq else { return }
                if !self.app.reachable && self.app.bridge.isOwnedProcessRunning {
                    return
                }
                let failedAt = Date()
                self.lastMetricsFetchTime = failedAt
                self.cachedSummaryFetchTimeByEnv[requestedEnvId] = failedAt
                self.activeFetchErrorByEnv[requestedEnvId] = error.localizedDescription
                self.metricsKey = currentKey
                if let old = self.cachedSummariesByEnv[requestedEnvId] ?? self.scopedLastSuccessfulSummary(for: requestedEnvId) {
                    self.renderSummary(old, isStaleFallback: true)
                } else {
                    self.applyStandaloneFetchErrorBanner(error.localizedDescription)
                }
            case .success(let result):
                let fetchedAt = Date()
                self.cachedSummariesByEnv[requestedEnvId] = result
                self.cachedSummaryFetchTimeByEnv[requestedEnvId] = fetchedAt
                self.activeFetchErrorByEnv.removeValue(forKey: requestedEnvId)
                if result["environments"] != nil {
                    self.app.syncEnvironmentsFromPayload(result, notifyUI: false)
                } else if let incomingRemotes = result["remoteSessions"] as? [[String: Any]] {
                    if let focusedStr = result["focusedContextKey"] as? String, !focusedStr.isEmpty {
                        self.app.statusValue.focusedContextKey = focusedStr
                    }
                    let focusedKey = (result["focusedContextKey"] as? String) ?? self.app.statusValue.focusedContextKey
                    self.app.syncRemoteSessionsFromPayload(incomingRemotes, focusedKey: focusedKey, notifyUI: false)
                }
                if let usageDict = result["usage"] as? [String: Any] {
                    self.app.syncUsageEnvironmentsFromReport(usageDict)
                }
                if requestedEnvId == "all" {
                    self.app.cachedDashboardBootstrapSummary = result
                    if let usageDict = result["usage"] as? [String: Any], let periodsMap = usageDict["periods"] as? [String: Any] {
                        self.app.ingestUsagePeriods(from: periodsMap, fetchedAt: fetchedAt)
                    }
                    self.app.scheduleUIBootstrapSave()
                    if self.app.isMenuPanelShown || self.app.menuTracking {
                        self.app.menuPanelController?.syncFromAssistant()
                    }
                }
                guard isCurrentReq else { return }
                self.lastMetricsFetchTime = fetchedAt
                self.metricsKey = currentKey
                self.lastSuccessfulSummary = result
                if (result["usage"] as? [String: Any])?["todayByModel"] == nil {
                    self.app.fetchUsageSummary(period: "today", environmentId: requestedEnvId == "all" ? nil : requestedEnvId, force: force) { [weak self] _ in
                        self?.updateReadinessMatrix()
                    }
                }
                self.renderSummary(result, isStaleFallback: false)
            }
        }
    }

    static let quotaObservedFormatter: DateFormatter = InterfaceText.shortDateTimeFormatter

    // B01: dashboard_summary returns stale_groups = [{name, observed_at}] for quota groups whose
    // values were carried over from the previous sample. Surface them as an orange warning without
    // hijacking the mailbox line; observed_at stays available in the tooltip.
    func staleGroupSummary(_ account: [String: Any]) -> (hint: String, detail: String) {
        let rows = (account["staleGroups"] as? [[String: Any]]) ?? (account["stale_groups"] as? [[String: Any]]) ?? []
        guard !rows.isEmpty else { return ("", "") }
        let names = rows.compactMap { ($0["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let listSep = L10n.shared.isEnglish ? ", " : "、"
        let colonSep = L10n.shared.isEnglish ? ": " : "："
        let detailSep = L10n.shared.isEnglish ? "; " : "；"
        let hint = L10n.t("overview.status.stale_groups", ["count": rows.count]) + (names.isEmpty ? "" : "\(colonSep)\(names.joined(separator: listSep))")
        let details: [String] = rows.compactMap { row in
            guard let name = row["name"] as? String, !name.isEmpty else { return nil }
            let stamp = (row["observed_at"] as? Double) ?? (row["observed_at"] as? Int).map(Double.init) ?? 0
            guard stamp > 0 else { return name }
            return L10n.t("overview.status.stale_sampled", ["name": name, "time": Self.quotaObservedFormatter.string(from: Date(timeIntervalSince1970: stamp))])
        }
        return (hint, details.joined(separator: detailSep))
    }

    // B12: sanitised short message for a partial dashboard failure. The payload may carry a
    // string or an object; an absent section without an explicit error is itself a failure.
    static func summaryError(_ result: [String: Any], _ keys: [String]) -> String {
        for key in keys {
            if let text = result[key] as? String {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
            if let object = result[key] as? [String: Any] {
                for field in ["message", "error"] {
                    if let text = object[field] as? String {
                        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty { return trimmed }
                    }
                }
            }
        }
        return ""
    }

    static func shortError(_ text: String, limit: Int = 90) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count > limit else { return trimmed.isEmpty ? L10n.t("overview.status.data_read_failed") : trimmed }
        return String(trimmed.prefix(limit)) + "…"
    }

    struct QuotaBarSpec {
        let title: String
        let percentage: Int?
        let resetText: String
        let icon: String
        let placeholder: String
        let stale: Bool
    }

    static func syncQuotaBarRows(_ rows: [[QuotaBarSpec]], into stack: NSStackView, compact: Bool = true, minBarHeight: CGFloat? = nil) {
        guard !rows.isEmpty else {
            stack.arrangedSubviews.forEach {
                stack.removeArrangedSubview($0)
                $0.removeFromSuperview()
            }
            stack.isHidden = true
            return
        }
        stack.isHidden = false

        let existingRows = stack.arrangedSubviews.compactMap { $0 as? NSStackView }
        let canReuse = existingRows.count == rows.count && zip(existingRows, rows).allSatisfy { rowView, rowSpecs in
            let subviews = rowView.arrangedSubviews
            guard subviews.count == 2, subviews[0] is QuotaBarView else { return false }
            if rowSpecs.count == 2 { return subviews[1] is QuotaBarView }
            return !(subviews[1] is QuotaBarView)
        }
        if canReuse {
            for (rowView, rowSpecs) in zip(existingRows, rows) {
                for (idx, spec) in rowSpecs.enumerated() {
                    if let bar = rowView.arrangedSubviews[idx] as? QuotaBarView {
                        bar.update(
                            title: spec.title,
                            percentage: spec.percentage,
                            resetText: spec.resetText,
                            icon: spec.icon,
                            unknownPlaceholder: spec.placeholder,
                            stale: spec.stale
                        )
                    }
                }
            }
            return
        }

        stack.arrangedSubviews.forEach {
            stack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        for rowSpecs in rows {
            guard let leftSpec = rowSpecs.first else { continue }
            let leftBar = quotaBar(
                title: leftSpec.title,
                percentage: leftSpec.percentage,
                resetText: leftSpec.resetText,
                icon: leftSpec.icon,
                unknownPlaceholder: leftSpec.placeholder,
                stale: leftSpec.stale
            )
            if compact { leftBar.useCompactLayout() } else { leftBar.useComfortableLayout() }
            if let minBarHeight { leftBar.heightAnchor.constraint(greaterThanOrEqualToConstant: minBarHeight).isActive = true }

            let rightView: NSView
            if rowSpecs.count > 1 {
                let rightSpec = rowSpecs[1]
                let rightBar = quotaBar(
                    title: rightSpec.title,
                    percentage: rightSpec.percentage,
                    resetText: rightSpec.resetText,
                    icon: rightSpec.icon,
                    unknownPlaceholder: rightSpec.placeholder,
                    stale: rightSpec.stale
                )
                if compact { rightBar.useCompactLayout() } else { rightBar.useComfortableLayout() }
                if let minBarHeight { rightBar.heightAnchor.constraint(greaterThanOrEqualToConstant: minBarHeight).isActive = true }
                rightView = rightBar
            } else {
                rightView = NSView()
            }
            let row = horizontal([leftBar, rightView], spacing: 14)
            row.distribution = .fillEqually
            row.alignment = .top
            stack.addArrangedSubview(row)
            fillWidth(row, in: stack)
        }
    }

    static func syncCoreGroupBars(_ groups: [QuotaPresentation.QuotaGroup], into stack: NSStackView, compact: Bool = true, minBarHeight: CGFloat? = nil, forceStale: Bool = false) {
        let now = Date()
        var rows: [[QuotaBarSpec]] = []
        var pendingSingle: QuotaBarSpec? = nil
        for group in groups {
            let specs = group.windows.map { win in
                QuotaBarSpec(
                    title: group.barTitle(for: win),
                    percentage: win.percentage,
                    resetText: win.percentage == nil ? "" : win.effectiveResetText(at: now),
                    icon: group.iconName(for: win),
                    placeholder: win.placeholder(availability: group.availability),
                    stale: win.effectiveStale(at: now) || forceStale
                )
            }
            guard !specs.isEmpty else { continue }
            if specs.count == 1 {
                if let first = pendingSingle {
                    rows.append([first, specs[0]])
                    pendingSingle = nil
                } else {
                    pendingSingle = specs[0]
                }
            } else {
                if let first = pendingSingle {
                    rows.append([first])
                    pendingSingle = nil
                }
                var idx = 0
                while idx < specs.count {
                    let end = min(idx + 2, specs.count)
                    rows.append(Array(specs[idx..<end]))
                    idx += 2
                }
            }
        }
        if let remaining = pendingSingle {
            rows.append([remaining])
        }
        syncQuotaBarRows(rows, into: stack, compact: compact, minBarHeight: minBarHeight)
    }

    static func syncStandaloneGroupBars(_ groups: [QuotaPresentation.QuotaGroup], into stack: NSStackView, compact: Bool = true, minBarHeight: CGFloat? = nil, forceStale: Bool = false) {
        let now = Date()
        var specs: [QuotaBarSpec] = []
        for group in groups {
            if group.windows.isEmpty {
                let ph = group.availability == "disabled" ? L10n.t("common.unavailable") : L10n.t("common.unknown")
                specs.append(QuotaBarSpec(
                    title: group.displayName,
                    percentage: nil,
                    resetText: "",
                    icon: "hexagon",
                    placeholder: ph,
                    stale: group.quotaState == "stale" || forceStale
                ))
            } else {
                for win in group.windows {
                    specs.append(QuotaBarSpec(
                        title: group.barTitle(for: win),
                        percentage: win.percentage,
                        resetText: win.percentage == nil ? "" : win.effectiveResetText(at: now),
                        icon: group.iconName(for: win),
                        placeholder: win.placeholder(availability: group.availability),
                        stale: win.effectiveStale(at: now) || forceStale
                    ))
                }
            }
        }
        var rows: [[QuotaBarSpec]] = []
        var idx = 0
        while idx < specs.count {
            let end = min(idx + 2, specs.count)
            rows.append(Array(specs[idx..<end]))
            idx += 2
        }
        syncQuotaBarRows(rows, into: stack, compact: compact, minBarHeight: minBarHeight)
    }
}
