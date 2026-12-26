import Cocoa

extension Assistant {
    /// @testonly 保留供 test/native-ui.swift 验证菜单切号状态机，生产环境已统一由 MenuPanelController 承载。
    func buildAccountSwitchMenu() -> NSMenu {
        let switchSubmenu = NSMenu(title: L10n.t("assistant_account.switch_submenu"))
        switchSubmenu.showsStateColumn = true
        if cachedAccounts.isEmpty {
            let emptyItem = NSMenuItem(title: L10n.t("assistant_account.no_snapshots"), action: nil, keyEquivalent: "")
            emptyItem.isEnabled = false
            switchSubmenu.addItem(emptyItem)
        } else {
            let ordered = cachedAccounts.enumerated().sorted { lhs, rhs in
                let l = lhs.element["id"] as? String == activeAccountId
                let r = rhs.element["id"] as? String == activeAccountId
                return l == r ? lhs.offset < rhs.offset : l
            }.map(\.element)
            let masked = privacyMaskAccounts
            for acc in ordered {
                let id = acc["id"] as? String ?? ""
                let rawEmail = acc["email"] as? String ?? ""
                let accEmail = rawEmail.isEmpty
                    ? L10n.t("assistant_account.unknown_account")
                    : AccountIdentity.displayEmail(rawEmail, masked: masked)
                let label = (acc["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let shownLabel = masked ? AccountIdentity.maskDisplayName(label) : label
                let displayName = (!shownLabel.isEmpty && label.caseInsensitiveCompare(rawEmail) != .orderedSame)
                    ? "\(shownLabel) · \(accEmail)"
                    : accEmail
                let accTier = AccountIdentity.normalizeTier(acc["subscription_tier"] as? String)
                let title = [displayName, accTier, QuotaPresentation.menuQuotaText(acc)].filter { !$0.isEmpty }.joined(separator: " · ")
                let accItem = NSMenuItem(title: title, action: #selector(switchAccountFromMenu(_:)), keyEquivalent: "")
                accItem.target = self
                accItem.representedObject = id
                let isBlocked = acc["disabled"] as? Bool == true || acc["validation_blocked"] as? Bool == true
                let isCurrent = id == activeAccountId || (activeAccountId.isEmpty && rawEmail == statusValue.activeAccountEmail)
                accItem.isEnabled = !isBlocked && !isCurrent
                if isCurrent { accItem.state = .on }
                switchSubmenu.addItem(accItem)
            }
        }
        switchSubmenu.addItem(.separator())
        let manageItem = NSMenuItem(title: L10n.t("assistant_account.manage_accounts"), action: #selector(showAccountsFromMenuCard), keyEquivalent: "")
        manageItem.target = self
        switchSubmenu.addItem(manageItem)
        return switchSubmenu
    }
    @objc func showAccountsFromMenuCard() {
        closeMenuPopover()
        showAccounts()
    }
    func switchAccountByIdFromMenu(_ id: String) {
        guard !id.isEmpty, id != activeAccountId else { return }
        closeMenuPopover()
        let targetAccount = cachedAccounts.first(where: { ($0["id"] as? String) == id })
        let email = targetAccount?["email"] as? String ?? ""
        let name = targetAccount?["name"] as? String ?? ""
        requestInteractiveAccountSwitch(id: id, email: email, name: name)
    }

    func invalidateUsageReportCache() {
        cachedUsageReportsByPeriod.removeAll()
        usageLastFetchTimeByPeriod.removeAll()
        usageLastSuccessAtByPeriod.removeAll()
        usageNextRetryAtByPeriod.removeAll()
        usageRemoteSyncRevisionByPeriod.removeAll()
        usageFetchErrorsByPeriod.removeAll()
        bootstrappedUsagePeriods.removeAll()
        cachedInsightsBootstrapReports.removeAll()
        if var dash = cachedDashboardBootstrapSummary {
            dash.removeValue(forKey: "usage")
            dash["usagePendingSync"] = true
            cachedDashboardBootstrapSummary = dash
        }
        scheduleUIBootstrapSave(clearInsightsOnDisk: true)
        overview?.metricsKey = ""
        usagePage?.metricsKey = ""
        if contentVisible && currentPage == 2 {
            usagePage?.fetch()
        } else if contentVisible && currentPage == 3 {
            insightsPage?.fetch(force: true)
        }
        if menuTracking || isMenuPanelShown {
            let periodKey = menuPanelController.map { MenuPanelController.periods[$0.selectedPeriod] } ?? "today"
            let envId = menuPanelController?.selectedEnvironmentId ?? usageFilterScope.rawEnvironmentId
            fetchUsageSummary(period: periodKey, environmentId: envId, force: true, allowCached: false)
            menuPanelController?.syncFromAssistant()
        }
    }

    /// @testonly 保留供 test/native-ui.swift 验证菜单切号状态机，生产环境已统一由 MenuPanelController 承载。
    @objc func switchAccountFromMenu(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        switchAccountByIdFromMenu(id)
    }
    func requestInteractiveAccountSwitch(id: String, email: String, name: String, completion: (() -> Void)? = nil) {
        guard !id.isEmpty, !accountSwitchInFlight, reachable else { return }
        setAccountSwitchInFlight(true)
        bridge.send(["command": "account_switch_preflight", "id": id]) { [weak self] result in
            guard let self else { return }
            guard case .success(let payload) = result else {
                self.setAccountSwitchInFlight(false)
                if case .failure(let error) = result {
                    self.showMessage(L10n.t("assistant_account.preflight_failed", ["error": error.localizedDescription]), error: true)
                }
                return
            }
            let appRunning = payload["appRunning"] as? Bool == true
            let insidersRunning = payload["insidersRunning"] as? Bool == true
            let stableRunning = (payload["stableRunning"] as? Bool) ?? (appRunning && !insidersRunning)
            let uiRunning = (payload["uiRunning"] as? Bool) ?? stableRunning
            let detachedDaemonCount = payload["detachedDaemonCount"] as? Int ?? 0
            let detachedDaemonKinds = payload["detachedDaemonKinds"] as? [String] ?? []
            let shouldQuitUi = !insidersRunning && (uiRunning || Self.isAntigravityRunning())
            let shouldCleanDetachedDaemons = !insidersRunning && !shouldQuitUi && detachedDaemonCount > 0
            let shouldRelaunchAfterSwitch = shouldQuitUi
            let hasRunningTask = (payload["hasRunningTask"] as? Bool == true) || (payload["safe"] as? Bool == false)
            let preflightToken = payload["preflightToken"] as? String
            let masked = privacyMaskAccounts
            let targetDisplay = AccountIdentity.displayTarget(name: name, email: email, masked: masked, isEnglish: L10n.shared.isEnglish)
            let display = targetDisplay.isEmpty ? L10n.t("assistant_account.target_fallback") : targetDisplay
            if insidersRunning {
                self.setAccountSwitchInFlight(false)
                self.showMessage(L10n.t("assistant_account.insiders_running"), error: true)
                return
            }
            let performSwitch = { [weak self] in
                guard let self else { return }
                self.suppressLifecycleAutoQuit(seconds: 75.0)
                var switchReq: [String: Any] = ["command": "account_switch", "id": id, "target": "all", "autoRefreshToken": true]
                if let preflightToken, !preflightToken.isEmpty {
                    switchReq["preflightToken"] = preflightToken
                }
                self.bridge.send(switchReq) { [weak self] response in
                    guard let self else { return }; self.setAccountSwitchInFlight(false)
                    switch response {
                    case .failure(let error):
                        if shouldRelaunchAfterSwitch { self.relaunchAntigravityAfterSwitch() }
                        self.showMessage(L10n.t("assistant_account.switch_failed", ["error": error.localizedDescription]), error: true)
                    case .success(let value):
                        self.singleAccountRefreshNotices[id] = nil
                        self.singleAccountRefreshErrors[id] = nil
                        let maskedNow = self.privacyMaskAccounts
                        let shownEmail = AccountIdentity.displayEmail(email, masked: maskedNow)
                        let rawMsg = value["message"] as? String
                        let finalMsg = maskedNow
                            ? (rawMsg.map { AccountIdentity.maskEmailsInText($0, knownEmails: [email], masked: true) } ?? L10n.t("assistant_account.switched_to", ["email": shownEmail]))
                            : (rawMsg ?? L10n.t("assistant_account.switched_to", ["email": email]))
                        self.showMessage(finalMsg)
                        if shouldRelaunchAfterSwitch { self.relaunchAntigravityAfterSwitch() }
                        self.invalidateUsageReportCache()
                        self.refresh(); self.accountsPage?.fetch(); self.overview?.fetch(); completion?()
                    }
                }
            }
            let handleQuitResult: (QuitAntigravityResult) -> Void = { [weak self] quitResult in
                guard let self else { return }
                switch quitResult {
                case .exited:
                    performSwitch()
                case .uiStillRunning:
                    self.setAccountSwitchInFlight(false)
                    self.showMessage(L10n.t("assistant_account.quit_first"), error: true)
                case .detachedDaemonsRemaining(let kinds, let pids):
                    self.setAccountSwitchInFlight(false)
                    self.showMessage(
                        L10n.t("assistant_account.detached_daemons_remaining", [
                            "kinds": Self.formatDetachedDaemonKinds(kinds),
                            "pids": Self.formatDetachedDaemonPids(pids)
                        ]),
                        error: true
                    )
                }
            }
            let execute: (Bool) -> Void = { [weak self] confirmed in
                guard let self else { return }
                guard confirmed else { self.setAccountSwitchInFlight(false); return }
                #if NATIVE_UI_TEST
                if self.confirmSwitchForTesting != nil {
                    var testSwitchReq: [String: Any] = ["command": "account_switch", "id": id, "target": "all", "autoRefreshToken": true]
                    if let preflightToken, !preflightToken.isEmpty {
                        testSwitchReq["preflightToken"] = preflightToken
                    }
                    self.bridge.send(testSwitchReq) { [weak self] response in
                        guard let self else { return }; self.setAccountSwitchInFlight(false)
                        if case .success(let value) = response {
                            self.singleAccountRefreshNotices[id] = nil
                            self.singleAccountRefreshErrors[id] = nil
                            let maskedNow = self.privacyMaskAccounts
                            let shownEmail = AccountIdentity.displayEmail(email, masked: maskedNow)
                            let rawMsg = value["message"] as? String
                            let finalMsg = maskedNow
                                ? (rawMsg.map { AccountIdentity.maskEmailsInText($0, knownEmails: [email], masked: true) } ?? L10n.t("assistant_account.switched_to", ["email": shownEmail]))
                                : (rawMsg ?? L10n.t("assistant_account.switched_to", ["email": email]))
                            self.showMessage(finalMsg)
                            if shouldRelaunchAfterSwitch { self.relaunchAntigravityAfterSwitch() }
                            self.invalidateUsageReportCache()
                            self.refresh(); self.accountsPage?.fetch(); self.overview?.fetch(); completion?()
                        }
                    }
                    return
                }
                #endif
                if shouldQuitUi {
                    self.quitAntigravityAndWaitDetailed(completion: handleQuitResult)
                } else if shouldCleanDetachedDaemons {
                    self.terminateDetachedDaemonsGracefully(completion: handleQuitResult)
                } else {
                    performSwitch()
                }
            }
            let sshCount = payload["activeSshWindowsCount"] as? Int ?? 0
            let sshHostsList = payload["activeSshHosts"] as? [String] ?? []
            let sep = L10n.shared.isEnglish ? ", " : "、"
            let maskedForPrompt = self.privacyMaskAccounts
            let sshHostsSummary = sshHostsList.isEmpty
                ? "SSH"
                : sshHostsList
                    .map { SshEnvironmentResolver.displayHostLabel($0, masked: maskedForPrompt) }
                    .joined(separator: sep)
            var sshWarningSuffix = sshCount > 0
                ? "\n\n" + L10n.t("ssh.preflight.active_windows_warning", ["count": sshCount, "hosts": sshHostsSummary])
                : ""
            let sharedRemoteHosts = SshEnvironmentResolver.matchingHosts(
                forAccount: ["id": id, "email": email],
                hosts: self.canonicalRemoteHosts()
            ).filter { $0.state.isOnlineOrAuthExpired }
            if !sharedRemoteHosts.isEmpty {
                let sharedHostsSummary = sharedRemoteHosts
                    .map { SshEnvironmentResolver.displayHostLabel($0.hostLabel, environmentId: $0.environmentId, masked: maskedForPrompt) }
                    .joined(separator: sep)
                sshWarningSuffix += "\n\n" + L10n.t(
                    "accounts.ssh.shared_switch_confirm_note",
                    ["hosts": sharedHostsSummary],
                    fallback: L10n.shared.isEnglish
                        ? "Note: This account is also active on SSH host(s) (\(sharedHostsSummary)). Switching locally won't alter remote logins, though SSH windows will briefly disconnect during restart."
                        : "提示：该账号当前也正在 SSH 主机（\(sharedHostsSummary)）上使用；切换本机账号不会修改远端登录态，但本机重启期间 SSH 窗口会暂时断连。"
                )
            }
            if shouldCleanDetachedDaemons {
                #if NATIVE_UI_TEST
                if let confirm = self.confirmSwitchForTesting { confirm(display, execute); return }
                #endif
                let daemonAlert = NSAlert()
                daemonAlert.alertStyle = hasRunningTask ? .warning : .informational
                daemonAlert.messageText = L10n.t("assistant_account.switch_prompt_title", ["display": display])
                let bodyKey = hasRunningTask
                    ? "assistant_account.switch_detached_busy_body"
                    : "assistant_account.switch_detached_body"
                daemonAlert.informativeText = L10n.t(bodyKey, [
                    "kinds": Self.formatDetachedDaemonKinds(detachedDaemonKinds),
                    "count": detachedDaemonCount
                ]) + sshWarningSuffix
                let daemonConfirmBtn = daemonAlert.addButton(withTitle: L10n.t("assistant_account.switch_detached_confirm"))
                daemonConfirmBtn.hasDestructiveAction = true
                daemonConfirmBtn.keyEquivalent = ""
                let daemonCancelBtn = daemonAlert.addButton(withTitle: L10n.t("common.cancel"))
                daemonCancelBtn.keyEquivalent = "\u{1b}"
                self.presentSheetAlert(daemonAlert) { execute($0 == .alertFirstButtonReturn) }
                return
            }
            if hasRunningTask {
                #if NATIVE_UI_TEST
                if self.confirmSwitchForTesting != nil {
                    self.setAccountSwitchInFlight(false)
                    return
                }
                #endif
                let busyAlert = NSAlert()
                busyAlert.alertStyle = .warning
                busyAlert.messageText = L10n.t("assistant_account.switch_prompt_title", ["display": display])
                busyAlert.informativeText = L10n.t("assistant_account.switch_busy_body") + sshWarningSuffix
                let busyConfirmBtn = busyAlert.addButton(withTitle: L10n.t("assistant_account.switch_busy_confirm"))
                busyConfirmBtn.hasDestructiveAction = true
                busyConfirmBtn.keyEquivalent = ""
                let busyCancelBtn = busyAlert.addButton(withTitle: L10n.t("common.cancel"))
                busyCancelBtn.keyEquivalent = "\u{1b}"
                self.presentSheetAlert(busyAlert) { execute($0 == .alertFirstButtonReturn) }
                return
            }
            #if NATIVE_UI_TEST
            if let confirm = self.confirmSwitchForTesting { confirm(display, execute); return }
            #endif
            let alert = NSAlert()
            alert.alertStyle = .informational
            alert.messageText = L10n.t("assistant_account.switch_prompt_title", ["display": display])
            alert.informativeText = (shouldQuitUi
                ? L10n.t("assistant_account.switch_ready_body")
                : L10n.t("assistant_account.switch_stopped_body")) + sshWarningSuffix
            alert.addButton(withTitle: L10n.t("assistant_account.switch_confirm"))
            alert.addButton(withTitle: L10n.t("common.cancel"))
            self.presentSheetAlert(alert) { execute($0 == .alertFirstButtonReturn) }
        }
    }
    @objc func refreshAccountQuotas() {
        guard !quotaRefreshing, pendingAccountTaskId == nil, reachable else { return }
        quotaRefreshGeneration += 1
        let refreshGen = quotaRefreshGeneration
        quotaRefreshing = true; quotaRefreshStartedAt = Date(); quotaRefreshError = nil; updateQuotaRefreshControls()
        let poll = Timer(timeInterval: 0.35, repeats: true) { [weak self] _ in self?.refresh(taskPollOnly: true) }
        quotaRefreshPollTimer?.invalidate(); quotaRefreshPollTimer = poll
        RunLoop.main.add(poll, forMode: .common); RunLoop.main.add(poll, forMode: .eventTracking)
        bridge.send(["command": "quota_refresh_start"]) { [weak self] response in
            guard let self else { return }
            guard self.quotaRefreshing, refreshGen == self.quotaRefreshGeneration else {
                if case .success(let value) = response, let staleTaskId = value["taskId"] as? String, !staleTaskId.isEmpty {
                    self.bridge.send(["command": "task_cancel", "id": staleTaskId]) { _ in }
                }
                return
            }
            switch response {
            case .failure(let error): self.finishQuotaRefresh(error: error.localizedDescription)
            case .success(let value):
                guard let id = value["taskId"] as? String, !id.isEmpty else { self.finishQuotaRefresh(error: L10n.t("assistant_account.refresh_task_missing")); return }
                self.pendingAccountTaskId = id; self.refresh(taskPollOnly: true)
            }
        }
    }
    func finishQuotaRefresh(error: String?) {
        quotaRefreshGeneration += 1
        quotaRefreshing = false; quotaRefreshStartedAt = nil; pendingAccountTaskId = nil; quotaRefreshError = error; quotaRefreshPollTimer?.invalidate(); quotaRefreshPollTimer = nil
        let now = Date()
        lastAutoQuotaRefreshTriggerAt = now
        pendingAutoQuotaRefresh = false
        if let minutes = configuration?.value.quotaRefreshMinutes, [5, 10, 15, 30, 60].contains(minutes) {
            nextScheduledQuotaRefreshAt = now.addingTimeInterval(TimeInterval(minutes * 60))
        }
        if error == nil {
            singleAccountRefreshErrors.removeAll()
            singleAccountRefreshNotices.removeAll()
        }
        configureQuotaRefreshTimer(preserveSchedule: true)
        updateQuotaRefreshControls(); fetchAccountList(notifyPage: true); overview?.update(force: true); menuPanelController?.syncFromAssistant(); refresh()
    }
    func updateQuotaRefreshControls(forcePageUpdate: Bool = false) {
        let available = reachable && (pendingAccountTaskId == nil || quotaRefreshing)
        let overviewActiveId = ((overview?.lastSuccessfulSummary?["accounts"] as? [String: Any])?["currentAccountId"] as? String) ?? activeAccountId
        func apply(_ view: NSView) {
            if let control = view as? QuotaRefreshButton {
                let cid = control.identifier?.rawValue ?? ""
                let isOverviewHeroBtn = (control === overview?.refreshQuotaButton)
                if isOverviewHeroBtn && selectedOverviewRemoteSession() != nil {
                    control.applyGlobalRefreshState(globalBusy: remoteQuotaRefreshing, available: available, error: nil, cardBusy: remoteQuotaRefreshing)
                } else {
                    let targetId = isOverviewHeroBtn ? overviewActiveId : cid
                    let isCardBusy = !targetId.isEmpty && refreshingAccountIds.contains(targetId)
                    let resolvedErr = (isOverviewHeroBtn && !targetId.isEmpty ? singleAccountRefreshErrors[targetId] : nil) ?? quotaRefreshError
                    control.applyGlobalRefreshState(globalBusy: quotaRefreshing, available: available, error: resolvedErr, cardBusy: isCardBusy)
                }
            }
            for child in view.subviews { apply(child) }
        }
        if contentVisible || forcePageUpdate {
            apply(pageHost)
            if currentPage == 0 {
                overview?.syncLiveQuotaRefreshStatus()
            }
        }
        updateStatusItemState()
        if menuTracking || isMenuPanelShown {
            menuPanelController?.syncFromAssistant()
        }
    }
    func fetchAccountList(notifyPage: Bool = true, completion: ((Result<[String: Any], Error>) -> Void)? = nil) {
        if accountListInFlight {
            if let completion { accountListPendingWaiters.append(completion) }
            if notifyPage { accountListPendingNotifyPage = true }
            accountListPendingRefetch = true
            return
        }
        if let completion { accountListActiveWaiters.append(completion) }
        accountListActiveNotifyPage = notifyPage
        accountListInFlight = true
        accountListGeneration += 1
        let generation = accountListGeneration
        let requestRevision = statusValue.accountsRevision
        let requestLiveEmail = statusValue.liveAccountEmail
        accountListInFlightRevision = requestRevision
        accountListInFlightLiveEmail = requestLiveEmail
        lastAccountListFetchAt = Date()
        bridge.send(["command": "account_list"]) { [weak self] res in
            guard let self else { return }
            let shouldPendingRefetch = self.accountListPendingRefetch
            let pendingNotify = self.accountListPendingNotifyPage
            let shouldNotifyPage = self.accountListActiveNotifyPage
            self.accountListPendingRefetch = false
            self.accountListActiveNotifyPage = false
            self.accountListPendingNotifyPage = false
            self.accountListInFlight = false
            let waiters = self.accountListActiveWaiters
            self.accountListActiveWaiters.removeAll()
            if case .success(let val) = res, generation >= self.accountListGeneration, let list = val["accounts"] as? [[String: Any]] {
                self.hasLoadedAccountsOnce = true
                self.bootstrappedAccounts = false
                if val["environments"] != nil || val["environmentsRevision"] != nil || val["focusedEnvironmentId"] != nil {
                    self.syncEnvironmentsFromPayload(val, notifyUI: false)
                }
                self.cachedAccountsBootstrapPayload = val
                if self.statusValue.accountsRevision == requestRevision {
                    self.lastFetchedAccountsRevision = requestRevision
                }
                if self.statusValue.liveAccountEmail == requestLiveEmail {
                    self.lastFetchedLiveEmail = requestLiveEmail
                }
                var resolvedActiveId = val["activeId"] as? String ?? (val["currentAccountId"] as? String ?? "")
                if !self.statusValue.liveAccountEmail.isEmpty,
                   let live = list.first(where: { ($0["email"] as? String ?? "").caseInsensitiveCompare(self.statusValue.liveAccountEmail) == .orderedSame }),
                   let id = live["id"] as? String {
                    resolvedActiveId = id
                }
                self.activeAccountId = resolvedActiveId
                self.cachedAccounts = list.enumerated().sorted { lhs, rhs in
                    let l = lhs.element["id"] as? String == resolvedActiveId
                    let r = rhs.element["id"] as? String == resolvedActiveId
                    return l == r ? lhs.offset < rhs.offset : l
                }.map(\.element)
                if let cachedRec = self.cachedRecommendedAccountId,
                   cachedRec == resolvedActiveId || !self.cachedAccounts.contains(where: { ($0["id"] as? String) == cachedRec }) {
                    self.cachedRecommendedAccountId = nil
                }
                if let globalErr = self.quotaRefreshError, InterfaceText.isMultiAccountSummary(globalErr) {
                    let anyAccountHasIssue = self.cachedAccounts.contains { acc in
                        if acc["disabled"] as? Bool == true { return false }
                        let err = (acc["quota_refresh_error"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        if !err.isEmpty && !InterfaceText.isInternalDualWindowError(err) { return true }
                        if let quota = acc["quota"] as? [String: Any],
                           let stale = quota["stale_groups"] as? [[String: Any]], !stale.isEmpty {
                            return true
                        }
                        return false
                    }
                    if !anyAccountHasIssue {
                        self.quotaRefreshError = nil
                    }
                }
                self.hasLoadedAccountsOnce = true
                let dashAccountsUpdated = self.syncDashboardBootstrapAccountsFromCache()
                self.scheduleUIBootstrapSave()
                self.updateQuotaRefreshControls()
                self.menuPanelController?.syncFromAssistant()
                if dashAccountsUpdated, let dash = self.overview, self.currentPage == 0,
                   dash.metricsLoading || dash.lastSuccessfulSummary == nil {
                    dash.applyFreshAccountsBootstrapIfNeeded()
                }
                if shouldNotifyPage { self.accountsPage?.fetch(val) }
                self.refreshRecommendedAccountIfNeeded()
                self.checkAndTriggerOverdueQuotaRefreshIfNeeded()
            }
            for waiter in waiters { waiter(res) }
            if shouldPendingRefetch {
                let queuedWaiters = self.accountListPendingWaiters
                self.accountListPendingWaiters.removeAll()
                self.accountListActiveWaiters.append(contentsOf: queuedWaiters)
                self.fetchAccountList(notifyPage: pendingNotify)
            }
        }
    }

    func refreshRecommendedAccountIfNeeded(force: Bool = false) {
        if cachedAccounts.count <= 1 {
            if cachedRecommendedAccountId != nil {
                cachedRecommendedAccountId = nil
                accountsPage?.recommendedAccountId = nil
                menuPanelController?.syncFromAssistant(updateSize: true)
            }
            return
        }
        guard reachable,
              !(contentVisible && currentPage == 1),
              (menuTracking || isMenuPanelShown),
              !recommendationPreviewInFlight else { return }
        let fingerprint = "\(lastFetchedAccountsRevision)|\(activeAccountId)|\(cachedAccounts.count)"
        guard force || fingerprint != lastRecommendedAccountsFingerprint else { return }
        recommendationPreviewInFlight = true
        bridge.send(["command": "auto_switch_best", "preview": true]) { [weak self] res in
            guard let self else { return }
            self.recommendationPreviewInFlight = false
            guard case .success(let value) = res else { return }
            self.lastRecommendedAccountsFingerprint = fingerprint
            let candidate = value["account"] as? [String: Any]
            let candidateId = candidate?["id"] as? String
            let shouldSwitch = value["shouldSwitch"] as? Bool ?? false
            let nextId = (shouldSwitch && candidateId != nil && candidateId != self.activeAccountId) ? candidateId : nil
            if self.cachedRecommendedAccountId != nextId {
                self.cachedRecommendedAccountId = nextId
                self.accountsPage?.recommendedAccountId = nextId
                self.menuPanelController?.syncFromAssistant(updateSize: true)
            }
        }
    }
    /// 将内存中最新的活跃账号配额同步回填至 `cachedDashboardBootstrapSummary["accounts"]`，
    /// 避免主窗口闲置卸载后重开时首帧仍渲染数小时前的陈旧总览快照而闪现「已过期」。
    @discardableResult
    func syncDashboardBootstrapAccountsFromCache() -> Bool {
        guard let rawActive = resolvedActiveAccount() else { return false }
        let active = canonicalRemoteHosts().isEmpty ? rawActive : fusedAccount(rawActive)
        let activeEmail = (active["email"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !activeEmail.isEmpty else { return false }
        let rawActiveStamp = QuotaPresentation.number(active["quotaLastUpdated"])
            ?? QuotaPresentation.number(active["quota_last_updated"])
            ?? QuotaPresentation.number((active["quota"] as? [String: Any])?["last_updated"])
            ?? 0
        let activeStampSec = rawActiveStamp > 10_000_000_000 ? rawActiveStamp / 1000.0 : rawActiveStamp

        var dash = cachedDashboardBootstrapSummary ?? ["usagePendingSync": true]
        let existingAcc = dash["accounts"] as? [String: Any]
        let existingEmail = (existingAcc?["activeEmail"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawExistingStamp = QuotaPresentation.number(existingAcc?["quotaLastUpdated"])
            ?? QuotaPresentation.number((existingAcc?["quota"] as? [String: Any])?["last_updated"])
            ?? 0
        let existingStampSec = rawExistingStamp > 10_000_000_000 ? rawExistingStamp / 1000.0 : rawExistingStamp

        let emailChanged = existingEmail.caseInsensitiveCompare(activeEmail) != .orderedSame
        let hasNewerQuota = activeStampSec > 0 && activeStampSec > existingStampSec
        guard existingAcc == nil || emailChanged || hasNewerQuota else { return false }

        var mergedAcc = existingAcc ?? [:]
        mergedAcc["currentAccountId"] = (active["id"] as? String) ?? activeAccountId
        mergedAcc["activeEmail"] = activeEmail
        mergedAcc["currentEmail"] = activeEmail
        mergedAcc["activeName"] = (active["name"] as? String) ?? ""
        if let tier = active["subscription_tier"] as? String, !tier.isEmpty {
            mergedAcc["activeTier"] = tier
        }
        if !statusValue.liveAccountEmail.isEmpty {
            mergedAcc["liveAccountEmail"] = statusValue.liveAccountEmail
            mergedAcc["isLiveVerified"] = statusValue.liveAccountEmail.caseInsensitiveCompare(activeEmail) == .orderedSame
        }
        if activeStampSec > 0 {
            mergedAcc["quotaLastUpdated"] = activeStampSec
            mergedAcc["lastUpdated"] = activeStampSec
            let ageSec = max(0, Date().timeIntervalSince1970 - activeStampSec)
            mergedAcc["isStale"] = ageSec > quotaStaleThresholdSeconds
            mergedAcc["staleHours"] = Int(ageSec / 3600.0)
        }
        let refreshErr = (active["quota_refresh_error"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        mergedAcc["quotaRefreshError"] = refreshErr

        let copyKeys = [
            "quotaSourceEnvironmentId", "activeRemoteEnvIds",
            "fiveHourRemaining", "weeklyRemaining",
            "geminiFiveHourRemaining", "geminiWeeklyRemaining",
            "geminiFiveHourResetCountdown", "geminiWeeklyResetCountdown", "geminiResetCountdown",
            "claudeFiveHourRemaining", "claudeWeeklyRemaining",
            "claudeFiveHourResetCountdown", "claudeWeeklyResetCountdown", "claudeResetCountdown",
            "argonWeeklyRemaining", "argonWeeklyResetCountdown", "argonResetCountdown",
            "carbonWeeklyRemaining", "carbonWeeklyResetCountdown", "carbonResetCountdown",
            "resetTime", "resetCountdown",
            "staleGroups", "stale_groups", "models", "quota",
            "familyWindows", "argonStatus", "carbonStatus",
            "standaloneModels", "projectedQuotaGroups",
            "refreshState", "quotaWarnings", "quotaWarningCodes"
        ]
        for key in copyKeys {
            if let val = active[key] {
                mergedAcc[key] = val
            } else {
                mergedAcc.removeValue(forKey: key)
            }
        }
        dash["accounts"] = mergedAcc
        dash.removeValue(forKey: "accountsError")
        dash.removeValue(forKey: "accounts_error")
        cachedDashboardBootstrapSummary = dash
        return true
    }

    func failPendingQuotaRefresh(_ message: String, cancelBackendTask: Bool = false) {
        guard quotaRefreshing || pendingAccountTaskId != nil else { return }
        let staleTaskId = pendingAccountTaskId
        quotaRefreshing = false; pendingAccountTaskId = nil; quotaRefreshStartedAt = nil
        quotaRefreshError = message; quotaRefreshPollTimer?.invalidate(); quotaRefreshPollTimer = nil
        if cancelBackendTask, let staleTaskId, !staleTaskId.isEmpty, reachable {
            bridge.send(["command": "task_cancel", "id": staleTaskId]) { _ in }
        }
    }
}
