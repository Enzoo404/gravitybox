import Cocoa

extension AccountsPage {
    func makeRemoteAccountCardViews(host: CanonicalHostEnvironment) -> RemoteAccountCardViews {
        let masked = app.privacyMaskAccounts
        let hostDisplay = host.cleanHostLabel(masked: masked)
        let remoteTitle = host.email.isEmpty
            ? host.displayName(masked: masked)
            : AccountIdentity.displayName(name: host.name, email: host.email, masked: masked)
        let titleLbl = text(remoteTitle, size: 15, weight: .semibold, color: .labelColor)
        titleLbl.lineBreakMode = .byTruncatingTail
        titleLbl.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        titleLbl.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(240), for: .horizontal)

        let tierPill = tierBadge(host.tier, scale: .regular)
        tierPill.setContentHuggingPriority(.required, for: .horizontal)
        tierPill.setContentCompressionResistancePriority(.required, for: .horizontal)
        tierPill.isHidden = host.tier.isEmpty

        let hostTagBadge = SshHostTagBadge(
            hostLabel: hostDisplay,
            environmentId: host.environmentId,
            state: host.state,
            windowCount: host.windowCount,
            scale: .regular,
            showStatusDot: true,
            masked: masked
        )
        let remoteHostMaxWidth = hostTagBadge.widthAnchor.constraint(lessThanOrEqualToConstant: 220)
        remoteHostMaxWidth.priority = NSLayoutConstraint.Priority(750)
        remoteHostMaxWidth.isActive = true

        let collapsedSummaryLabel = text("", size: 11, weight: .medium, color: Design.inactivePill)
        collapsedSummaryLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        collapsedSummaryLabel.lineBreakMode = .byTruncatingTail
        collapsedSummaryLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(210), for: .horizontal)
        collapsedSummaryLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        collapsedSummaryLabel.isHidden = true

        let titleSpacer = flexibleSpace()
        titleSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let titleRow = horizontal([titleLbl, tierPill, hostTagBadge, collapsedSummaryLabel, titleSpacer], spacing: 6)
        titleRow.alignment = .centerY
        titleRow.detachesHiddenViews = true

        let statusDotView = RemoteStatusDotView(frame: .zero)
        statusDotView.state = host.state
        statusDotView.isHidden = true

        let emailLbl = text(AccountIdentity.displayEmail(host.email, masked: masked), size: 11.5, color: .secondaryLabelColor)
        emailLbl.lineBreakMode = .byTruncatingMiddle
        emailLbl.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(242), for: .horizontal)
        emailLbl.setContentHuggingPriority(.defaultHigh, for: .horizontal)

        let subRow = horizontal([statusDotView, emailLbl, flexibleSpace()], spacing: 5)
        subRow.alignment = .centerY
        subRow.detachesHiddenViews = true

        let nameAndEmail = vertical([titleRow, subRow], spacing: 3)
        nameAndEmail.alignment = .leading
        nameAndEmail.detachesHiddenViews = true
        nameAndEmail.setContentHuggingPriority(.defaultLow, for: .horizontal)
        fillWidth(titleRow, in: nameAndEmail)
        fillWidth(subRow, in: nameAndEmail)

        let singleRefreshBtn = InlineRefreshButton(
            L10n.t("common.refresh_quota", fallback: "刷新配额"),
            width: 84,
            target: self,
            action: #selector(refreshRemoteHostByKey(_:))
        )
        singleRefreshBtn.identifier = NSUserInterfaceItemIdentifier(host.primaryRemoteKey)
        singleRefreshBtn.controlSize = .small
        singleRefreshBtn.toolTip = nil
        singleRefreshBtn.setContentHuggingPriority(.required, for: .horizontal)
        singleRefreshBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        let collapseButton = button("", target: self, action: #selector(toggleSingleRemoteCollapse(_:)))
        (collapseButton as? DesignButton)?.isQuietAccessory = true
        collapseButton.identifier = NSUserInterfaceItemIdentifier(host.environmentId)
        collapseButton.image = NSImage(systemSymbolName: "chevron.up", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
        collapseButton.image?.isTemplate = true
        collapseButton.toolTip = nil
        collapseButton.setAccessibilityLabel(L10n.t("accounts.a11y.collapse_details", ["account": host.displayName]))

        let actionStack = horizontal([singleRefreshBtn, collapseButton], spacing: 4)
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

        let statusWarningLabel = text("", size: 11.5, color: accessibleWarningColor(), wrap: true)
        statusWarningLabel.isHidden = true
        let quotaWarningLabel = text("", size: 11, color: accessibleWarningColor(), wrap: true)
        quotaWarningLabel.isHidden = true
        let updateLabel = text("", size: 11, color: .secondaryLabelColor)
        updateLabel.isHidden = true

        let cardDivider = divider()
        let cardRows: [NSView] = [
            headerRow, cardDivider, coreQuotaStack, standaloneQuotaStack,
            statusWarningLabel, quotaWarningLabel, updateLabel
        ]
        let cardBox = group(cardRows, inset: 16, spacing: 12)
        (cardBox as? DesignCardBox)?.enablesHoverHighlight = true
        cardBox.setAccessibilityElement(true)
        cardBox.setAccessibilityRole(.group)
        let cardInnerStack = groupStack(cardBox)
        cardInnerStack?.spacing = 12
        cardInnerStack?.detachesHiddenViews = true
        cardBox.cornerRadius = Design.Radius.card
        cardBox.borderWidth = 0.5
        cardBox.borderColor = Design.border

        return RemoteAccountCardViews(
            environmentId: host.environmentId,
            primaryRemoteKey: host.primaryRemoteKey,
            cardBox: cardBox,
            titleLbl: titleLbl,
            tierPill: tierPill,
            hostTagBadge: hostTagBadge,
            statusDotView: statusDotView,
            emailLbl: emailLbl,
            subRow: subRow,
            collapsedSummaryLabel: collapsedSummaryLabel,
            singleRefreshBtn: singleRefreshBtn,
            collapseButton: collapseButton,
            cardDivider: cardDivider,
            coreQuotaStack: coreQuotaStack,
            standaloneQuotaStack: standaloneQuotaStack,
            statusWarningLabel: statusWarningLabel,
            quotaWarningLabel: quotaWarningLabel,
            updateLabel: updateLabel
        )
    }

    func updateRemoteAccountCardViews(_ card: RemoteAccountCardViews, host: CanonicalHostEnvironment) {
        let isCollapsed = collapsedRemoteEnvIds.contains(host.environmentId)
        card.primaryRemoteKey = host.primaryRemoteKey
        let masked = app.privacyMaskAccounts
        let hostDisplay = host.cleanHostLabel(masked: masked)
        let remoteDisplayName = host.email.isEmpty
            ? host.displayName(masked: masked)
            : AccountIdentity.displayName(name: host.name, email: host.email, masked: masked)

        if card.titleLbl.stringValue != remoteDisplayName {
            card.titleLbl.stringValue = remoteDisplayName
        }
        card.tierPill.title = host.tier
        card.tierPill.isHidden = host.tier.isEmpty

        card.hostTagBadge.update(
            hostLabel: hostDisplay,
            environmentId: host.environmentId,
            state: host.state,
            windowCount: host.windowCount,
            showStatusDot: true,
            masked: masked
        )
        card.hostTagBadge.setAccessibilityHelp(Self.hostSummaryLine(for: host))
        let duplicateHostTag = remoteDisplayName.trimmingCharacters(in: .whitespacesAndNewlines)
            .caseInsensitiveCompare(hostDisplay.trimmingCharacters(in: .whitespacesAndNewlines)) == .orderedSame
        card.hostTagBadge.isHidden = duplicateHostTag
        card.statusDotView.state = host.state
        card.statusDotView.isHidden = !(duplicateHostTag && host.email.isEmpty)

        if !host.email.isEmpty {
            let shownRemoteEmail = AccountIdentity.displayEmail(host.email, masked: masked)
            if card.emailLbl.stringValue != shownRemoteEmail { card.emailLbl.stringValue = shownRemoteEmail }
            enableTextCopy(card.emailLbl, value: host.email, title: L10n.t("common.copy_full_email"))
            card.subRow.isHidden = isCollapsed
        } else {
            let stateText = host.probing
                ? L10n.t("accounts.ssh.probing_host", ["host": hostDisplay], fallback: "正在连接 \(hostDisplay)…")
                : host.state.localizedStateLabel
            if card.emailLbl.stringValue != stateText { card.emailLbl.stringValue = stateText }
            card.emailLbl.menu = nil
            card.subRow.isHidden = isCollapsed
        }

        let accountLabel = "\(hostDisplay) · \(remoteDisplayName)"
        let canRefresh = app.reachable && host.state.isOnlineOrAuthExpired && !host.primaryRemoteKey.isEmpty
        card.singleRefreshBtn.identifier = NSUserInterfaceItemIdentifier(host.primaryRemoteKey)
        card.singleRefreshBtn.setBusy(app.remoteQuotaRefreshing && canRefresh, available: canRefresh)
        card.singleRefreshBtn.toolTip = nil
        card.singleRefreshBtn.isHidden = isCollapsed
        card.singleRefreshBtn.setAccessibilityLabel(L10n.t("accounts.a11y.refresh_quota", ["account": accountLabel]))

        card.collapseButton.identifier = NSUserInterfaceItemIdentifier(host.environmentId)
        let chevronSymbol = isCollapsed ? "chevron.down" : "chevron.up"
        card.collapseButton.image = NSImage(systemSymbolName: chevronSymbol, accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
        card.collapseButton.image?.isTemplate = true
        card.collapseButton.toolTip = nil
        card.collapseButton.setAccessibilityLabel(
            isCollapsed
                ? L10n.t("accounts.a11y.expand_details", ["account": host.displayName])
                : L10n.t("accounts.a11y.collapse_details", ["account": host.displayName])
        )

        let quotaContract = QuotaPresentation.contract(host.rawSession)
        let hasQuotaGroups = quotaContract.hasReportedQuota
        let summaryText = Self.formatCollapsedQuotaSummary(quotaContract)
        if card.collapsedSummaryLabel.stringValue != summaryText {
            card.collapsedSummaryLabel.stringValue = summaryText
        }
        card.collapsedSummaryLabel.toolTip = nil
        card.collapsedSummaryLabel.isHidden = !isCollapsed

        card.cardDivider.isHidden = isCollapsed
        if isCollapsed {
            card.coreQuotaStack.isHidden = true
            card.standaloneQuotaStack.isHidden = true
        } else if hasQuotaGroups {
            DashboardPage.syncCoreGroupBars(quotaContract.coreGroups, into: card.coreQuotaStack, compact: false)
            DashboardPage.syncStandaloneGroupBars(quotaContract.standaloneGroups, into: card.standaloneQuotaStack, compact: false)
        } else {
            DashboardPage.syncCoreGroupBars([], into: card.coreQuotaStack, compact: false)
            DashboardPage.syncStandaloneGroupBars([], into: card.standaloneQuotaStack, compact: false)
            card.coreQuotaStack.isHidden = true
            card.standaloneQuotaStack.isHidden = true
        }

        let freshness = app.quotaFreshness(forHost: host)
        var statuses: [String] = []
        switch host.state {
        case .authExpired:
            statuses.append(L10n.t("ssh.context.remote_auth_expired", fallback: "远端登录态已过期，请在 SSH 窗口重新登录"))
        case .offlineRecent, .historicalOnly:
            statuses.append(L10n.t("ssh.context.remote_disconnected", fallback: "SSH 连接已断开（暂示上次快照）"))
        case .online:
            if !host.lastError.isEmpty || freshness == .errorFallback {
                statuses.append(L10n.t("ssh.context.remote_probe_error", fallback: "远端配额刷新失败，暂示上次快照"))
            }
        }
        if !hasQuotaGroups {
            statuses.append(L10n.t("ssh.context.remote_no_quota", fallback: "暂未获取到远端配额"))
        }
        if !isCollapsed && !statuses.isEmpty {
            card.statusWarningLabel.stringValue = statuses.joined(separator: " · ")
            card.statusWarningLabel.textColor = host.state == .authExpired ? accessibleDangerColor() : accessibleWarningColor()
            card.statusWarningLabel.toolTip = nil
            card.statusWarningLabel.isHidden = false
        } else {
            card.statusWarningLabel.stringValue = ""
            card.statusWarningLabel.toolTip = nil
            card.statusWarningLabel.isHidden = true
        }

        let quotaWarning = QuotaPresentation.warningSummary(quotaContract)
        if !isCollapsed && !quotaWarning.isEmpty {
            card.quotaWarningLabel.stringValue = quotaWarning
            card.quotaWarningLabel.toolTip = nil
            card.quotaWarningLabel.isHidden = false
        } else {
            card.quotaWarningLabel.stringValue = ""
            card.quotaWarningLabel.toolTip = nil
            card.quotaWarningLabel.isHidden = true
        }

        if !isCollapsed {
            let obsTs = host.effectiveQuotaTimestamp
            var footerParts: [String] = []
            if obsTs > 0 {
                let dateStr = Self.dateFormatter.string(from: Date(timeIntervalSince1970: obsTs))
                let isStale = freshness == .stale
                footerParts.append(isStale ? L10n.t("accounts.updated_at_stale", ["time": dateStr]) : L10n.t("accounts.updated_at", ["time": dateStr]))
            }
            if host.windowCount > 1 {
                footerParts.append(L10n.t("accounts.ssh.remote_window_count", ["count": host.windowCount], fallback: "\(host.windowCount) 个窗口"))
            }
            if footerParts.isEmpty {
                card.updateLabel.stringValue = ""
                card.updateLabel.toolTip = nil
                card.updateLabel.isHidden = true
            } else {
                card.updateLabel.stringValue = footerParts.joined(separator: " · ")
                card.updateLabel.textColor = freshness == .stale ? accessibleWarningColor() : .secondaryLabelColor
                card.updateLabel.toolTip = nil
                card.updateLabel.isHidden = false
            }
        } else {
            card.updateLabel.stringValue = ""
            card.updateLabel.toolTip = nil
            card.updateLabel.isHidden = true
        }

        let readonlyBadgeText = L10n.t("ssh.presence.remote_read_only", fallback: "远程只读")
        card.cardBox.setAccessibilityLabel("\(accountLabel), \(readonlyBadgeText)")
    }

    @objc func toggleSingleRemoteCollapse(_ sender: NSButton) {
        let envId = sender.identifier?.rawValue ?? ""
        guard !envId.isEmpty else { return }
        if collapsedRemoteEnvIds.contains(envId) {
            collapsedRemoteEnvIds.remove(envId)
            userExpandedRemoteEnvIds.insert(envId)
            userCollapsedRemoteEnvIds.remove(envId)
        } else {
            collapsedRemoteEnvIds.insert(envId)
            userCollapsedRemoteEnvIds.insert(envId)
            userExpandedRemoteEnvIds.remove(envId)
        }
        let remoteHosts = app.canonicalRemoteHosts()
        let unmanaged = SshEnvironmentResolver.unmanagedHosts(accounts: accounts, hosts: remoteHosts)
        if let host = unmanaged.first(where: { $0.environmentId == envId }),
           let card = remoteCardViewsByEnvId[envId] {
            updateRemoteAccountCardViews(card, host: host)
        }
        view.layoutSubtreeIfNeeded()
    }

    @objc func refreshRemoteHostByKey(_ sender: NSButton) {
        let remoteKey = sender.identifier?.rawValue ?? ""
        guard !remoteKey.isEmpty, app.reachable, !app.remoteQuotaRefreshing else { return }
        let matchedEnvId = remoteCardViewsByEnvId.values.first(where: { $0.primaryRemoteKey == remoteKey })?.environmentId
        app.refreshRemoteQuota(remoteKey: remoteKey, environmentId: matchedEnvId) { [weak self] in
            self?.syncRemoteSessionsUI()
        }
        syncRemoteSessionsUI()
    }

    func syncLocalSectionHeader(hosts remoteHosts: [CanonicalHostEnvironment]) {
        guard !remoteHosts.isEmpty, !accounts.isEmpty else {
            localSectionHeaderRow.isHidden = true
            localSectionMetaLabel.stringValue = ""
            return
        }
        let title = L10n.t("accounts.ssh.local_section_title", fallback: "本机已保存账号")
        let countText = L10n.t("accounts.ssh.local_section_count", ["count": accounts.count], fallback: "\(accounts.count) 个")
        let hintText = L10n.t("accounts.ssh.local_section_hint", fallback: "切换与备用推荐仅作用于本机")
        if localSectionTitleLabel.stringValue != title {
            localSectionTitleLabel.stringValue = title
        }
        let meta = "· \(countText) · \(hintText)"
        if localSectionMetaLabel.stringValue != meta {
            localSectionMetaLabel.stringValue = meta
        }
        localSectionTitleLabel.toolTip = nil
        localSectionMetaLabel.toolTip = nil
        localSectionHeaderRow.isHidden = false
    }

    func rebuildRemoteAccountCards(hosts remoteHosts: [CanonicalHostEnvironment]? = nil) {
        let resolvedHosts = remoteHosts ?? app.canonicalRemoteHosts()
        syncLocalSectionHeader(hosts: resolvedHosts)
        let unmanaged = SshEnvironmentResolver.unmanagedHosts(accounts: accounts, hosts: resolvedHosts)
        guard !unmanaged.isEmpty else {
            remoteCardViewsByEnvId.removeAll()
            collapsedRemoteEnvIds.removeAll()
            userExpandedRemoteEnvIds.removeAll()
            userCollapsedRemoteEnvIds.removeAll()
            remoteCardsStack.arrangedSubviews.forEach {
                remoteCardsStack.removeArrangedSubview($0)
                $0.removeFromSuperview()
            }
            remoteSectionTitleLabel.toolTip = nil
            remoteSectionMetaLabel.stringValue = ""
            remoteSectionMetaLabel.toolTip = nil
            remoteSectionStack.isHidden = true
            return
        }

        let headerTitle = L10n.t("accounts.ssh.remote_section_header", fallback: "远端 SSH 活跃账号")
        if remoteSectionTitleLabel.stringValue != headerTitle {
            remoteSectionTitleLabel.stringValue = headerTitle
        }
        remoteSectionTitleLabel.toolTip = nil
        let countText = L10n.t(
            "accounts.ssh.remote_section_count",
            ["count": unmanaged.count],
            fallback: "\(unmanaged.count) 台主机"
        )
        let readonlyNote = L10n.t("accounts.ssh.remote_section_readonly_note", fallback: "仅只读查看")
        let meta = "· \(countText) · \(readonlyNote)"
        if remoteSectionMetaLabel.stringValue != meta {
            remoteSectionMetaLabel.stringValue = meta
        }
        remoteSectionMetaLabel.toolTip = nil
        remoteSectionStack.isHidden = false

        let validEnvIds = Set(unmanaged.map(\.environmentId))
        collapsedRemoteEnvIds = collapsedRemoteEnvIds.intersection(validEnvIds)
        userExpandedRemoteEnvIds = userExpandedRemoteEnvIds.intersection(validEnvIds)
        userCollapsedRemoteEnvIds = userCollapsedRemoteEnvIds.intersection(validEnvIds)
        remoteCardViewsByEnvId = remoteCardViewsByEnvId.filter { validEnvIds.contains($0.key) }

        for (index, host) in unmanaged.enumerated() {
            let envId = host.environmentId
            if index >= 2 {
                if !userExpandedRemoteEnvIds.contains(envId) {
                    collapsedRemoteEnvIds.insert(envId)
                }
            } else if !userCollapsedRemoteEnvIds.contains(envId) && remoteCardViewsByEnvId[envId] == nil {
                collapsedRemoteEnvIds.remove(envId)
            }
        }

        var orderedBoxes: [NSView] = []
        for host in unmanaged {
            let card: RemoteAccountCardViews
            if let existing = remoteCardViewsByEnvId[host.environmentId] {
                card = existing
            } else {
                let created = makeRemoteAccountCardViews(host: host)
                remoteCardViewsByEnvId[host.environmentId] = created
                card = created
            }
            updateRemoteAccountCardViews(card, host: host)
            orderedBoxes.append(card.cardBox)
        }

        let currentViews = remoteCardsStack.arrangedSubviews
        let structureSame = currentViews.count == orderedBoxes.count && zip(currentViews, orderedBoxes).allSatisfy { $0 === $1 }
        if !structureSame {
            for view in currentViews {
                remoteCardsStack.removeArrangedSubview(view)
                if !orderedBoxes.contains(where: { $0 === view }) { view.removeFromSuperview() }
            }
            for sub in remoteCardsStack.subviews where !orderedBoxes.contains(where: { $0 === sub }) {
                sub.removeFromSuperview()
            }
            for cardBox in orderedBoxes {
                remoteCardsStack.addArrangedSubview(cardBox)
                fillWidth(cardBox, in: remoteCardsStack)
            }
        }
    }

    func applyRemoteCardRefreshState(hosts remoteHosts: [CanonicalHostEnvironment]? = nil) {
        let resolvedHosts = remoteHosts ?? app.canonicalRemoteHosts()
        let unmanaged = SshEnvironmentResolver.unmanagedHosts(accounts: accounts, hosts: resolvedHosts)
        let byEnvId = Dictionary(uniqueKeysWithValues: unmanaged.map { ($0.environmentId, $0) })
        for (envId, card) in remoteCardViewsByEnvId {
            guard let host = byEnvId[envId] else { continue }
            let canRefresh = app.reachable && host.state.isOnlineOrAuthExpired && !host.primaryRemoteKey.isEmpty
            card.singleRefreshBtn.setBusy(app.remoteQuotaRefreshing && canRefresh, available: canRefresh)
            card.singleRefreshBtn.toolTip = nil
        }
    }

    func syncRemoteSessionsUI() {
        let remoteHosts = app.canonicalRemoteHosts()
        updateAutoSwitchState()
        for item in accounts {
            let id = item["id"] as? String ?? ""
            if let card = cardViewsById[id] {
                updateAccountCardViews(card, item: item, remoteHosts: remoteHosts)
            }
        }
        rebuildRemoteAccountCards(hosts: remoteHosts)
        applyRemoteCardRefreshState(hosts: remoteHosts)
        renderedFingerprint = computeRenderedFingerprint(remoteHosts: remoteHosts)
    }

    func rebuildAccountCards(hosts remoteHosts: [CanonicalHostEnvironment]? = nil) {
        let state = PerformanceSignpost.begin("AccountsCardsUpdate")
        defer { PerformanceSignpost.end("AccountsCardsUpdate", state) }
        let resolvedRemoteHosts = remoteHosts ?? app.canonicalRemoteHosts()
        refreshControlsById.removeAll()
        updateStaleGroupsSummary()

        if accounts.isEmpty {
            cardViewsById.removeAll()
            syncCollapseHeaderButtonState()
            syncLocalSectionHeader(hosts: resolvedRemoteHosts)
            cardsStack.arrangedSubviews.forEach {
                cardsStack.removeArrangedSubview($0)
                $0.removeFromSuperview()
            }
            if let message = accountReadError {
                emptyStateAddButton = nil
                let safeMessage = app.maskSensitiveText(message, masked: app.privacyMaskAccounts)
                let failure = text(safeMessage, size: 12, color: accessibleDangerColor(), wrap: true)
                failure.setAccessibilityLabel(safeMessage)
                let row = group([failure], inset: 14)
                cardsStack.addArrangedSubview(row); fillWidth(row, in: cardsStack)
            } else {
                let emptyView = EmptyStateView(
                    icon: "person.crop.circle.badge.plus",
                    title: L10n.t("accounts.empty.title"),
                    subtitle: L10n.t("accounts.empty.subtitle"),
                    buttonTitle: L10n.t("accounts.add_btn"),
                    target: self,
                    action: #selector(addAccount)
                )
                emptyView.actionButton?.isEnabled = app.reachable
                emptyStateAddButton = emptyView.actionButton
                let emptyCard = group([emptyView], inset: 16)
                cardsStack.addArrangedSubview(emptyCard)
                fillWidth(emptyCard, in: cardsStack)
                syncCollapseHeaderButtonState()
            }
            rebuildRemoteAccountCards(hosts: resolvedRemoteHosts)
            return
        }

        emptyStateAddButton = nil

        let validIds = Set(accounts.compactMap { $0["id"] as? String }.filter { !$0.isEmpty })
        collapsedAccountIds = collapsedAccountIds.intersection(validIds)
        if isAllCollapsedMode {
            for id in validIds where cardViewsById[id] == nil {
                collapsedAccountIds.insert(id)
            }
        }
        cardViewsById = cardViewsById.filter { validIds.contains($0.key) }

        var orderedBoxes: [NSView] = []
        if let message = accountReadError {
            let safeMessage = app.maskSensitiveText(message, masked: app.privacyMaskAccounts)
            let failure = text(safeMessage, size: 12, color: accessibleDangerColor(), wrap: true)
            failure.setAccessibilityLabel(safeMessage)
            let row = group([failure], inset: 14)
            orderedBoxes.append(row)
        }
        for item in accounts {
            let id = item["id"] as? String ?? ""
            let card: AccountCardViews
            if let existing = cardViewsById[id] {
                card = existing
            } else {
                let created = makeAccountCardViews(id: id, item: item)
                cardViewsById[id] = created
                card = created
            }
            updateAccountCardViews(card, item: item, remoteHosts: resolvedRemoteHosts)
            orderedBoxes.append(card.cardBox)
            refreshControlsById[id] = card.singleRefreshBtn
        }
        syncCollapseHeaderButtonState()

        let currentViews = cardsStack.arrangedSubviews
        let structureSame = currentViews.count == orderedBoxes.count && zip(currentViews, orderedBoxes).allSatisfy { $0 === $1 }
        if !structureSame {
            for view in currentViews {
                cardsStack.removeArrangedSubview(view)
                if !orderedBoxes.contains(where: { $0 === view }) { view.removeFromSuperview() }
            }
            for sub in cardsStack.subviews where !orderedBoxes.contains(where: { $0 === sub }) {
                sub.removeFromSuperview()
            }
            for cardBox in orderedBoxes {
                cardsStack.addArrangedSubview(cardBox)
                fillWidth(cardBox, in: cardsStack)
            }
        }

        // A05: 先应用全局/批量状态，再由页面级 per-account 状态覆盖（含失败 tooltip）。
        app.updateQuotaRefreshControls()
        applyCardRefreshState()
        rebuildRemoteAccountCards(hosts: resolvedRemoteHosts)
        applyRemoteCardRefreshState(hosts: resolvedRemoteHosts)
    }

    /// A05: 把页面级 per-account busy/error 状态贴到当前挂载的刷新按钮上。
    /// 轮询里的 app.updateQuotaRefreshControls() 会清掉按钮 tooltip，因此每次 fetch 完成后再贴一次。
    func applyCardRefreshState() {
        for (id, control) in refreshControlsById {
            let error = accountRefreshErrors[id]
            let available = app.reachable && (app.pendingAccountTaskId == nil || app.quotaRefreshing)
            let isSingleRefreshing = app.refreshingAccountIds.contains(id)
            if control.isHidden != !isSingleRefreshing {
                control.isHidden = !isSingleRefreshing
            }
            control.setRefreshState(busy: app.quotaRefreshing || isSingleRefreshing, available: available, error: error)
            control.toolTip = nil
        }
    }

    /// B01: 页面顶部汇总；只统计真正带 stale_groups 的账号，避免把普通联网失败混为“沿用记录”。
    func updateStaleGroupsSummary() {
        let hasRemoteHosts = !app.canonicalRemoteHosts().isEmpty
        let displayAccounts = hasRemoteHosts ? accounts.map { app.fusedAccount($0) } : accounts
        let staleAccounts = displayAccounts.filter { item in
            guard let quota = item["quota"] as? [String: Any] else { return false }
            return (quota["stale_groups"] as? [[String: Any]])?.isEmpty == false
        }.count
        guard staleAccounts > 0 else {
            staleGroupsSummary.stringValue = ""
            staleGroupsSummary.isHidden = true
            return
        }
        staleGroupsSummary.stringValue = L10n.t("accounts.stale.summary_banner", ["count": staleAccounts])
        staleGroupsSummary.toolTip = nil
        staleGroupsSummary.isHidden = false
    }

    func quotaStamp(for id: String) -> Int {
        guard let rawItem = accounts.first(where: { ($0["id"] as? String) == id }) else { return 0 }
        let item = app.canonicalRemoteHosts().isEmpty ? rawItem : app.fusedAccount(rawItem)
        let quota = item["quota"] as? [String: Any]
        let stamp = QuotaPresentation.number(item["quota_last_updated"])
            ?? QuotaPresentation.number(item["quotaLastUpdated"])
            ?? QuotaPresentation.number(quota?["last_updated"])
            ?? 0
        return Int(stamp)
    }
}
