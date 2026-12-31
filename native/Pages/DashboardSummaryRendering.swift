import Cocoa
import QuartzCore

extension DashboardPage {
    func makeCompanionRow(for host: CanonicalHostEnvironment, contract: QuotaPresentation.Contract? = nil) -> NSView {
        let contract = contract ?? QuotaPresentation.contract(host.rawSession)
        let lowQuota = isLowCoreQuota(contract)
        let statusDot = CompanionStatusDotView()
        statusDot.state = host.state

        let iconTint: NSColor
        if host.state == .authExpired {
            iconTint = accessibleWarningColor()
        } else if host.state.isOfflineLike {
            iconTint = Design.secondary
        } else if !host.lastError.isEmpty || lowQuota {
            iconTint = accessibleWarningColor()
        } else {
            iconTint = Design.secondary
        }
        let icon = NSImageView(image: SshTerminalIcon.image(pointSize: 12.5))
        icon.setAccessibilityElement(false)
        icon.contentTintColor = iconTint
        icon.translatesAutoresizingMaskIntoConstraints = false
        icon.widthAnchor.constraint(equalToConstant: 12.5).isActive = true
        icon.heightAnchor.constraint(equalToConstant: 12.5).isActive = true

        let displayHost = host.cleanHostLabel
        let hostLbl = text(displayHost, size: 11.5, weight: .semibold, color: .labelColor)
        hostLbl.maximumNumberOfLines = 1
        hostLbl.lineBreakMode = .byTruncatingTail
        hostLbl.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        hostLbl.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        let shownEmail = AccountIdentity.displayEmail(host.email, masked: app.privacyMaskAccounts)
        let detailText: String
        let detailColor: NSColor
        if host.state == .authExpired {
            let expiredText = L10n.t("overview.ssh.session_expired", fallback: "登录已过期")
            let parts = shownEmail.isEmpty ? [expiredText] : [shownEmail, expiredText]
            detailText = parts.joined(separator: " · ")
            detailColor = accessibleWarningColor()
        } else if host.state == .offlineRecent {
            let disconnectedText = L10n.t("overview.ssh.disconnected", fallback: "已断开")
            let parts = shownEmail.isEmpty ? [disconnectedText] : [shownEmail, disconnectedText]
            detailText = parts.joined(separator: " · ")
            detailColor = Design.secondary
        } else if host.state == .historicalOnly {
            let histText = L10n.t("ssh.picker.state.historical_only", fallback: "历史记录")
            let parts = shownEmail.isEmpty ? [histText] : [shownEmail, histText]
            detailText = parts.joined(separator: " · ")
            detailColor = Design.secondary
        } else if !host.lastError.isEmpty {
            let errText = L10n.t("ssh.context.remote_probe_error", fallback: "远端配额刷新失败")
            let parts = shownEmail.isEmpty ? [errText] : [shownEmail, errText]
            detailText = parts.joined(separator: " · ")
            detailColor = accessibleWarningColor()
        } else {
            var parts: [String] = []
            if !shownEmail.isEmpty {
                parts.append(shownEmail)
            }
            let tightest = tightestCoreQuotaSummary(contract)
            if let tightest {
                parts.append(tightest.hostCompactText)
            }
            if parts.isEmpty {
                parts.append(L10n.t("ssh.picker.state.online", fallback: "在线"))
            }
            detailText = parts.joined(separator: " · ")
            if let tightest {
                switch tightest.severity {
                case .stale, .warning:
                    detailColor = accessibleWarningColor()
                case .danger:
                    detailColor = accessibleDangerColor()
                case .normal:
                    detailColor = .secondaryLabelColor
                }
            } else {
                detailColor = lowQuota ? accessibleWarningColor() : .secondaryLabelColor
            }
        }
        let detailLbl = text(detailText, size: 11, color: detailColor)
        detailLbl.maximumNumberOfLines = 1
        detailLbl.lineBreakMode = .byTruncatingMiddle
        detailLbl.setContentHuggingPriority(.defaultLow, for: .horizontal)
        detailLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let rawViewTitle = L10n.t("overview.ssh.view_btn", fallback: "查看 →")
        let cleanViewTitle = rawViewTitle
            .replacingOccurrences(of: " →", with: "")
            .replacingOccurrences(of: "→", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let viewBtn = DesignInlineButton(title: cleanViewTitle, target: self, action: #selector(inspectCompanionHost(_:)))
        viewBtn.isBordered = false
        viewBtn.bezelStyle = .inline
        viewBtn.controlSize = .small
        viewBtn.font = .systemFont(ofSize: 11, weight: .medium)
        viewBtn.attributedTitle = NSAttributedString(
            string: cleanViewTitle,
            attributes: [
                .font: NSFont.systemFont(ofSize: 11, weight: .medium),
                .foregroundColor: Design.blue
            ]
        )
        viewBtn.image = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold))
        viewBtn.image?.isTemplate = true
        viewBtn.imagePosition = .imageTrailing
        viewBtn.contentTintColor = Design.blue
        viewBtn.toolTip = nil
        viewBtn.identifier = NSUserInterfaceItemIdentifier(host.environmentId)
        viewBtn.setAccessibilityLabel("\(displayHost) \(cleanViewTitle)")
        viewBtn.setContentHuggingPriority(.required, for: .horizontal)
        viewBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        let row = horizontal([statusDot, icon, hostLbl, detailLbl, flexibleSpace(), viewBtn], spacing: 6)
        row.setCustomSpacing(4.5, after: statusDot)
        row.setCustomSpacing(4.5, after: icon)
        row.alignment = .centerY
        return row
    }

    func syncCompanionSection(localEmail: String) {
        guard currentOverviewScope().isAll else {
            clearCompanionSection()
            return
        }
        let hosts = app.canonicalRemoteHosts()
        guard !hosts.isEmpty else {
            clearCompanionSection()
            return
        }
        let sorted = hosts.sorted { lhs, rhs in
            func rank(_ h: CanonicalHostEnvironment) -> Int {
                if h.state == .authExpired || !h.lastError.isEmpty { return 0 }
                if isLowCoreQuota(QuotaPresentation.contract(h.rawSession)) { return 1 }
                if SshEnvironmentResolver.isSameAccountAsLocal(host: h, localEmail: localEmail) != true { return 2 }
                if h.state.isOfflineLike { return 3 }
                return 4
            }
            let r1 = rank(lhs), r2 = rank(rhs)
            if r1 != r2 { return r1 < r2 }
            return lhs.unmaskedHostLabel.localizedCaseInsensitiveCompare(rhs.unmaskedHostLabel) == .orderedAscending
        }

        let now = Date()
        let topRows = Array(sorted.prefix(2))
        let topContracts = topRows.map { QuotaPresentation.contract($0.rawSession) }
        let rowFingerprints = zip(topRows, topContracts).map { host, contract -> String in
            let displayHost = host.cleanHostLabel
            let summaryKey = tightestCoreQuotaSummary(contract, at: now)?.cacheKey ?? "none"
            return "\(host.environmentId)|\(displayHost)|\(host.state.rawValue)|\(host.email)|\(host.lastError)|\(summaryKey)"
        }.joined(separator: "||")
        let nextFingerprint = "\(L10n.shared.currentLocale)||\(app.privacyMaskAccounts)||\(sorted.count)||\(rowFingerprints)"
        if !companionSection.isHidden && nextFingerprint == companionFingerprint {
            return
        }
        companionFingerprint = nextFingerprint

        companionRowsStack.arrangedSubviews.forEach {
            companionRowsStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        for (host, contract) in zip(topRows, topContracts) {
            let row = makeCompanionRow(for: host, contract: contract)
            companionRowsStack.addArrangedSubview(row)
            fillWidth(row, in: companionRowsStack)
        }
        if sorted.count > 2 {
            let remaining = sorted.count - 2
            let moreTitle = L10n.t("overview.ssh.more_hosts", ["count": remaining], fallback: "+\(remaining) 台主机")
            companionMoreButton.title = moreTitle
            companionMoreButton.attributedTitle = NSAttributedString(
                string: moreTitle,
                attributes: [
                    .font: NSFont.systemFont(ofSize: 11, weight: .medium),
                    .foregroundColor: Design.blue
                ]
            )
            companionMoreButton.setAccessibilityLabel(moreTitle)
            companionMoreButton.isHidden = false
        } else {
            companionMoreButton.isHidden = true
        }
        companionSection.isHidden = false
    }

    // B12: account half failed. Keep the retry hint local and never invent a 0% quota or an empty
    // account identity; the usage KPI area is rendered independently below.
    func renderAccountsError(_ error: String, bothFailed: Bool) {
        clearCompanionSection()
        let detail = Self.shortError(app.maskSensitiveText(error))
        self.activeAccountLabel.stringValue = bothFailed ? L10n.t("overview.status.error_both") : L10n.t("overview.status.error_accounts")
        self.privacyEyeButton.isHidden = true
        self.tierBadge.isHidden = true
        self.accountStatusLabel.isHidden = false
        self.accountStatusLabel.stringValue = L10n.t("overview.status.retry_later", ["detail": detail])
        self.accountStatusLabel.textColor = accessibleWarningColor()
        self.accountStatusLabel.toolTip = nil
        self.activeEmailLabel.stringValue = L10n.t("overview.status.retry_hint")
        self.activeEmailLabel.menu = nil
        self.activeEmailLabel.toolTip = nil
        let failedTxt = L10n.t("quota.read_failed")
        Self.syncQuotaBarRows([
            [
                QuotaBarSpec(title: L10n.t("quota.bar.gemini_5h"), percentage: nil, resetText: "", icon: "bolt.fill", placeholder: failedTxt, stale: false),
                QuotaBarSpec(title: L10n.t("quota.bar.gemini_weekly"), percentage: nil, resetText: "", icon: "calendar", placeholder: failedTxt, stale: false)
            ],
            [
                QuotaBarSpec(title: L10n.t("quota.bar.claude_5h"), percentage: nil, resetText: "", icon: "hourglass", placeholder: failedTxt, stale: false),
                QuotaBarSpec(title: L10n.t("quota.bar.claude_weekly"), percentage: nil, resetText: "", icon: "calendar", placeholder: failedTxt, stale: false)
            ]
        ], into: coreQuotaStack, compact: true)
        standaloneDivider.isHidden = true
        Self.syncStandaloneGroupBars([], into: standaloneQuotaStack, compact: true)
    }
    // B12: usage half failed. Show an explicit error instead of 0 / $0.00 / 0 次.
    func renderUsageError(_ error: String) {
        let detail = Self.shortError(app.maskSensitiveText(error))
        let retryDetail = L10n.t("overview.status.retry_later", ["detail": detail])
        usageQualityLabel.isHidden = false
        usageQualityLabel.stringValue = L10n.t("overview.status.usage_error_banner"); usageQualityLabel.textColor = accessibleWarningColor()
        self.todayTokensMetric.stringValue = "—"
        self.todayTokensDetail.stringValue = retryDetail
        self.todayTokensDetail.textColor = accessibleWarningColor()
        self.todayTokensDetail.toolTip = nil
        self.usageMetric.stringValue = "—"
        self.costMetricCard?.setStatusBadge(nil)
        self.usageDetail.stringValue = retryDetail
        self.usageDetail.textColor = accessibleWarningColor()
        self.usageDetail.toolTip = nil
        self.todayRequestsMetric.stringValue = "—"
        self.todayRequestsDetail.stringValue = retryDetail
        self.todayRequestsDetail.textColor = accessibleWarningColor()
        self.todayRequestsDetail.toolTip = nil
        self.tokenMetricCard?.refreshAccessibility()
        self.costMetricCard?.refreshAccessibility()
        self.requestsMetricCard?.refreshAccessibility()
    }

    static let fetchTimeFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.dateFormat = "HH:mm:ss"
        return formatter
    }()

    func renderSummary(_ result: [String: Any], isStaleFallback: Bool, isBootstrapPreview: Bool = false) {
        if !isStaleFallback && !isBootstrapPreview {
            lastRenderedSummary = result
        }
        let signpost = PerformanceSignpost.begin("DashboardRenderSummary")
        defer { PerformanceSignpost.end("DashboardRenderSummary", signpost) }
        let resultEnvId = summaryEnvironmentId(result)
        let incomingUsageDict = result["usage"] as? [String: Any]
        if !isStaleFallback && !isBootstrapPreview && incomingUsageDict != nil && (incomingUsageDict?["allTimePending"] as? Bool) != true {
            cachedSummariesByEnv[resultEnvId] = result
        }
        animateContextTransitionIfNeeded()

        let formatter = Self.fetchTimeFormatter
        let fetchTimeStr = formatter.string(from: lastMetricsFetchTime == .distantPast ? Date() : lastMetricsFetchTime)
        // B12: dashboard_summary reports partial failures via accountsError / usageError (snake_case
        // accepted for compatibility) while still returning the other half. A missing section with
        // no explicit error is treated as a failure too, so a backend exception can never render as
        // 0 / empty data.
        let accountsDict = result["accounts"] as? [String: Any]
        let usageDict = result["usage"] as? [String: Any]
        let accountsErrorRaw = Self.summaryError(result, ["accountsError", "accounts_error"])
        let usageErrorRaw = Self.summaryError(result, ["usageError", "usage_error"])
        let usagePendingSync = (result["usagePendingSync"] as? Bool == true) && usageDict == nil && usageErrorRaw.isEmpty
        let accountsFailed = accountsDict == nil || !accountsErrorRaw.isEmpty
        let usageFailed = !usagePendingSync && (usageDict == nil || !usageErrorRaw.isEmpty)
        let accountsError = accountsErrorRaw.isEmpty ? (accountsFailed ? L10n.t("overview.status.accounts_read_failed") : "") : accountsErrorRaw
        let usageError = usageErrorRaw.isEmpty ? (usageFailed ? L10n.t("overview.status.usage_read_failed") : "") : usageErrorRaw
        let fetchKey = L10n.t("overview.status.fetch_key", ["time": fetchTimeStr])
        var quotaTime = ""
        var quotaUpdateDisplay = ""
        let nestedQuotaTs = ((accountsDict?["quota"] as? [String: Any])?["last_updated"] as? Double) ?? (((accountsDict?["quota"] as? [String: Any])?["last_updated"] as? Int).map(Double.init))
        if !accountsFailed, let acc = accountsDict, let rawQuotaTs = (acc["quotaLastUpdated"] as? Double ?? (acc["quotaLastUpdated"] as? Int).map(Double.init) ?? nestedQuotaTs), rawQuotaTs > 0 {
            let quotaTs = rawQuotaTs > 10_000_000_000 ? rawQuotaTs / 1000.0 : rawQuotaTs
            let qDate = Date(timeIntervalSince1970: quotaTs)
            quotaTime = L10n.t("overview.status.quota_sampled", ["time": formatter.string(from: qDate)])
            quotaUpdateDisplay = L10n.t("accounts.updated_at", ["time": Self.quotaObservedFormatter.string(from: qDate)])
        }

        // 1. 账号与配额（支持 全部 / 本机 / SSH 远程上下文切换；本机异常与远端异常互相隔离；仅实时 IPC 响应同步 remoteSessions）
        let currentEnvId = currentOverviewEnvironmentId()
        let matchedUsageDict: [String: Any]? = (resultEnvId == currentEnvId)
            ? usageDict
            : (cachedSummariesByEnv[currentEnvId]?["usage"] as? [String: Any])
                ?? (syntheticSummaryFromUsageCache(for: currentEnvId)?["usage"] as? [String: Any])
        syncContextHeader(usageDict: resultEnvId == "all" ? usageDict : nil)
        let currentScope = currentOverviewScope()

        dataTimestampLabel.toolTip = nil
        dataTimestampLabel.setAccessibilityHelp(L10n.t("overview.status.a11y_data_time", ["quota": quotaTime, "fetch": fetchKey]))
        let hasErrorBanner = isStaleFallback || accountsFailed || usageFailed
        if hasErrorBanner {
            dataTimestampLabel.isHidden = false
            dataTimestampLabel.stringValue = isStaleFallback ? L10n.t("overview.status.stale_fallback") : accountsFailed && usageFailed ? L10n.t("overview.status.data_read_failed") : accountsFailed ? L10n.t("overview.status.accounts_short_failed") : L10n.t("overview.status.usage_short_failed")
            dataTimestampLabel.textColor = accessibleWarningColor()
        } else if !quotaUpdateDisplay.isEmpty {
            dataTimestampLabel.isHidden = false
            dataTimestampLabel.stringValue = quotaUpdateDisplay
            dataTimestampLabel.textColor = .secondaryLabelColor
        } else if currentScope.isRemote {
            dataTimestampLabel.isHidden = false
            dataTimestampLabel.stringValue = L10n.t("ssh.context.no_timestamp", fallback: "暂无采样时间")
            dataTimestampLabel.textColor = .tertiaryLabelColor
        } else {
            dataTimestampLabel.isHidden = true
            dataTimestampLabel.stringValue = ""
        }

        if let remote = app.selectedOverviewRemoteSession() {
            self.renderRemoteHeroSection(remote, preserveErrorBanner: hasErrorBanner)
        } else if let acc = accountsDict, !accountsFailed {
            let email = acc["activeEmail"] as? String ?? ""
            let name = acc["activeName"] as? String ?? ""
            let tier = acc["activeTier"] as? String ?? ""

            let quotaContract = QuotaPresentation.contract(acc)

            if email.isEmpty {
                self.activeAccountLabel.stringValue = L10n.t("overview.account.no_saved")
                applyStatusLine(warnings: [], hasWarning: false)
                self.activeEmailLabel.stringValue = L10n.t("overview.account.add_hint")
                self.activeEmailLabel.menu = nil
                self.activeEmailLabel.toolTip = nil
                syncCompanionSection(localEmail: "")
                let hasVisibleSshHosts = currentScope.isAll && !app.canonicalRemoteHosts().isEmpty
                if hasVisibleSshHosts {
                    applyPrivacyEyeButtonState(self.privacyEyeButton, masked: app.privacyMaskAccounts, symbolSize: 13)
                    self.privacyEyeButton.isHidden = false
                } else {
                    self.privacyEyeButton.isHidden = true
                }
            } else {
                let masked = app.privacyMaskAccounts
                applyPrivacyEyeButtonState(self.privacyEyeButton, masked: masked, symbolSize: 13)
                self.privacyEyeButton.isHidden = false
                self.activeAccountLabel.stringValue = AccountIdentity.displayName(name: name, email: email, masked: masked)
                syncCompanionSection(localEmail: email)
                let isStale = acc["isStale"] as? Bool == true

                let isConnected = acc["isLiveVerified"] as? Bool == true
                let activeAccId = ((acc["currentAccountId"] as? String) ?? (acc["activeAccountId"] as? String) ?? (acc["id"] as? String) ?? app.activeAccountId)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let serverRefreshErr = (acc["quotaRefreshError"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let singleErr = (!activeAccId.isEmpty ? (app.singleAccountRefreshErrors[activeAccId] ?? "") : "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let globalErrRaw = (app.quotaRefreshError ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let globalErr = (!globalErrRaw.isEmpty && !InterfaceText.isMultiAccountSummary(globalErrRaw)) ? globalErrRaw : ""
                let refreshErr = !singleErr.isEmpty ? singleErr : (!serverRefreshErr.isEmpty ? serverRefreshErr : globalErr)
                let liveEmail = (acc["liveAccountEmail"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

                // B02: one source of truth for the badge title, its tint and the visible status
                // line; the email is rendered on its own line and is never used to replace it.
                let badgeTint: NSColor
                let statusText: String
                var isSavedOnlyBadge = false
                if !refreshErr.isEmpty {
                    badgeTint = accessibleWarningColor()
                    statusText = InterfaceText.quotaMessage(refreshErr)
                } else if isStale && !isBootstrapPreview {
                    badgeTint = accessibleWarningColor()
                    statusText = L10n.t("overview.account.status_expired")
                } else if isConnected {
                    if !liveEmail.isEmpty && liveEmail.lowercased() == email.lowercased() {
                        badgeTint = .systemGreen
                        statusText = ""
                    } else if !liveEmail.isEmpty {
                        badgeTint = accessibleWarningColor()
                        statusText = L10n.t("overview.account.status_mismatch")
                    } else {
                        isSavedOnlyBadge = true
                        badgeTint = .secondaryLabelColor
                        statusText = ""
                    }
                } else {
                    isSavedOnlyBadge = true
                    badgeTint = .secondaryLabelColor
                    statusText = ""
                }
                // B01: stale quota groups are a warning of their own; append them to the status
                // line (and tooltip with real sampling times) but never replace the mailbox line.
                let stale = self.staleGroupSummary(acc)
                var finalBadgeTint = badgeTint
                var finalStatus = statusText
                if !stale.hint.isEmpty {
                    if isSavedOnlyBadge { finalBadgeTint = accessibleWarningColor() }
                    finalStatus = finalStatus.isEmpty ? stale.hint : "\(finalStatus) · \(stale.hint)"
                }
                let refreshErrForExclude = (acc["quota_refresh_error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let excluded = [statusText, refreshErrForExclude].compactMap { $0 }.filter { !$0.isEmpty }
                let quotaWarning = QuotaPresentation.warningSummary(
                    quotaContract,
                    excluding: excluded,
                    suppressCarriedGroups: !stale.hint.isEmpty
                )
                var warnings: [String] = []
                if !finalStatus.isEmpty { warnings.append(finalStatus) }
                if !quotaWarning.isEmpty { warnings.append(quotaWarning) }
                let hasWarning = !stale.hint.isEmpty || !quotaWarning.isEmpty || (finalBadgeTint != .secondaryLabelColor && !finalStatus.isEmpty)
                applyStatusLine(warnings: warnings, hasWarning: hasWarning)
                self.activeEmailLabel.stringValue = AccountIdentity.displayEmail(email, masked: app.privacyMaskAccounts)
                enableTextCopy(self.activeEmailLabel, value: email, title: L10n.t("common.copy_full_email"))
                self.activeEmailLabel.toolTip = nil
            }
            let normalizedTier = AccountIdentity.normalizeTier(tier)
            self.tierBadge.title = normalizedTier.isEmpty ? tier : normalizedTier
            self.tierBadge.isHidden = email.isEmpty || tier.isEmpty

            // F04: titles state that the percentage is the remaining quota, not a share/total.
            Self.syncCoreGroupBars(quotaContract.coreGroups, into: coreQuotaStack, compact: true)
            let standaloneGroups = quotaContract.standaloneGroups
            standaloneDivider.isHidden = standaloneGroups.isEmpty
            Self.syncStandaloneGroupBars(standaloneGroups, into: standaloneQuotaStack, compact: true)
        } else {
            self.renderAccountsError(accountsError, bothFailed: usageFailed)
        }

        // 2. 用量与账单（严格匹配 currentEnvId，禁止跨环境串读旧合计数值）

        if let usg = matchedUsageDict, !(resultEnvId == currentEnvId && usageFailed) {
            // B12: reset the warning styling left behind by a previous failure before rendering.
            self.todayTokensDetail.textColor = Design.secondary
            self.usageDetail.textColor = Design.secondary
            self.todayRequestsDetail.textColor = Design.secondary
            let hasTotalTokens = usg["totalTokens"] != nil || usg["total_tokens"] != nil
            let hasAllUsd = usg["allTimeEstimatedUsd"] != nil
            let hasTotalRequests = usg["totalRequestCount"] != nil
            let allTimePending = (usg["allTimePending"] as? Bool == true)
                || (!hasTotalTokens && !hasAllUsd && !hasTotalRequests)
            let todayTokens = intVal(usg, "todayTokens")
            let totalTokens = intVal(usg, "totalTokens", fallback: intVal(usg, "total_tokens"))
            let todayUsd = doubleVal(usg, "estimatedUsd")
            let allUsd = allTimePending ? 0.0 : doubleVal(usg, "allTimeEstimatedUsd", fallback: todayUsd)
            let todayRequests = intVal(usg, "requestCount")
            let totalRequests = allTimePending ? 0 : intVal(usg, "totalRequestCount", fallback: todayRequests)
            let dbScanned = intVal(usg, "databasesScanned")
            let dbDiscovered = intVal(usg, "databasesDiscovered", fallback: dbScanned)
            let unpriced = intVal(usg, "unpricedModels")
            let hasErr = (usg["hasError"] as? Bool == true) || intVal(usg, "failedDatabasesCount") > 0

            let availability = usg["availability"] as? String ?? "complete"
            let unknown = intVal(usg, "unknownTimeRecords")
            let failed = intVal(usg, "failedDatabasesCount")
            let skipped = intVal(usg, "skippedLargeRecords")
            let showAuditScope = hasErr || failed > 0 || skipped > 0 || unknown > 0 || dbScanned < dbDiscovered || availability == "unavailable"
            self.usageQualityLabel.stringValue = InterfaceText.usageScope(scanned: dbScanned, discovered: dbDiscovered, failed: failed, skipped: skipped, unknown: unknown)
            self.usageQualityLabel.isHidden = !showAuditScope
            self.usageQualityLabel.textColor = (hasErr || failed > 0 || skipped > 0 || unknown > 0) ? accessibleWarningColor() : .secondaryLabelColor
            if availability == "unavailable" {
                self.renderUsageError(L10n.t("overview.usage.db_unavailable"))
                self.usageQualityLabel.stringValue = L10n.t("overview.usage.stats_unavailable")
                self.hoveredTrendPoint = nil
                self.currentTrendPoints = []
                self.todayTrendChart.points = []
                self.syncTrendDetailLabel()
                self.todayPeakBadge.stringValue = L10n.t("overview.trend.24h_badge")
                self.todayPeakBadge.textColor = Design.secondary
                self.bentoFingerprint = ""
                self.renderEmptyActiveModelsBento()
                return
            }
            for label in [todayTokensDetail, usageDetail, todayRequestsDetail] { label.textColor = .secondaryLabelColor }
            let todayK = InterfaceText.formatCompactTokens(todayTokens)
            let totalK = InterfaceText.formatCompactTokens(totalTokens)

            self.todayTokensMetric.stringValue = todayK
            self.todayTokensDetail.stringValue = allTimePending
                ? L10n.t("overview.metric.total_tokens", ["tokens": "—"])
                : L10n.t("overview.metric.total_tokens", ["tokens": totalK])

            let todayUnpriced = intVal(usg, "todayUnpricedModels")
            let todayPriced = intVal(usg, "todayPricedModels")
            let allPriced = intVal(usg, "pricedModels")
            let isAllTodayUnpriced = todayUnpriced > 0 && todayPriced == 0 && todayUsd == 0
            let isPartialToday = todayUnpriced > 0 && !isAllTodayUnpriced
            self.usageMetric.stringValue = isAllTodayUnpriced
                ? L10n.t("menu_panel.usage.unpriced")
                : InterfaceText.formatUsd(todayUsd)
            self.costMetricCard?.setStatusBadge(
                isPartialToday ? L10n.t("overview.cost.partial_badge") : nil,
                tint: accessibleWarningColor()
            )
            let totalCostSummary: String
            if allTimePending {
                totalCostSummary = L10n.t("overview.metric.total_cost", ["cost": "—"])
            } else if unpriced > 0 && allPriced == 0 && allUsd == 0 {
                totalCostSummary = L10n.t("overview.metric.total_unpriced")
            } else if unpriced > 0 {
                totalCostSummary = L10n.t("overview.metric.total_partial_cost", ["cost": InterfaceText.formatUsd(allUsd)])
            } else {
                totalCostSummary = L10n.t("overview.metric.total_cost", ["cost": InterfaceText.formatUsd(allUsd)])
            }
            self.usageDetail.stringValue = todayUnpriced > 0
                ? L10n.t("overview.metric.today_unpriced_with_total", ["count": todayUnpriced, "total": totalCostSummary])
                : totalCostSummary
            self.usageDetail.toolTip = nil
            self.costMetricCard?.titleField?.stringValue = L10n.t("overview.metric.today_cost")

            self.todayRequestsMetric.stringValue = InterfaceText.formatInteger(todayRequests)
            self.todayRequestsDetail.stringValue = allTimePending
                ? L10n.t("overview.metric.total_requests", ["count": "—"])
                : L10n.t("overview.metric.total_requests", ["count": InterfaceText.formatInteger(totalRequests)])

            self.tokenMetricCard?.refreshAccessibility()
            self.costMetricCard?.refreshAccessibility()
            self.requestsMetricCard?.refreshAccessibility()
        } else if usagePendingSync || (resultEnvId != currentEnvId && !usageFailed) {
            self.usageQualityLabel.isHidden = true
            self.todayTokensMetric.stringValue = "—"
            self.todayTokensDetail.textColor = Design.secondary
            self.todayTokensDetail.stringValue = L10n.t("overview.metric.total_tokens_placeholder")
            self.usageMetric.stringValue = "—"
            self.costMetricCard?.setStatusBadge(nil)
            self.usageDetail.textColor = Design.secondary
            self.usageDetail.stringValue = L10n.t("overview.metric.total_cost_placeholder")
            self.todayRequestsMetric.stringValue = "—"
            self.todayRequestsDetail.textColor = Design.secondary
            self.todayRequestsDetail.stringValue = L10n.t("overview.metric.total_requests_placeholder")
        } else {
            self.renderUsageError(usageError)
        }
        self.syncBentoModelLimitForViewport()
        self.updateReadinessMatrix()
    }
}
