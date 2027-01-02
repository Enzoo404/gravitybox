import Cocoa

extension MenuPanelController {
    func performWithoutAnimation(updateSize: Bool = true, animateSize: Bool = false, _ block: () -> Void) {
        let savedOrigin = contentScroll.contentView.bounds.origin
        NSAnimationContext.beginGrouping()
        NSAnimationContext.current.duration = 0
        NSAnimationContext.current.allowsImplicitAnimation = false
        block()
        if updateSize {
            updatePreferredPanelSize(animate: animateSize)
        }
        let maxY = max(0, documentContainer.bounds.height - contentScroll.contentView.bounds.height)
        let clampedY = max(0, min(savedOrigin.y, maxY))
        if abs(contentScroll.contentView.bounds.origin.y - clampedY) > 0.5 {
            contentScroll.contentView.scroll(to: NSPoint(x: 0, y: clampedY))
            contentScroll.reflectScrolledClipView(contentScroll.contentView)
        }
        contentScroll.refreshScrollEdgeFeather()
        NSAnimationContext.endGrouping()
    }

    // MARK: - Lifecycle & Tab Switching

    func panelWillOpen() {
        let _ = self.view
        trendChart.resetHoverState()
        quotaPrivacyEyeButton.resetInteractionState()
        accountsPrivacyEyeButton.resetInteractionState()
        showHistoricalQuotaFallbackNotice = false
        usageEnvFallbackNotice = nil
        let cfgTab = max(0, min(2, app.configuration?.value.menuSelectedTab ?? selectedTab))
        let cfgPeriod = max(0, min(3, app.configuration?.value.menuUsagePeriod ?? selectedPeriod))
        let cfgEnvRaw = (app.configuration?.value.menuUsageEnvironmentId ?? app.usageFilterScope.rawEnvironmentId).trimmingCharacters(in: .whitespacesAndNewlines)
        let cfgDim: MenuTrendChartView.Dimension = (app.configuration?.value.menuTrendMetric == "requests") ? .requests : .tokens
        selectedTab = cfgTab
        selectedPeriod = cfgPeriod
        let resolvedEnv = cfgEnvRaw.isEmpty ? "all" : cfgEnvRaw
        selectedEnvironmentId = resolvedEnv
        app.setUsageFilterScope(EnvironmentScope(rawEnvironmentId: resolvedEnv), persist: false, syncOverview: false, syncUsagePage: false, syncMenuPanel: false)
        selectedChartDimension = cfgDim
        tabSelector.setSelected(selectedTab)
        periodSelector.setSelected(selectedPeriod)
        chartDimensionToggle.setSelected(selectedChartDimension == .requests ? 1 : 0)
        trendChart.dimension = selectedChartDimension
        applyActiveTabVisibility(resetScroll: true)
        performWithoutAnimation(updateSize: true, animateSize: false) {
            syncFromAssistant(updateSize: false)
        }
        ensureDataForActiveTab(force: false)
    }

    func panelDidClose() {
        showHistoricalQuotaFallbackNotice = false
        usageEnvFallbackNotice = nil
        trendChart.stopAnimation()
        quotaPrivacyEyeButton.resetInteractionState()
        accountsPrivacyEyeButton.resetInteractionState()
    }

    func selectTab(_ index: Int, persist: Bool = true) {
        let prevTab = selectedTab
        let clamped = max(0, min(2, index))
        selectedTab = clamped
        tabSelector.setSelected(clamped)
        trendChart.resetHoverState()
        quotaPrivacyEyeButton.resetInteractionState()
        accountsPrivacyEyeButton.resetInteractionState()
        if persist, app.configuration?.value.menuSelectedTab != clamped {
            app.configuration?.value.menuSelectedTab = clamped
            app.scheduleConfigurationSave()
        }
        if prevTab != clamped {
            isTransitioningTab = true
            let fellBackFromHistorical = app.syncMenuTabEnvironmentTransition(from: prevTab, to: clamped)
            showHistoricalQuotaFallbackNotice = (clamped == 1) && fellBackFromHistorical
            if clamped == 0 {
                let syncedEnv = app.usageFilterScope.rawEnvironmentId
                if syncedEnv != selectedEnvironmentId {
                    selectedEnvironmentId = syncedEnv
                    renderedUsageSnapshotKey = ""
                    renderedUsageModelKey = ""
                }
            }
            isTransitioningTab = false
        }
        let shouldAnimate = Design.shouldAnimate(in: view) && app.isMenuPanelShown
        if shouldAnimate {
            applyActiveTabVisibility(resetScroll: true)
            syncFromAssistant(updateSize: false, animateContextPill: true)
            updatePreferredPanelSize(animate: true)
            let activeRoot: NSView = selectedTab == 0 ? usageRoot : (selectedTab == 1 ? quotaRoot : accountsRoot)
            activeRoot.wantsLayer = true
            let slideOffset: CGFloat = clamped > prevTab ? 16.0 : (clamped < prevTab ? -16.0 : 0.0)
            activeRoot.alphaValue = 0.0
            activeRoot.layer?.transform = CATransform3DMakeTranslation(slideOffset, 0, 0)
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.20
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                activeRoot.animator().alphaValue = 1.0
                activeRoot.layer?.transform = CATransform3DIdentity
            }
        } else {
            applyActiveTabVisibility(resetScroll: true)
            performWithoutAnimation(updateSize: true, animateSize: false) {
                syncFromAssistant(updateSize: false)
                let activeRoot: NSView = selectedTab == 0 ? usageRoot : (selectedTab == 1 ? quotaRoot : accountsRoot)
                activeRoot.alphaValue = 1.0
                activeRoot.layer?.transform = CATransform3DIdentity
            }
        }
        ensureDataForActiveTab(force: false)
    }

    func selectPeriod(_ index: Int, persist: Bool = true) {
        let clamped = max(0, min(3, index))
        usageEnvFallbackNotice = nil
        selectedPeriod = clamped
        periodSelector.setSelected(clamped)
        if persist, app.configuration?.value.menuUsagePeriod != clamped {
            app.configuration?.value.menuUsagePeriod = clamped
            app.scheduleConfigurationSave()
        }
        renderedUsageSnapshotKey = ""
        renderedUsageModelKey = ""
        performWithoutAnimation(updateSize: true, animateSize: app.isMenuPanelShown) {
            syncUsageTabFromCache()
        }
        let periodKey = Self.periods[clamped]
        if app.reachable {
            app.fetchUsageSummary(period: periodKey, environmentId: selectedEnvironmentId, force: false)
        }
    }

    func selectUsageEnvironment(_ environmentId: String, persist: Bool = true) {
        applyUsageEnvironmentSelection(environmentId, persist: persist, fetchAndSync: true)
    }

    func applyUsageEnvironmentSelection(_ environmentId: String, persist: Bool, fetchAndSync: Bool) {
        let trimmed = environmentId.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.isEmpty ? "all" : trimmed
        usageEnvFallbackNotice = nil
        let scope = EnvironmentScope(rawEnvironmentId: normalized)
        app.setUsageFilterScope(scope, persist: persist, syncOverview: false, syncUsagePage: false, syncMenuPanel: false)
        guard normalized != selectedEnvironmentId else { return }
        selectedEnvironmentId = normalized
        renderedUsageSnapshotKey = ""
        renderedUsageModelKey = ""
        guard fetchAndSync else { return }
        performWithoutAnimation(updateSize: true, animateSize: app.isMenuPanelShown) {
            syncUsageTabFromCache()
            syncHeaderRefreshState()
            syncTopContextPill(animate: false)
        }
        let periodKey = Self.periods[selectedPeriod]
        if app.reachable {
            app.fetchUsageSummary(period: periodKey, environmentId: normalized, force: false)
        }
    }

    func selectChartDimension(_ dimension: MenuTrendChartView.Dimension, persist: Bool = true) {
        selectedChartDimension = dimension
        chartDimensionToggle.setSelected(dimension == .requests ? 1 : 0)
        trendChart.dimension = dimension
        if persist, app.configuration?.value.menuTrendMetric != dimension.rawValue {
            app.configuration?.value.menuTrendMetric = dimension.rawValue
            app.scheduleConfigurationSave()
        }
        renderedUsageSnapshotKey = ""
        performWithoutAnimation(updateSize: true, animateSize: app.isMenuPanelShown) {
            syncUsageTabFromCache()
        }
    }

    @objc func toggleAllModelsPressed() {
        showAllModels.toggle()
        renderedUsageModelKey = ""
        if Design.shouldAnimate(in: view) && app.isMenuPanelShown {
            performWithoutAnimation(updateSize: false) {
                syncUsageTabFromCache()
            }
            updatePreferredPanelSize(animate: true)
        } else {
            performWithoutAnimation(updateSize: true, animateSize: false) {
                syncUsageTabFromCache()
            }
        }
    }

    func applyActiveTabVisibility(resetScroll: Bool = false) {
        usageRoot.isHidden = (selectedTab != 0)
        quotaRoot.isHidden = (selectedTab != 1)
        accountsRoot.isHidden = (selectedTab != 2)
        if headerRefreshButton.iconOnly {
            if !headerRefreshButton.title.isEmpty {
                headerRefreshButton.title = ""
            }
            headerRefreshButton.setAccessibilityLabel(L10n.t("common.refresh", fallback: "刷新"))
        } else {
            headerRefreshButton.title = L10n.t("common.refresh", fallback: "刷新")
        }
        headerRefreshButton.toolTip = nil
        switch selectedTab {
        case 0:
            openMainBtn.title = L10n.t("menu_panel.footer.open_usage", fallback: "打开用量页 ↗")
        case 1:
            openMainBtn.title = L10n.t("menu_panel.footer.open_overview", fallback: "打开总览页 ↗")
        default:
            openMainBtn.title = L10n.t("menu_panel.footer.open_accounts", fallback: "打开账号页 ↗")
        }
        updateSeasonalAnnualDotVisibility()
        if resetScroll {
            contentScroll.contentView.scroll(to: .zero)
            contentScroll.reflectScrolledClipView(contentScroll.contentView)
        }
    }

    /// D11: 12 月至次年 1 月 20 日季节窗口且用户尚未查看当年年度回顾时，在底部入口旁展示克制的静态小圆点（零弹窗、零推送）。
    func updateSeasonalAnnualDotVisibility() {
        guard InsightsPage.annualReportEntryEnabled else {
            seasonalAnnualDot.isHidden = true
            return
        }
        let cal = Calendar.current
        let now = Date()
        let month = cal.component(.month, from: now)
        let day = cal.component(.day, from: now)
        let inSeasonalWindow = month == 12 || (month == 1 && day <= 20)
        let currentYear = cal.component(.year, from: now)
        let reportYear = (month == 1 && day <= 20) ? (currentYear - 1) : currentYear
        let seenYear = UserDefaults.standard.integer(forKey: "gravitybox.annualReportSeenYear")
        let dismissedYear = UserDefaults.standard.integer(forKey: "gravitybox.annualReportDismissedYear")
        let showDot = inSeasonalWindow && seenYear != reportYear && dismissedYear != reportYear
        seasonalAnnualDot.isHidden = !showDot
        if showDot {
            let tip = L10n.t("insights.ui.annual_entry_year", ["year": "\(reportYear)"], fallback: "\(reportYear) 年度回顾")
            seasonalAnnualDot.setAccessibilityLabel(tip)
            seasonalAnnualDot.refreshTint()
        }
    }

    @objc func openInsightsFromSeasonalDot() {
        guard InsightsPage.annualReportEntryEnabled else { return }
        app.closeMenuPopover(animated: false)
        app.selectPage(3)
    }

    func ensureDataForActiveTab(force: Bool) {
        guard app.reachable else { return }
        let revisionChanged = !app.statusValue.accountsRevision.isEmpty && app.statusValue.accountsRevision != app.lastFetchedAccountsRevision
        let accountListStale = app.lastAccountListFetchAt != .distantPast && Date().timeIntervalSince(app.lastAccountListFetchAt) >= 15.0
        let needsAccountSync = app.cachedAccounts.isEmpty || app.bootstrappedAccounts || revisionChanged || accountListStale
        switch selectedTab {
        case 0:
            let periodKey = Self.periods[selectedPeriod]
            app.fetchUsageSummary(period: periodKey, environmentId: selectedEnvironmentId, force: force)
        case 1:
            if let host = app.selectedMenuQuotaHost() {
                if force {
                    let key = host.primaryRemoteKey.isEmpty ? nil : host.primaryRemoteKey
                    app.refreshRemoteQuota(remoteKey: key, environmentId: host.environmentId)
                }
            } else if app.cachedAccounts.isEmpty || app.bootstrappedAccounts {
                app.fetchAccountList(notifyPage: true)
            } else if force {
                if let active = app.resolvedMenuAccount(), let id = active["id"] as? String, !id.isEmpty {
                    app.refreshSingleAccountQuota(id: id)
                } else {
                    app.refreshAccountQuotas()
                }
            } else {
                if needsAccountSync {
                    app.fetchAccountList(notifyPage: true)
                }
                if let active = app.resolvedMenuAccount(), QuotaPresentation.contract(active).hasOverdueKnownWindow() {
                    app.triggerResetOverdueRefreshIfNeeded(for: active)
                }
            }
        default:
            if app.cachedAccounts.isEmpty || app.bootstrappedAccounts {
                app.fetchAccountList(notifyPage: true)
            } else if force {
                app.refreshAccountQuotas()
            } else if needsAccountSync {
                app.fetchAccountList(notifyPage: true)
            }
            app.refreshRecommendedAccountIfNeeded(force: force)
        }
    }

    func refreshCurrentTab() {
        if !app.reachable {
            app.refresh()
            return
        }
        ensureDataForActiveTab(force: true)
    }

    @objc func refreshPressed() {
        refreshCurrentTab()
    }

    @objc func morePressed() {
        if let panel = view.window as? MenuFloatingPanel, !panel.isKeyWindow {
            panel.makeKey()
        }
        let menu = app.buildMoreMenu()
        Design.popUpMenu(menu, below: moreButton)
    }

    @objc func openAntigravityFromFooter() {
        app.closeMenuPopover()
        app.openAntigravity()
    }

    @objc func safeRelaunchAntigravityFromBanner() {
        app.closeMenuPopover()
        app.safeRelaunchAntigravityForDebug()
    }

    func syncDebugPortBanner() {
        let showBanner = app.statusValue.mode == "debug-port-missing"
        let inFlight = app.isSafeRelaunchInFlight
        debugPortTitleLabel.stringValue = L10n.t("status.debug_port_missing", fallback: "未开启调试端口")
        debugPortBodyLabel.stringValue = L10n.t("debug_port_missing.banner_body", fallback: "未带调试端口运行，请安全重启以连接；建议通过 GravityBox 启动 Antigravity。")
        let btnTitle = inFlight
            ? L10n.t("assistant.safe_relaunch_busy", fallback: "正在安全重启…")
            : L10n.t("assistant.safe_relaunch_btn", fallback: "安全重启以连接")
        safeRelaunchBtn.title = btnTitle
        safeRelaunchBtn.setAccessibilityLabel(btnTitle)
        safeRelaunchBtn.isEnabled = !inFlight
        safeRelaunchBtn.toolTip = nil
        debugPortBannerBox.isHidden = !showBanner
        safeRelaunchBtn.isHidden = !showBanner
    }

    @objc func openMainFromFooter() {
        let scope: EnvironmentScope = selectedTab == 1
            ? app.activeNodeScope
            : EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        app.openMainWindowFromMenuPanel(
            tab: selectedTab,
            scope: scope,
            usagePeriod: selectedPeriod
        )
    }

    func setTopContextControlsVisible(_ visible: Bool, animated: Bool) {
        contextPillTransitionEpoch += 1
        let epoch = contextPillTransitionEpoch
        let shouldAnimate = animated && Design.shouldAnimate(in: view) && app.isMenuPanelShown
        if visible {
            headerContextDivider.isHidden = false
            contextPill.isHidden = false
            contextPill.isEnabled = true
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0
                ctx.allowsImplicitAnimation = false
                headerContextDivider.animator().alphaValue = 1.0
                contextPill.animator().alphaValue = 1.0
            }
            headerContextDivider.alphaValue = 1.0
            contextPill.alphaValue = 1.0
        } else {
            if shouldAnimate && (!headerContextDivider.isHidden || !contextPill.isHidden) {
                NSAnimationContext.runAnimationGroup({ ctx in
                    ctx.duration = 0.12
                    ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
                    self.headerContextDivider.animator().alphaValue = 0.0
                    self.contextPill.animator().alphaValue = 0.0
                }, completionHandler: { [weak self] in
                    DispatchQueue.main.async {
                        guard let self, self.contextPillTransitionEpoch == epoch else { return }
                        self.headerContextDivider.isHidden = true
                        self.contextPill.isHidden = true
                        self.headerContextDivider.alphaValue = 1.0
                        self.contextPill.alphaValue = 1.0
                    }
                })
            } else {
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0
                    ctx.allowsImplicitAnimation = false
                    headerContextDivider.animator().alphaValue = 1.0
                    contextPill.animator().alphaValue = 1.0
                }
                headerContextDivider.alphaValue = 1.0
                contextPill.alphaValue = 1.0
                headerContextDivider.isHidden = true
                contextPill.isHidden = true
            }
        }
    }

    func syncTopContextPill(animate: Bool = false) {
        guard isViewLoaded else { return }
        switch selectedTab {
        case 0:
            let periodKey = Self.periods[selectedPeriod]
            let report = app.cachedUsageReportsByPeriod[currentUsageCacheKey] ?? app.cachedUsageReportsByPeriod[periodKey]
            let reportEnvs = report.map { UsageFilterSupport.extractAvailableEnvironments(from: $0) } ?? []
            let envs = reportEnvs.isEmpty ? lastKnownUsageEnvironments : reportEnvs
            let breakdown = report.flatMap { UsageFilterSupport.extractEnvironmentBreakdown(from: $0) } ?? lastKnownUsageBreakdown
            let hasUsageSsh = UsageFilterSupport.hasSshEnvironment(environments: envs, breakdown: breakdown)

            var items = app.buildContextPillItems(includeAll: true, includeHistorical: true, includeSharePct: true)
            let existingRemoteIds = Set(items.filter { $0.kind == .ssh }.map(\.id))
            if !envs.isEmpty {
                let hosts = app.canonicalRemoteHosts()
                var hostById: [String: CanonicalHostEnvironment] = [:]
                for h in hosts { hostById[h.environmentId] = h }
                let sshCountInEnvs = envs.filter {
                    let id = ($0["id"] as? String) ?? ""
                    let kind = ($0["kind"] as? String) ?? ""
                    return id != "all" && id != "local" && (kind == "ssh" || id.hasPrefix("ssh:") || id.hasPrefix("host:"))
                }.count
                for env in envs {
                    guard let rawId = env["id"] as? String else { continue }
                    let id = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !id.isEmpty, id != "all", id != "local", !existingRemoteIds.contains(id) else { continue }
                    let kindStr = (env["kind"] as? String) ?? ""
                    guard kindStr == "ssh" || id.hasPrefix("ssh:") || id.hasPrefix("host:") else { continue }
                    let rawHost = ((env["host_label"] as? String)
                        ?? (env["hostLabel"] as? String)
                        ?? (env["label"] as? String)
                        ?? id).trimmingCharacters(in: .whitespacesAndNewlines)
                    let cleanHost = SshEnvironmentResolver.displayHostLabel(
                        rawHost,
                        environmentId: id,
                        masked: AccountIdentity.isPrivacyMaskEnabled
                    )
                    let liveHost = hostById[id]
                    let online = (env["online"] as? Bool) ?? true
                    let rawState = env["state"] as? String
                    let state: SshHostState = liveHost?.state
                        ?? (rawState.map { SshHostState(rawSessionState: $0) } ?? (online ? .online : .historicalOnly))
                    let shareText = UsageFilterSupport.sshSharePercentText(
                        for: id,
                        environments: envs,
                        breakdown: breakdown,
                        sshCount: max(1, sshCountInEnvs)
                    )
                    items.append(EnvironmentContextPill.Item(
                        scope: .remote(environmentId: id),
                        hostLabel: cleanHost.isEmpty ? id : cleanHost,
                        state: state,
                        windowCount: liveHost?.windowCount ?? ((env["windowCount"] as? Int) ?? 1),
                        email: liveHost?.email.isEmpty == false ? liveHost?.email : nil,
                        secondaryText: shareText
                    ))
                }
            }
            let currentScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
            if case .remote(let envId) = currentScope,
               !items.contains(where: { $0.scope == currentScope }) {
                let cleanSel = SshEnvironmentResolver.displayHostLabel(
                    envId,
                    environmentId: envId,
                    masked: AccountIdentity.isPrivacyMaskEnabled
                )
                items.append(EnvironmentContextPill.Item(
                    scope: currentScope,
                    hostLabel: cleanSel,
                    state: .offlineRecent,
                    windowCount: 0
                ))
            }
            let hasAnySsh = items.contains { $0.kind == .ssh } || hasUsageSsh || currentScope.isRemote
            if hasAnySsh {
                contextPill.update(items: items, selectedScope: currentScope, isActive: !currentScope.isAll)
                setTopContextControlsVisible(!contextPill.isHidden, animated: animate)
            } else {
                contextPill.update(items: items, selectedScope: .all, isActive: false)
                setTopContextControlsVisible(false, animated: animate)
            }

        case 1:
            let items = app.buildContextPillItems(includeAll: false, includeHistorical: false, includeSharePct: false)
            let selectedScope: EnvironmentScope = app.selectedMenuQuotaHost().map { .remote(environmentId: $0.environmentId) } ?? .local
            contextPill.update(items: items, selectedScope: selectedScope, isActive: selectedScope.isRemote)
            setTopContextControlsVisible(!contextPill.isHidden, animated: animate)

        default:
            setTopContextControlsVisible(false, animated: animate)
        }
    }

    @objc func openAccountsFromQuotaEmpty() {
        app.showAccountsFromMenuCard()
    }

    @objc func copyQuotaHeaderEmail() {
        guard !quotaHeaderEmail.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(quotaHeaderEmail, forType: .string)
    }

    // MARK: - Synchronization with Assistant Data Domains

    func onUsageReportUpdated(period: String, environmentId: String = "all", result: Result<[String: Any], Error>) {
        guard isViewLoaded else { return }
        let currentPeriodKey = Self.periods[selectedPeriod]
        let trimmedEnv = environmentId.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveEnv = trimmedEnv.isEmpty ? "all" : trimmedEnv
        performWithoutAnimation(updateSize: true, animateSize: app.isMenuPanelShown) {
            if period == currentPeriodKey && effectiveEnv == selectedEnvironmentId && selectedTab == 0 {
                syncUsageTabFromCache()
            }
            syncHeaderRefreshState()
        }
    }

    func syncFromAssistant(updateSize: Bool = true, animateContextPill: Bool = false, forceSyncRenderedQuota: Bool = false) {
        guard isViewLoaded, !isTransitioningTab else { return }
        let ssotUsageEnv = app.usageFilterScope.rawEnvironmentId
        if ssotUsageEnv != selectedEnvironmentId {
            selectedEnvironmentId = ssotUsageEnv
            renderedUsageSnapshotKey = ""
            renderedUsageModelKey = ""
        }
        performWithoutAnimation(updateSize: updateSize, animateSize: app.isMenuPanelShown) {
            syncDebugPortBanner()
            syncHeaderRefreshState()
            switch selectedTab {
            case 0:
                syncUsageTabFromCache()
                if forceSyncRenderedQuota || !renderedQuotaTabKey.isEmpty { syncQuotaTab() }
                if !accountCardsById.isEmpty { syncAccountsTab() }
            case 1:
                syncQuotaTab()
                if !accountCardsById.isEmpty { syncAccountsTab() }
            default:
                syncAccountsTab()
                if forceSyncRenderedQuota || !renderedQuotaTabKey.isEmpty { syncQuotaTab() }
            }
        }
        syncTopContextPill(animate: animateContextPill)
        if app.reachable && (app.menuTracking || app.isMenuPanelShown) && selectedTab == 0 {
            let periodKey = Self.periods[selectedPeriod]
            let cacheKey = currentUsageCacheKey
            let lastFetch = app.usageLastFetchTimeByPeriod[cacheKey] ?? .distantPast
            let hasError = !(app.usageFetchErrorsByPeriod[cacheKey]?.isEmpty ?? true)
            let nextRetry = app.usageNextRetryAtByPeriod[cacheKey] ?? .distantPast
            let isStale = Date().timeIntervalSince(lastFetch) >= 15.0 || (hasError && Date() >= nextRetry)
            let needsUsageRefresh = app.cachedUsageReportsByPeriod[cacheKey] == nil
                || app.bootstrappedUsagePeriods.contains(cacheKey)
                || isStale
                || hasError
            let canRetryNow = !hasError || Date() >= nextRetry
            if needsUsageRefresh && app.usageInFlightByPeriod[cacheKey] != true && canRetryNow {
                app.fetchUsageSummary(period: periodKey, environmentId: selectedEnvironmentId, force: false)
            }
        }
    }

    func syncHeaderRefreshState() {
        guard isViewLoaded else { return }
        headerRefreshButton.toolTip = nil
        headerRefreshButton.isHidden = false
        headerRefreshButton.alphaValue = 1.0
        moreButton.isHidden = false
        moreButton.isEnabled = true
        moreButton.alphaValue = 1.0
        if headerRefreshButton.iconOnly {
            if !headerRefreshButton.title.isEmpty {
                headerRefreshButton.title = ""
            }
        } else {
            let refreshTitle = L10n.t("common.refresh", fallback: "刷新")
            if headerRefreshButton.title != refreshTitle {
                headerRefreshButton.title = refreshTitle
            }
        }
        switch selectedTab {
        case 0:
            if !app.reachable {
                headerRefreshButton.setBusy(false, available: true)
            } else {
                let cacheKey = currentUsageCacheKey
                let busy = app.usageManualRefreshPeriods.contains(cacheKey)
                headerRefreshButton.setBusy(busy, available: true)
            }
        case 1:
            if !app.reachable {
                headerRefreshButton.setBusy(false, available: true)
            } else if app.selectedMenuQuotaHost() != nil {
                headerRefreshButton.setBusy(app.remoteQuotaRefreshing, available: true)
            } else {
                let active = app.resolvedMenuAccount()
                let activeId = active?["id"] as? String ?? app.activeAccountId
                let busy = app.quotaRefreshing || (!activeId.isEmpty && app.refreshingAccountIds.contains(activeId))
                headerRefreshButton.setBusy(busy, available: !activeId.isEmpty || !app.cachedAccounts.isEmpty)
            }
        default:
            if !app.reachable {
                headerRefreshButton.setBusy(false, available: true)
            } else {
                let busy = app.quotaRefreshing
                headerRefreshButton.setBusy(busy, available: !app.cachedAccounts.isEmpty)
            }
        }
    }

    // MARK: - Dynamic Content-Fitted Panel Height (Zero bottom blank gap, smooth micro-interpolation)

    func updatePreferredPanelSize(force: Bool = false, animate: Bool? = nil) {
        guard isViewLoaded else { return }
        let activeScreen = resolvedActiveScreen()
        let screenMax = (activeScreen?.visibleFrame.height ?? 820) - 48
        let tabFingerprint: String
        switch selectedTab {
        case 0:
            let visibleCount = showAllModels ? renderedModelNames.count : min(3, renderedModelNames.count)
            let visibleLabels = renderedModelNames.prefix(visibleCount).compactMap { modelRowViewsByName[$0]?.nameLabel.stringValue }.joined(separator: "|")
            tabFingerprint = "u:\(selectedEnvironmentId):\(contextPill.isHidden):\(usageScopeLabel.isHidden):\(usageScopeLabel.stringValue):\(modelsListStack.arrangedSubviews.count):\(renderedModelNames.count):\(showAllModels):\(visibleLabels):\(toggleModelsButton.isHidden):\(toggleModelsButton.title):\(usageFooterLabel.stringValue)"
        case 1:
            let selectedHost = app.selectedMenuQuotaHost()
            tabFingerprint = "q:\(contextPill.isHidden):\(selectedHost?.environmentId ?? "local"):\(selectedHost?.windowCount ?? 0):\(app.selectedContextKey):\(app.isMenuQuotaFollowingFocus):\(app.statusValue.remoteObservedVersion):\(quotaAccountNameLabel.stringValue):\(quotaTierBadge.isHidden):\(quotaStatusBadge.isHidden):\(quotaEmailLabel.stringValue):\(quotaGroupsContainer.isHidden):\(renderedQuotaTabKey):\(quotaEmptyButton.isHidden):\(quotaWarningLabel.isHidden):\(quotaWarningLabel.stringValue):\(quotaFooterLabel.stringValue)"
        default:
            let cardsSummary = renderedAccountIds.map { id -> String in
                guard let card = accountCardsById[id] else { return id }
                let statusTag = card.statusBadge.isHidden ? "" : card.statusBadge.title
                let sshTag = card.sshPresenceBadge.isHidden ? "" : "\(card.sshPresenceBadge.title):\(card.sshPresenceBadge.state.rawValue)"
                guard expandedAccountIds.contains(id) else { return "\(id):0:\(statusTag):\(sshTag)" }
                let rowsKey = card.quotaRowViews.map(\.lastAppliedKey).joined(separator: ",")
                return "\(id):1:\(statusTag):\(sshTag):\(card.quotaRowsStack.arrangedSubviews.count):\(rowsKey):\(card.warningLabel.isHidden ? "" : card.warningLabel.stringValue):\(card.timestampLabel.isHidden ? "" : card.timestampLabel.stringValue)"
            }.joined(separator: "|")
            let remoteJumpKey = accountsRemoteSectionStack.isHidden ? "hidden" : "\(accountsRemoteSectionStack.arrangedSubviews.count)"
            tabFingerprint = "a:\(accountsCardsStack.arrangedSubviews.count):\(app.reachable):\(accountsLocalOnlyNoteLabel.isHidden):\(accountsLocalOnlyNoteLabel.stringValue):\(remoteJumpKey):\(cardsSummary)"
        }
        let measureFingerprint = "\(selectedTab):\(L10n.shared.currentLocale):\(app.privacyMaskAccounts):\(Int(screenMax)):\(debugPortBannerBox.isHidden):\(tabFingerprint)"
        if !force && measureFingerprint == lastMeasuredContentFingerprint {
            let sizeInSync: Bool
            if let panel = app.menuPanel, app.isMenuPanelShown {
                let referenceSize = app.menuPanelTargetSize ?? panel.frame.size
                sizeInSync = abs(referenceSize.height - measuredPanelSize.height) <= 0.5 && abs(referenceSize.width - measuredPanelSize.width) <= 0.5
            } else {
                sizeInSync = abs(view.frame.height - measuredPanelSize.height) <= 0.5 && abs(view.frame.width - measuredPanelSize.width) <= 0.5
            }
            if sizeInSync {
                return
            }
        }
        lastMeasuredContentFingerprint = measureFingerprint

        let contentWidth = Self.panelWidth - 28
        documentContainer.frame.size.width = Self.panelWidth
        let activeRoot: NSView = selectedTab == 0 ? usageRoot : (selectedTab == 1 ? quotaRoot : accountsRoot)
        if !debugPortBannerBox.isHidden {
            let btnWidth = ceil(safeRelaunchBtn.fittingSize.width)
            // 扣除左右 inset(20) + warnIconBox(26) + 两段 spacing(18) + 右侧按钮宽
            debugPortBodyLabel.preferredMaxLayoutWidth = max(120, contentWidth - 20 - 26 - 18 - btnWidth)
            debugPortBannerBox.frame.size.width = contentWidth
            debugPortBannerBox.layoutSubtreeIfNeeded()
        }
        activeRoot.frame.size.width = contentWidth
        activeRoot.layoutSubtreeIfNeeded()
        documentContainer.layoutSubtreeIfNeeded()
        let bannerHeight: CGFloat = debugPortBannerBox.isHidden ? 0 : (ceil(debugPortBannerBox.fittingSize.height) + 8)
        let contentHeight = ceil(activeRoot.fittingSize.height) + bannerHeight + 20 // 10pt top + 10pt bottom inset
        let chromeHeight: CGFloat = 86 + 42 // header (86pt) + footer (42pt)
        let rawTotal = chromeHeight + contentHeight
        let targetHeight = min(max(300, rawTotal), min(686, screenMax))
        let newSize = NSSize(width: Self.panelWidth, height: targetHeight)
        measuredPanelSize = newSize
        let hostedInFloatingPanel = (app.menuPanel != nil && view.window === app.menuPanel)
        if hostedInFloatingPanel {
            if preferredContentSize != .zero {
                preferredContentSize = .zero
            }
        } else {
            preferredContentSize = newSize
        }
        let shouldAnimate = (animate ?? true) && Design.shouldAnimate(in: view) && app.isMenuPanelShown
        var sizeDidChange = false
        if let panel = app.menuPanel, app.isMenuPanelShown {
            let currentMatches = abs(panel.frame.height - newSize.height) <= 0.5 && abs(panel.frame.width - newSize.width) <= 0.5
            let targetMatches = app.menuPanelTargetSize.map {
                abs($0.height - newSize.height) <= 0.5 && abs($0.width - newSize.width) <= 0.5
            } ?? currentMatches
            if !currentMatches || !targetMatches {
                sizeDidChange = true
                app.resizeMenuPanel(to: newSize, animate: shouldAnimate)
            }
        } else if abs(view.frame.height - newSize.height) > 0.5 || abs(view.frame.width - newSize.width) > 0.5 {
            sizeDidChange = true
            view.frame.size = newSize
        }
        if sizeDidChange || view.needsLayout {
            view.layoutSubtreeIfNeeded()
        }
    }
}
