import Cocoa

extension Assistant {
    func standbyRefreshMode(_ acc: [String: Any]) -> String? {
        let remoteHosts = canonicalRemoteHosts()
        let matching = remoteHosts.isEmpty ? [] : SshEnvironmentResolver.matchingHosts(forAccount: acc, hosts: remoteHosts)
        return SshEnvironmentResolver.resolveStandbyRefreshMode(
            forAccount: acc,
            matchingHosts: matching,
            sourceEnvironment: quotaSourceEnvironment(forAccount: acc)
        )
    }

    func isStandbySnapshotOnly(_ acc: [String: Any]) -> Bool {
        let mode = standbyRefreshMode(acc)
        return mode == "snapshot_cooling" || mode == "snapshot_cooldown_elapsed"
    }

    func isEligibleForAutoQuotaRefresh(_ acc: [String: Any]) -> Bool {
        if acc["disabled"] as? Bool == true { return false }
        if acc["validation_blocked"] as? Bool == true { return false }
        if let readiness = acc["credentialReadiness"] as? [String: Any],
           readiness["state"] as? String == "needs_authorization" { return false }
        if isStandbySnapshotOnly(acc) { return false }
        return true
    }

    func installQuotaScheduleObservers() {
        #if !NATIVE_UI_TEST
        if workspaceWakeObserver == nil {
            workspaceWakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didWakeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.configureQuotaRefreshTimer(preserveSchedule: true)
                self?.refresh()
            }
        }
        if appBecomeActiveObserver == nil {
            appBecomeActiveObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didBecomeActiveNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.checkAndTriggerOverdueQuotaRefreshIfNeeded()
            }
        }
        #endif
    }

    func removeQuotaScheduleObservers() {
        if let observer = workspaceWakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            workspaceWakeObserver = nil
        }
        if let observer = appBecomeActiveObserver {
            NotificationCenter.default.removeObserver(observer)
            appBecomeActiveObserver = nil
        }
        if let observer = popUpMenuCloseObserver {
            NotificationCenter.default.removeObserver(observer)
            popUpMenuCloseObserver = nil
        }
    }

    func oldestEnabledAccountQuotaTimestamp() -> TimeInterval? {
        var oldest: TimeInterval? = nil
        var hasEligible = false
        for acc in cachedAccounts {
            guard isEligibleForAutoQuotaRefresh(acc) else { continue }
            hasEligible = true
            let quota = acc["quota"] as? [String: Any]
            let rawStamp = QuotaPresentation.number(acc["persisted_quota_last_updated"])
                ?? QuotaPresentation.number(quota?["last_updated"])
                ?? QuotaPresentation.number(acc["quota_last_updated"])
                ?? 0
            let stamp = rawStamp > 10_000_000_000 ? rawStamp / 1000.0 : rawStamp
            if stamp <= 0 {
                return 0
            }
            if let currentOldest = oldest {
                if stamp < currentOldest { oldest = stamp }
            } else {
                oldest = stamp
            }
        }
        return hasEligible ? oldest : nil
    }

    @discardableResult
    func triggerResetOverdueRefreshIfNeeded(for account: [String: Any], now: Date = Date()) -> Bool {
        guard !quitting, reachable, !quotaRefreshing, pendingAccountTaskId == nil else { return false }
        let minutes = configuration?.value.quotaRefreshMinutes ?? 0
        guard [5, 10, 15, 30, 60].contains(minutes) else { return false }
        guard isEligibleForAutoQuotaRefresh(account) else { return false }
        guard let id = account["id"] as? String, !id.isEmpty, !refreshingAccountIds.contains(id) else { return false }
        let signature = QuotaPresentation.contract(account).overdueResetSignature(at: now)
        guard !signature.isEmpty else { return false }
        if let prev = lastResetOverdueRefreshByAccount[id] {
            let elapsed = now.timeIntervalSince(prev.at)
            if prev.signature == signature && elapsed < 90.0 { return false }
            if elapsed < 20.0 { return false }
        }
        lastResetOverdueRefreshByAccount[id] = (signature: signature, at: now)
        refreshSingleAccountQuota(id: id)
        return true
    }

    func checkAndTriggerOverdueQuotaRefreshIfNeeded() {
        guard !quitting, reachable else { return }
        let now = Date()
        let minutes = configuration?.value.quotaRefreshMinutes ?? 0
        let autoEnabled = [5, 10, 15, 30, 60].contains(minutes)

        if quotaRefreshing || pendingAccountTaskId != nil {
            if autoEnabled, let scheduledAt = nextScheduledQuotaRefreshAt, now >= scheduledAt {
                pendingAutoQuotaRefresh = true
            }
            return
        }

        if autoEnabled {
            let interval = TimeInterval(minutes * 60)
            if cachedAccounts.isEmpty {
                // 区分“尚未完成首次加载”与“后端已确认 0 账号”，0 账号场景不再每 15s 循环拉取 account_list
                if !hasLoadedAccountsOnce && !accountListInFlight && now.timeIntervalSince(lastAccountListFetchAt) >= 15.0 {
                    fetchAccountList(notifyPage: false)
                }
                if pendingAutoQuotaRefresh || (nextScheduledQuotaRefreshAt.map { now >= $0 } ?? false) {
                    if now.timeIntervalSince(lastAutoQuotaRefreshTriggerAt) >= 60.0 {
                        pendingAutoQuotaRefresh = false
                        lastAutoQuotaRefreshTriggerAt = now
                        nextScheduledQuotaRefreshAt = now.addingTimeInterval(interval)
                        refreshAccountQuotas()
                    }
                }
                return
            }

            let oldest = oldestEnabledAccountQuotaTimestamp()
            let age = oldest.map { $0 > 0 ? now.timeIntervalSince1970 - $0 : .infinity } ?? 0
            let ageDue = oldest != nil && age >= interval
            let wallDue = nextScheduledQuotaRefreshAt.map { now >= $0 } ?? false

            if pendingAutoQuotaRefresh || ageDue || wallDue {
                if now.timeIntervalSince(lastAutoQuotaRefreshTriggerAt) >= 60.0 {
                    pendingAutoQuotaRefresh = false
                    lastAutoQuotaRefreshTriggerAt = now
                    nextScheduledQuotaRefreshAt = now.addingTimeInterval(interval)
                    refreshAccountQuotas()
                    return
                }
            }
        } else {
            pendingAutoQuotaRefresh = false
        }

        // 当任意启用账号出现“重置时间已过”窗口（刚重新进入 5h / 7d 计时周期）且开启了自动刷新时，主动纠偏单账号配额
        let shouldAutoCorrectOverdueReset = autoEnabled
        if shouldAutoCorrectOverdueReset && !cachedAccounts.isEmpty {
            for acc in cachedAccounts {
                if triggerResetOverdueRefreshIfNeeded(for: acc, now: now) {
                    break
                }
            }
        }
    }

    func configureQuotaRefreshTimer(preserveSchedule: Bool = false) {
        quotaRefreshTimer?.invalidate(); quotaRefreshTimer = nil
        guard let configuration, !quitting else { return }
        let minutes = configuration.value.quotaRefreshMinutes
        guard [5, 10, 15, 30, 60].contains(minutes) else {
            nextScheduledQuotaRefreshAt = nil
            pendingAutoQuotaRefresh = false
            return
        }
        let interval = TimeInterval(minutes * 60)
        let now = Date()
        let targetFireDate: Date
        if preserveSchedule, let existing = nextScheduledQuotaRefreshAt, existing > now.addingTimeInterval(1.0) {
            targetFireDate = existing
        } else if let oldest = oldestEnabledAccountQuotaTimestamp(), oldest > 0 {
            let aligned = Date(timeIntervalSince1970: oldest).addingTimeInterval(interval)
            targetFireDate = aligned > now.addingTimeInterval(1.0) ? aligned : now.addingTimeInterval(interval)
        } else {
            targetFireDate = now.addingTimeInterval(interval)
        }
        nextScheduledQuotaRefreshAt = targetFireDate

        let timer = Timer(fire: targetFireDate, interval: interval, repeats: true) { [weak self] _ in
            guard let self, !self.quitting else { return }
            let fireNow = Date()
            self.nextScheduledQuotaRefreshAt = fireNow.addingTimeInterval(interval)
            guard self.reachable else { return }
            guard !self.quotaRefreshing, self.pendingAccountTaskId == nil else {
                self.pendingAutoQuotaRefresh = true
                return
            }
            self.pendingAutoQuotaRefresh = false
            self.lastAutoQuotaRefreshTriggerAt = fireNow
            self.refreshAccountQuotas()
        }
        timer.tolerance = min(5.0, interval * 0.02)
        RunLoop.main.add(timer, forMode: .common)
        quotaRefreshTimer = timer
        checkAndTriggerOverdueQuotaRefreshIfNeeded()
    }
    func configureRefreshTimer(){
        guard !quitting else { return }
        timer?.invalidate()
        // 前台健康稳态已由 status.json 文件事件实时推送（~40ms），轮询降级为 15s ETag 轻量心跳；
        // 仅在活跃任务/配额刷新期间保持 3s；全隐藏健康态放宽至 60s（不健康/任务中保持 12s）。
        let visible = menuTracking || contentVisible
        let activeBusy = quotaRefreshing || pendingAccountTaskId != nil
        let hiddenHealthy = !visible && reachable && !activeBusy
        let visibleSteady = visible && reachable && !activeBusy
        let interval: TimeInterval = visible ? (visibleSteady ? 15 : 3) : (hiddenHealthy ? 60 : 12)
        let tolerance: TimeInterval = visible ? (visibleSteady ? 2.0 : 0.5) : (hiddenHealthy ? 15 : 3)
        timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in self?.refresh() }
        timer?.tolerance = tolerance
        if let timer { RunLoop.main.add(timer, forMode: .common) }
    }
    static func desiredActivationPolicy(isWindowVisible: Bool, isWindowMiniaturized: Bool, isQuitting: Bool) -> NSApplication.ActivationPolicy {
        guard !isQuitting else { return .accessory }
        return (isWindowVisible || isWindowMiniaturized) ? .regular : .accessory
    }

    func syncActivationPolicy() {
        #if !NATIVE_UI_TEST
        let hasVisibleAnnualWindow = insightsPage?.annualSheet?.sheet.isVisible == true
        let desired = Self.desiredActivationPolicy(
            isWindowVisible: (window?.isVisible == true) || hasVisibleAnnualWindow,
            isWindowMiniaturized: window?.isMiniaturized == true,
            isQuitting: quitting
        )
        if NSApp.activationPolicy() != desired {
            NSApp.setActivationPolicy(desired)
        }
        #endif
    }

    func windowWillClose(_ notification:Notification){DispatchQueue.main.async{[weak self]in guard let self else{return};PosterExportRenderer.hideOffscreenHostIfIdle();self.scheduleIdleWindowRelease();self.configureRefreshTimer();self.syncActivationPolicy()}}
    func windowDidMiniaturize(_ notification:Notification){cancelIdleWindowRelease();configureRefreshTimer();syncActivationPolicy()}
    func windowDidDeminiaturize(_ notification:Notification){cancelIdleWindowRelease();configureRefreshTimer();syncActivationPolicy();refresh()}
    func windowDidChangeOcclusionState(_ notification:Notification){
        configureRefreshTimer()
        if contentVisible {
            cancelIdleWindowRelease()
            updateViews()
            refresh()
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { handleAppIconReopen(); return true }
    @objc func showAccounts() { selectPage(1) }
    @objc func showSettings() { selectPage(4) }
    @objc func showAbout() { selectPage(5) }
    @objc func about() {
        showAbout()
    }
    func perform(_ payload: [String: Any], completion: (([String: Any]) -> Void)? = nil) {
        bridge.send(payload) { [weak self] result in switch result { case .success(let value): completion?(value); case .failure(let error): self?.showMessage(error.localizedDescription, error: true) } }
    }
    func refresh(taskPollOnly: Bool = false) {
        guard !quitting else { return }
        if refreshInFlight {
            if taskPollOnly {
                pendingTaskPollRequested = true
            } else {
                pendingRefreshRequested = true
            }
            return
        }
        refreshInFlight = true
        if let started = quotaRefreshStartedAt, Date().timeIntervalSince(started) > 45 { failPendingQuotaRefresh(L10n.t("assistant.quota_refresh_timeout", fallback: "刷新超时，请重试；保留上次配额"), cancelBackendTask: true) }
        let needTasks = taskPollOnly || pendingAccountTaskId != nil || quotaRefreshing
        let includeAccounts = !taskPollOnly && (menuTracking || (contentVisible && currentPage <= 1))
        let previousTaskRev = lastTaskRevision
        var request: [String: Any] = [
            "command": "status", "includeTasks": needTasks, "includeAccounts": includeAccounts,
            "tasksSince": reachable ? lastTaskRevision : -1,
            "environmentsSince": reachable && statusEnvironmentInstanceId != nil ? statusEnvironmentRevision : -1,
            "skipLiveQuotaProbe": (configuration?.value.quotaRefreshMinutes ?? 0) == 0
        ]
        if reachable, let instance = statusEnvironmentInstanceId {
            request["environmentsInstanceIdSince"] = instance
        }
        if reachable, !lastStatusEtag.isEmpty, lastStatusIncludeAccounts == includeAccounts {
            request["statusEtagSince"] = lastStatusEtag
        }
        bridge.send(request) { [weak self] result in guard let self else { return }; self.refreshInFlight = false
            var shouldUpdateViews = true
            switch result {
            case .success(let value):
                let wasReachable = self.reachable
                self.updateManager.cleanupAfterSuccessfulLaunch()
                self.reachable = true; self.recoveryAttempts = 0; self.autoRestartAttempts = 0
                if !wasReachable {
                    self.usageFetchErrorsByPeriod.removeAll()
                    self.usageNextRetryAtByPeriod.removeAll()
                }
                if let incomingEtag = value["statusEtag"] as? String, !incomingEtag.isEmpty {
                    self.lastStatusEtag = incomingEtag
                    self.lastStatusIncludeAccounts = includeAccounts
                }
                if value["notModified"] as? Bool == true {
                    shouldUpdateViews = !wasReachable
                    if includeAccounts {
                        let periodicAccountRefreshDue = !self.accountListInFlight
                            && (self.menuTracking || (self.contentVisible && self.currentPage == 1))
                            && Date().timeIntervalSince(self.lastAccountListFetchAt) >= 45.0
                        if (!self.hasLoadedAccountsOnce && !self.accountListInFlight) || periodicAccountRefreshDue {
                            self.fetchAccountList(notifyPage: true)
                        }
                    }
                    if !wasReachable {
                        self.triggerActivePageRefreshAfterReconnect()
                    }
                    self.checkAndTriggerOverdueQuotaRefreshIfNeeded()
                    break
                }
                let prevRemoteSyncRevision = self.statusValue.remoteSyncRevision
                let prevEnvironmentsRevision = self.environmentsRevision
                let prevEnvironmentInstanceId = self.statusEnvironmentInstanceId
                let prevFocusedContextKey = self.statusValue.focusedContextKey
                var raw=value["status"] as? [String:Any] ?? [:]
                raw["taskRevision"]=value["taskRevision"];raw["runningTasks"]=value["runningTasks"]
                if raw["environments"] == nil, let topEnvs = value["environments"] { raw["environments"] = topEnvs }
                if raw["environmentsRevision"] == nil, let topEnvRev = value["environmentsRevision"] { raw["environmentsRevision"] = topEnvRev }
                if raw["focusedEnvironmentId"] == nil, let topFocused = value["focusedEnvironmentId"] { raw["focusedEnvironmentId"] = topFocused }
                if let pid = (raw["pid"] as? NSNumber)?.int32Value ?? self.bridge.ownedPID {
                    self.lastObservedBackendPid = pid
                }
                self.statusValue=self.mergeStatusSnapshot(raw, previous:self.statusValue)
                let incomingEnvRev = (raw["environmentsRevision"] as? NSNumber)?.intValue ?? (raw["environmentsRevision"] as? Int)
                if raw["environments"] != nil {
                    self.statusEnvironmentInstanceId = raw["environmentsInstanceId"] as? String
                    self.statusEnvironmentRevision = incomingEnvRev ?? -1
                }
                let incomingFocusedEnv = (raw["focusedEnvironmentId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let incomingFocusedKey = (raw["focusedContextKey"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let hasChangedFocusedEnv = incomingFocusedEnv.map { !$0.isEmpty && $0 != self.focusedEnvironmentId } ?? false
                let shouldSyncEnvironments = raw["environments"] != nil
                    || raw["remoteSessions"] != nil
                    || (incomingEnvRev != nil && incomingEnvRev != prevEnvironmentsRevision)
                    || hasChangedFocusedEnv
                    || (incomingFocusedKey != nil && incomingFocusedKey != prevFocusedContextKey)
                if shouldSyncEnvironments {
                    self.syncEnvironmentsFromPayload(raw, notifyUI: true, notifyMenuPanel: false)
                }
                if self.statusValue.remoteSyncRevision != prevRemoteSyncRevision
                    || self.environmentsRevision != prevEnvironmentsRevision
                    || self.statusEnvironmentInstanceId != prevEnvironmentInstanceId {
                    self.usageLastFetchTimeByPeriod.removeAll()
                }
                var taskRevAdvanced = false
                if let rows=value["tasks"] as? [[String:Any]] {
                    self.taskRows=rows
                    let incomingRev = value["taskRevision"] as? Int ?? 0
                    taskRevAdvanced = previousTaskRev >= 0 && incomingRev != previousTaskRev
                    self.lastTaskRevision = incomingRev
                }
                if includeAccounts {
                    let revisionDiff = !self.statusValue.accountsRevision.isEmpty
                        && self.statusValue.accountsRevision != self.lastFetchedAccountsRevision
                        && (!self.accountListInFlight || self.statusValue.accountsRevision != self.accountListInFlightRevision)
                    let emailDiff = self.statusValue.liveAccountEmail != self.lastFetchedLiveEmail
                        && (!self.accountListInFlight || self.statusValue.liveAccountEmail != self.accountListInFlightLiveEmail)
                    let accountsChanged = self.bootstrappedAccounts || revisionDiff || emailDiff
                    let periodicAccountRefreshDue = !self.accountListInFlight
                        && (self.menuTracking || (self.contentVisible && self.currentPage == 1))
                        && Date().timeIntervalSince(self.lastAccountListFetchAt) >= 15.0
                    if (!self.hasLoadedAccountsOnce && !self.accountListInFlight) || accountsChanged || periodicAccountRefreshDue {
                        self.fetchAccountList(notifyPage: true)
                    }
                }
                if let pending = self.pendingAccountTaskId {
                    if let task = self.taskRows.first(where: { $0["id"] as? String == pending && $0["state"] as? String != "running" }) {
                        self.pendingAccountTaskId = nil
                        if self.quotaRefreshing { self.finishQuotaRefresh(error: task["state"] as? String == "succeeded" ? nil : (task["message"] as? String ?? L10n.t("assistant.quota_refresh_incomplete", fallback: "配额刷新未完成"))) }
                        else { self.showMessage(task["message"] as? String ?? L10n.t("assistant.account_op_finished", fallback: "账号操作已结束"), error: task["state"] as? String != "succeeded"); self.fetchAccountList(notifyPage: true); self.overview?.update(force: true) }
                    } else if self.quotaRefreshing && taskRevAdvanced {
                        self.fetchAccountList(notifyPage: true)
                        self.overview?.update(force: true)
                    }
                }
                self.checkAndTriggerOverdueQuotaRefreshIfNeeded()
                self.handlePricingRevisionIfChanged()
                if !wasReachable {
                    self.triggerActivePageRefreshAfterReconnect()
                }
            case .failure:
                self.reachable = false
                self.lastStatusEtag = ""
                self.statusEnvironmentInstanceId = nil
                self.statusEnvironmentRevision = -1
                self.failPendingQuotaRefresh(L10n.t("assistant.service_disconnected_keep_quota", fallback: "本机服务连接中断，保留上次配额"))
                if !self.bridge.isOwnedProcessRunning && !self.bridge.isRestarting && !self.selfHealingPending && self.recoveryAttempts < 3 && Date() >= self.nextRecoveryAt {
                    self.recoveryAttempts += 1; self.nextRecoveryAt = Date().addingTimeInterval(Double(self.recoveryAttempts * 10))
                    self.bridge.launch { [weak self] launchResult in
                        if case .success = launchResult {
                            self?.syncBackendProxyConfiguration()
                            self?.refresh()
                        }
                    }
                }
            }
            if shouldUpdateViews {
                self.updateViews()
            }
            if !self.quitting && (self.pendingRefreshRequested || self.pendingTaskPollRequested) {
                let needsFull = self.pendingRefreshRequested
                self.pendingRefreshRequested = false
                self.pendingTaskPollRequested = false
                self.refresh(taskPollOnly: !needsFull)
            }
        }
    }

    func handlePricingRevisionIfChanged() {
        let incoming = statusValue.pricingRevision
        guard !incoming.isEmpty else { return }
        if lastObservedPricingRevision.isEmpty {
            lastObservedPricingRevision = incoming
            return
        }
        guard incoming != lastObservedPricingRevision else { return }
        lastObservedPricingRevision = incoming
        invalidateUsageReportCache()
        overview?.fetch()
        if let sheet = preferencesController?.pricingSheet, sheet.sheet.isVisible {
            sheet.reloadFromBackend()
        }
    }

    func updateServiceFootnote() {
        let isConnected = reachable
        serviceFootnoteLabel.superview?.isHidden = isConnected
        if isConnected {
            serviceFootnoteLabel.stringValue = ""
            return
        }
        let dotColor = accessibleWarningColor()
        let dotFont = NSFont.systemFont(ofSize: 8, weight: .bold)
        let textFont = NSFont.systemFont(ofSize: 10.5, weight: .medium)
        let attr = NSMutableAttributedString(
            string: "○ ",
            attributes: [.foregroundColor: dotColor, .font: dotFont]
        )
        attr.append(NSAttributedString(
            string: L10n.t("sidebar.waiting_service", fallback: "等待本机服务…"),
            attributes: [.foregroundColor: Design.dynamicAlpha(Design.secondary, 0.90), .font: textFont]
        ))
        serviceFootnoteLabel.attributedStringValue = attr
    }
    func ensurePopUpMenuCloseObserver() {
        guard popUpMenuCloseObserver == nil else { return }
        popUpMenuCloseObserver = NotificationCenter.default.addObserver(
            forName: Design.popUpMenuDidCloseNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self, self.pendingViewUpdateAfterPopUpMenu else { return }
            self.pendingViewUpdateAfterPopUpMenu = false
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.quitting, !Design.isTrackingPopUpMenu else { return }
                self.updateViews()
            }
        }
    }

    /// 当后端从启动/断连态恢复为 reachable 时，立即唤醒当前活跃页面拉取实时数据，消除启动期报错残留或 15s 退避等待。
    func triggerActivePageRefreshAfterReconnect() {
        guard reachable, !quitting else { return }
        if contentVisible || window?.isVisible == true {
            switch currentPage {
            case 0:
                overview?.update(force: true)
            case 1:
                accountsPage?.update()
            case 2:
                usagePage?.update(force: true)
            case 3:
                insightsPage?.update()
            case 4:
                preferencesController?.update()
                preferencesController?.pricingSheet?.syncReachabilityState()
                if preferencesController?.maintenanceSheet?.sheet.isVisible == true {
                    cachePage?.update(force: true)
                }
            default:
                break
            }
        }
        preferencesController?.pricingSheet?.syncReachabilityState()
        if isMenuPanelShown || menuTracking {
            menuPanelController?.syncFromAssistant()
        }
    }

    func updateViews() {
        if Design.isTrackingPopUpMenu {
            pendingViewUpdateAfterPopUpMenu = true
            ensurePopUpMenuCloseObserver()
            return
        }
        item?.button?.toolTip = nil
        item?.button?.setAccessibilityLabel("GravityBox · " + (reachable ? statusValue.title : L10n.t("status.disconnected", fallback: "连接已断开")))
        updateStatusItemState()
        updateServiceFootnote()
        if contentVisible {
            switch currentPage {
            case 0: overview?.update()
            case 2: usagePage?.update()
            case 3: insightsPage?.update()
            case 4:
                preferencesController?.update()
                if preferencesController?.maintenanceSheet?.sheet.isVisible == true {
                    cachePage?.update()
                }
            case 5:
                aboutPage?.update()
            default: break
            }
        } else if reachable && currentPage == 3 && window?.isVisible == true && window?.isMiniaturized != true && insightsPage?.needsInitialLiveFetch == true {
            insightsPage?.update()
        }
        accountsPage?.syncReachabilityState()
        preferencesController?.pricingSheet?.syncReachabilityState()
        usagePage?.quotaEquivalenceSheet?.syncReachabilityState()
        usagePage?.logController?.syncReachabilityState()
        updateQuotaRefreshControls()
        if menuPanelController?.isViewLoaded == true {
            menuPanelController?.syncDebugPortBanner()
        }
    }
    func maskSensitiveText(_ raw: String, masked: Bool? = nil) -> String {
        let shouldMask = masked ?? privacyMaskAccounts
        guard shouldMask, !raw.isEmpty else { return raw }
        var known = cachedAccounts.compactMap { $0["email"] as? String }
        if !statusValue.liveAccountEmail.isEmpty { known.append(statusValue.liveAccountEmail) }
        if !statusValue.activeAccountEmail.isEmpty { known.append(statusValue.activeAccountEmail) }
        known.append(contentsOf: remoteSessions.compactMap { ($0["email"] as? String) ?? ($0["accountEmail"] as? String) })
        known.append(contentsOf: backendEnvironmentNodes.map(\.email))

        var hostReplacements: [(token: String, replacement: String)] = []
        let appendHost: (String, String?) -> Void = { rawHost, envId in
            let cleaned = SshEnvironmentResolver.cleanHostLabel(rawHost)
            let token = cleaned.isEmpty ? rawHost.trimmingCharacters(in: .whitespacesAndNewlines) : cleaned
            guard token.count >= 2 else { return }
            let repl = SshEnvironmentResolver.displayHostLabel(token, environmentId: envId, masked: true)
            hostReplacements.append((token: token, replacement: repl))
        }
        for host in statusValue.activeSshHosts {
            appendHost(host, nil)
        }
        for session in remoteSessions {
            let envId = (session["environmentId"] as? String) ?? (session["environment_id"] as? String)
            if let host = (session["hostLabel"] as? String) ?? (session["host"] as? String) ?? (session["environmentLabel"] as? String) {
                appendHost(host, envId)
            }
        }
        for node in backendEnvironmentNodes where node.kind == "ssh" || node.environmentId.hasPrefix("ssh:") {
            appendHost(node.hostLabel, node.environmentId)
        }
        return AccountIdentity.maskSensitiveText(raw, knownEmails: known, hostReplacements: hostReplacements, masked: true)
    }

    func showMessage(_ message: String, error: Bool = false) {
        guard error, !message.isEmpty else {
            rawLastOperationError = nil
            lastOperationError = nil
            pageHost.setAccessibilityHelp(nil)
            return
        }
        rawLastOperationError = message
        let safeMessage = maskSensitiveText(message, masked: privacyMaskAccounts)
        lastOperationError = safeMessage
        pageHost.setAccessibilityHelp(safeMessage)
        #if !NATIVE_UI_TEST
        guard presentedError == nil else { return }
        presentedError = safeMessage
        let alert = NSAlert(); alert.alertStyle = .warning
        alert.messageText = L10n.t("assistant.action_incomplete", fallback: "操作未完成"); alert.informativeText = safeMessage
        alert.addButton(withTitle: L10n.t("common.ok", fallback: "好"))
        presentSheetAlert(alert) { [weak self] _ in self?.presentedError = nil }
        #endif
    }
    func watchState() {
        let fd = open(state.path, O_EVTONLY); guard fd >= 0 else { return }
        let statusURL = state.appendingPathComponent("status.json")
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write], queue: stateWatchQueue)
        var lastStatusMtime: TimeInterval = -1
        var lastStatusSize: UInt64 = 0
        source.setEventHandler { [weak self] in
            guard let self else { return }
            self.stateWatchWorkItem?.cancel()
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                // 过滤状态目录内其他文件写入（如 ui-bootstrap-cache / SQLite WAL / config.json）导致的自激唤醒
                if let attrs = try? FileManager.default.attributesOfItem(atPath: statusURL.path) {
                    let mtime = (attrs[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
                    let size = (attrs[.size] as? NSNumber)?.uint64Value ?? 0
                    if mtime == lastStatusMtime && size == lastStatusSize { return }
                    lastStatusMtime = mtime
                    lastStatusSize = size
                }
                guard let data = try? Data(contentsOf: statusURL),
                      let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
                DispatchQueue.main.async { [weak self] in
                    let rawPid = (raw["pid"] as? NSNumber)?.int32Value
                    guard let self, self.bridge.ownedPID == nil || rawPid == self.bridge.ownedPID else { return }
                    let rawTaskRev = raw["taskRevision"] as? Int ?? 0
                    let pidChanged = rawPid != nil && self.lastObservedBackendPid != nil && rawPid != self.lastObservedBackendPid
                    if self.reachable && !pidChanged && rawTaskRev < self.statusValue.taskRevision { return }
                    if let rawPid {
                        self.lastObservedBackendPid = rawPid
                    }
                    let wasReachable = self.reachable
                    let taskChanged = self.statusValue.taskRevision != rawTaskRev
                    let prevRemoteSyncRevision = self.statusValue.remoteSyncRevision
                    let prevEnvironmentsRevision = self.environmentsRevision
                    let prevEnvironmentInstanceId = self.statusEnvironmentInstanceId
                    self.reachable = true
                    self.recoveryAttempts = 0
                    self.lastStatusEtag = ""
                    self.statusValue = self.mergeStatusSnapshot(raw, previous: self.statusValue)
                    let incomingEnvInstanceId = (raw["environmentsInstanceId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                    if let incomingEnvInstanceId, !incomingEnvInstanceId.isEmpty {
                        self.statusEnvironmentInstanceId = incomingEnvInstanceId
                    }
                    if raw["environments"] != nil
                        || raw["environmentsRevision"] != nil
                        || raw["focusedEnvironmentId"] != nil
                        || raw["remoteSessions"] != nil
                        || raw["focusedContextKey"] != nil {
                        self.syncEnvironmentsFromPayload(raw, notifyUI: true, notifyMenuPanel: false)
                    }
                    if self.statusValue.remoteSyncRevision != prevRemoteSyncRevision
                        || self.environmentsRevision != prevEnvironmentsRevision
                        || self.statusEnvironmentInstanceId != prevEnvironmentInstanceId {
                        self.usageLastFetchTimeByPeriod.removeAll()
                    }
                    self.handlePricingRevisionIfChanged()
                    self.updateViews()
                    if !wasReachable {
                        self.usageFetchErrorsByPeriod.removeAll()
                        self.usageNextRetryAtByPeriod.removeAll()
                        self.triggerActivePageRefreshAfterReconnect()
                    }
                    if !wasReachable || (taskChanged && (self.pendingAccountTaskId != nil || self.quotaRefreshing)) {
                        self.refresh()
                    }
                }
            }
            self.stateWatchWorkItem = work
            self.stateWatchQueue.asyncAfter(deadline: .now() + 0.04, execute: work)
        }
        source.setCancelHandler { close(fd) }; source.resume(); directorySource = source
    }
    /// 合并 status.json 快照：其中缺失的账号字段沿用上一次 socket status 的值，避免账号/费用 UI 瞬时清空。
    func mergeStatusSnapshot(_ raw: [String: Any], previous: LiveStatus) -> LiveStatus {
        var merged = LiveStatus(raw)
        if raw["hudEnabled"] == nil { merged.hudEnabled = previous.hudEnabled }
        if raw["activeAccountEmail"] == nil { merged.activeAccountEmail = previous.activeAccountEmail }
        if raw["activeFiveHourQuota"] == nil { merged.activeFiveHourQuota = previous.activeFiveHourQuota }
        if raw["activeSubscriptionTier"] == nil { merged.activeSubscriptionTier = previous.activeSubscriptionTier }
        if raw["accountsRevision"] == nil { merged.accountsRevision = previous.accountsRevision }
        if raw["pricingRevision"] == nil { merged.pricingRevision = previous.pricingRevision }
        if raw["liveAccountEmail"] == nil { merged.liveAccountEmail = previous.liveAccountEmail }
        if raw["oauthClientConfigured"] == nil { merged.oauthClientConfigured = previous.oauthClientConfigured }
        if raw["sshWindowsCount"] == nil && raw["sshWindows"] == nil {
            merged.sshWindowsCount = previous.sshWindowsCount
            merged.activeSshHosts = previous.activeSshHosts
        }
        if raw["focusedContextKey"] == nil { merged.focusedContextKey = previous.focusedContextKey }
        if raw["remoteObservedVersion"] == nil { merged.remoteObservedVersion = previous.remoteObservedVersion }
        if raw["remoteSyncRevision"] == nil { merged.remoteSyncRevision = previous.remoteSyncRevision }
        if raw["remoteSessions"] == nil { merged.remoteSessions = previous.remoteSessions }
        if let langTarget = pendingLanguageTarget {
            let resolvedLang = L10n.shared.resolveLocale(langTarget)
            merged.configuredLanguage = langTarget
            merged.locale = resolvedLang
        }
        if let hudTarget = pendingHudTarget {
            merged.hudEnabled = hudTarget
        }
        if pendingHudTarget == nil, let authoritative = raw["hudEnabled"] as? Bool,
           let configuration, configuration.value.hudEnabled != authoritative {
            configuration.value.hudEnabled = authoritative
            scheduleConfigurationSave()
        }
        return merged
    }

    static let remoteSessionsDidChangeNotification = Notification.Name("local.gravitybox.remoteSessionsDidChange")
}
