import Cocoa
import QuartzCore

extension InsightsPage {

    func fetch(force: Bool) {
        let canAttempt = app.reachable || app.bridge.isOwnedProcessRunning
        guard canAttempt else {
            errorBannerBox.isHidden = true
            if latestReport == nil {
                for tile in tileCards.values where !tile.isSkeleton {
                    tile.setSkeleton(true, animated: false)
                }
            }
            return
        }
        loading = true
        if latestReport == nil {
            for tile in tileCards.values {
                tile.setSkeleton(true, animated: false)
            }
        }
        fetchGeneration += 1
        let gen = fetchGeneration
        refreshButton.setBusy(true, available: true)
        errorBannerBox.isHidden = true

        let reqRange = currentRangeKey
        let reqAccountId = selectedAccountId
        let reqEnvironmentId = selectedEnvironmentId
        let reqLocale = L10n.shared.currentLocale
        let payload: [String: Any] = [
            "command": "insights_summary",
            "range": reqRange,
            "accountId": reqAccountId,
            "environmentId": reqEnvironmentId,
            "force": force
        ]
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, gen == self.fetchGeneration else { return }
                self.loading = false
                switch result {
                case .success(let value):
                    self.refreshButton.setBusy(false, available: true)
                    guard let report = value["report"] as? [String: Any] else {
                        for tile in self.tileCards.values where tile.isSkeleton {
                            tile.setSkeleton(false, animated: false)
                        }
                        return
                    }
                    self.lastFailedAt = .distantPast
                    self.lastFetchedAt = Date()
                    self.latestReport = report
                    self.committedScope = CommittedInsightsScope(
                        range: reqRange,
                        accountId: reqAccountId,
                        environmentId: reqEnvironmentId,
                        snapshotId: report["snapshot_id"] as? String
                    )
                    self.app.cacheInsightsBootstrapReport(
                        report,
                        range: reqRange,
                        accountId: reqAccountId,
                        environmentId: reqEnvironmentId,
                        locale: reqLocale
                    )
                    self.errorBannerBox.isHidden = true
                    self.applyReport(report)
                    if let sheet = self.detailSheet,
                       sheet.range == reqRange,
                       sheet.accountId == reqAccountId,
                       sheet.environmentId == reqEnvironmentId,
                       let cards = report["cards"] as? [String: Any],
                       let updatedCard = cards[sheet.cardId] as? [String: Any] {
                        sheet.syncFromCommittedReport(
                            card: updatedCard,
                            snapshotId: report["snapshot_id"] as? String
                        )
                    }
                case .failure(let error):
                    self.refreshButton.setBusy(false, available: self.app.reachable)
                    self.lastFailedAt = Date()
                    if self.latestReport == nil && !self.app.reachable && self.app.bridge.isOwnedProcessRunning {
                        // 后端冷启动尚未完成监听：保持骨架等待服务就绪后由 update() 立即补拉，不闪现无意义错误
                        for tile in self.tileCards.values where !tile.isSkeleton {
                            tile.setSkeleton(true, animated: false)
                        }
                        self.errorBannerBox.isHidden = true
                        return
                    }
                    for tile in self.tileCards.values where tile.isSkeleton {
                        tile.setSkeleton(false, animated: false)
                    }
                    let errMsg = self.app.maskSensitiveText(error.localizedDescription)
                    self.errorBannerLabel.stringValue = L10n.t(
                        "insights.ui.error_banner",
                        ["error": errMsg],
                        fallback: "读取本地洞察失败：\(errMsg)"
                    )
                    self.errorBannerBox.isHidden = false
                    if let sheet = self.detailSheet,
                       sheet.range == reqRange,
                       sheet.accountId == reqAccountId,
                       sheet.environmentId == reqEnvironmentId {
                        sheet.notifySnapshotRefreshFailed(errorMessage: errMsg)
                    }
                }
            }
        }
    }

    func applyReport(_ report: [String: Any]) {
        let groups = parseCardGroups(from: report)
        rebuildBentoLayout(groups: groups)

        if let cards = report["cards"] as? [String: Any] {
            for (id, tile) in tileCards {
                if let card = cards[id] as? [String: Any] {
                    tile.apply(card: card)
                }
            }
        }

        app.syncUsageEnvironmentsFromReport(report)
        availableAccounts = UsageFilterSupport.extractAvailableAccounts(from: report)
        rebuildAccountPopup()

        let filters = report["filters"] as? [String: Any]
        let hasSshFlag = (filters?["has_ssh_data"] as? Bool) == true
        availableEnvironments = UsageFilterSupport.extractAvailableEnvironments(from: report)
        let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: report)
        rebuildEnvironmentPill(breakdown: breakdown, hasSshFlag: hasSshFlag)

        let availability = report["data_availability"] as? String ?? "complete"
        if availability == "historical_only" {
            errorBannerLabel.stringValue = L10n.t(
                "insights.ui.historical_only_notice",
                fallback: "实时扫描暂不可用，当前仅展示已持久化历史账本。"
            )
            errorBannerBox.isHidden = false
        } else {
            errorBannerBox.isHidden = true
        }
    }

    func refreshPrivacyMaskState() {
        rebuildAccountPopup()
        let breakdown = latestReport.flatMap { UsageFilterSupport.extractEnvironmentBreakdown(from: $0) }
        let filters = latestReport?["filters"] as? [String: Any]
        let hasSshFlag = (filters?["has_ssh_data"] as? Bool) == true
        rebuildEnvironmentPill(breakdown: breakdown, hasSshFlag: hasSshFlag)
        if let annualSheet {
            annualSheet.updateScopeLabel(
                sanitizedFilterScopeLabel(
                    includeRange: false,
                    accountId: annualSheet.accountId,
                    environmentId: annualSheet.environmentId
                )
            )
        }
        if let detailSheet {
            detailSheet.updateScopeLabel(
                sanitizedFilterScopeLabel(
                    includeRange: true,
                    rangeKey: detailSheet.range,
                    accountId: detailSheet.accountId,
                    environmentId: detailSheet.environmentId
                )
            )
        }
    }

    func scopeAccountTitles() -> (selected: String?, others: [String]) {
        let items = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all" && id != "unattributed"
        }
        let selected = items.first { ($0.representedObject as? String) == selectedAccountId }?.title
        let others = items.filter { ($0.representedObject as? String) != selectedAccountId }.map(\.title)
        return (selected, others)
    }

    func currentEnvironmentShortLabel() -> String {
        UsagePage.scopeEnvironmentShortLabel(environmentPill.displayTitle)
    }

    func syncScopeButton() {
        let envVisible = hasRemoteEnvironment && !environmentPill.isHidden
        let realAccountCount = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all" && id != "unattributed"
        }.count
        let accountVisible = realAccountCount > 1 || selectedAccountId != "all"
        scopeButton.isHidden = !(envVisible || accountVisible)

        let titles = scopeAccountTitles()
        let accountShort: String? = (selectedAccountId == "all") ? nil
            : titles.selected.map { UsagePage.scopeAccountShortLabel($0, others: titles.others) }
        let envActive = envVisible && !EnvironmentScope(rawEnvironmentId: selectedEnvironmentId).isAll
        let nextTitle: String
        if envVisible {
            scopeButton.iconName = "square.3.layers.3d"
            let envTitle = currentEnvironmentShortLabel()
            nextTitle = accountShort.map { "\(envTitle) · \($0)" } ?? envTitle
        } else {
            scopeButton.iconName = "person.crop.circle"
            nextTitle = accountShort ?? L10n.t("usage.scope.all_accounts_short", fallback: "全部账号")
        }
        if scopeButton.title != nextTitle { scopeButton.title = nextTitle }
        scopeButton.isActiveState = envActive || selectedAccountId != "all"
        scopeButton.setAccessibilityLabel(L10n.t("insights.ui.filter_scope_a11y", fallback: "按环境与账号筛选洞察"))
        scopeButton.setAccessibilityValue(nextTitle)
    }

    func buildScopeMenu() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let envVisible = hasRemoteEnvironment && !environmentPill.isHidden
        let realAccountCount = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all" && id != "unattributed"
        }.count
        let accountVisible = realAccountCount > 1 || selectedAccountId != "all"

        if envVisible {
            if accountVisible {
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.environment", fallback: "环境")))
            }
            let envMenu = environmentPill.buildMenu()
            let envItems = envMenu.items
            envMenu.removeAllItems()
            for item in envItems {
                if item.representedObject is String {
                    item.target = self
                    item.action = #selector(scopeEnvironmentItemSelected(_:))
                    item.isEnabled = true
                }
                menu.addItem(item)
            }
        }
        if accountVisible {
            if envVisible {
                menu.addItem(.separator())
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.account", fallback: "账号")))
            }
            for (idx, source) in (accountPopup.menu?.items ?? []).enumerated() where !source.isSeparatorItem {
                let item = NSMenuItem(title: source.title, action: #selector(scopeAccountItemSelected(_:)), keyEquivalent: "")
                item.target = self
                item.tag = idx
                item.representedObject = source.representedObject
                item.isEnabled = true
                item.state = (accountPopup.indexOfSelectedItem == idx) ? .on : .off
                menu.addItem(item)
            }
        }
        return menu
    }

    @objc func showScopeMenu() {
        let menu = buildScopeMenu()
        guard !menu.items.isEmpty else { return }
        Design.popUpMenu(menu, below: scopeButton)
    }

    @objc func scopeEnvironmentItemSelected(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        environmentPill.selectItem(id: id, notify: true)
        syncScopeButton()
    }

    @objc func scopeAccountItemSelected(_ sender: NSMenuItem) {
        guard sender.tag >= 0, sender.tag < accountPopup.numberOfItems else { return }
        accountPopup.selectItem(at: sender.tag)
        accountChanged()
    }

    func rebuildAccountPopup() {
        let normalizedAcc = UsageFilterSupport.syncAccountPopup(
            accountPopup,
            accounts: availableAccounts,
            cachedAccounts: app.cachedAccounts,
            selectedId: selectedAccountId,
            allTitle: L10n.t("usage.account.all", fallback: "全部账号"),
            maxWidth: 210,
            fitsSelectedTitleOnly: true
        )
        if selectedAccountId == "unattributed"
            || (!(availableAccounts.isEmpty && app.cachedAccounts.isEmpty) && normalizedAcc != selectedAccountId) {
            selectedAccountId = normalizedAcc
            app.insightsSelectedAccount = normalizedAcc
        }
        syncScopeButton()
    }

    func rebuildEnvironmentPill(breakdown: [String: Any]?, hasSshFlag: Bool) {
        let hasSsh = hasSshFlag
            || UsageFilterSupport.hasSshEnvironment(environments: availableEnvironments, breakdown: breakdown)
            || !app.canonicalAllEnvironments(includeLocal: false, includeHistorical: true).isEmpty
        hasRemoteEnvironment = hasSsh
        if selectedEnvironmentId == "ssh" || (!hasSsh && selectedEnvironmentId != "all") {
            selectedEnvironmentId = "all"
            app.insightsSelectedEnvironment = "all"
        }
        let items = UsageFilterSupport.resolvedEnvironmentPillItems(
            app: app,
            environments: availableEnvironments,
            breakdown: breakdown,
            selectedEnvironmentId: selectedEnvironmentId
        )
        environmentPillItems = items
        let selectedScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        environmentPill.update(items: items, selectedScope: selectedScope)
        if !items.contains(where: { $0.id == selectedEnvironmentId }) && selectedEnvironmentId != "all" {
            selectedEnvironmentId = "all"
            app.insightsSelectedEnvironment = "all"
            environmentPill.update(items: items, selectedScope: .all)
        }
        syncScopeButton()
    }
}
