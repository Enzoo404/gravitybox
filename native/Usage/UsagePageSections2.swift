import Cocoa

extension UsagePage {

    func resolveQuotaCycleContext(now: Date = Date()) -> QuotaCycleContext {
        let explicitAccountFilter: String? = selectedAccountId != "all" ? selectedAccountId : nil
        var targetAccId: String? = explicitAccountFilter
        var sourceEnvId: String? = nil
        var rawQuotaSource: [String: Any]? = nil
        var fallbackName = ""
        var fallbackEmail = ""
        var fallbackTier = ""

        func findSavedAccount(matching idOrEmail: String) -> [String: Any]? {
            let lowered = idOrEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return app.cachedAccounts.first(where: {
                let id = (($0["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let email = (($0["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return id == idOrEmail || (!lowered.isEmpty && email == lowered)
            })
        }

        func findRemoteHostForQuotaCycle(matchingAccountId accId: String?, preferredEnvId: String?) -> CanonicalHostEnvironment? {
            let prefEnv = preferredEnvId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let eligibleHosts = app.canonicalRemoteHosts()
                .filter { host in
                    guard host.state.isLiveOrRecent, !host.rawSession.isEmpty else { return false }
                    let remoteContract = QuotaPresentation.contract(host.rawSession)
                    return !remoteContract.displayGroups.isEmpty || remoteContract.hasContract
                }
                .sorted { lhs, rhs in
                    let lhsPref = !prefEnv.isEmpty && prefEnv != "all" && prefEnv != "local" && lhs.environmentId == prefEnv
                    let rhsPref = !prefEnv.isEmpty && prefEnv != "all" && prefEnv != "local" && rhs.environmentId == prefEnv
                    if lhsPref != rhsPref { return lhsPref }
                    if lhs.state.sortPriority != rhs.state.sortPriority {
                        return lhs.state.sortPriority > rhs.state.sortPriority
                    }
                    return lhs.quotaLastUpdated > rhs.quotaLastUpdated
                }
            if let accId, !accId.isEmpty {
                let explicitSaved = findSavedAccount(matching: accId)
                let explicitEmailLower = ((explicitSaved?["email"] as? String) ?? accId)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .lowercased()
                return eligibleHosts.first { host in
                    let sshEmail = host.email.trimmingCharacters(in: .whitespacesAndNewlines)
                    let sshEmailLower = sshEmail.lowercased()
                    let sshSaved = sshEmail.isEmpty ? nil : findSavedAccount(matching: sshEmail)
                    let sshSavedId = ((sshSaved?["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let matchedLocalId = (host.matchedLocalAccountId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    return accId == sshSavedId
                        || (!matchedLocalId.isEmpty && accId == matchedLocalId)
                        || (!sshEmailLower.isEmpty && explicitEmailLower == sshEmailLower)
                }
            }
            guard !prefEnv.isEmpty, prefEnv != "all", prefEnv != "local" else { return nil }
            return eligibleHosts.first { $0.environmentId == prefEnv }
        }

        if selectedEnvironmentId != "all" && selectedEnvironmentId != "local" {
            if let host = app.canonicalRemoteHosts().first(where: { $0.environmentId == selectedEnvironmentId }),
               !host.rawSession.isEmpty {
                let remoteContract = QuotaPresentation.contract(host.rawSession)
                if !remoteContract.displayGroups.isEmpty || remoteContract.hasContract {
                    let sshEmail = host.email.trimmingCharacters(in: .whitespacesAndNewlines)
                    let sshEmailLower = sshEmail.lowercased()
                    let sshSaved = sshEmail.isEmpty ? nil : findSavedAccount(matching: sshEmail)
                    let sshSavedId = ((sshSaved?["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let explicitSaved = explicitAccountFilter.flatMap { findSavedAccount(matching: $0) }
                    let explicitEmailLower = ((explicitSaved?["email"] as? String) ?? explicitAccountFilter ?? "")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                        .lowercased()

                    // P1-2: Never pair SSH host B's quota percentage with a different explicitly selected account A.
                    let sshMatchesSelectedAccount: Bool
                    if let explicitId = explicitAccountFilter {
                        sshMatchesSelectedAccount = !sshEmailLower.isEmpty
                            && (explicitId == sshSavedId || explicitEmailLower == sshEmailLower)
                    } else {
                        sshMatchesSelectedAccount = true
                    }

                    if sshMatchesSelectedAccount {
                        rawQuotaSource = host.rawSession
                        sourceEnvId = selectedEnvironmentId
                        fallbackName = host.name
                        fallbackEmail = host.email
                        fallbackTier = host.tier
                        if targetAccId == nil {
                            if !sshSavedId.isEmpty {
                                targetAccId = sshSavedId
                            } else if !sshEmail.isEmpty {
                                targetAccId = sshEmail
                            }
                        }
                    }
                }
            }
        }

        if rawQuotaSource == nil {
            let liveEmail = app.statusValue.liveAccountEmail.trimmingCharacters(in: .whitespacesAndNewlines)
            let liveEmailLower = liveEmail.lowercased()
            let matchedLiveSaved = liveEmailLower.isEmpty ? nil : findSavedAccount(matching: liveEmail)

            if let accId = targetAccId {
                let lowered = accId.lowercased()
                if let matched = findSavedAccount(matching: accId) {
                    rawQuotaSource = matched
                } else if !liveEmailLower.isEmpty,
                          lowered == liveEmailLower,
                          matchedLiveSaved == nil,
                          let liveDash = liveDashboardQuotaSource(matchingEmailLower: liveEmailLower) {
                    // D3-2: Unsaved local live account keeps its own dashboard/status quota rather than falling back.
                    rawQuotaSource = liveDash
                    fallbackName = ((liveDash["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    fallbackEmail = liveEmail
                    fallbackTier = ((liveDash["subscription_tier"] as? String) ?? app.statusValue.activeSubscriptionTier)
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                } else if let active = app.resolvedMenuAccount() {
                    let id = ((active["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let email = ((active["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if id == accId || email == lowered {
                        rawQuotaSource = active
                    }
                }
                // D3-1: Drilling into an unsaved SSH account cycle switches selectedEnvironmentId to "all";
                // resolve back against live/recent canonicalRemoteHosts() (preferring environmentIdBeforeQuotaCycle).
                if rawQuotaSource == nil,
                   selectedEnvironmentId == "all",
                   let host = findRemoteHostForQuotaCycle(matchingAccountId: accId, preferredEnvId: environmentIdBeforeQuotaCycle) {
                    rawQuotaSource = host.rawSession
                    sourceEnvId = host.environmentId
                    fallbackName = host.name
                    fallbackEmail = host.email
                    fallbackTier = host.tier
                }
            } else if selectedEnvironmentId == "all",
                      let prefEnv = environmentIdBeforeQuotaCycle,
                      !prefEnv.isEmpty,
                      prefEnv != "all",
                      prefEnv != "local",
                      let host = findRemoteHostForQuotaCycle(matchingAccountId: nil, preferredEnvId: prefEnv) {
                rawQuotaSource = host.rawSession
                sourceEnvId = host.environmentId
                fallbackName = host.name
                fallbackEmail = host.email
                fallbackTier = host.tier
                let sshEmail = host.email.trimmingCharacters(in: .whitespacesAndNewlines)
                let sshSavedId = sshEmail.isEmpty ? "" : ((findSavedAccount(matching: sshEmail)?["id"] as? String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !sshSavedId.isEmpty {
                    targetAccId = sshSavedId
                } else if !sshEmail.isEmpty {
                    targetAccId = sshEmail
                }
            } else if !liveEmailLower.isEmpty, matchedLiveSaved == nil {
                // D3-2: Local live account is not saved; do not misattribute cachedAccounts.first via resolvedMenuAccount().
                targetAccId = liveEmail
                fallbackEmail = liveEmail
                fallbackTier = app.statusValue.activeSubscriptionTier.trimmingCharacters(in: .whitespacesAndNewlines)
                if let liveDash = liveDashboardQuotaSource(matchingEmailLower: liveEmailLower) {
                    rawQuotaSource = liveDash
                    fallbackName = ((liveDash["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let dashTier = (liveDash["subscription_tier"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    if !dashTier.isEmpty { fallbackTier = dashTier }
                }
            } else {
                if let active = app.resolvedMenuAccount() {
                    rawQuotaSource = active
                    let id = ((active["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let email = ((active["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    targetAccId = !id.isEmpty ? id : (!email.isEmpty ? email : nil)
                } else if !app.activeAccountId.isEmpty,
                          let matched = app.cachedAccounts.first(where: { ($0["id"] as? String) == app.activeAccountId }) {
                    rawQuotaSource = matched
                    targetAccId = app.activeAccountId
                } else if let firstAcc = app.cachedAccounts.first {
                    rawQuotaSource = firstAcc
                    targetAccId = (firstAcc["id"] as? String) ?? (firstAcc["email"] as? String)
                }
            }
        }

        let contract = rawQuotaSource.map { QuotaPresentation.contract($0) }
        let options = UsageQuotaCycleCatalog.buildOptions(
            contract: contract,
            targetAccountId: targetAccId,
            now: now,
            separateFamilies: false
        )
        let poolEstimateOptions = UsageQuotaCycleCatalog.buildOptions(
            contract: contract,
            targetAccountId: targetAccId,
            now: now,
            separateFamilies: true
        )
        let rawName = ((rawQuotaSource?["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawEmail = ((rawQuotaSource?["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawTier = ((rawQuotaSource?["subscription_tier"] as? String) ?? (rawQuotaSource?["tier"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = rawName.isEmpty ? fallbackName : rawName
        let email = rawEmail.isEmpty ? fallbackEmail : rawEmail
        let normalizedTier = AccountIdentity.normalizeTier(rawTier.isEmpty ? fallbackTier : rawTier)
        return QuotaCycleContext(
            options: options,
            poolEstimateOptions: poolEstimateOptions,
            targetAccountId: targetAccId,
            sourceEnvironmentId: sourceEnvId,
            displayName: displayName,
            email: email,
            subscriptionTier: normalizedTier.isEmpty ? nil : normalizedTier
        )
    }

    func reconcileActiveQuotaCycleForCurrentScope() {
        guard let current = activeQuotaCycle else { return }
        let ctx = resolveQuotaCycleContext()
        if selectedAccountId == "all" && ctx.sourceEnvironmentId == nil {
            activeQuotaCycle = nil
            syncCustomDateControls()
            return
        }
        let matched = ctx.poolEstimateOptions.first(where: { $0.id == current.id && $0.isAvailable })
            ?? ctx.options.first(where: { $0.id == current.id && $0.isAvailable })
            ?? ctx.options.first(where: { $0.window == current.window && $0.isAvailable })
            ?? ctx.poolEstimateOptions.first(where: { $0.window == current.window && $0.isAvailable })
        if let matched, matched.targetAccountId == ctx.targetAccountId {
            activeQuotaCycle = matched
            if let s = matched.startSec, let e = matched.endExclusiveSec {
                customStartDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(s)))
                customEndDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(max(s, e - 1))))
            }
        } else {
            activeQuotaCycle = nil
        }
        syncCustomDateControls()
    }

    func resolveQuotaCycleCatalog(now: Date = Date()) -> [UsageQuotaCycleOption] {
        resolveQuotaCycleContext(now: now).options
    }

    @objc func showQuotaEquivalenceSheet() {
        guard let window = app.window, window.activeSheetWindow == nil else { return }
        dismissCustomRangePopover()
        let ctx = resolveQuotaCycleContext()
        let controller = QuotaEquivalenceSheetController(
            app: app,
            cycleOptions: ctx.poolEstimateOptions,
            targetAccountId: ctx.targetAccountId,
            accountDisplayName: ctx.displayName,
            accountEmail: ctx.email,
            subscriptionTier: ctx.subscriptionTier,
            onInspectCycle: { [weak self] option in
                self?.applyQuotaCycleOption(option)
            },
            onRequestRefreshQuota: { [weak self] in
                self?.requestQuotaRefreshFromEstimateSheet()
            },
            onRebuildForLocaleChange: { [weak self] in
                self?.resolveQuotaCycleContext().poolEstimateOptions
            }
        )
        quotaEquivalenceSheet = controller
        controller.show(in: window) { [weak self, weak controller] in
            guard let self, let controller else { return }
            if self.quotaEquivalenceSheet === controller {
                self.quotaRefreshSheetPollTimer?.invalidate()
                self.quotaRefreshSheetPollTimer = nil
                self.quotaRefreshSheetPollStartedAt = nil
                self.quotaEquivalenceSheet = nil
            }
        }
    }

    func requestQuotaRefreshFromEstimateSheet() {
        guard let sheetCtrl = quotaEquivalenceSheet, app.reachable else { return }
        sheetCtrl.setQuotaRefreshing(true)
        let currentCtx = resolveQuotaCycleContext()
        if let sourceEnvId = currentCtx.sourceEnvironmentId,
           sourceEnvId != "all",
           sourceEnvId != "local" {
            app.refreshRemoteQuota(environmentId: sourceEnvId, onError: { [weak self, weak sheetCtrl] errMsg in
                let finish = {
                    guard let self, let sheetCtrl, self.quotaEquivalenceSheet === sheetCtrl else { return }
                    let refreshed = self.resolveQuotaCycleContext()
                    sheetCtrl.setQuotaRefreshing(false)
                    sheetCtrl.setQuotaRefreshError(errMsg)
                    sheetCtrl.reload(
                        cycleOptions: refreshed.poolEstimateOptions,
                        targetAccountId: refreshed.targetAccountId,
                        accountDisplayName: refreshed.displayName,
                        accountEmail: refreshed.email,
                        subscriptionTier: refreshed.subscriptionTier
                    )
                }
                if Thread.isMainThread { finish() } else { DispatchQueue.main.async(execute: finish) }
            })
            return
        }
        if let targetId = currentCtx.targetAccountId,
           !targetId.isEmpty,
           app.cachedAccounts.contains(where: { ($0["id"] as? String) == targetId }) {
            app.refreshSingleAccountQuota(id: targetId) { [weak self, weak sheetCtrl] response in
                let finish = {
                    guard let self, let sheetCtrl, self.quotaEquivalenceSheet === sheetCtrl else { return }
                    let errMsg: String?
                    switch response {
                    case .failure(let error):
                        errMsg = error.localizedDescription
                    case .success(let value):
                        if value["standbyDeferred"] as? Bool == true {
                            let notice = (value["notice"] as? String ?? value["message"] as? String)?
                                .trimmingCharacters(in: .whitespacesAndNewlines)
                            errMsg = (notice?.isEmpty == false) ? notice : nil
                        } else {
                            let accErr = (value["account"] as? [String: Any])?["quota_refresh_error"] as? String
                            let cleaned = accErr?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                            errMsg = cleaned.isEmpty ? nil : cleaned
                        }
                    }
                    let refreshed = self.resolveQuotaCycleContext()
                    sheetCtrl.setQuotaRefreshing(false)
                    sheetCtrl.setQuotaRefreshError(errMsg)
                    sheetCtrl.reload(
                        cycleOptions: refreshed.poolEstimateOptions,
                        targetAccountId: refreshed.targetAccountId,
                        accountDisplayName: refreshed.displayName,
                        accountEmail: refreshed.email,
                        subscriptionTier: refreshed.subscriptionTier
                    )
                }
                if Thread.isMainThread { finish() } else { DispatchQueue.main.async(execute: finish) }
            }
            return
        }
        if !app.quotaRefreshing && app.pendingAccountTaskId != nil {
            sheetCtrl.setQuotaRefreshing(false)
            sheetCtrl.setQuotaRefreshError(L10n.t("assistant_account.refresh_in_progress"))
            return
        }
        app.refreshAccountQuotas()
        quotaRefreshSheetPollTimer?.invalidate()
        quotaRefreshSheetPollStartedAt = Date()
        let timer = Timer(timeInterval: 0.35, repeats: true) { [weak self, weak sheetCtrl, weak app = self.app] t in
            guard let self, let sheetCtrl, let app else {
                t.invalidate()
                return
            }
            guard self.quotaEquivalenceSheet === sheetCtrl else {
                t.invalidate()
                self.quotaRefreshSheetPollTimer = nil
                self.quotaRefreshSheetPollStartedAt = nil
                return
            }
            let elapsed = self.quotaRefreshSheetPollStartedAt.map { Date().timeIntervalSince($0) } ?? 0
            if !app.quotaRefreshing || elapsed >= 45 {
                let refreshErr: String? = app.quotaRefreshError ?? (elapsed >= 45 ? L10n.t("assistant_account.refresh_task_missing") : nil)
                t.invalidate()
                self.quotaRefreshSheetPollTimer = nil
                self.quotaRefreshSheetPollStartedAt = nil
                app.fetchAccountList(notifyPage: false) { [weak self, weak sheetCtrl, weak app] _ in
                    guard let self, let sheetCtrl, app != nil, self.quotaEquivalenceSheet === sheetCtrl else { return }
                    let refreshed = self.resolveQuotaCycleContext()
                    sheetCtrl.setQuotaRefreshing(false)
                    sheetCtrl.setQuotaRefreshError(refreshErr)
                    sheetCtrl.reload(
                        cycleOptions: refreshed.poolEstimateOptions,
                        targetAccountId: refreshed.targetAccountId,
                        accountDisplayName: refreshed.displayName,
                        accountEmail: refreshed.email,
                        subscriptionTier: refreshed.subscriptionTier
                    )
                }
            }
        }
        quotaRefreshSheetPollTimer = timer
        RunLoop.main.add(timer, forMode: .common)
        RunLoop.main.add(timer, forMode: .eventTracking)
    }

    func dismissCustomRangePopover(restoreFocus: Bool = false) {
        if let pop = customRangePopover, pop.isShown {
            pop.performClose(nil)
        }
        customRangePopover = nil
        customRangePopoverController = nil
        if restoreFocus {
            customRangeButton.window?.makeFirstResponder(customRangeButton)
        }
    }

    func popoverDidClose(_ notification: Notification) {
        if (notification.object as? NSPopover) === customRangePopover {
            customRangePopover = nil
            customRangePopoverController = nil
        }
    }

    @objc func toggleCustomRangePopover() {
        if let pop = customRangePopover, pop.isShown {
            dismissCustomRangePopover()
            return
        }
        openCustomRangePopover()
    }

    @objc func trendTitleClicked() {
        guard currentPeriod == "custom" else { return }
        openCustomRangePopover()
    }

    func openCustomRangePopover() {
        dismissCustomRangePopover()
        let options = resolveQuotaCycleCatalog()
        let controller = UsageCustomRangePopoverController(
            startDate: customStartDate,
            endDate: customEndDate,
            cycleOptions: options,
            activeCycleId: currentPeriod == "custom" ? activeQuotaCycle?.id : nil,
            activeCalendarPreset: currentPeriod == "custom" ? matchedCalendarPreset() : nil
        )
        controller.onSelectCycle = { [weak self] option in
            self?.applyQuotaCycleOption(option)
        }
        controller.onSelectPreset = { [weak self] preset in
            self?.applyCustomDatePreset(preset)
        }
        controller.onApplyDates = { [weak self] start, end in
            self?.applyCustomDateRange(startDate: start, endDate: end)
        }
        controller.onDismiss = { [weak self] in
            self?.dismissCustomRangePopover(restoreFocus: true)
        }
        controller.activeCommonPeriodIndex = currentPeriod == "custom" ? nil : selectedPeriodIndex
        if isPeriodSegmentFolded {
            controller.commonPeriodTitles = ["today", "7d", "30d", "all"].map { L10n.t("usage.custom.common.\($0)") }
            controller.onSelectCommonPeriod = { [weak self] idx in
                guard let self else { return }
                self.dismissCustomRangePopover()
                self.periodSegment.selectedSegment = idx
                self.periodChanged(self.periodSegment)
            }
        }

        controller.loadViewIfNeeded()
        let popover = NSPopover()
        popover.behavior = .transient
        popover.animates = Design.shouldAnimate(in: customRangeButton)
        popover.delegate = self
        popover.contentViewController = controller
        customRangePopover = popover
        customRangePopoverController = controller
        popover.show(relativeTo: customRangeButton.bounds, of: customRangeButton, preferredEdge: .maxY)
    }

    func restoreScopeBeforeQuotaCycleIfNeeded() {
        var didChangeScope = false
        if let previousAcc = accountIdBeforeQuotaCycle {
            accountIdBeforeQuotaCycle = nil
            if selectedAccountId != previousAcc {
                selectedAccountId = previousAcc
                app.usageSelectedAccount = previousAcc
                _ = UsageFilterSupport.syncAccountPopup(
                    accountPopup,
                    accounts: availableAccounts,
                    cachedAccounts: app.cachedAccounts,
                    selectedId: selectedAccountId,
                    allTitle: L10n.t("usage.account.all"),
                    maxWidth: 210,
                    fitsSelectedTitleOnly: true
                )
                didChangeScope = true
            }
        }
        if let previousEnv = environmentIdBeforeQuotaCycle {
            environmentIdBeforeQuotaCycle = nil
            if selectedEnvironmentId != previousEnv {
                selectedEnvironmentId = previousEnv
                app.setUsageFilterScope(
                    EnvironmentScope(rawEnvironmentId: previousEnv),
                    persist: false,
                    syncOverview: false,
                    syncUsagePage: false,
                    syncMenuPanel: true
                )
                refreshEnvironmentContextBarFromCurrentState()
                didChangeScope = true
            }
        }
        if didChangeScope {
            syncContextBarVisibility()
        }
    }

    func applyQuotaCycleOption(_ option: UsageQuotaCycleOption) {
        guard option.isAvailable, let sSec = option.startSec, let eSec = option.endExclusiveSec, eSec > sSec else {
            return
        }
        dismissCustomRangePopover()
        var scopeChanged = false
        if selectedEnvironmentId != "all" {
            if environmentIdBeforeQuotaCycle == nil {
                environmentIdBeforeQuotaCycle = selectedEnvironmentId
            }
            selectedEnvironmentId = "all"
            app.setUsageFilterScope(
                .all,
                persist: false,
                syncOverview: false,
                syncUsagePage: false,
                syncMenuPanel: true
            )
            refreshEnvironmentContextBarFromCurrentState()
            scopeChanged = true
        }
        if selectedAccountId == "all", let targetAcc = option.targetAccountId, !targetAcc.isEmpty {
            if accountIdBeforeQuotaCycle == nil {
                accountIdBeforeQuotaCycle = "all"
            }
            selectedAccountId = targetAcc
            _ = UsageFilterSupport.syncAccountPopup(
                accountPopup,
                accounts: availableAccounts,
                cachedAccounts: app.cachedAccounts,
                selectedId: selectedAccountId,
                allTitle: L10n.t("usage.account.all"),
                maxWidth: 210,
                fitsSelectedTitleOnly: true
            )
            scopeChanged = true
        }
        if scopeChanged {
            syncContextBarVisibility()
        }
        activeQuotaCycle = option
        selectedCalendarPreset = nil
        selectedPeriodIndex = 4
        app.usageSelectedPeriod = 4
        periodSegment.selectedSegment = -1
        customStartDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(sSec)))
        customEndDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(max(sSec, eSec - 1))))
        app.usageCustomStartDate = customStartDate
        app.usageCustomEndDate = customEndDate
        syncCustomDateControls()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        scheduleFilterFetch()
    }

    func applyCustomDatePreset(_ preset: CustomDatePreset) {
        let range = Self.presetDateRange(preset)
        applyCustomDateRange(startDate: range.start, endDate: range.end, selectedPreset: preset)
    }

    func applyCustomDateRange(startDate: String, endDate: String, selectedPreset: CustomDatePreset? = nil) {
        dismissCustomRangePopover()
        activeQuotaCycle = nil
        selectedCalendarPreset = selectedPreset
        restoreScopeBeforeQuotaCycleIfNeeded()
        customStartDate = startDate
        customEndDate = endDate
        app.usageCustomStartDate = customStartDate
        app.usageCustomEndDate = customEndDate
        selectedPeriodIndex = 4
        app.usageSelectedPeriod = 4
        periodSegment.selectedSegment = -1
        syncCustomDateControls()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        if !isCustomDateRangeValid() {
            pendingFilterFetchWorkItem?.cancel()
            pendingFilterFetchWorkItem = nil
            pendingFilterFetchGeneration &+= 1
            requestGeneration += 1
            loading = false
            refreshButton.setBusy(false, available: app.reachable)
            syncExportButtonState(for: "custom", environmentId: selectedEnvironmentId, accountId: selectedAccountId)
            return
        }
        scheduleFilterFetch()
    }

    func syncCustomDateControls() {
        let isCustom = (currentPeriod == "custom")
        customRangeButton.isActiveState = isCustom
        customRangeButton.iconName = (isCustom && activeQuotaCycle != nil) ? "timer" : "calendar"
        if isCustom {
            trendTitleLabel.isHidden = false
            if let cyc = activeQuotaCycle {
                customRangeButton.title = cyc.buttonShortTitle
                trendTitleLabel.stringValue = cyc.trendTitle
                let parts = [
                    cyc.rangeSummaryText,
                    cyc.countdownText,
                    cyc.familyKey != "all" ? L10n.t("usage.custom.cycle.all_models_note") : ""
                ].filter { !$0.isEmpty }
                trendRangeSubtitleLabel.stringValue = parts.joined(separator: " · ")
                trendRangeSubtitleLabel.isHidden = trendRangeSubtitleLabel.stringValue.isEmpty
            } else {
                if let preset = matchedCalendarPreset() {
                    customRangeButton.title = presetShortTitle(preset)
                } else {
                    customRangeButton.title = L10n.t("usage.period.custom")
                }
                trendTitleLabel.stringValue = Self.trendTitleForPeriod("custom")
                if let days = customRangeDayCount() {
                    let countStr = days == 1
                        ? L10n.t("usage.custom.single_day")
                        : L10n.t("usage.custom.days_count", ["days": days])
                    trendRangeSubtitleLabel.stringValue = "\(customStartDate) → \(customEndDate) · \(countStr)"
                    trendRangeSubtitleLabel.isHidden = false
                } else {
                    trendRangeSubtitleLabel.stringValue = ""
                    trendRangeSubtitleLabel.isHidden = true
                }
            }
            requestDetailsButton.isEnabled = isCustomDateRangeValid()
        } else {
            dismissCustomRangePopover()
            customRangeButton.title = isPeriodSegmentFolded
                ? L10n.t("usage.period.\(currentPeriod)")
                : L10n.t("usage.period.more")
            trendTitleLabel.stringValue = Self.trendTitleForPeriod(currentPeriod)
            trendTitleLabel.isHidden = true
            trendRangeSubtitleLabel.stringValue = ""
            trendRangeSubtitleLabel.isHidden = true
            requestDetailsButton.isEnabled = true
        }
        updateHeaderFold()
    }

    func applyExternalFilter(period: Int? = nil, environmentId: String? = nil) {
        if let period {
            let clamped = max(0, min(periods.count - 1, period))
            selectedPeriodIndex = clamped
            periodSegment.selectedSegment = clamped < 4 ? clamped : -1
            if clamped < 4 {
                activeQuotaCycle = nil
                restoreScopeBeforeQuotaCycleIfNeeded()
            }
            app.usageSelectedPeriod = clamped
            syncCustomDateControls()
        }
        if let environmentId {
            let trimmed = environmentId.trimmingCharacters(in: .whitespacesAndNewlines)
            let normalized = trimmed.isEmpty ? "all" : trimmed
            if normalized != selectedEnvironmentId {
                environmentIdBeforeQuotaCycle = nil
            }
            selectedEnvironmentId = normalized
            let scope = EnvironmentScope(rawEnvironmentId: normalized)
            if app.usageFilterScope != scope || app.usageSelectedEnvironment != normalized {
                app.setUsageFilterScope(
                    scope,
                    persist: false,
                    syncOverview: false,
                    syncUsagePage: false,
                    syncMenuPanel: true
                )
            }
            if activeQuotaCycle != nil {
                reconcileActiveQuotaCycleForCurrentScope()
            }
            refreshEnvironmentContextBarFromCurrentState()
            syncContextBarVisibility()
        }
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        fetch(force: false, interruptInFlight: true)
    }

    @objc func periodChanged(_ sender: DesignSegmentedControl) {
        let segIdx = max(0, min(3, sender.selectedSegment))
        selectedPeriodIndex = segIdx
        activeQuotaCycle = nil
        restoreScopeBeforeQuotaCycleIfNeeded()
        app.usageSelectedPeriod = segIdx
        syncCustomDateControls()
        lastFallbackRefetchKey = ""
        scheduleFilterFetch()
    }

    @objc func effortModeChanged(_ sender: DesignSegmentedControl) {
        let split = sender.selectedSegment == 1
        guard split != isEffortSplitMode else { return }
        isEffortSplitMode = split
        app.usageModelEffortSplit = split
        guard !latestReport.isEmpty else { return }
        let summary = latestReport["summary"] as? [String: Any] ?? [:]
        let total = intVal(summary, "totalTokens")
        updateModelsBreakdownList(totalTokens: total, animateTransition: true)
    }
}
