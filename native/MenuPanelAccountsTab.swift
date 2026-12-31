import Cocoa

extension MenuPanelController {
    // MARK: - Tab 2 Rendering (Accounts)

    func toggleAccountExpanded(_ id: String) {
        if expandedAccountIds.contains(id) {
            expandedAccountIds.remove(id)
        } else {
            expandedAccountIds.insert(id)
        }
        if Design.shouldAnimate(in: view) && app.isMenuPanelShown {
            performWithoutAnimation(updateSize: false) {
                syncAccountsTab()
            }
            updatePreferredPanelSize(animate: true)
        } else {
            performWithoutAnimation(updateSize: true, animateSize: false) {
                syncAccountsTab()
            }
        }
    }

    @objc func togglePrivacyMask() {
        app.togglePrivacyMaskAccounts()
    }

    func refreshPrivacyMaskState() {
        let masked = app.privacyMaskAccounts
        applyPrivacyEyeButtonState(quotaPrivacyEyeButton, masked: masked, symbolSize: 12.5, animated: true)
        applyPrivacyEyeButtonState(accountsPrivacyEyeButton, masked: masked, symbolSize: 12.5, animated: true)
        guard isViewLoaded else { return }
        applyPrivacyFadeTransition(to: [quotaAccountNameLabel, quotaEmailLabel, accountsCardsStack, accountsRemoteSectionStack])
        let hadQuotaRendered = !renderedQuotaTabKey.isEmpty
        renderedQuotaTabKey = ""
        renderedRemoteJumpFingerprint = ""
        lastMeasuredContentFingerprint = ""
        syncFromAssistant(updateSize: true, forceSyncRenderedQuota: hadQuotaRendered)
    }

    func syncAccountsTab() {
        let accounts = app.fusedAccountsForDisplay()
        let hosts = app.canonicalRemoteHosts()
        let hasSshHosts = !hosts.isEmpty
        let masked = app.privacyMaskAccounts
        accountsPrivacyEyeButton.isHidden = accounts.isEmpty && hosts.isEmpty
        applyPrivacyEyeButtonState(accountsPrivacyEyeButton, masked: masked, symbolSize: 12.5)
        accountsCountLabel.stringValue = L10n.t("menu_panel.accounts.count", ["count": accounts.count], fallback: "\(accounts.count) 个账号")
        let isOffline = !app.reachable
        let isConnecting = isOffline && app.bridge.isOwnedProcessRunning
        if isOffline && !accounts.isEmpty {
            let offlineLabel = isConnecting
                ? L10n.t("menu_panel.usage.waiting_service", fallback: "正在等待本机服务…")
                : L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线")
            let suffix = hosts.isEmpty ? "" : " " + L10n.t("menu_panel.accounts.local_only_note", fallback: "· 切换仅作用于本机")
            accountsLocalOnlyNoteLabel.stringValue = "· \(offlineLabel)\(suffix)"
            accountsLocalOnlyNoteLabel.textColor = isConnecting ? Design.secondary : accessibleWarningColor()
            accountsLocalOnlyNoteLabel.toolTip = nil
            accountsLocalOnlyNoteLabel.isHidden = false
        } else if hosts.isEmpty {
            accountsLocalOnlyNoteLabel.isHidden = true
            accountsLocalOnlyNoteLabel.stringValue = ""
            accountsLocalOnlyNoteLabel.textColor = Design.secondary
            accountsLocalOnlyNoteLabel.toolTip = nil
        } else {
            accountsLocalOnlyNoteLabel.stringValue = L10n.t("menu_panel.accounts.local_only_note", fallback: "· 切换仅作用于本机")
            accountsLocalOnlyNoteLabel.textColor = Design.secondary
            accountsLocalOnlyNoteLabel.toolTip = nil
            accountsLocalOnlyNoteLabel.isHidden = false
        }

        syncAccountsRemoteJumpSection(accounts: accounts, hosts: hosts)

        guard !accounts.isEmpty else {
            accountCardsById.removeAll()
            renderedAccountIds.removeAll()
            accountsCardsStack.arrangedSubviews.forEach {
                accountsCardsStack.removeArrangedSubview($0)
                $0.removeFromSuperview()
            }
            let emptyText: String
            let emptyColor: NSColor
            if !isOffline {
                emptyText = L10n.t("menu_panel.accounts.empty", fallback: "暂无账号，请前往主界面添加")
                emptyColor = Design.secondary
            } else if isConnecting {
                emptyText = L10n.t("menu_panel.accounts.waiting_list", fallback: "正在等待本机服务读取账号列表…")
                emptyColor = Design.secondary
            } else {
                emptyText = L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线")
                emptyColor = accessibleWarningColor()
            }
            let emptyLbl = text(emptyText, size: 11.5, color: emptyColor, wrap: true)
            let box = group([emptyLbl], inset: 12)
            accountsCardsStack.addArrangedSubview(box)
            fillWidth(box, in: accountsCardsStack)
            return
        }

        let resolvedActive = app.resolvedMenuAccount()
        let activeId = (resolvedActive?["id"] as? String) ?? app.activeAccountId

        let ordered = accounts.enumerated().sorted { lhs, rhs in
            let l = (lhs.element["id"] as? String) == activeId
            let r = (rhs.element["id"] as? String) == activeId
            return l == r ? lhs.offset < rhs.offset : l
        }.map(\.element)

        let nextIds = ordered.compactMap { $0["id"] as? String }
        let validSet = Set(nextIds)
        accountCardsById = accountCardsById.filter { validSet.contains($0.key) }

        let liveEmail = app.statusValue.liveAccountEmail.trimmingCharacters(in: .whitespacesAndNewlines)
        let recommendedId = app.cachedRecommendedAccountId

        for item in ordered {
            guard let id = item["id"] as? String, !id.isEmpty else { continue }
            let card = accountCardsById[id] ?? {
                let c = MenuExpandableAccountCardView(accountId: id)
                c.onToggleExpand = { [weak self] accId in self?.toggleAccountExpanded(accId) }
                c.onSwitchAccount = { [weak self] accId in self?.app.switchAccountByIdFromMenu(accId) }
                c.onRefreshSingle = { [weak self] accId in self?.app.refreshSingleAccountQuota(id: accId) }
                accountCardsById[id] = c
                return c
            }()
            let email = item["email"] as? String ?? ""
            let isCurrent = (id == activeId)
            let isLiveVerified = isCurrent && !liveEmail.isEmpty && liveEmail.caseInsensitiveCompare(email) == .orderedSame
            let matchingHosts = SshEnvironmentResolver.matchingHosts(forAccount: item, hosts: hosts)
            card.apply(
                account: item,
                isCurrent: isCurrent,
                isLiveVerified: isLiveVerified,
                isRecommended: id == recommendedId,
                isExpanded: expandedAccountIds.contains(id),
                reachable: app.reachable,
                switchInFlight: app.accountSwitchInFlight,
                globalBusy: app.quotaRefreshing,
                singleBusy: app.refreshingAccountIds.contains(id),
                singleError: app.singleAccountRefreshErrors[id],
                singleNotice: app.singleAccountRefreshNotices[id],
                matchingSshHosts: matchingHosts,
                hasSshHosts: hasSshHosts,
                staleThresholdSeconds: app.quotaStaleThresholdSeconds,
                masked: masked,
                sourceEnvironment: app.quotaSourceEnvironment(forAccount: item)
            )
        }

        if nextIds != renderedAccountIds {
            renderedAccountIds = nextIds
            accountsCardsStack.arrangedSubviews.forEach {
                accountsCardsStack.removeArrangedSubview($0)
                $0.removeFromSuperview()
            }
            for id in nextIds {
                guard let card = accountCardsById[id] else { continue }
                accountsCardsStack.addArrangedSubview(card)
                fillWidth(card, in: accountsCardsStack)
            }
        }
    }

    func syncAccountsRemoteJumpSection(accounts: [[String: Any]], hosts: [CanonicalHostEnvironment]) {
        let unmanaged = SshEnvironmentResolver.unmanagedHosts(accounts: accounts, hosts: hosts)
        guard !unmanaged.isEmpty else {
            if !accountsRemoteSectionStack.isHidden || !renderedRemoteJumpVisibleIds.isEmpty || !renderedRemoteJumpFingerprint.isEmpty {
                accountsRemoteSectionStack.arrangedSubviews.forEach {
                    accountsRemoteSectionStack.removeArrangedSubview($0)
                    $0.removeFromSuperview()
                }
                remoteJumpRowsByEnvId.removeAll()
                renderedRemoteJumpVisibleIds.removeAll()
                renderedRemoteJumpHasMore = false
                renderedRemoteJumpFingerprint = ""
                accountsRemoteMoreHostsButton.update(extraHosts: [])
                accountsRemoteSectionStack.isHidden = true
            }
            return
        }

        let now = Date()
        let hostSpecs = unmanaged.map { host -> String in
            let contract = QuotaPresentation.contract(host.rawSession)
            let summaryKey = contract.tightestHostQuotaSummary(at: now)?.cacheKey ?? "none"
            return "\(host.environmentId)|\(host.cleanHostLabel)|\(host.state.rawValue)|\(host.email)|\(host.windowCount)|\(summaryKey)"
        }.joined(separator: ";")
        let nextFingerprint = "\(L10n.shared.currentLocale)#\(app.privacyMaskAccounts)#\(unmanaged.count)#\(hostSpecs)"
        if nextFingerprint == renderedRemoteJumpFingerprint && !accountsRemoteSectionStack.isHidden {
            return
        }
        renderedRemoteJumpFingerprint = nextFingerprint
        accountsRemoteSectionStack.isHidden = false

        let headerText = L10n.t("accounts.ssh.remote_section_title", fallback: "SSH 远端活跃账号（只读）")
        let countText = L10n.t("accounts.ssh.remote_section_count", ["count": unmanaged.count], fallback: "\(unmanaged.count) 台主机")
        let headerRow: NSView
        if let existingHeader = remoteJumpHeaderRow,
           let existingTitle = remoteJumpHeaderLabel,
           let existingCount = remoteJumpCountLabel {
            if existingTitle.stringValue != headerText { existingTitle.stringValue = headerText }
            if existingCount.stringValue != countText { existingCount.stringValue = countText }
            headerRow = existingHeader
        } else {
            let headerLabel = text(headerText, size: 11, weight: .semibold, color: Design.secondary)
            let countLabel = text(countText, size: 10.5, color: Design.secondary)
            let row = horizontal([headerLabel, flexibleSpace(), countLabel], spacing: 6)
            row.alignment = .centerY
            remoteJumpHeaderLabel = headerLabel
            remoteJumpCountLabel = countLabel
            remoteJumpHeaderRow = row
            headerRow = row
        }

        let visibleHosts = Array(unmanaged.prefix(2))
        let visibleIds = visibleHosts.map(\.environmentId)
        let validVisibleSet = Set(visibleIds)
        remoteJumpRowsByEnvId = remoteJumpRowsByEnvId.filter { validVisibleSet.contains($0.key) }

        for host in visibleHosts {
            let jumpRow = remoteJumpRowsByEnvId[host.environmentId] ?? {
                let row = MenuRemoteHostJumpRow(frame: .zero)
                row.onSelect = { [weak self] envId in
                    guard let self else { return }
                    self.app.setActiveNodeScope(.remote(environmentId: envId), userInitiated: true, notifyUI: false)
                    self.selectTab(1, persist: true)
                }
                remoteJumpRowsByEnvId[host.environmentId] = row
                return row
            }()
            jumpRow.apply(host: host, masked: app.privacyMaskAccounts)
        }

        let extraHosts = Array(unmanaged.dropFirst(2))
        accountsRemoteMoreHostsButton.update(extraHosts: extraHosts)
        let hasMore = !extraHosts.isEmpty
        if hasMore && remoteJumpMoreRow == nil {
            let moreRow = horizontal([flexibleSpace(), accountsRemoteMoreHostsButton], spacing: 6)
            moreRow.alignment = .centerY
            remoteJumpMoreRow = moreRow
        }

        let needsStructureRebuild = visibleIds != renderedRemoteJumpVisibleIds
            || hasMore != renderedRemoteJumpHasMore
            || accountsRemoteSectionStack.arrangedSubviews.isEmpty
        if needsStructureRebuild {
            renderedRemoteJumpVisibleIds = visibleIds
            renderedRemoteJumpHasMore = hasMore
            accountsRemoteSectionStack.arrangedSubviews.forEach {
                accountsRemoteSectionStack.removeArrangedSubview($0)
                $0.removeFromSuperview()
            }
            accountsRemoteSectionStack.addArrangedSubview(headerRow)
            fillWidth(headerRow, in: accountsRemoteSectionStack)
            for envId in visibleIds {
                guard let jumpRow = remoteJumpRowsByEnvId[envId] else { continue }
                accountsRemoteSectionStack.addArrangedSubview(jumpRow)
                fillWidth(jumpRow, in: accountsRemoteSectionStack)
            }
            if hasMore, let moreRow = remoteJumpMoreRow {
                accountsRemoteSectionStack.addArrangedSubview(moreRow)
                fillWidth(moreRow, in: accountsRemoteSectionStack)
            }
        }
    }
}
