import Cocoa
import QuartzCore

extension InsightsPage {

    var isCommittedScopeStale: Bool {
        guard latestReport != nil, let scope = committedScope else { return false }
        return scope.range != currentRangeKey
            || scope.accountId != selectedAccountId
            || scope.environmentId != selectedEnvironmentId
    }

    func renderErrorBanner() {
        let actionTitle = app.reachable
            ? L10n.t("insights.ui.retry", fallback: "重试")
            : L10n.t("common.reconnect", fallback: "重新连接")
        if errorRetryButton.title != actionTitle {
            errorRetryButton.title = actionTitle
            errorRetryButton.setAccessibilityLabel(actionTitle)
            errorRetryButton.invalidateIntrinsicContentSize()
        }
        if let rawErr = bannerErrorRaw?.trimmingCharacters(in: .whitespacesAndNewlines), !rawErr.isEmpty {
            let maskedErr = app.maskSensitiveText(rawErr)
            if isCommittedScopeStale,
               let scope = committedScope,
               let scopeText = sanitizedFilterScopeLabel(
                   includeRange: true,
                   rangeKey: scope.range,
                   accountId: scope.accountId,
                   environmentId: scope.environmentId
               ) {
                errorBannerLabel.stringValue = L10n.t(
                    "insights.ui.error_banner_stale_scope",
                    ["scope": scopeText, "error": maskedErr],
                    fallback: "读取本地洞察失败（当前仍显示：\(scopeText)）：\(maskedErr)"
                )
            } else {
                errorBannerLabel.stringValue = L10n.t(
                    "insights.ui.error_banner",
                    ["error": maskedErr],
                    fallback: "读取本地洞察失败：\(maskedErr)"
                )
            }
            errorBannerBox.isHidden = false
            return
        }
        if isShowingHistoricalOnlyNotice {
            errorBannerLabel.stringValue = L10n.t(
                "insights.ui.historical_only_notice",
                fallback: "实时扫描暂不可用，当前仅展示已持久化历史账本。"
            )
            errorBannerBox.isHidden = false
            return
        }
        errorBannerBox.isHidden = true
    }

    func fetch(force: Bool) {
        let canAttempt = app.reachable || app.bridge.isOwnedProcessRunning
        guard canAttempt else {
            let offlineMsg = L10n.t("backend.error.not_connected", fallback: "后台尚未连接。请稍候，或点击重新连接。")
            if latestReport == nil {
                for tile in tileCards.values where !tile.isSkeleton {
                    tile.setSkeleton(true, animated: false)
                }
                bannerErrorRaw = offlineMsg
            } else {
                bannerErrorRaw = (force || isCommittedScopeStale) ? offlineMsg : nil
            }
            refreshButton.setBusy(false, available: false)
            renderErrorBanner()
            detailSheet?.notifySnapshotRefreshFailed(errorMessage: offlineMsg)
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
        bannerErrorRaw = nil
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
                        self.lastFailedAt = Date()
                        let missingErr = L10n.t("common.action_incomplete", fallback: "未能刷新最新快照，请重试")
                        for tile in self.tileCards.values where tile.isSkeleton {
                            tile.setSkeleton(false, animated: false)
                        }
                        self.bannerErrorRaw = missingErr
                        self.renderErrorBanner()
                        self.detailSheet?.notifySnapshotRefreshFailed(errorMessage: missingErr)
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
                    self.bannerErrorRaw = nil
                    self.applyReport(report)
                    if let sheet = self.detailSheet {
                        if sheet.range == reqRange,
                           sheet.accountId == reqAccountId,
                           sheet.environmentId == reqEnvironmentId,
                           let cards = report["cards"] as? [String: Any],
                           let updatedCard = cards[sheet.cardId] as? [String: Any] {
                            sheet.syncFromCommittedReport(
                                card: updatedCard,
                                snapshotId: report["snapshot_id"] as? String
                            )
                        } else {
                            sheet.notifySnapshotRefreshFailed(
                                errorMessage: L10n.t("common.action_incomplete", fallback: "当前筛选范围已变化，请重新打开卡片后再导出")
                            )
                        }
                    }
                case .failure(let error):
                    self.refreshButton.setBusy(false, available: self.app.reachable)
                    self.lastFailedAt = Date()
                    let errMsg = self.app.maskSensitiveText(error.localizedDescription)
                    if self.latestReport == nil && !self.app.reachable && self.app.bridge.isOwnedProcessRunning {
                        // 后端冷启动尚未完成监听：保持骨架等待服务就绪后由 update() 立即补拉，不闪现无意义错误
                        for tile in self.tileCards.values where !tile.isSkeleton {
                            tile.setSkeleton(true, animated: false)
                        }
                        self.bannerErrorRaw = nil
                        self.renderErrorBanner()
                        self.detailSheet?.notifySnapshotRefreshFailed(errorMessage: errMsg)
                        return
                    }
                    for tile in self.tileCards.values where tile.isSkeleton {
                        tile.setSkeleton(false, animated: false)
                    }
                    self.bannerErrorRaw = error.localizedDescription
                    self.renderErrorBanner()
                    self.detailSheet?.notifySnapshotRefreshFailed(errorMessage: errMsg)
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
        bannerErrorRaw = nil
        isShowingHistoricalOnlyNotice = (availability == "historical_only")
        renderErrorBanner()
    }

    func refreshPrivacyMaskState() {
        rebuildAccountPopup()
        let breakdown = latestReport.flatMap { UsageFilterSupport.extractEnvironmentBreakdown(from: $0) }
        let filters = latestReport?["filters"] as? [String: Any]
        let hasSshFlag = (filters?["has_ssh_data"] as? Bool) == true
        rebuildEnvironmentPill(breakdown: breakdown, hasSshFlag: hasSshFlag)
        renderErrorBanner()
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

    func syncScopeButton() {
        let envVisible = hasRemoteEnvironment && !environmentPill.isHidden
        let accountVisible = UsageFilterSupport.shouldShowAccountScope(
            in: accountPopup,
            selectedAccountId: selectedAccountId
        )
        scopeButton.isHidden = !(envVisible || accountVisible)
        UsageFilterSupport.syncScopeButton(
            scopeButton,
            environmentPill: environmentPill,
            accountPopup: accountPopup,
            envVisible: envVisible,
            selectedEnvironmentId: selectedEnvironmentId,
            selectedAccountId: selectedAccountId,
            accessibilityLabel: L10n.t("insights.ui.filter_scope_a11y", fallback: "按环境与账号筛选洞察")
        )
    }

    func buildScopeMenu() -> NSMenu {
        let envVisible = hasRemoteEnvironment && !environmentPill.isHidden
        let accountVisible = UsageFilterSupport.shouldShowAccountScope(
            in: accountPopup,
            selectedAccountId: selectedAccountId
        )
        return UsageFilterSupport.buildScopeMenu(
            environmentPill: environmentPill,
            accountPopup: accountPopup,
            envVisible: envVisible,
            accountVisible: accountVisible,
            target: self,
            environmentAction: #selector(scopeEnvironmentItemSelected(_:)),
            accountAction: #selector(scopeAccountItemSelected(_:))
        )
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
