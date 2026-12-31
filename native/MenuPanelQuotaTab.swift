import Cocoa

extension MenuPanelController {
    // MARK: - Tab 1 Rendering (Quota)

    func renderUnifiedQuotaRows(contract: QuotaPresentation.Contract, keyPrefix: String, standbyMode: String? = nil, forceStale: Bool = false) {
        let now = Date()
        let unknownText = L10n.t("common.unknown", fallback: "未知")
        let unavailableText = L10n.t("common.unavailable", fallback: "不可用")
        let modelQuotaText = L10n.t("quota.model_quota", fallback: "模型配额")
        let quotaRowsFingerprint = [
            L10n.shared.currentLocale,
            keyPrefix,
            standbyMode ?? "",
            forceStale ? "1" : "0",
            contract.displayGroups.map { g in
                let ws = g.windows.map { "\($0.localizedLabel):\($0.percentage.map(String.init) ?? "-"):\($0.placeholder(availability: g.availability)):\($0.effectiveResetText(at: now, standbyMode: standbyMode, compact: true)):\($0.effectiveStale(at: now) || forceStale)" }.joined(separator: ",")
                return "\(g.key)|\(g.displayName)|\(g.availability)|\(ws)"
            }.joined(separator: ";")
        ].joined(separator: "#")

        guard quotaRowsFingerprint != renderedQuotaTabKey else { return }
        renderedQuotaTabKey = quotaRowsFingerprint
        quotaUnifiedContentStack.arrangedSubviews.forEach {
            quotaUnifiedContentStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        var assignedG5 = false
        var assignedGW = false
        var assignedC5 = false
        var assignedCW = false

        for (groupIdx, quotaGroup) in contract.displayGroups.enumerated() {
            if groupIdx > 0 {
                let div = divider()
                quotaUnifiedContentStack.addArrangedSubview(div)
                fillWidth(div, in: quotaUnifiedContentStack)
            }
            let brands = quotaGroup.brands.isEmpty ? ModelIcons.brands(for: quotaGroup.displayName) : quotaGroup.brands
            let header = MenuQuotaHelpers.groupHeader(quotaGroup.displayName, brands: brands, fontSize: 11.5, iconSize: 13)
            var groupViews: [NSView] = [header]
            var rowsForGroup: [MenuMeterRow] = []

            if quotaGroup.windows.isEmpty {
                let row = MenuMeterRow(title: modelQuotaText)
                row.accessibilityGroupName = quotaGroup.displayName
                let ph = quotaGroup.availability == "disabled" ? unavailableText : unknownText
                row.apply(percentage: nil, placeholder: ph, reset: "", stale: false)
                groupViews.append(row)
                rowsForGroup.append(row)
            } else {
                for win in quotaGroup.windows {
                    let row = MenuMeterRow(title: win.localizedLabel)
                    row.accessibilityGroupName = quotaGroup.displayName
                    let effStale = win.effectiveStale(at: now) || forceStale
                    row.apply(
                        percentage: win.percentage,
                        placeholder: win.placeholder(availability: quotaGroup.availability),
                        reset: win.percentage == nil ? "" : win.effectiveResetText(at: now, standbyMode: standbyMode, compact: true),
                        stale: effStale
                    )
                    groupViews.append(row)
                    rowsForGroup.append(row)
                }
            }

            let groupStack = vertical(groupViews, spacing: 6)
            groupStack.alignment = .leading
            for v in groupViews { fillWidth(v, in: groupStack) }
            quotaUnifiedContentStack.addArrangedSubview(groupStack)
            fillWidth(groupStack, in: quotaUnifiedContentStack)

            let normalizedKey = quotaGroup.key.lowercased()
            if normalizedKey == "gemini" {
                if let first = rowsForGroup.first { quotaGemini5h = first; assignedG5 = true }
                if rowsForGroup.count > 1 { quotaGeminiWeekly = rowsForGroup[1]; assignedGW = true }
            } else if normalizedKey == "claude" || normalizedKey == "claude_gpt" {
                if let first = rowsForGroup.first { quotaClaude5h = first; assignedC5 = true }
                if rowsForGroup.count > 1 { quotaClaudeWeekly = rowsForGroup[1]; assignedCW = true }
            }
        }
        if !assignedG5 { quotaGemini5h = MenuMeterRow(title: L10n.t("common.period.5h", fallback: "5 小时")) }
        if !assignedGW { quotaGeminiWeekly = MenuMeterRow(title: L10n.t("common.period.weekly", fallback: "每周")) }
        if !assignedC5 { quotaClaude5h = MenuMeterRow(title: L10n.t("common.period.5h", fallback: "5 小时")) }
        if !assignedCW { quotaClaudeWeekly = MenuMeterRow(title: L10n.t("common.period.weekly", fallback: "每周")) }
    }

    func syncQuotaTab() {
        let now = Date()
        if let host = app.selectedMenuQuotaHost() {
            let remote = host.rawSession
            let remoteKey = host.primaryRemoteKey
            let email = host.email
            let tier = host.tier
            let lastErr = host.lastError
            let freshness = app.quotaFreshness(forHost: host, now: now)

            let masked = app.privacyMaskAccounts
            let hostDisplay = host.cleanHostLabel(masked: masked)
            quotaPrivacyEyeButton.isHidden = email.isEmpty && hostDisplay.isEmpty
            applyPrivacyEyeButtonState(quotaPrivacyEyeButton, masked: masked, symbolSize: 12.5)
            quotaAccountNameLabel.stringValue = email.isEmpty
                ? hostDisplay
                : AccountIdentity.displayName(name: host.name, email: email, masked: masked)
            quotaEmailLabel.stringValue = email.isEmpty
                ? L10n.t("ssh.context.remote_switch_hint", fallback: "远程主机账号由远端独立管理，此处仅供只读查看与刷新。")
                : AccountIdentity.displayEmail(email, masked: masked)
            quotaEmailLabel.toolTip = nil
            quotaHeaderEmail = email
            quotaTierBadge.title = tier
            quotaTierBadge.isHidden = email.isEmpty || tier.isEmpty
            // 顶栏 EnvironmentContextPill 已明确指出当前主机时，移除卡内冗余「远程只读」胶囊
            quotaStatusBadge.title = ""
            quotaStatusBadge.isHidden = true
            quotaEmptyButton.isHidden = true

            let contract = QuotaPresentation.contract(remote)
            let hasReportedQuota = contract.hasReportedQuota
            if !hasReportedQuota {
                quotaGroupsContainer.isHidden = true
                renderedQuotaTabKey = "remote_empty:\(host.environmentId):\(remoteKey):\(app.statusValue.remoteObservedVersion):\(freshness.rawValue):\(L10n.shared.currentLocale)"
            } else {
                quotaGroupsContainer.isHidden = false
                renderUnifiedQuotaRows(
                    contract: contract,
                    keyPrefix: "remote:\(host.environmentId):\(remoteKey):\(app.statusValue.remoteObservedVersion):\(freshness.rawValue)",
                    forceStale: freshness.isStaleOrDegraded
                )
            }

            var warnings: [String] = []
            switch host.state {
            case .offlineRecent, .historicalOnly:
                warnings.append(L10n.t("ssh.context.remote_disconnected", fallback: "SSH 连接已断开（暂示上次快照）"))
            case .authExpired:
                warnings.append(L10n.t("ssh.context.remote_auth_expired", fallback: "远端登录态已过期，请在 SSH 窗口重新登录"))
            case .online:
                if !lastErr.isEmpty {
                    warnings.append(L10n.t("ssh.context.remote_probe_error", fallback: "远端配额刷新失败，暂示上次快照"))
                }
            }
            if !hasReportedQuota {
                warnings.append(L10n.t("ssh.context.remote_no_quota", fallback: "暂未获取到远端配额"))
            }
            let contractWarn = QuotaPresentation.warningSummary(contract, excluding: warnings)
            if !contractWarn.isEmpty {
                warnings.append(contractWarn)
            }
            quotaWarningLabel.stringValue = warnings.joined(separator: L10n.shared.isEnglish ? "; " : "；")
            quotaWarningLabel.textColor = accessibleWarningColor()
            quotaWarningLabel.isHidden = warnings.isEmpty

            var footerParts: [String] = []
            let remoteOffline = !app.reachable
            let remoteConnecting = remoteOffline && app.bridge.isOwnedProcessRunning
            if remoteOffline {
                footerParts.append(remoteConnecting
                    ? L10n.t("menu_panel.usage.waiting_service", fallback: "正在等待本机服务…")
                    : L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线"))
            }
            let localEmail = (app.resolvedMenuAccount()?["email"] as? String ?? app.statusValue.liveAccountEmail).trimmingCharacters(in: .whitespacesAndNewlines)
            if let sameAsLocal = SshEnvironmentResolver.isSameAccountAsLocal(host: host, localEmail: localEmail) {
                footerParts.append(sameAsLocal
                    ? L10n.t("ssh.context.same_as_local", fallback: "与本机同一账号")
                    : L10n.t("ssh.context.diff_from_local", fallback: "与本机不同账号"))
            } else if !email.isEmpty, host.matchedLocalAccountId == nil {
                footerParts.append(L10n.t("ssh.context.diff_from_local", fallback: "与本机不同账号"))
            }
            if host.windowCount > 1 {
                footerParts.append(L10n.t("accounts.ssh.remote_window_count", ["count": host.windowCount], fallback: "\(host.windowCount) 个窗口"))
            }
            let stamp = host.effectiveQuotaTimestamp
            let isStale = freshness.isStaleOrDegraded
            if app.remoteQuotaRefreshing {
                footerParts.append(L10n.t("menu_panel.quota.refreshing", fallback: "正在刷新配额…"))
            } else if stamp > 0 {
                let date = Date(timeIntervalSince1970: stamp)
                let fmt = Calendar.current.isDateInToday(date) ? Self.timeFormatter : Self.dateTimeFormatter
                let updatedStr = L10n.t("common.updated_at", ["time": fmt.string(from: date)], fallback: "更新于 \(fmt.string(from: date))")
                footerParts.append(updatedStr + (isStale ? L10n.t("menu_panel.quota.stale_suffix", fallback: " · 待刷新") : ""))
            } else {
                footerParts.append(L10n.t("ssh.presence.remote_read_only", fallback: "远程只读"))
            }
            if app.isMenuQuotaFollowingFocus {
                footerParts.append(L10n.t("menu_panel.ssh.following_focus_footer", fallback: "跟随当前窗口"))
            }
            quotaFooterLabel.stringValue = footerParts.joined(separator: " · ")
            quotaFooterLabel.textColor = ((remoteOffline && !remoteConnecting) || (!app.remoteQuotaRefreshing && isStale))
                ? accessibleWarningColor()
                : .secondaryLabelColor
            quotaFooterLabel.toolTip = nil
            quotaFooterLabel.setAccessibilityHelp(nil)
            return
        }

        let active = app.resolvedMenuAccount()
        guard let account = active else {
            let masked = app.privacyMaskAccounts
            let isOffline = !app.reachable
            let isConnecting = isOffline && app.bridge.isOwnedProcessRunning
            let liveUnsaved = !isOffline && !app.statusValue.liveAccountEmail.isEmpty
            quotaPrivacyEyeButton.isHidden = !liveUnsaved
            applyPrivacyEyeButtonState(quotaPrivacyEyeButton, masked: masked, symbolSize: 12.5)
            let shownLiveEmail = AccountIdentity.displayEmail(app.statusValue.liveAccountEmail, masked: masked)
            if isOffline {
                quotaAccountNameLabel.stringValue = isConnecting
                    ? L10n.t("menu_panel.usage.waiting_service", fallback: "正在等待本机服务…")
                    : L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线")
                quotaEmailLabel.stringValue = isConnecting
                    ? L10n.t("menu_panel.accounts.waiting_list", fallback: "正在等待本机服务读取账号列表…")
                    : L10n.t("menu_panel.usage.retry_footer", fallback: "无法读取统计 · 点击右上角「刷新」重试")
            } else {
                quotaAccountNameLabel.stringValue = liveUnsaved
                    ? L10n.t("menu_panel.quota.unsaved_live", fallback: "运行中账号尚未保存")
                    : L10n.t("menu_panel.quota.no_saved", fallback: "尚未保存账号")
                quotaEmailLabel.stringValue = liveUnsaved
                    ? L10n.t("menu_panel.quota.detected_unsaved", ["email": shownLiveEmail], fallback: "检测到 \(shownLiveEmail)，请前往账号页保存")
                    : L10n.t("menu_panel.quota.empty_hint", fallback: "点击下方按钮前往账号页，保存当前账号或从 JSON 导入")
            }
            quotaHeaderEmail = isOffline ? "" : app.statusValue.liveAccountEmail
            quotaTierBadge.isHidden = true
            quotaStatusBadge.isHidden = true
            quotaGroupsContainer.isHidden = true
            quotaEmptyButton.isHidden = isOffline
            if showHistoricalQuotaFallbackNotice {
                quotaWarningLabel.stringValue = L10n.t("usage.env.historical_fallback_notice", fallback: "历史主机暂无实时配额，已切回本机配额。")
                quotaWarningLabel.textColor = .secondaryLabelColor
                quotaWarningLabel.isHidden = false
            } else {
                quotaWarningLabel.isHidden = true
            }
            quotaFooterLabel.stringValue = !isOffline
                ? L10n.t("menu_panel.quota.empty_footer", fallback: "保存账号后即可在菜单栏实时查看各模型周期配额")
                : (isConnecting
                    ? L10n.t("menu_panel.usage.waiting_service", fallback: "正在等待本机服务…")
                    : L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线"))
            quotaFooterLabel.textColor = (isOffline && !isConnecting) ? accessibleWarningColor() : .secondaryLabelColor
            quotaFooterLabel.toolTip = nil
            quotaFooterLabel.setAccessibilityHelp(nil)
            return
        }

        quotaGroupsContainer.isHidden = false
        quotaEmptyButton.isHidden = true

        let id = account["id"] as? String ?? ""
        let email = account["email"] as? String ?? ""
        let masked = app.privacyMaskAccounts
        quotaPrivacyEyeButton.isHidden = email.isEmpty
        applyPrivacyEyeButtonState(quotaPrivacyEyeButton, masked: masked, symbolSize: 12.5)
        quotaHeaderEmail = email
        let display = AccountIdentity.displayName(name: account["name"] as? String, email: email, masked: masked)
        let tier = AccountIdentity.normalizeTier(account["subscription_tier"] as? String)
        quotaAccountNameLabel.stringValue = display
        quotaEmailLabel.stringValue = AccountIdentity.displayEmail(email, masked: masked)
        quotaEmailLabel.toolTip = nil
        quotaTierBadge.title = tier
        quotaTierBadge.isHidden = tier.isEmpty

        let liveEmail = app.statusValue.liveAccountEmail.trimmingCharacters(in: .whitespacesAndNewlines)
        let isLiveMatch = !liveEmail.isEmpty && liveEmail.caseInsensitiveCompare(email) == .orderedSame
        if !liveEmail.isEmpty && !isLiveMatch {
            quotaStatusBadge.title = L10n.t("menu_panel.quota.not_live", fallback: "非运行账号")
            quotaStatusBadge.tint = accessibleWarningColor()
            quotaStatusBadge.isHidden = false
        } else {
            quotaStatusBadge.title = ""
            quotaStatusBadge.isHidden = true
        }

        let quota = account["quota"] as? [String: Any]
        let displayState = app.accountQuotaDisplayState(
            forAccount: account,
            isCurrentLocalAccount: true,
            now: now
        )
        let stamp = displayState.timestamp
        let freshness = displayState.freshness
        let sourceHost = displayState.sourceHost
        let standbyMode = displayState.standbyMode
        let contract = displayState.contract
        renderUnifiedQuotaRows(
            contract: contract,
            keyPrefix: "\(id)|\(email)|\(freshness.rawValue)",
            standbyMode: standbyMode,
            forceStale: displayState.forceAllStale
        )

        var warnings: [String] = []
        if let readiness = account["credentialReadiness"] as? [String: Any], readiness["state"] as? String == "needs_authorization" {
            warnings.append(L10n.t("menu_panel.quota.reauth_needed", fallback: "登录授权已失效，请前往主界面重新授权"))
        }
        if let singleErr = app.singleAccountRefreshErrors[id], !singleErr.isEmpty {
            warnings.append(InterfaceText.quotaMessage(singleErr))
        } else if let refreshErr = account["quota_refresh_error"] as? String, !refreshErr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !InterfaceText.isInternalDualWindowError(refreshErr) {
            warnings.append(InterfaceText.quotaMessage(refreshErr))
        } else if let globalErr = app.quotaRefreshError, !globalErr.isEmpty, !InterfaceText.isMultiAccountSummary(globalErr) {
            warnings.append(InterfaceText.quotaMessage(globalErr))
        }
        var hasStaleGroups = false
        if let staleGroups = quota?["stale_groups"] as? [[String: Any]], !staleGroups.isEmpty {
            hasStaleGroups = true
            let names = staleGroups.compactMap { $0["name"] as? String }.filter { !$0.isEmpty }
            let sep = L10n.shared.isEnglish ? ", " : "、"
            let namesStr = names.isEmpty ? L10n.t("menu_panel.quota.partial_groups", fallback: "部分分组") : names.joined(separator: sep)
            warnings.append(L10n.t("menu_panel.quota.stale_groups", ["names": namesStr], fallback: "部分分组沿用上次记录：\(namesStr)"))
        }
        let contractWarn = QuotaPresentation.warningSummary(contract, excluding: warnings, suppressCarriedGroups: hasStaleGroups)
        if !contractWarn.isEmpty {
            warnings.append(contractWarn)
        }
        if !warnings.isEmpty {
            quotaWarningLabel.stringValue = warnings.joined(separator: L10n.shared.isEnglish ? "; " : "；")
            quotaWarningLabel.textColor = accessibleWarningColor()
            quotaWarningLabel.isHidden = false
        } else if let singleNotice = app.singleAccountRefreshNotices[id]?.trimmingCharacters(in: .whitespacesAndNewlines), !singleNotice.isEmpty {
            quotaWarningLabel.stringValue = app.maskSensitiveText(singleNotice)
            quotaWarningLabel.textColor = .secondaryLabelColor
            quotaWarningLabel.isHidden = false
        } else if showHistoricalQuotaFallbackNotice {
            quotaWarningLabel.stringValue = L10n.t("usage.env.historical_fallback_notice", fallback: "历史主机暂无实时配额，已切回本机配额。")
            quotaWarningLabel.textColor = .secondaryLabelColor
            quotaWarningLabel.isHidden = false
        } else {
            quotaWarningLabel.stringValue = ""
            quotaWarningLabel.isHidden = true
        }

        let isOffline = !app.reachable
        let isConnecting = isOffline && app.bridge.isOwnedProcessRunning
        let offlinePrefix = isOffline
            ? (isConnecting
                ? L10n.t("menu_panel.usage.waiting_service", fallback: "正在等待本机服务…") + " · "
                : L10n.t("menu_panel.quota.offline_prefix", fallback: "本机服务离线 · "))
            : ""
        let offlineStopped = isOffline && !isConnecting
        if app.quotaRefreshing || (!id.isEmpty && app.refreshingAccountIds.contains(id)) {
            quotaFooterLabel.stringValue = L10n.t("menu_panel.quota.refreshing", fallback: "正在刷新配额…")
            quotaFooterLabel.textColor = .secondaryLabelColor
            quotaFooterLabel.toolTip = nil
            quotaFooterLabel.setAccessibilityHelp(nil)
        } else if standbyMode == "snapshot_cooldown_elapsed" {
            quotaFooterLabel.stringValue = offlinePrefix + L10n.t("accounts.standby.reset_passed", fallback: "已到重置时间 · 切换后更新")
            quotaFooterLabel.textColor = offlineStopped ? accessibleWarningColor() : Design.blue
            quotaFooterLabel.toolTip = nil
            quotaFooterLabel.setAccessibilityHelp(L10n.t("accounts.standby.multi_device_hint"))
        } else if standbyMode == "snapshot_cooling", stamp > 0 {
            let date = Date(timeIntervalSince1970: stamp)
            let fmt = Calendar.current.isDateInToday(date) ? Self.timeFormatter : Self.dateTimeFormatter
            quotaFooterLabel.stringValue = offlinePrefix + L10n.t("accounts.standby.recorded_at", ["time": fmt.string(from: date)], fallback: "记录于 \(fmt.string(from: date)) · 切换后更新")
            quotaFooterLabel.textColor = offlineStopped ? accessibleWarningColor() : .secondaryLabelColor
            quotaFooterLabel.toolTip = nil
            quotaFooterLabel.setAccessibilityHelp(L10n.t("accounts.standby.multi_device_hint"))
        } else if stamp > 0 {
            let date = Date(timeIntervalSince1970: stamp)
            let fmt = Calendar.current.isDateInToday(date) ? Self.timeFormatter : Self.dateTimeFormatter
            let isStale = freshness.isStaleOrDegraded
            let timeStr = fmt.string(from: date)
            let baseText: String
            if let sourceHost {
                let sourceHostLabel = sourceHost.cleanHostLabel(masked: masked)
                let syncNote = L10n.t("accounts.ssh.quota_from_remote", ["host": sourceHostLabel], fallback: "同步自 \(sourceHostLabel)")
                baseText = "\(syncNote) · \(timeStr)"
            } else {
                baseText = L10n.t("common.updated_at", ["time": timeStr], fallback: "更新于 \(timeStr)")
            }
            quotaFooterLabel.stringValue = offlinePrefix + baseText + (isStale ? L10n.t("menu_panel.quota.stale_suffix", fallback: " · 待刷新") : "")
            quotaFooterLabel.textColor = (offlineStopped || isStale) ? accessibleWarningColor() : .secondaryLabelColor
            quotaFooterLabel.toolTip = nil
            quotaFooterLabel.setAccessibilityHelp(nil)
        } else {
            let hasKnownQuota = contract.displayGroups.contains { $0.windows.contains { $0.percentage != nil } }
            quotaFooterLabel.stringValue = offlinePrefix + (hasKnownQuota
                ? L10n.t("menu_panel.quota.unknown_time", fallback: "采样时间未知")
                : L10n.t("menu_panel.quota.no_record", fallback: "尚未取得配额记录"))
            quotaFooterLabel.textColor = offlineStopped ? accessibleWarningColor() : .secondaryLabelColor
            quotaFooterLabel.toolTip = nil
            quotaFooterLabel.setAccessibilityHelp(standbyMode == "snapshot_cooling" ? L10n.t("accounts.standby.multi_device_hint") : nil)
        }
    }
}
