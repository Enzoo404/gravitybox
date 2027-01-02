import Cocoa

extension AccountsPage {
    @objc func toggleCollapseAllAccounts() {
        let validIds = Set(accounts.compactMap { $0["id"] as? String }.filter { !$0.isEmpty })
        guard !validIds.isEmpty else { return }
        let shouldCollapseAll = !validIds.isSubset(of: collapsedAccountIds)
        if shouldCollapseAll {
            collapsedAccountIds.formUnion(validIds)
        } else {
            collapsedAccountIds.removeAll()
        }
        isAllCollapsedMode = shouldCollapseAll
        if app.configuration != nil {
            app.configuration.value.accountsCollapsed = shouldCollapseAll
            try? app.configuration.save()
        }
        for item in accounts {
            let id = item["id"] as? String ?? ""
            if let card = cardViewsById[id] {
                updateAccountCardViews(card, item: item)
            }
        }
        syncCollapseHeaderButtonState()
        view.layoutSubtreeIfNeeded()
    }

    @objc func toggleSingleAccountCollapse(_ sender: NSButton) {
        let id = sender.identifier?.rawValue ?? ""
        guard !id.isEmpty else { return }
        if collapsedAccountIds.contains(id) {
            collapsedAccountIds.remove(id)
        } else {
            collapsedAccountIds.insert(id)
        }
        let validIds = Set(accounts.compactMap { $0["id"] as? String }.filter { !$0.isEmpty })
        let allCollapsed = !validIds.isEmpty && validIds.isSubset(of: collapsedAccountIds)
        isAllCollapsedMode = allCollapsed
        if app.configuration != nil {
            app.configuration.value.accountsCollapsed = allCollapsed
            try? app.configuration.save()
        }
        if let item = accounts.first(where: { ($0["id"] as? String) == id }),
           let card = cardViewsById[id] {
            updateAccountCardViews(card, item: item)
        }
        syncCollapseHeaderButtonState()
        view.layoutSubtreeIfNeeded()
    }

    func makeAccountCardViews(id: String, item: [String: Any]) -> AccountCardViews {
        let email = item["email"] as? String ?? L10n.t("accounts.unnamed")
        let name = item["name"] as? String ?? ""
        let tier = AccountIdentity.normalizeTier(item["subscription_tier"] as? String)

        let masked = app.privacyMaskAccounts
        let displayName = AccountIdentity.displayName(name: name, email: email, masked: masked)
        let titleLbl = text(displayName, size: 15, weight: .semibold, color: .labelColor)
        titleLbl.lineBreakMode = .byTruncatingTail
        titleLbl.setContentHuggingPriority(.defaultLow, for: .horizontal)
        titleLbl.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(240), for: .horizontal)

        let tierPill = tierBadge(tier, scale: .regular)
        tierPill.setContentHuggingPriority(.required, for: .horizontal)
        tierPill.setContentCompressionResistancePriority(.required, for: .horizontal)
        tierPill.isHidden = tier.isEmpty

        let localActiveBadge = LocalActiveMicroBadge()
        localActiveBadge.isHidden = true
        localActiveBadge.toolTip = nil

        let statusBadge = pillBadge("", color: Design.blue)
        statusBadge.setContentHuggingPriority(.required, for: .horizontal)
        statusBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        statusBadge.isHidden = true

        let hostTagBadge = SshHostTagBadge(scale: .regular, showStatusDot: true)
        hostTagBadge.isHidden = true
        hostTagBadge.toolTip = nil
        let localHostMaxWidth = hostTagBadge.widthAnchor.constraint(lessThanOrEqualToConstant: 220)
        localHostMaxWidth.priority = NSLayoutConstraint.Priority(750)
        localHostMaxWidth.isActive = true

        let titleSpacer = flexibleSpace()
        titleSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let statusBadges: [NSView] = [
            titleLbl,
            tierPill,
            localActiveBadge,
            statusBadge,
            hostTagBadge,
            titleSpacer
        ]
        let titleRow = horizontal(statusBadges, spacing: 6)
        titleRow.alignment = .centerY
        titleRow.detachesHiddenViews = true

        let shownEmail = AccountIdentity.displayEmail(email, masked: masked)
        let emailLbl = text(shownEmail.isEmpty ? L10n.t("accounts.unnamed") : shownEmail, size: 11, color: .secondaryLabelColor)
        enableTextCopy(emailLbl, value: email, title: L10n.t("common.copy_full_email"))
        emailLbl.font = .systemFont(ofSize: 11.5, weight: .regular)
        emailLbl.lineBreakMode = .byTruncatingMiddle
        emailLbl.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(242), for: .horizontal)
        emailLbl.setContentHuggingPriority(.defaultHigh, for: .horizontal)

        let collapsedSummaryLabel = text("", size: 11, weight: .medium, color: Design.inactivePill)
        collapsedSummaryLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        collapsedSummaryLabel.lineBreakMode = .byTruncatingTail
        collapsedSummaryLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(248), for: .horizontal)
        collapsedSummaryLabel.setContentHuggingPriority(.required, for: .horizontal)
        collapsedSummaryLabel.isHidden = true

        let subRowViews: [NSView] = [emailLbl, collapsedSummaryLabel, flexibleSpace()]
        let subRow = horizontal(subRowViews, spacing: 5)
        subRow.alignment = .centerY
        subRow.detachesHiddenViews = true

        let nameAndEmail = vertical([titleRow, subRow], spacing: 3)
        nameAndEmail.alignment = .leading
        nameAndEmail.setContentHuggingPriority(.defaultLow, for: .horizontal)
        fillWidth(titleRow, in: nameAndEmail); fillWidth(subRow, in: nameAndEmail)

        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let accountTitle: String
        if !trimmedName.isEmpty && trimmedName.caseInsensitiveCompare(email) != .orderedSame && !shownEmail.isEmpty {
            accountTitle = "\(displayName) · \(shownEmail)"
        } else {
            accountTitle = shownEmail.isEmpty ? displayName : shownEmail
        }

        let swBtn = button(L10n.t("accounts.switch_btn"), target: self, action: #selector(switchCardAccountById(_:)))
        swBtn.identifier = NSUserInterfaceItemIdentifier(id)
        swBtn.controlSize = .small
        swBtn.bezelColor = nil
        swBtn.toolTip = nil
        swBtn.setAccessibilityLabel(L10n.t("accounts.a11y.switch_to", ["account": accountTitle]))
        swBtn.setContentHuggingPriority(.required, for: .horizontal)
        swBtn.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        let singleRefreshBtn = QuotaRefreshButton(target: self, action: #selector(refreshSingleAccountById(_:)))
        singleRefreshBtn.identifier = NSUserInterfaceItemIdentifier(id)
        singleRefreshBtn.controlSize = .small
        singleRefreshBtn.toolTip = nil
        singleRefreshBtn.isHidden = true
        singleRefreshBtn.setAccessibilityLabel(L10n.t("accounts.a11y.refresh_quota", ["account": accountTitle]))
        singleRefreshBtn.setContentHuggingPriority(.required, for: .horizontal)
        singleRefreshBtn.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        let actionsButton = button("", target: self, action: #selector(showAccountActions(_:)))
        (actionsButton as? DesignButton)?.isQuietAccessory = true
        actionsButton.image = NSImage(systemSymbolName: "ellipsis", accessibilityDescription: nil)?.withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold))
        actionsButton.image?.isTemplate = true
        actionsButton.identifier = NSUserInterfaceItemIdentifier(id)
        actionsButton.setAccessibilityLabel(L10n.t("accounts.a11y.actions", ["account": accountTitle]))

        let collapseButton = button("", target: self, action: #selector(toggleSingleAccountCollapse(_:)))
        (collapseButton as? DesignButton)?.isQuietAccessory = true
        collapseButton.identifier = NSUserInterfaceItemIdentifier(id)
        collapseButton.image = NSImage(systemSymbolName: "chevron.up", accessibilityDescription: nil)?.withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
        collapseButton.image?.isTemplate = true
        collapseButton.toolTip = nil
        collapseButton.setAccessibilityLabel(L10n.t("accounts.a11y.collapse_details", ["account": accountTitle]))

        let actionViews: [NSView] = [swBtn, singleRefreshBtn, actionsButton, collapseButton]
        let actionStack = horizontal(actionViews, spacing: 4)
        actionStack.alignment = .centerY
        actionStack.detachesHiddenViews = true
        actionStack.setHuggingPriority(.required, for: .horizontal)
        actionStack.setContentCompressionResistancePriority(.required, for: .horizontal)

        let headerRow = identityHeader(identity: nameAndEmail, actions: actionStack)

        let coreQuotaStack = NSStackView()
        coreQuotaStack.orientation = .vertical
        coreQuotaStack.alignment = .leading
        coreQuotaStack.spacing = 12
        coreQuotaStack.detachesHiddenViews = true

        let standaloneQuotaStack = NSStackView()
        standaloneQuotaStack.orientation = .vertical
        standaloneQuotaStack.alignment = .leading
        standaloneQuotaStack.spacing = 12
        standaloneQuotaStack.isHidden = true
        standaloneQuotaStack.detachesHiddenViews = true

        let authWarningLabel = text(L10n.t("accounts.auth_warning"), size: 11, color: accessibleWarningColor())
        authWarningLabel.isHidden = true
        let quotaWarningLabel = text(L10n.t("accounts.quota_not_updated"), size: 11, color: accessibleWarningColor(), wrap: true)
        quotaWarningLabel.isHidden = true
        let refreshErrorLabel = text("", size: 11.5, color: accessibleWarningColor(), wrap: true)
        refreshErrorLabel.isHidden = true
        let staleLabel = text("", size: 11, color: accessibleWarningColor(), wrap: true)
        staleLabel.isHidden = true
        let updateLabel = text("", size: 11, color: .secondaryLabelColor)
        updateLabel.isHidden = true

        let cardDivider = divider()
        let cardRows: [NSView] = [
            headerRow, cardDivider, coreQuotaStack, standaloneQuotaStack,
            authWarningLabel, quotaWarningLabel, refreshErrorLabel, staleLabel, updateLabel
        ]
        let cardBox = group(cardRows, inset: 16, spacing: 12)
        (cardBox as? DesignCardBox)?.enablesHoverHighlight = true
        cardBox.setAccessibilityElement(true)
        cardBox.setAccessibilityRole(.group)
        let cardInnerStack = groupStack(cardBox)
        cardInnerStack?.spacing = 12
        cardInnerStack?.detachesHiddenViews = true
        cardBox.cornerRadius = Design.Radius.card

        return AccountCardViews(
            id: id,
            cardBox: cardBox,
            titleLbl: titleLbl,
            tierPill: tierPill,
            localActiveBadge: localActiveBadge,
            statusBadge: statusBadge,
            hostTagBadge: hostTagBadge,
            emailLbl: emailLbl,
            collapsedSummaryLabel: collapsedSummaryLabel,
            switchButton: swBtn,
            singleRefreshBtn: singleRefreshBtn,
            actionsButton: actionsButton,
            collapseButton: collapseButton,
            actionStack: actionStack,
            cardDivider: cardDivider,
            coreQuotaStack: coreQuotaStack,
            standaloneQuotaStack: standaloneQuotaStack,
            authWarningLabel: authWarningLabel,
            quotaWarningLabel: quotaWarningLabel,
            refreshErrorLabel: refreshErrorLabel,
            staleLabel: staleLabel,
            updateLabel: updateLabel
        )
    }

    static func hostSummaryLine(for host: CanonicalHostEnvironment) -> String {
        let resolvedHost = host.cleanHostLabel
        switch host.state {
        case .online:
            return L10n.t(
                "ssh.picker.tooltip_host_windows",
                ["host": resolvedHost, "count": max(1, host.windowCount)],
                fallback: "\(resolvedHost) · \(max(1, host.windowCount)) 个窗口"
            )
        case .authExpired:
            let base = L10n.t(
                "ssh.picker.tooltip_host_windows",
                ["host": resolvedHost, "count": max(1, host.windowCount)],
                fallback: "\(resolvedHost) · \(max(1, host.windowCount)) 个窗口"
            )
            let stateText = L10n.t("ssh.picker.state.auth_expired", fallback: "授权已过期")
            return "\(base) · \(stateText)"
        case .offlineRecent:
            let stateText = L10n.t("ssh.picker.state.offline_recent", fallback: "离线快照")
            return L10n.t(
                "ssh.picker.tooltip_host_offline",
                ["host": resolvedHost, "state": stateText],
                fallback: "\(resolvedHost) · \(stateText)"
            )
        case .historicalOnly:
            let stateText = L10n.t("ssh.picker.state.historical_only", fallback: "历史记录")
            return L10n.t(
                "ssh.picker.tooltip_host_offline",
                ["host": resolvedHost, "state": stateText],
                fallback: "\(resolvedHost) · \(stateText)"
            )
        }
    }

    static func hostPresenceTooltip(for hosts: [CanonicalHostEnvironment], isBackup: Bool) -> String? {
        guard let first = hosts.first else { return nil }
        let summaryHeader: String
        if hosts.count > 1 {
            let names = hosts.prefix(2).map(\.cleanHostLabel).joined(separator: ", ")
            summaryHeader = L10n.t("accounts.ssh.also_used_on_hosts", ["hosts": names], fallback: "亦在 \(names) 等运行")
        } else {
            summaryHeader = L10n.t("accounts.ssh.also_used_on_host", ["host": first.cleanHostLabel], fallback: "亦在 \(first.cleanHostLabel) 运行")
        }
        var lines = [summaryHeader] + hosts.map { hostSummaryLine(for: $0) }
        if isBackup {
            lines.append(L10n.t("accounts.ssh.shared_quota_hint", fallback: "与远端 SSH 主机共享此账号配额"))
        }
        return lines.joined(separator: "\n")
    }

    func updateAccountCardViews(
        _ card: AccountCardViews,
        item rawItem: [String: Any],
        remoteHosts: [CanonicalHostEnvironment]? = nil
    ) {
        let resolvedRemoteHosts = remoteHosts ?? app.canonicalRemoteHosts()
        let hasRemoteHosts = !resolvedRemoteHosts.isEmpty
        let item = hasRemoteHosts ? app.fusedAccount(rawItem) : rawItem
        let id = item["id"] as? String ?? card.id
        let email = item["email"] as? String ?? L10n.t("accounts.unnamed")
        let name = item["name"] as? String ?? ""
        let tier = AccountIdentity.normalizeTier(item["subscription_tier"] as? String)
        let isActive = id == activeId
        let isCollapsed = collapsedAccountIds.contains(id)

        let masked = app.privacyMaskAccounts
        let displayName = AccountIdentity.displayName(name: name, email: email, masked: masked)
        if card.titleLbl.stringValue != displayName { card.titleLbl.stringValue = displayName }
        let shownEmail = AccountIdentity.displayEmail(email, masked: masked)
        let resolvedEmailText = shownEmail.isEmpty ? L10n.t("accounts.unnamed") : shownEmail
        if card.emailLbl.stringValue != resolvedEmailText { card.emailLbl.stringValue = resolvedEmailText }
        enableTextCopy(card.emailLbl, value: email, title: L10n.t("common.copy_full_email"))

        card.tierPill.title = tier
        card.tierPill.isHidden = tier.isEmpty

        card.localActiveBadge.refreshTitleAndColors()
        card.localActiveBadge.isHidden = !(isActive && hasRemoteHosts)

        if isActive {
            card.statusBadge.title = ""
            card.statusBadge.isHidden = true
        } else if id == recommendedAccountId {
            card.statusBadge.title = L10n.t("accounts.badge.recommended")
            card.statusBadge.tint = .systemGreen
            card.statusBadge.isHidden = false
        } else {
            card.statusBadge.title = ""
            card.statusBadge.isHidden = true
        }

        let matchingHosts = resolvedRemoteHosts.isEmpty
            ? []
            : SshEnvironmentResolver.matchingHosts(forAccount: item, hosts: resolvedRemoteHosts)
        if let primaryHost = matchingHosts.first {
            card.hostTagBadge.update(
                hostLabel: primaryHost.cleanHostLabel(masked: masked),
                environmentId: primaryHost.environmentId,
                state: primaryHost.state,
                windowCount: primaryHost.windowCount,
                extraCount: max(0, matchingHosts.count - 1),
                showStatusDot: true,
                masked: masked
            )
            card.hostTagBadge.setAccessibilityHelp(Self.hostPresenceTooltip(for: matchingHosts, isBackup: !isActive))
            card.hostTagBadge.isHidden = false
        } else {
            card.hostTagBadge.toolTip = nil
            card.hostTagBadge.setAccessibilityHelp(nil)
            card.hostTagBadge.isHidden = true
        }

        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let accountTitle: String
        if !trimmedName.isEmpty && trimmedName.caseInsensitiveCompare(email) != .orderedSame && !shownEmail.isEmpty {
            accountTitle = "\(displayName) · \(shownEmail)"
        } else {
            accountTitle = shownEmail.isEmpty ? displayName : shownEmail
        }
        let canSwitch = !isActive && item["disabled"] as? Bool != true && item["validation_blocked"] as? Bool != true
        card.switchButton.identifier = NSUserInterfaceItemIdentifier(id)
        card.switchButton.toolTip = nil
        card.switchButton.setAccessibilityLabel(L10n.t("accounts.a11y.switch_to", ["account": accountTitle]))
        card.collapseButton.identifier = NSUserInterfaceItemIdentifier(id)
        let chevronSymbol = isCollapsed ? "chevron.down" : "chevron.up"
        card.collapseButton.image = NSImage(systemSymbolName: chevronSymbol, accessibilityDescription: nil)?.withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
        card.collapseButton.image?.isTemplate = true
        card.collapseButton.toolTip = nil
        card.collapseButton.setAccessibilityLabel(isCollapsed ? L10n.t("accounts.a11y.expand_details", ["account": accountTitle]) : L10n.t("accounts.a11y.collapse_details", ["account": accountTitle]))
        if card.switchButton.isHidden != !canSwitch {
            card.switchButton.isHidden = !canSwitch
        }
        card.switchButton.isEnabled = app.reachable && !app.accountSwitchInFlight
        let isSingleRefreshing = app.refreshingAccountIds.contains(id)
        if card.singleRefreshBtn.isHidden != !isSingleRefreshing {
            card.singleRefreshBtn.isHidden = !isSingleRefreshing
        }

        card.singleRefreshBtn.identifier = NSUserInterfaceItemIdentifier(id)
        card.singleRefreshBtn.setAccessibilityLabel(L10n.t("accounts.a11y.refresh_quota", ["account": accountTitle]))
        card.actionsButton.identifier = NSUserInterfaceItemIdentifier(id)
        card.actionsButton.isEnabled = app.reachable
        card.actionsButton.setAccessibilityLabel(L10n.t("accounts.a11y.actions", ["account": accountTitle]))

        let now = Date()
        let displayState = app.accountQuotaDisplayState(
            forAccount: item,
            remoteHosts: resolvedRemoteHosts,
            isCurrentLocalAccount: isActive,
            now: now
        )
        let quotaContract = displayState.contract
        let summaryText = Self.formatCollapsedQuotaSummary(quotaContract)
        if card.collapsedSummaryLabel.stringValue != summaryText {
            card.collapsedSummaryLabel.stringValue = summaryText
            card.collapsedSummaryLabel.toolTip = nil
        }
        card.collapsedSummaryLabel.isHidden = !isCollapsed

        card.cardDivider.isHidden = isCollapsed
        if isCollapsed {
            card.coreQuotaStack.isHidden = true
            card.standaloneQuotaStack.isHidden = true
        } else {
            DashboardPage.syncCoreGroupBars(quotaContract.coreGroups, into: card.coreQuotaStack, compact: false, forceStale: displayState.forceAllStale)
            DashboardPage.syncStandaloneGroupBars(quotaContract.standaloneGroups, into: card.standaloneQuotaStack, compact: false, forceStale: displayState.forceAllStale)
        }

        if let readiness = item["credentialReadiness"] as? [String: Any], readiness["state"] as? String == "needs_authorization" {
            card.authWarningLabel.toolTip = nil
            card.authWarningLabel.isHidden = false
        } else {
            card.authWarningLabel.toolTip = nil
            card.authWarningLabel.isHidden = true
        }

        let refreshError = (item["quota_refresh_error"] as? String).flatMap { value -> String? in
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty || InterfaceText.isInternalDualWindowError(trimmed) ? nil : trimmed
        }
        let singleErrRaw = app.singleAccountRefreshErrors[id]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let staleGroupsList = (item["quota"] as? [String: Any])?["stale_groups"] as? [[String: Any]] ?? []
        let hasStaleGroups = !isCollapsed && !staleGroupsList.isEmpty
        var excludedWarnings: [String] = []
        if let refreshError {
            excludedWarnings.append(refreshError)
            excludedWarnings.append(InterfaceText.quotaMessage(refreshError))
        }
        if let singleErrRaw, !singleErrRaw.isEmpty {
            excludedWarnings.append(singleErrRaw)
            excludedWarnings.append(InterfaceText.quotaMessage(singleErrRaw))
        }
        let quotaWarning = QuotaPresentation.warningSummary(
            quotaContract,
            excluding: excludedWarnings,
            suppressCarriedGroups: hasStaleGroups
        )
        if !quotaWarning.isEmpty && !isCollapsed {
            card.quotaWarningLabel.stringValue = quotaWarning
            card.quotaWarningLabel.toolTip = nil
            card.quotaWarningLabel.isHidden = false
        } else {
            card.quotaWarningLabel.toolTip = nil
            card.quotaWarningLabel.isHidden = true
        }

        let singleNotice = (app.singleAccountRefreshNotices[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if let error = refreshError {
            card.refreshErrorLabel.stringValue = InterfaceText.quotaMessage(error)
            card.refreshErrorLabel.textColor = accessibleWarningColor()
            card.refreshErrorLabel.toolTip = nil
            card.refreshErrorLabel.isHidden = false
        } else if let singleErr = app.singleAccountRefreshErrors[id]?.trimmingCharacters(in: .whitespacesAndNewlines), !singleErr.isEmpty {
            card.refreshErrorLabel.stringValue = InterfaceText.quotaMessage(singleErr)
            card.refreshErrorLabel.textColor = accessibleWarningColor()
            card.refreshErrorLabel.toolTip = nil
            card.refreshErrorLabel.isHidden = false
        } else if !singleNotice.isEmpty {
            card.refreshErrorLabel.stringValue = app.maskSensitiveText(singleNotice)
            card.refreshErrorLabel.textColor = .secondaryLabelColor
            card.refreshErrorLabel.toolTip = nil
            card.refreshErrorLabel.isHidden = false
        } else {
            card.refreshErrorLabel.stringValue = ""
            card.refreshErrorLabel.toolTip = nil
            card.refreshErrorLabel.isHidden = true
        }

        if !isCollapsed,
           let quota = item["quota"] as? [String: Any],
           let staleGroups = quota["stale_groups"] as? [[String: Any]], !staleGroups.isEmpty {
            let names = staleGroups.compactMap { $0["name"] as? String }.filter { !$0.isEmpty }
            let stamps = staleGroups.compactMap { group -> Double? in
                if let value = group["observed_at"] as? Double { return value }
                if let value = group["observed_at"] as? Int { return Double(value) }
                if let value = group["observed_at"] as? NSNumber { return value.doubleValue }
                return nil
            }
            let latest = stamps.max().map { Self.dateFormatter.string(from: Date(timeIntervalSince1970: $0)) }
            let listSep = L10n.shared.isEnglish ? ", " : "、"
            let groupText = names.isEmpty ? L10n.t("menu_panel.quota.partial_groups") : names.joined(separator: listSep)
            let staleText = L10n.t("accounts.stale.group", ["groups": groupText]) + (latest.map { L10n.t("accounts.stale.last_sampled", ["time": $0]) } ?? "")
            card.staleLabel.stringValue = staleText
            card.staleLabel.toolTip = nil
            card.staleLabel.isHidden = false
        } else {
            card.staleLabel.stringValue = ""
            card.staleLabel.toolTip = nil
            card.staleLabel.isHidden = true
        }

        let standbyMode = displayState.standbyMode
        let stamp = displayState.timestamp
        if !isCollapsed, standbyMode == "snapshot_cooldown_elapsed" {
            card.updateLabel.stringValue = L10n.t("accounts.standby.reset_passed", fallback: "已到重置时间 · 切换后更新")
            card.updateLabel.textColor = Design.blue
            card.updateLabel.toolTip = nil
            card.updateLabel.setAccessibilityHelp(L10n.t("accounts.standby.multi_device_hint"))
            card.updateLabel.isHidden = false
        } else if !isCollapsed, stamp > 0 {
            let dateStr = Self.dateFormatter.string(from: Date(timeIntervalSince1970: stamp))
            if standbyMode == "snapshot_cooling" {
                card.updateLabel.stringValue = L10n.t("accounts.standby.recorded_at", ["time": dateStr], fallback: "记录于 \(dateStr) · 切换后更新")
                card.updateLabel.textColor = .secondaryLabelColor
                card.updateLabel.toolTip = nil
                card.updateLabel.setAccessibilityHelp(L10n.t("accounts.standby.multi_device_hint"))
            } else {
                let isStale = displayState.freshness.isStaleOrDegraded
                var updateText = isStale ? L10n.t("accounts.updated_at_stale", ["time": dateStr]) : L10n.t("accounts.updated_at", ["time": dateStr])
                if let displayRemoteHost = displayState.displayRemoteHost {
                    let remoteHostLabel = displayRemoteHost.cleanHostLabel(masked: masked)
                    let sourceNote = L10n.t("accounts.ssh.quota_from_remote", ["host": remoteHostLabel], fallback: "同步自 \(remoteHostLabel)")
                    updateText += " · \(sourceNote)"
                }
                card.updateLabel.stringValue = updateText
                card.updateLabel.textColor = isStale ? accessibleWarningColor() : .secondaryLabelColor
                card.updateLabel.toolTip = nil
                card.updateLabel.setAccessibilityHelp(nil)
            }
            card.updateLabel.isHidden = false
        } else if !isCollapsed, let displayRemoteHost = displayState.displayRemoteHost {
            let remoteHostLabel = displayRemoteHost.cleanHostLabel(masked: masked)
            card.updateLabel.stringValue = L10n.t("accounts.ssh.quota_from_remote", ["host": remoteHostLabel], fallback: "同步自 \(remoteHostLabel)")
            card.updateLabel.textColor = .secondaryLabelColor
            card.updateLabel.toolTip = nil
            card.updateLabel.setAccessibilityHelp(nil)
            card.updateLabel.isHidden = false
        } else {
            card.updateLabel.stringValue = ""
            card.updateLabel.toolTip = nil
            card.updateLabel.setAccessibilityHelp(nil)
            card.updateLabel.isHidden = true
        }

        let tierSegment = tier.isEmpty ? "" : (L10n.shared.isEnglish ? ", \(tier)" : "，\(tier)")
        let role = isActive ? L10n.t("accounts.role.current") : L10n.t("accounts.role.backup")
        card.cardBox.setAccessibilityLabel(L10n.t("accounts.a11y.card", ["account": accountTitle, "tier": tierSegment, "role": role]))
        if isActive {
            card.cardBox.borderWidth = 1.0
            card.cardBox.borderColor = Design.dynamicAlpha(Design.blue, 0.34, 0.42)
        } else {
            card.cardBox.borderWidth = 0.5
            card.cardBox.borderColor = Design.border
        }
    }
}
