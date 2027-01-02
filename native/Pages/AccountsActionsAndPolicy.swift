import Cocoa

extension AccountsPage {
    func computeRenderedFingerprint(remoteHosts: [CanonicalHostEnvironment]) -> String {
        let displayAccounts = remoteHosts.isEmpty ? accounts : accounts.map { app.fusedAccount($0) }
        let localPart = "\(app.privacyMaskAccounts):\(activeId):\(app.statusValue.liveAccountEmail):\(app.quotaStaleThresholdSeconds):" + displayAccounts.map { item in
            let id = item["id"] as? String ?? ""
            let rev = item["revision"] as? String ?? ""
            let g5Cd = item["geminiFiveHourResetCountdown"] as? String ?? ""
            let gWCd = item["geminiWeeklyResetCountdown"] as? String ?? ""
            let cWCd = item["claudeWeeklyResetCountdown"] as? String ?? ""
            let aWCd = item["argonWeeklyResetCountdown"] as? String ?? ""
            let models = item["models"] as? [[String: Any]] ?? []
            let modelsCd = models.map { ($0["reset_countdown"] as? String) ?? "" }.joined(separator: ",")
            let dis = (item["disabled"] as? Bool == true) ? "1" : "0"
            let vblk = (item["validation_blocked"] as? Bool == true) ? "1" : "0"
            let credState = (item["credentialReadiness"] as? [String: Any])?["state"] as? String ?? ""
            let standbyMode = app.standbyRefreshMode(item) ?? ""
            let singleNotice = app.singleAccountRefreshNotices[id] ?? ""
            let singleErr = app.singleAccountRefreshErrors[id] ?? ""
            let sourceEnv = item["quotaSourceEnvironmentId"] as? String ?? ""
            let freshness = item["quotaFreshness"] as? String ?? ""
            if !rev.isEmpty {
                return "\(id):\(item["name"] as? String ?? ""):\(rev):\(dis):\(vblk):\(credState):\(standbyMode):\(singleNotice):\(singleErr):\(sourceEnv):\(freshness):\(g5Cd):\(gWCd):\(cWCd):\(aWCd):\(modelsCd):\(QuotaPresentation.fingerprint(item))"
            }
            let g5h = item["geminiFiveHourRemaining"] as? Int ?? -1
            let gWk = item["geminiWeeklyRemaining"] as? Int ?? -1
            let c5h = item["claudeFiveHourRemaining"] as? Int ?? -1
            let cWk = item["claudeWeeklyRemaining"] as? Int ?? -1
            let aWk = item["argonWeeklyRemaining"] as? Int ?? -1
            let label = item["custom_label"] as? String ?? ""

            let tier = item["subscription_tier"] as? String ?? ""
            let err = item["quota_refresh_error"] as? String ?? ""
            let lastUp = Int(QuotaPresentation.number(item["quota_last_updated"])
                ?? QuotaPresentation.number(item["quotaLastUpdated"])
                ?? QuotaPresentation.number((item["quota"] as? [String: Any])?["last_updated"])
                ?? 0)
            let modelsKey = models.map { m in
                let mName = m["name"] as? String ?? ""
                let mPct = m["percentage"] as? Int ?? -1
                let mCd = m["reset_countdown"] as? String ?? (m["resetCountdown"] as? String ?? "")
                return "\(mName)=\(mPct)=\(mCd)"
            }.joined(separator: ",")
            return "\(id):\(g5h):\(gWk):\(c5h):\(cWk):\(aWk):\(label):\(tier):\(dis):\(standbyMode):\(singleNotice):\(singleErr):\(sourceEnv):\(freshness):\(err):\(lastUp):\(modelsKey):\(QuotaPresentation.fingerprint(item))"
        }.joined(separator: "|")
        let remotePart = remoteHosts.map { host in
            return "\(host.environmentId):\(host.hostLabel):\(host.primaryRemoteKey):\(host.state.rawValue):\(host.windowCount):\(host.email):\(host.tier):\(host.matchedLocalAccountId ?? ""):\(host.probing ? 1 : 0):\(host.quotaLastUpdated):\(host.observedAt):\(host.lastError):\(QuotaPresentation.fingerprint(host.rawSession))"
        }.joined(separator: ";")
        return "\(localPart)||remotes:\(remotePart)"
    }

    func fetch(_ snapshot: [String:Any]? = nil) {
        let receive: (Result<[String:Any],Error>) -> Void = { [weak self] response in
            guard let self else { return }
            switch response {
            case .failure(let error):
                if !self.app.reachable && self.app.bridge.isOwnedProcessRunning {
                    return
                }
                let safeErr = AccountIdentity.maskEmailsInText(
                    error.localizedDescription,
                    knownEmails: [],
                    masked: AccountIdentity.isPrivacyMaskEnabled
                )
                self.accountReadError = L10n.t("accounts.read_failed", ["error": safeErr])
                self.rebuildAccountCards()
            case .success(let value):
                let recovered = self.accountReadError != nil; self.accountReadError = nil
                if recovered { self.renderedFingerprint = "" }
                self.accounts = value["accounts"] as? [[String: Any]] ?? []
                self.activeId = value["activeId"] as? String ?? (value["currentAccountId"] as? String ?? "")
                if !self.app.statusValue.liveAccountEmail.isEmpty,
                   let live = self.accounts.first(where: { ($0["email"] as? String ?? "").caseInsensitiveCompare(self.app.statusValue.liveAccountEmail) == .orderedSame }),
                   let liveID = live["id"] as? String { self.activeId = liveID }
                self.accounts = self.accounts.enumerated().sorted { left, right in
                    let l = left.element["id"] as? String == self.activeId, r = right.element["id"] as? String == self.activeId
                    return l == r ? left.offset < right.offset : l
                }.map(\.element)
                self.updateAutoSwitchState()
                let remoteHosts = self.app.canonicalRemoteHosts()
                let newFingerprint = self.computeRenderedFingerprint(remoteHosts: remoteHosts)
                if newFingerprint != self.renderedFingerprint {
                    self.renderedFingerprint = newFingerprint
                    self.rebuildAccountCards(hosts: remoteHosts)
                } else {
                    self.applyRemoteCardRefreshState(hosts: remoteHosts)
                }
                let recommendationKey = newFingerprint + ":" + String(Int(Date().timeIntervalSince1970 / 60))
                if self.autoSwitchToggle.state == .on && recommendationKey != self.recommendationFingerprint {
                    self.recommendationFingerprint = recommendationKey; self.evaluateRecommendationPreview()
                }
                if let pending = value["pendingSwitch"] as? Bool {
                    self.hasPendingSwitch = pending
                } else if let pendingObj = value["pendingSwitch"] as? [String: Any], let p = pendingObj["isPending"] as? Bool {
                    self.hasPendingSwitch = p
                } else {
                    self.hasPendingSwitch = false
                }
                self.pendingRecoveryBox.isHidden = !self.hasPendingSwitch
                // A05: 清理已删除账号 / 已被其他刷新路径更新的旧失败态，再把页面级状态贴回当前按钮。
                let currentIds = Set(self.accounts.compactMap { $0["id"] as? String })
                self.accountRefreshErrors = self.accountRefreshErrors.filter { currentIds.contains($0.key) }
                self.accountRefreshErrorStamps = self.accountRefreshErrorStamps.filter { currentIds.contains($0.key) }
                for id in Array(self.accountRefreshErrorStamps.keys) where self.quotaStamp(for: id) != self.accountRefreshErrorStamps[id] {
                    self.accountRefreshErrors[id] = nil
                    self.accountRefreshErrorStamps[id] = nil
                    self.app.singleAccountRefreshErrors[id] = nil
                }
                self.applyCardRefreshState()
            }
        }
        if let snapshot {
            receive(.success(snapshot))
        } else if !app.reachable && app.bridge.isOwnedProcessRunning {
            accountReadError = nil
            if let bootPayload = app.cachedAccountsBootstrapPayload, accounts.isEmpty {
                receive(.success(bootPayload))
            }
        } else {
            app.fetchAccountList(notifyPage: false, completion: receive)
        }
    }


    func currentActiveAccountPayload() -> [String: Any]? {
        if !activeId.isEmpty, let matched = accounts.first(where: { ($0["id"] as? String) == activeId }) {
            return app.canonicalRemoteHosts().isEmpty ? matched : app.fusedAccount(matched)
        }
        return app.resolvedActiveAccount()
    }

    func monitoredModelSummaryLabel() -> String {
        let raw = autoSwitchConfig["monitored_model"] as? String ?? "all"
        return QuotaPresentation.monitoredModelDisplayName(raw, activeAccount: currentActiveAccountPayload(), accounts: accounts)
    }

    func updateAutoSwitchState() {
        let reachable = app.reachable
        autoSwitchToggle.isEnabled = reachable && !savingPolicy
        let isEnabled = autoSwitchToggle.state == .on
        let threshold = max(1, intVal(autoSwitchConfig, "reserve_percentage", fallback: intVal(autoSwitchConfig, "reservePercentage", fallback: 10)))
        let candidateMin = max(1, intVal(autoSwitchConfig, "candidate_min_percentage", fallback: intVal(autoSwitchConfig, "candidateMinPercentage", fallback: 30)))
        let rawModel = (autoSwitchConfig["monitored_model"] as? String ?? "all").trimmingCharacters(in: .whitespacesAndNewlines)
        let activeAcc = currentActiveAccountPayload()
        let effectiveKey = QuotaPresentation.effectiveMonitoredModelKey(rawModel, activeAccount: activeAcc)
        let monitored = monitoredModelSummaryLabel()

        policyBox.fillColor = Design.card
        if isEnabled {
            let baseSubtitle = L10n.t("accounts.smart_switch.subtitle", ["monitored": monitored, "threshold": threshold, "min": candidateMin])
            let hasRemoteHosts = !app.canonicalRemoteHosts().isEmpty
            policySubtitleLabel.stringValue = hasRemoteHosts
                ? "\(baseSubtitle) · \(L10n.t("accounts.ssh.policy_local_suffix", fallback: "仅作用于本机"))"
                : baseSubtitle
            let rawDisplay = QuotaPresentation.monitoredModelDisplayName(rawModel, accounts: accounts)
            if !rawModel.isEmpty, rawModel.lowercased() != "all", effectiveKey.lowercased() != rawModel.lowercased(), rawDisplay != monitored {
                policySubtitleLabel.toolTip = nil
                policySubtitleLabel.setAccessibilityHelp(L10n.t("accounts.smart_switch.adapted_tooltip", ["raw": rawDisplay, "effective": monitored], fallback: "原配置监测 \(rawDisplay)，当前账号已自适应为 \(monitored)"))
            } else {
                policySubtitleLabel.toolTip = nil
                policySubtitleLabel.setAccessibilityHelp(nil)
            }
        } else {
            policySubtitleLabel.stringValue = L10n.t(
                "accounts.smart_switch.subtitle_inactive",
                fallback: L10n.shared.isEnglish
                    ? "Suggests a higher-quota backup account when primary quota runs low"
                    : "当主力模型剩余配额过低时，提醒切换高配额备用账号"
            )
            policySubtitleLabel.toolTip = nil
            policySubtitleLabel.setAccessibilityHelp(nil)
        }
        if isEnabled {
            policyBox.borderWidth = 0.5
            policyBox.borderColor = Design.dynamicAlpha(Design.blue, 0.32)
            autoSwitchBadgeBox.fillColor = Design.dynamicAlpha(Design.blue, 0.12)
            autoSwitchBadgeBox.borderColor = Design.dynamicAlpha(Design.blue, 0.24)
            autoSwitchBadgeIcon.contentTintColor = Design.blue
            autoSwitchStatusBadge.title = L10n.t("accounts.smart_switch.enabled_badge", ["threshold": threshold])
            autoSwitchStatusBadge.tint = Design.blue
        } else {
            policyBox.borderWidth = 0.5
            policyBox.borderColor = Design.border
            autoSwitchBadgeBox.fillColor = Design.inactivePillFill
            autoSwitchBadgeBox.borderColor = Design.inactivePillBorder
            autoSwitchBadgeIcon.contentTintColor = Design.inactivePill
            autoSwitchStatusBadge.title = L10n.t("accounts.smart_switch.disabled")
            autoSwitchStatusBadge.tint = Design.inactivePill
        }
        configButton.isEnabled = reachable
        configButton.alphaValue = 1.0
    }

    func fetchPolicy() {
        guard !policyInFlight else { return }
        guard app.reachable || !app.bridge.isOwnedProcessRunning else { return }
        policyInFlight = true
        app.bridge.send(["command": "auto_switch_get"]) { [weak self] response in
            guard let self else { return }
            self.policyInFlight = false
            if case .success(let value) = response, let cfg = value["config"] as? [String: Any] {
                self.autoSwitchConfig = cfg
                let isEnabled = cfg["enabled"] as? Bool == true
                self.autoSwitchToggle.state = isEnabled ? .on : .off
                self.updateAutoSwitchState()
                if isEnabled {
                    self.evaluateRecommendationPreview()
                } else {
                    // A04: 关闭后统一复位推荐条、推荐账号与按钮标识，避免残留“切换至此账号”。
                    self.clearRecommendation()
                }
            } else {
                self.updateAutoSwitchState()
            }
        }
    }

    /// A04: 唯一的推荐状态复位入口（fetchPolicy / savePolicy / 预览失败 / 开关关闭共用）。
    func clearRecommendation() {
        recommendationFingerprint = ""
        lastRecommendationState = nil
        recommendedAccountId = nil
        app.cachedRecommendedAccountId = nil
        app.lastRecommendedAccountsFingerprint = ""
        recommendationLabel.stringValue = ""
        switchRecommendedBtn.identifier = nil
        switchRecommendedBtn.isHidden = true
        recommendationDivider.isHidden = true
        recommendationRow.isHidden = true
        rebuildAccountCards()
    }

    func evaluateRecommendationPreview() {
        guard autoSwitchToggle.state == .on else {
            clearRecommendation()
            return
        }
        app.bridge.send(["command": "auto_switch_best", "preview": true]) { [weak self] response in
            guard let self else { return }
            // 开关在请求期间被关闭：不要用旧响应把推荐条重新显示出来。
            guard self.autoSwitchToggle.state == .on else {
                self.clearRecommendation()
                return
            }
            if case .success(let value) = response {
                let candidate = value["account"] as? [String: Any]
                let candidateId = candidate?["id"] as? String
                let shouldSwitch = value["shouldSwitch"] as? Bool ?? false
                let reason = value["reason"] as? String ?? ""
                self.recommendedAccountId = shouldSwitch ? candidateId : nil
                self.app.cachedRecommendedAccountId = self.recommendedAccountId
                self.updateRecommendationBanner(shouldSwitch: shouldSwitch, candidate: candidate, reason: reason)
            } else {
                self.clearRecommendation()
                return
            }
            self.rebuildAccountCards()
        }
    }

    func updateRecommendationBanner(shouldSwitch: Bool, candidate: [String: Any]?, reason: String) {
        guard autoSwitchToggle.state == .on else {
            clearRecommendation()
            return
        }
        lastRecommendationState = (shouldSwitch, candidate, reason)
        let masked = app.privacyMaskAccounts
        let knownEmails = accounts.compactMap { $0["email"] as? String } + [candidate?["email"] as? String].compactMap { $0 }
        let safeReason = AccountIdentity.maskEmailsInText(reason, knownEmails: knownEmails, masked: masked)
        if shouldSwitch, let candidate, let cId = candidate["id"] as? String, cId != activeId {
            let email = candidate["email"] as? String ?? ""
            let name = (candidate["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let shownName = masked ? AccountIdentity.maskDisplayName(name) : name
            let shownEmail = AccountIdentity.displayEmail(email, masked: masked)
            let displayName = (!shownName.isEmpty && name.caseInsensitiveCompare(email) != .orderedSame && !shownEmail.isEmpty)
                ? "\(shownName) · \(shownEmail)"
                : (shownEmail.isEmpty ? shownName : shownEmail)
            recommendationLabel.stringValue = L10n.t("accounts.smart_switch.recommend_low", ["display": displayName])
            recommendationLabel.textColor = .labelColor
            recommendationLabel.toolTip = nil
            switchRecommendedBtn.identifier = NSUserInterfaceItemIdentifier(cId)
            switchRecommendedBtn.isHidden = false
            recommendationDivider.isHidden = false
            recommendationRow.isHidden = false
        } else if let candidate, let cId = candidate["id"] as? String, cId != activeId {
            let email = candidate["email"] as? String ?? ""
            let name = (candidate["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let shownName = masked ? AccountIdentity.maskDisplayName(name) : name
            let shownEmail = AccountIdentity.displayEmail(email, masked: masked)
            let displayName = (!shownName.isEmpty && name.caseInsensitiveCompare(email) != .orderedSame && !shownEmail.isEmpty)
                ? "\(shownName) · \(shownEmail)"
                : (shownEmail.isEmpty ? shownName : shownEmail)

            recommendationLabel.stringValue = safeReason.isEmpty ? L10n.t("accounts.smart_switch.backup_display", ["display": displayName]) : safeReason
            recommendationLabel.textColor = Design.secondary
            switchRecommendedBtn.isHidden = true
            recommendationDivider.isHidden = false
            recommendationRow.isHidden = false
        } else if let candidate, let cId = candidate["id"] as? String, cId == activeId {
            recommendationLabel.stringValue = L10n.t("accounts.smart_switch.best_current")
            recommendationLabel.textColor = Design.secondary
            switchRecommendedBtn.isHidden = true
            recommendationDivider.isHidden = false
            recommendationRow.isHidden = false
        } else {
            recommendationLabel.stringValue = safeReason.isEmpty ? L10n.t("accounts.smart_switch.no_candidate") : safeReason
            recommendationLabel.textColor = Design.secondary
            switchRecommendedBtn.isHidden = true
            recommendationDivider.isHidden = false
            recommendationRow.isHidden = false
        }
    }

    @objc func switchRecommendedAccount(_ sender: NSButton) {
        guard app.reachable, let id = recommendedAccountId, !id.isEmpty, id != activeId else { return }
        let btn = NSButton()
        btn.identifier = NSUserInterfaceItemIdentifier(id)
        switchCardAccountById(btn)
    }

    @objc func refreshSingleAccountById(_ sender: NSButton) {
        let id = sender.identifier?.rawValue ?? ""
        guard !id.isEmpty, app.reachable, !app.refreshingAccountIds.contains(id) else { return }
        accountRefreshErrors[id] = nil
        accountRefreshErrorStamps[id] = nil
        let targetAccount = accounts.first(where: { ($0["id"] as? String) == id })
        let email = targetAccount?["email"] as? String ?? L10n.t("accounts.account_fallback")
        app.refreshSingleAccountQuota(id: id) { [weak self] response in
            guard let self else { return }
            switch response {
            case .failure(let error):
                self.accountRefreshErrors[id] = error.localizedDescription
                self.accountRefreshErrorStamps[id] = self.quotaStamp(for: id)
                self.app.showMessage(L10n.t("accounts.refresh.single_failed", ["email": email, "error": error.localizedDescription]), error: true)
            case .success(let value):
                self.accountRefreshErrors[id] = nil
                self.accountRefreshErrorStamps[id] = nil
                let msg = (value["standbyDeferred"] as? Bool == true)
                    ? (value["notice"] as? String ?? value["message"] as? String ?? L10n.t("accounts.refresh.single_success", ["email": email]))
                    : (value["message"] as? String ?? L10n.t("accounts.refresh.single_success", ["email": email]))
                self.app.showMessage(msg)
                self.app.refresh()
            }
            self.applyCardRefreshState()
        }
        applyCardRefreshState()
    }

    @objc func showPolicySettings() {
        guard app.reachable, let window = app.window, window.activeSheetWindow == nil else { return }
        let sheet = AccountPolicySheet(app: app, config: autoSwitchConfig) { [weak app = self.app] in app?.accountsPage?.fetchPolicy() }
        policySheet = sheet; sheet.show(in: window) { [weak self] in self?.policySheet = nil }
    }

    @objc func savePolicy() {
        guard !savingPolicy else { return }
        let oldEnabled = autoSwitchConfig["enabled"] as? Bool == true
        guard app.reachable else {
            autoSwitchToggle.state = oldEnabled ? .on : .off
            updateAutoSwitchState()
            return
        }
        let enabled = autoSwitchToggle.state == .on
        savingPolicy = true
        autoSwitchToggle.isEnabled = false
        updateAutoSwitchState()
        let payload: [String: Any] = [
            "command": "auto_switch_set",
            "config": [
                "enabled": enabled
            ]
        ]
        app.bridge.send(payload) { [weak self] response in
            guard let self else { return }
            self.savingPolicy = false
            self.autoSwitchToggle.isEnabled = self.app.reachable
            switch response {
            case .failure(let error):
                self.autoSwitchToggle.state = oldEnabled ? .on : .off
                self.updateAutoSwitchState()
                self.app.showMessage(L10n.t("accounts.smart_switch.save_failed", ["error": error.localizedDescription]), error: true)
            case .success(let value):
                self.autoSwitchConfig = value["config"] as? [String:Any] ?? self.autoSwitchConfig.merging(["enabled": enabled]) { _, new in new }
                self.updateAutoSwitchState()
                if enabled {
                    self.evaluateRecommendationPreview()
                } else {
                    // A04: 与 fetchPolicy 共用同一复位路径。
                    self.clearRecommendation()
                }
                self.app.showMessage(enabled ? L10n.t("accounts.smart_switch.enabled_msg") : L10n.t("accounts.smart_switch.disabled_msg"))
                self.app.refresh()
            }
        }
    }



    @objc func togglePrivacyMask() {
        app.togglePrivacyMaskAccounts()
    }

    func refreshPrivacyMaskState() {
        applyPrivacyEyeButtonState(privacyEyeButton, masked: app.privacyMaskAccounts, symbolSize: 14, animated: true)
        applyPrivacyFadeTransition(to: [cardsStack, remoteCardsStack, recommendationLabel])
        renderedFingerprint = ""
        let remoteHosts = app.canonicalRemoteHosts()
        renderedFingerprint = computeRenderedFingerprint(remoteHosts: remoteHosts)
        rebuildAccountCards(hosts: remoteHosts)
        if let rec = lastRecommendationState, autoSwitchToggle.state == .on {
            updateRecommendationBanner(shouldSwitch: rec.shouldSwitch, candidate: rec.candidate, reason: rec.reason)
        }
    }

    @objc func refreshAllQuotas() {
        app.refreshAllQuotasIncludingRemotes()
        syncRemoteSessionsUI()
    }

    @objc func addAccount() {
        guard app.reachable, let window = app.window, window.activeSheetWindow == nil else { return }
        let sheet = AddAccountSheet(app: app, accountCount: accounts.count, accounts: accounts) { [weak app = self.app] in app?.accountsPage?.fetch(); app?.refresh() }
        addAccountSheet = sheet
        sheet.show(in: window) { [weak self] in self?.addAccountSheet = nil }
    }

    @objc func rollbackSwitch() {
        guard app.reachable, !rollbackInFlight, let window = app.window, window.activeSheetWindow == nil, rollbackButton.isEnabled else { return }
        let presentRollbackConfirm: (AntigravityProcessInspection) -> Void = { [weak self] inspection in
            guard let self, self.app.reachable, let window = self.app.window, window.activeSheetWindow == nil else {
                self?.rollbackInFlight = false
                self?.rollbackButton.isEnabled = self?.app.reachable ?? false
                return
            }
            self.rollbackInFlight = false
            self.rollbackButton.isEnabled = self.app.reachable
            let hasDetachedOnly = !inspection.hasUiProcesses && !inspection.detachedDaemons.isEmpty
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = L10n.t("accounts.rollback.confirm_title")
            let confirmButton: NSButton
            if hasDetachedOnly {
                alert.informativeText = L10n.t("accounts.rollback.detached_confirm_body", [
                    "kinds": Assistant.formatDetachedDaemonKinds(inspection.detachedDaemonKinds),
                    "count": inspection.detachedDaemons.count
                ])
                confirmButton = alert.addButton(withTitle: L10n.t("accounts.rollback.detached_confirm_action"))
            } else {
                alert.informativeText = L10n.t("accounts.rollback.confirm_body")
                confirmButton = alert.addButton(withTitle: L10n.t("accounts.rollback.confirm_action"))
            }
            confirmButton.hasDestructiveAction = true
            confirmButton.keyEquivalent = ""
            let cancelButton = alert.addButton(withTitle: L10n.t("common.cancel"))
            cancelButton.keyEquivalent = "\u{1b}"
            let sendRollback = { [weak self] in
                guard let self else { return }
                self.app.bridge.send(["command": "account_switch_rollback"]) { [weak self] response in
                    guard let self else { return }
                    self.rollbackInFlight = false
                    self.rollbackButton.isEnabled = self.app.reachable
                    switch response {
                    case .success(let value):
                        let isPartial = (value["partial"] as? Bool == true) || ((value["cliPending"] as? Int ?? 0) > 0) || ((value["cliExternalConflicts"] as? Int ?? 0) > 0)
                        self.app.showMessage(value["message"] as? String ?? L10n.t("accounts.rollback.restored"), error: isPartial)
                        self.fetch()
                        self.app.refresh()
                    case .failure(let error):
                        self.app.showMessage(error.localizedDescription, error: true)
                        self.fetch()
                        self.app.refresh()
                    }
                }
            }
            self.app.presentSheetAlert(alert) { [weak self] result in
                guard let self, result == .alertFirstButtonReturn else { return }
                guard self.app.reachable else {
                    self.rollbackButton.isEnabled = false
                    return
                }
                self.rollbackInFlight = true
                self.rollbackButton.isEnabled = false
                if hasDetachedOnly {
                    self.app.terminateDetachedDaemonsGracefully { [weak self] quitResult in
                        guard let self else { return }
                        switch quitResult {
                        case .exited:
                            sendRollback()
                        case .uiStillRunning:
                            self.rollbackInFlight = false
                            self.rollbackButton.isEnabled = self.app.reachable
                            self.app.showMessage(L10n.t("assistant_account.quit_first"), error: true)
                        case .detachedDaemonsRemaining(let kinds, let pids):
                            self.rollbackInFlight = false
                            self.rollbackButton.isEnabled = self.app.reachable
                            self.app.showMessage(
                                L10n.t("assistant_account.detached_daemons_remaining", [
                                    "kinds": Assistant.formatDetachedDaemonKinds(kinds),
                                    "pids": Assistant.formatDetachedDaemonPids(pids)
                                ]),
                                error: true
                            )
                        }
                    }
                } else {
                    sendRollback()
                }
            }
        }
        #if !NATIVE_UI_TEST
        if Assistant.isAntigravityRunning() {
            presentRollbackConfirm(AntigravityProcessInspection(uiRoles: ["registered-app"], detachedDaemons: []))
        } else {
            rollbackInFlight = true
            rollbackButton.isEnabled = false
            Assistant.inspectLiveAntigravityProcessesAsync { inspection in
                presentRollbackConfirm(inspection)
            }
        }
        #else
        presentRollbackConfirm(AntigravityProcessInspection(uiRoles: [], detachedDaemons: []))
        #endif
    }

    @objc func switchCardAccountById(_ sender: NSButton) {
        let id = sender.identifier?.rawValue ?? (accounts.indices.contains(sender.tag) ? accounts[sender.tag]["id"] as? String ?? "" : "")
        guard app.reachable, !id.isEmpty, id != activeId else { return }
        let targetAccount = accounts.first(where: { ($0["id"] as? String) == id })
        let email = targetAccount?["email"] as? String ?? ""
        let name = targetAccount?["name"] as? String ?? ""
        app.requestInteractiveAccountSwitch(id: id, email: email, name: name) {
            [weak self] in self?.fetch()
        }
    }

    @objc func refreshAccountFromMenu(_ sender: NSMenuItem) {
        guard app.reachable, let id = sender.representedObject as? String, !id.isEmpty else { return }
        let btn = NSButton()
        btn.identifier = NSUserInterfaceItemIdentifier(id)
        refreshSingleAccountById(btn)
    }

    @objc func showAccountActions(_ sender: NSButton) {
        guard app.reachable, let id = sender.identifier?.rawValue, let row = accounts.firstIndex(where: { $0["id"] as? String == id }) else { return }
        let menu = NSMenu(); menu.autoenablesItems = false
        func add(_ title: String, _ action: Selector, enabled: Bool = true, tag: Int = 0) { let item = NSMenuItem(title: title, action: action, keyEquivalent: ""); item.target = self; item.representedObject = id; item.isEnabled = enabled; item.tag = tag; menu.addItem(item) }
        let reachable = app.reachable
        let isRefreshing = app.quotaRefreshing || app.refreshingAccountIds.contains(id)
        let canRefresh = reachable && !isRefreshing && app.pendingAccountTaskId == nil
        add(isRefreshing ? L10n.t("accounts.menu.refreshing") : L10n.t("common.refresh_quota"), #selector(refreshAccountFromMenu(_:)), enabled: canRefresh)
        menu.addItem(.separator())
        add(L10n.t("accounts.menu.rename"), #selector(renameAccount(_:)), enabled: reachable)
        add(L10n.t("accounts.menu.move_up"), #selector(moveAccount(_:)), enabled: reachable && id != activeId && row > (accounts.contains { $0["id"] as? String == activeId } ? 1 : 0), tag: -1)
        add(L10n.t("accounts.menu.move_down"), #selector(moveAccount(_:)), enabled: reachable && id != activeId && row + 1 < accounts.count, tag: 1)
        menu.addItem(.separator()); add(L10n.t("accounts.menu.remove"), #selector(deleteCardAccountByIdItem(_:)), enabled: reachable && id != activeId && !deletingAccountIds.contains(id))
        Design.popUpMenu(menu, below: sender)
    }
    @objc func moveAccount(_ sender: NSMenuItem) {
        guard app.reachable, let id = sender.representedObject as? String, let old = accounts.firstIndex(where: { $0["id"] as? String == id }) else { return }
        let next = old + sender.tag; guard accounts.indices.contains(next), id != activeId, accounts[next]["id"] as? String != activeId else { return }
        var ids = accounts.compactMap { $0["id"] as? String }; ids.swapAt(old, next)
        app.perform(["command": "account_reorder", "ids": ids]) { [weak self] _ in self?.fetch() }
    }
    @objc func renameAccount(_ sender: NSMenuItem) {
        guard app.reachable,
              let id = sender.representedObject as? String,
              let row = accounts.first(where: { $0["id"] as? String == id }),
              let window = app.window,
              window.activeSheetWindow == nil else { return }
        let email = row["email"] as? String ?? ""
        let oldName = row["name"] as? String ?? ""

        let sheet = SheetWindow(contentRect: NSRect(x: 0, y: 0, width: 380, height: 184), styleMask: [.titled], backing: .buffered, defer: false)
        sheet.isReleasedWhenClosed = false
        sheet.backgroundColor = .clear
        sheet.isOpaque = false
        let surface = SheetVisualEffectView()
        sheet.contentView = surface

        let titleLabel = text(L10n.t("accounts.rename.title"), size: 15, weight: .semibold, color: .labelColor)
        let shownEmail = AccountIdentity.displayEmail(email, masked: app.privacyMaskAccounts)
        let subLabel = text(shownEmail, size: 11.5, color: Design.secondary)
        subLabel.lineBreakMode = .byTruncatingMiddle

        let maskedPlaceholderForCurrent: () -> String = {
            let maskedName = AccountIdentity.displayName(name: oldName, email: email, masked: true)
            return maskedName.isEmpty ? L10n.t("accounts.rename.placeholder") : maskedName
        }
        let initiallyMasked = app.privacyMaskAccounts
        let field = NSTextField(string: initiallyMasked ? "" : oldName)
        field.placeholderString = initiallyMasked ? maskedPlaceholderForCurrent() : L10n.t("accounts.rename.placeholder")
        field.font = .systemFont(ofSize: 12.5)
        field.setAccessibilityLabel(L10n.t("accounts.rename.a11y"))
        Design.applyControls(field)
        (field.cell as? NSTextFieldCell)?.sendsActionOnEndEditing = false

        final class RenameSheetHandler: NSObject {
            weak var app: Assistant?
            let sheet: NSWindow
            let parent: NSWindow
            let field: NSTextField
            let oldName: String
            var isDirty: Bool = false
            var observer: NSObjectProtocol?
            init(app: Assistant, sheet: NSWindow, parent: NSWindow, field: NSTextField, oldName: String) {
                self.app = app; self.sheet = sheet; self.parent = parent; self.field = field; self.oldName = oldName
            }
            @objc func savePressed() {
                guard app?.reachable == true else { return }
                guard isDirty || !AccountIdentity.isPrivacyMaskEnabled else { return }
                let name = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
                guard name.count <= 80 && name != oldName else { return }
                parent.endSheet(sheet, returnCode: .OK)
            }
            @objc func cancelPressed() {
                parent.endSheet(sheet, returnCode: .cancel)
            }
        }
        let handler = RenameSheetHandler(app: app, sheet: sheet, parent: window, field: field, oldName: oldName)
        sheet.onCancelOperation = { [weak handler] in handler?.cancelPressed() }
        let cancelBtn = button(L10n.t("common.cancel"), target: handler, action: #selector(RenameSheetHandler.cancelPressed))
        let saveBtn = button(L10n.t("common.save"), target: handler, action: #selector(RenameSheetHandler.savePressed))
        saveBtn.bezelColor = Design.blue
        saveBtn.keyEquivalent = "\r"
        cancelBtn.keyEquivalent = "\u{1b}"
        saveBtn.isEnabled = false
        field.target = handler; field.action = #selector(RenameSheetHandler.savePressed)

        let limitHint = text("", size: 11, color: accessibleWarningColor())
        limitHint.isHidden = true
        let syncSaveEnabled: () -> Void = { [weak app = self.app, weak handler] in
            guard let handler else { return }
            let name = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            let tooLong = name.count > 80
            limitHint.stringValue = tooLong ? "\(name.count) / 80" : ""
            limitHint.isHidden = !tooLong
            let valid = (handler.isDirty || !AccountIdentity.isPrivacyMaskEnabled) && !tooLong && name != oldName
            saveBtn.isEnabled = (app?.reachable ?? false) && valid
        }
        self.syncRenameSheetReachability = syncSaveEnabled
        handler.observer = NotificationCenter.default.addObserver(forName: NSControl.textDidChangeNotification, object: field, queue: .main) { [weak handler] _ in
            guard let handler else { return }
            handler.isDirty = true
            syncSaveEnabled()
        }
        let privacyObs = NotificationCenter.default.addObserver(
            forName: Assistant.privacyMaskDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak app = self.app, weak handler] _ in
            guard let app, let handler else { return }
            let maskedNow = app.privacyMaskAccounts
            subLabel.stringValue = AccountIdentity.displayEmail(email, masked: maskedNow)
            if !handler.isDirty {
                field.stringValue = maskedNow ? "" : oldName
                field.placeholderString = maskedNow ? maskedPlaceholderForCurrent() : L10n.t("accounts.rename.placeholder")
                saveBtn.isEnabled = false
            }
        }

        let sep = divider()
        let actionsRow = horizontal([flexibleSpace(), cancelBtn, saveBtn], spacing: 8)
        let stack = vertical([titleLabel, subLabel, field, limitHint, sep, actionsRow], spacing: 12)
        stack.detachesHiddenViews = true
        for v in [subLabel, field, limitHint, sep, actionsRow] { fillWidth(v, in: stack) }
        surface.addSubview(stack)
        pin(stack, to: surface, inset: 20)

        app.presentRetainedSheet(controller: handler, sheet: sheet, in: window) { [weak self] resp in
            self?.syncRenameSheetReachability = nil
            if let obs = handler.observer {
                NotificationCenter.default.removeObserver(obs)
                handler.observer = nil
            }
            NotificationCenter.default.removeObserver(privacyObs)
            guard resp == .OK, self?.app.reachable == true else { return }
            let trimmed = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed.count <= 80 && trimmed != oldName else { return }
            self?.app.perform(["command": "account_rename", "id": id, "name": trimmed]) { [weak self] _ in self?.fetch() }
        }
        sheet.makeFirstResponder(field)
    }
    @objc func deleteCardAccountByIdItem(_ sender: NSMenuItem) {
        guard app.reachable,
              let id = sender.representedObject as? String,
              let item = accounts.first(where: { ($0["id"] as? String) == id }),
              let window = app.window,
              window.activeSheetWindow == nil,
              !deletingAccountIds.contains(id) else { return }
        guard id != activeId else {
            self.app.showMessage(L10n.t("accounts.delete.cannot_active"), error: true)
            return
        }
        let email = item["email"] as? String ?? ""
        let shownEmail = AccountIdentity.displayEmail(email, masked: app.privacyMaskAccounts)

        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = L10n.t("accounts.delete.confirm_title")
        alert.informativeText = L10n.t("accounts.delete.confirm_body", ["email": shownEmail])
        let deleteBtn = alert.addButton(withTitle: L10n.t("accounts.delete.confirm_action"))
        deleteBtn.hasDestructiveAction = true
        deleteBtn.keyEquivalent = ""
        let cancelBtn = alert.addButton(withTitle: L10n.t("common.cancel"))
        cancelBtn.keyEquivalent = "\u{1b}"

        app.presentSheetAlert(alert) { [weak self] resp in
            guard let self, resp == .alertFirstButtonReturn else { return }
            guard !self.deletingAccountIds.contains(id) else { return }
            self.deletingAccountIds.insert(id)
            self.app.bridge.send(["command": "account_delete", "id": id]) { [weak self] res in
                guard let self else { return }
                self.deletingAccountIds.remove(id)
                switch res {
                case .success(let payload):
                    let purge = payload["recoveryPurge"] as? [String: Any]
                    let purgePending = (purge?["pending"] as? Bool == true) || ((purge?["status"] as? String) == "pending")
                    if purgePending {
                        let pendingMsg = (purge?["message"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                            ?? L10n.t(
                                "accounts.delete.success_recovery_pending",
                                fallback: "账号已删除，关联恢复材料待清理（将在重启或恢复完成后自动重试）"
                            )
                        self.app.showMessage(pendingMsg, error: true)
                    } else {
                        self.app.showMessage(L10n.t("accounts.delete.success"))
                    }
                    self.fetch()
                    self.app.refresh()
                case .failure(let error):
                    // A06: 失败必须可见，并从后端数据源恢复列表/按钮状态（不做乐观删除）。
                    self.app.showMessage(L10n.t("accounts.delete.failed", ["error": error.localizedDescription]), error: true)
                    self.fetch()
                    self.app.updateQuotaRefreshControls()
                }
            }
        }
    }

    func update() {
        syncReachabilityState()
        fetch()
        fetchPolicy()
    }
}
