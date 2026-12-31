import Cocoa

extension CachePage {

    private var isOnline: Bool {
        app?.reachable == true
    }

    func fetch(force: Bool = false, rollbackRetentionDays: Int? = nil) {
        guard !confirmDialogOpen, let app else { return }
        guard app.reachable else {
            wasOffline = true
            let isConnecting = app.bridge.isOwnedProcessRunning
            if !hasCompletedScan {
                reclaimableValueLabel.stringValue = "—"
            }
            clearButton.isEnabled = false
            runtimeCacheSwitch.isEnabled = false
            historyLogsSwitch.isEnabled = false
            restoreLatestButton.isEnabled = false
            retentionPopup.isEnabled = false
            heroSubtitleLabel.stringValue = isConnecting
                ? L10n.t("maintenance.hero.waiting_service")
                : L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线")
            heroSubtitleLabel.textColor = isConnecting ? Design.secondary : accessibleWarningColor()
            scanButton.setBusy(false, available: false)
            return
        }
        let recoveringFromOffline = wasOffline
        wasOffline = false
        if !force && !recoveringFromOffline && !hasCompletedScan,
           let cached = app.lastMaintenanceScanPayload,
           intVal(cached, "retentionDays", fallback: 7) == selectedRetentionDays,
           Date().timeIntervalSince(app.lastMaintenanceScanAt) < 30.0 {
            lastFetchTime = app.lastMaintenanceScanAt
            applyScanPayload(cached)
            if Date().timeIntervalSince(app.lastMaintenanceScanAt) < 15.0 {
                return
            }
        }
        if !force && !recoveringFromOffline && Date().timeIntervalSince(lastFetchTime) < 3.0 && hasCompletedScan {
            return
        }
        guard !busy else { return }
        setBusy(true)
        if !hasCompletedScan {
            reclaimableValueLabel.stringValue = L10n.t("maintenance.hero.scanning")
            heroSubtitleLabel.stringValue = L10n.t("maintenance.simple.hero_subtitle")
            heroSubtitleLabel.textColor = Design.secondary
            clearButton.isEnabled = false
        }
        app.bridge.send(["command": "maintenance_scan", "retentionDays": selectedRetentionDays]) { [weak self] response in
            guard let self else { return }
            let now = Date()
            self.lastFetchTime = now
            switch response {
            case .failure(let error):
                self.lastScanError = error.localizedDescription
                if let previousDays = rollbackRetentionDays {
                    self.selectedRetentionDays = previousDays
                    if let matchIdx = Self.retentionChoices.firstIndex(where: { $0.days == previousDays }) {
                        self.retentionPopup.selectItem(at: matchIdx)
                        _ = Design.syncPopUpWidth(self.retentionPopup)
                    }
                }
                self.setBusy(false)
                if !self.hasCompletedScan {
                    self.reclaimableValueLabel.stringValue = L10n.t("maintenance.hero.scan_failed")
                }
                let safeScanErr = AccountIdentity.maskEmailsInText(error.localizedDescription, knownEmails: [], masked: AccountIdentity.isPrivacyMaskEnabled)
                self.heroSubtitleLabel.stringValue = safeScanErr
                self.heroSubtitleLabel.textColor = accessibleWarningColor()
                self.heroSubtitleLabel.toolTip = safeScanErr
                self.heroSubtitleLabel.setAccessibilityLabel(safeScanErr)
                enableTextCopy(self.heroSubtitleLabel, value: safeScanErr)
                self.clearButton.isEnabled = false
            case .success(let value):
                self.lastScanError = nil
                self.heroSubtitleLabel.toolTip = nil
                self.heroSubtitleLabel.menu = nil
                self.setBusy(false)
                self.app?.lastMaintenanceScanPayload = value
                self.app?.lastMaintenanceScanAt = now
                self.applyScanPayload(value)
                self.app?.preferencesController?.applyStorageScanPayload(value)
            }
        }
    }

    @objc func retentionWindowChanged() {
        guard !busy, !confirmDialogOpen, app?.reachable == true else {
            if let matchIdx = Self.retentionChoices.firstIndex(where: { $0.days == selectedRetentionDays }) {
                retentionPopup.selectItem(at: matchIdx)
                _ = Design.syncPopUpWidth(retentionPopup)
            }
            return
        }
        let idx = max(0, min(Self.retentionChoices.count - 1, retentionPopup.indexOfSelectedItem))
        let nextDays = Self.retentionChoices[idx].days
        guard nextDays != selectedRetentionDays else {
            _ = Design.syncPopUpWidth(retentionPopup)
            return
        }
        dismissDetailPopover()
        let previousDays = selectedRetentionDays
        selectedRetentionDays = nextDays
        _ = Design.syncPopUpWidth(retentionPopup)
        clearTransientFeedback()
        updateSummaryAndControls()
        fetch(force: true, rollbackRetentionDays: previousDays)
    }

    @objc func runtimeScopeToggled() {
        guard !busy, isOnline else {
            updateSummaryAndControls()
            return
        }
        userToggledRuntimeSwitch = true
        runtimeCacheEnabled = (runtimeCacheSwitch.state == .on) && runtimeBucketBytes > 0
        updateSummaryAndControls()
    }

    @objc func historyScopeToggled() {
        guard !busy, isOnline else {
            updateSummaryAndControls()
            return
        }
        userToggledHistorySwitch = true
        historyLogsEnabled = (historyLogsSwitch.state == .on) && historyBucketBytes > 0
        updateSummaryAndControls()
    }

    func isStatefulItem(_ item: [String: Any]) -> Bool {
        if let cat = item["category"] as? String {
            return cat == "stateful"
        }
        let name = item["name"] as? String ?? ""
        return ["AgentTaskStepLogs", "AgentVerboseTranscripts", "AgentSubagentDatabases"].contains(name)
    }

    func applyScanPayload(_ value: [String: Any]) {
        lastScanError = nil
        appRunning = value["running"] as? Bool == true
        browserBusy = value["browserBusy"] as? Bool == true
        if let dir = value["trashDir"] as? String, !dir.isEmpty {
            activeTrashPath = dir
        }
        usingFallbackTrash = value["usingFallbackTrash"] as? Bool == true

        if value["retentionDays"] != nil {
            let returnedDays = intVal(value, "retentionDays", fallback: selectedRetentionDays)
            if let matchIdx = Self.retentionChoices.firstIndex(where: { $0.days == returnedDays }) {
                selectedRetentionDays = returnedDays
                if retentionPopup.indexOfSelectedItem != matchIdx {
                    retentionPopup.selectItem(at: matchIdx)
                }
                _ = Design.syncPopUpWidth(retentionPopup)
            }
        }
        scannedAt = intVal(value, "scannedAt", fallback: Int(Date().timeIntervalSince1970))
        entries = value["entries"] as? [[String: Any]] ?? []

        let clearableRuntimeEntries = entries.filter { !isStatefulItem($0) && ($0["clearable"] as? Bool != false) && intVal($0, "bytes") > 0 }
        let clearableHistoryEntries = entries.filter { isStatefulItem($0) && ($0["clearable"] as? Bool != false) && intVal($0, "bytes") > 0 }
        let fallbackRuntimeBytes = clearableRuntimeEntries.reduce(Int64(0)) { $0 + Int64(intVal($1, "bytes")) }
        let fallbackHistoryBytes = clearableHistoryEntries.reduce(Int64(0)) { $0 + Int64(intVal($1, "bytes")) }
        let fallbackRuntimeFiles = clearableRuntimeEntries.reduce(0) { $0 + intVal($1, "fileCount") }
        let fallbackHistoryFiles = clearableHistoryEntries.reduce(0) { $0 + intVal($1, "fileCount") }

        if let buckets = value["buckets"] as? [String: Any] {
            let rtBucket = buckets["runtimeCache"] as? [String: Any] ?? [:]
            let histBucket = buckets["historyLogs"] as? [String: Any] ?? [:]
            runtimeBucketBytes = Int64(intVal(rtBucket, "clearableBytes", fallback: Int(fallbackRuntimeBytes)))
            historyBucketBytes = Int64(intVal(histBucket, "clearableBytes", fallback: Int(fallbackHistoryBytes)))
            runtimeBucketFileCount = intVal(rtBucket, "fileCount", fallback: fallbackRuntimeFiles)
            historyBucketFileCount = intVal(histBucket, "fileCount", fallback: fallbackHistoryFiles)
            historyBucketSubagentCount = intVal(histBucket, "subagentCount")
        } else {
            runtimeBucketBytes = entries.isEmpty ? Int64(intVal(value, "safeBytes")) : fallbackRuntimeBytes
            historyBucketBytes = entries.isEmpty ? Int64(intVal(value, "statefulBytes")) : fallbackHistoryBytes
            runtimeBucketFileCount = fallbackRuntimeFiles
            historyBucketFileCount = fallbackHistoryFiles
            historyBucketSubagentCount = 0
        }

        let rawProtected = value["protectedEntries"] as? [[String: Any]] ?? []
        protectedEntries = rawProtected
        totalProtectedBytes = Int64(intVal(value, "protectedBytes", fallback: rawProtected.reduce(0) { $0 + intVal($1, "bytes") }))

        snapshots = value["snapshots"] as? [[String: Any]] ?? []
        if let latest = value["latestRestorableSnapshot"] as? [String: Any],
           let id = latest["id"] as? String, !id.isEmpty {
            latestUndoSnapshot = latest
            latestRestorableSnapshotId = id
        } else if let firstRestorable = snapshots.first(where: { ($0["restorable"] as? Bool) == true && !(($0["id"] as? String) ?? "").isEmpty }) {
            latestUndoSnapshot = firstRestorable
            latestRestorableSnapshotId = (firstRestorable["id"] as? String) ?? ""
        } else {
            latestUndoSnapshot = nil
            latestRestorableSnapshotId = ""
        }

        if !userToggledRuntimeSwitch {
            runtimeCacheEnabled = runtimeBucketBytes > 0
        } else if runtimeBucketBytes <= 0 {
            runtimeCacheEnabled = false
        }
        if !userToggledHistorySwitch {
            historyLogsEnabled = false
        } else if historyBucketBytes <= 0 {
            historyLogsEnabled = false
        }

        hasCompletedScan = true
        renderAll()
    }

    func resolvedHistorySubtitle(hasClearableBytes: Bool) -> String {
        if hasClearableBytes {
            return selectedRetentionDays > 0
                ? L10n.t("maintenance.simple.scope_history_sub", ["days": selectedRetentionDays])
                : L10n.t("maintenance.simple.scope_history_sub_inactive")
        }
        return selectedRetentionDays > 0
            ? L10n.t("maintenance.simple.scope_history_empty", ["days": selectedRetentionDays])
            : L10n.t("maintenance.simple.scope_history_empty_inactive")
    }

    func updateSummaryAndControls() {
        let online = isOnline
        let selectedBytes = selectedReclaimableBytes
        reclaimableTitleLabel.stringValue = L10n.t("maintenance.simple.hero_title")
        if !online {
            if hasCompletedScan {
                reclaimableValueLabel.stringValue = formatBytes(selectedBytes)
            } else {
                reclaimableValueLabel.stringValue = "—"
            }
            let isConnecting = app?.bridge.isOwnedProcessRunning == true
            heroSubtitleLabel.stringValue = isConnecting
                ? L10n.t("maintenance.hero.waiting_service")
                : L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线")
            heroSubtitleLabel.textColor = isConnecting ? Design.secondary : accessibleWarningColor()
        } else if let scanError = lastScanError {
            if hasCompletedScan {
                reclaimableValueLabel.stringValue = formatBytes(selectedBytes)
            } else {
                reclaimableValueLabel.stringValue = L10n.t("maintenance.hero.scan_failed")
            }
            heroSubtitleLabel.stringValue = AccountIdentity.maskEmailsInText(
                scanError,
                knownEmails: [],
                masked: AccountIdentity.isPrivacyMaskEnabled
            )
            heroSubtitleLabel.textColor = accessibleWarningColor()
        } else if hasCompletedScan {
            reclaimableValueLabel.stringValue = formatBytes(selectedBytes)
            heroSubtitleLabel.stringValue = L10n.t("maintenance.simple.hero_subtitle")
            heroSubtitleLabel.textColor = Design.secondary
        }

        compositionBar.safeBytes = runtimeBucketBytes
        compositionBar.statefulBytes = historyBucketBytes
        compositionBar.protectedBytes = totalProtectedBytes

        safeLegendLabel.stringValue = L10n.t("maintenance.simple.legend_runtime", ["size": formatBytes(runtimeBucketBytes)])
        statefulLegendLabel.stringValue = L10n.t("maintenance.simple.legend_history", ["size": formatBytes(historyBucketBytes)])
        protectedLegendLabel.stringValue = totalProtectedBytes > 0
            ? L10n.t("maintenance.simple.legend_protected", ["size": formatBytes(totalProtectedBytes)])
            : L10n.t("maintenance.simple.legend_protected_empty")

        // Row 1: App Runtime Caches
        let canToggleRuntime = runtimeBucketBytes > 0
        let runtimeActive = canToggleRuntime && runtimeCacheEnabled
        runtimeCacheSwitch.state = runtimeActive ? .on : .off
        runtimeCacheSwitch.isEnabled = online && !busy && canToggleRuntime
        runtimeSizeLabel.stringValue = formatBytes(runtimeBucketBytes)
        runtimeSizeLabel.textColor = runtimeActive ? .labelColor : Design.secondary
        runtimeSubtitleLabel.stringValue = L10n.t("maintenance.simple.scope_runtime_sub")

        // Row 2: Background Task Logs
        let canToggleHistory = historyBucketBytes > 0
        let historyActive = canToggleHistory && historyLogsEnabled
        historyLogsSwitch.state = historyActive ? .on : .off
        historyLogsSwitch.isEnabled = online && !busy && canToggleHistory
        historySizeLabel.stringValue = formatBytes(historyBucketBytes)
        historySizeLabel.textColor = historyActive ? .labelColor : Design.secondary
        historySubtitleLabel.stringValue = resolvedHistorySubtitle(hasClearableBytes: canToggleHistory)

        // Primary CTA Button
        let canClean = online && !busy && hasCompletedScan && lastScanError == nil && selectedBytes > 0 && !selectedScopes.isEmpty
        clearButton.isEnabled = canClean
        let nextClearTitle = (!hasCompletedScan || selectedBytes > 0)
            ? L10n.t("maintenance.simple.btn_clean_now")
            : L10n.t("maintenance.simple.btn_nothing_to_clean")
        if clearButton.title != nextClearTitle {
            clearButton.title = nextClearTitle
            clearButton.invalidateIntrinsicContentSize()
        }
    }

    func updateRecoveryFooter() {
        if let snap = latestUndoSnapshot, !latestRestorableSnapshotId.isEmpty {
            let bytes = Int64(intVal(snap, "totalBytes"))
            let ts = intVal(snap, "timestamp")
            let timeStr = ts > 0
                ? Self.snapshotDateFormatter.string(from: Date(timeIntervalSince1970: TimeInterval(ts)))
                : L10n.t("maintenance.recovery.recent")
            let sizeStr = bytes > 0 ? formatBytes(bytes) : L10n.t("maintenance.recovery.items_count", ["count": 1])
            applyRecoveryBadgeTheme(symbolName: "arrow.uturn.backward.circle", tint: Design.blue)
            recoveryTitleLabel.stringValue = L10n.t("maintenance.simple.undo_ready_title", ["size": sizeStr, "time": timeStr])
            recoverySubtitleLabel.stringValue = L10n.t("maintenance.simple.undo_ready_sub")
            restoreLatestButton.isHidden = false
            restoreLatestButton.isEnabled = isOnline && !busy
        } else if let latestSnap = snapshots.first, latestSnap["restoredAt"] != nil {
            let ts = intVal(latestSnap, "timestamp")
            let timeStr = ts > 0
                ? Self.snapshotDateFormatter.string(from: Date(timeIntervalSince1970: TimeInterval(ts)))
                : L10n.t("maintenance.recovery.recent")
            applyRecoveryBadgeTheme(symbolName: "checkmark.shield", tint: .systemGreen)
            recoveryTitleLabel.stringValue = L10n.t("maintenance.simple.undo_done_title", ["time": timeStr])
            recoverySubtitleLabel.stringValue = L10n.t("maintenance.simple.safety_idle_sub")
            restoreLatestButton.isHidden = true
        } else {
            applyRecoveryBadgeTheme(symbolName: "checkmark.shield", tint: .systemGreen)
            recoveryTitleLabel.stringValue = L10n.t("maintenance.simple.safety_idle_title")
            recoverySubtitleLabel.stringValue = L10n.t("maintenance.simple.safety_idle_sub")
            restoreLatestButton.isHidden = true
        }
        recoveryTitleLabel.toolTip = nil
        recoverySubtitleLabel.toolTip = nil
        recoveryTitleLabel.setAccessibilityLabel(recoveryTitleLabel.stringValue)
        syncLocalizedTriggerLabels()
    }

    func renderAll() {
        let state = PerformanceSignpost.begin("CacheRenderAll")
        defer { PerformanceSignpost.end("CacheRenderAll", state) }
        updateSummaryAndControls()
        updateRecoveryFooter()
    }

    func rotateSupersededSnapshotsToSystemTrashAsync(_ paths: [String]) {
        guard !paths.isEmpty else { return }
        DispatchQueue.global(qos: .utility).async {
            let fm = FileManager.default
            for rawPath in paths where !rawPath.isEmpty {
                let url = URL(fileURLWithPath: rawPath)
                guard fm.fileExists(atPath: url.path) else { continue }
                try? fm.trashItem(at: url, resultingItemURL: nil)
            }
        }
    }

    @objc func openTrashFolder() {
        dismissDetailPopover()
        let fm = FileManager.default
        let activeSnap = latestUndoSnapshot ?? snapshots.first
        if let snapPath = activeSnap?["snapshotPath"] as? String,
           !snapPath.isEmpty,
           fm.fileExists(atPath: snapPath) {
            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: snapPath)])
            return
        }
        if usingFallbackTrash, !activeTrashPath.isEmpty {
            try? fm.createDirectory(atPath: activeTrashPath, withIntermediateDirectories: true)
            if fm.fileExists(atPath: activeTrashPath) {
                NSWorkspace.shared.open(URL(fileURLWithPath: activeTrashPath))
                return
            }
        }
        let trashURL = fm.homeDirectoryForCurrentUser.appendingPathComponent(".Trash")
        NSWorkspace.shared.open(trashURL)
    }

    func syncLiveRunningState() {
        #if !NATIVE_UI_TEST
        let liveRunning = Assistant.isAntigravityRunning()
        if appRunning != liveRunning {
            appRunning = liveRunning
            updateSummaryAndControls()
        }
        #endif
    }

    func relaunchAntigravityAndSyncState(delay: TimeInterval) {
        app?.suppressLifecycleAutoQuit(seconds: 45.0)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self else { return }
            self.app?.openAntigravity()
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) { [weak self] in
                guard let self, !self.busy else { return }
                self.syncLiveRunningState()
            }
        }
    }

    func showPreflightBlockedAlert(_ msg: String) {
        setFeedback(msg, color: accessibleWarningColor(), isError: true)
        let warn = NSAlert()
        warn.alertStyle = .warning
        warn.messageText = L10n.t("maintenance.preflight_blocked_title")
        warn.informativeText = AccountIdentity.maskEmailsInText(msg, knownEmails: [], masked: AccountIdentity.isPrivacyMaskEnabled)
        warn.addButton(withTitle: L10n.t("maintenance.btn.known"))
        var parentWindow = app?.window
        while let sheet = parentWindow?.activeSheetWindow { parentWindow = sheet }
        if let parentWindow, parentWindow.isVisible {
            warn.beginSheetModal(for: parentWindow, completionHandler: nil)
        } else {
            warn.runModal()
        }
    }

    func presentConfirmationAlert(_ alert: NSAlert, handler: @escaping (NSApplication.ModalResponse) -> Void) {
        confirmDialogOpen = true
        let wrapped: (NSApplication.ModalResponse) -> Void = { [weak self] resp in
            self?.confirmDialogOpen = false
            handler(resp)
        }
        var parentWindow = app?.window
        while let sheet = parentWindow?.activeSheetWindow { parentWindow = sheet }
        if let parentWindow, parentWindow.isVisible {
            alert.beginSheetModal(for: parentWindow, completionHandler: wrapped)
        } else {
            Design.activateApplicationForcingFront()
            wrapped(alert.runModal())
        }
    }

    func cleanupDetachedDaemonsThenRun(
        statusText: String,
        uiStillRunningKey: String,
        action: @escaping () -> Void
    ) {
        guard let app else { return }
        setBusy(true)
        app.suppressLifecycleAutoQuit(seconds: 90.0)
        setFeedback(statusText, color: Design.secondary)
        app.terminateDetachedDaemonsGracefully { [weak self] result in
            guard let self else { return }
            self.app?.suppressLifecycleAutoQuit(seconds: 90.0)
            switch result {
            case .exited:
                action()
            case .uiStillRunning:
                self.setBusy(false)
                let msg = L10n.t(uiStillRunningKey)
                self.setFeedback(msg, color: accessibleWarningColor(), isError: true)
                self.app?.showMessage(msg, error: true)
                self.fetch(force: true)
            case .detachedDaemonsRemaining(let kinds, let pids):
                self.setBusy(false)
                let msg = L10n.t("maintenance.error.detached_daemons_remaining", [
                    "kinds": Assistant.formatDetachedDaemonKinds(kinds),
                    "pids": Assistant.formatDetachedDaemonPids(pids)
                ])
                self.setFeedback(msg, color: accessibleWarningColor(), isError: true)
                self.app?.showMessage(msg, error: true)
                self.fetch(force: true)
            }
        }
    }

    @objc func clearSelectedCaches() {
        guard isOnline, !busy, !confirmDialogOpen, hasCompletedScan, lastScanError == nil else { return }
        dismissDetailPopover()
        syncLiveRunningState()
        let scopesToClear = selectedScopes
        let targetBytes = selectedReclaimableBytes
        guard !scopesToClear.isEmpty, targetBytes > 0 else { return }

        #if NATIVE_UI_TEST
        performSmartClear(scopes: scopesToClear, restartAfter: false)
        return
        #else
        if appRunning {
            confirmAndClearWhileRunning(scopes: scopesToClear, targetBytes: targetBytes)
        } else {
            setBusy(true)
            Assistant.inspectLiveAntigravityProcessesAsync { [weak self] inspection in
                guard let self else { return }
                self.setBusy(false)
                if inspection.hasUiProcesses {
                    self.appRunning = true
                    self.confirmAndClearWhileRunning(scopes: scopesToClear, targetBytes: targetBytes)
                    return
                }
                if !inspection.detachedDaemons.isEmpty {
                    let confirm = NSAlert()
                    confirm.alertStyle = .informational
                    confirm.messageText = L10n.t("maintenance.detached.confirm_clear_title", ["size": self.formatBytes(targetBytes)])
                    confirm.informativeText = L10n.t("maintenance.detached.confirm_clear_body", [
                        "kinds": Assistant.formatDetachedDaemonKinds(inspection.detachedDaemonKinds),
                        "count": inspection.detachedDaemons.count
                    ])
                    let confirmBtn = confirm.addButton(withTitle: L10n.t("maintenance.detached.confirm_action"))
                    confirmBtn.hasDestructiveAction = true
                    confirmBtn.keyEquivalent = ""
                    let cancelBtn = confirm.addButton(withTitle: L10n.t("common.cancel"))
                    cancelBtn.keyEquivalent = "\u{1b}"
                    self.presentConfirmationAlert(confirm) { [weak self] response in
                        guard let self, !self.busy, response == .alertFirstButtonReturn else { return }
                        self.cleanupDetachedDaemonsThenRun(
                            statusText: L10n.t("maintenance.simple.status_cleaning"),
                            uiStillRunningKey: "maintenance.error.quit_first_clear"
                        ) { [weak self] in
                            self?.performSmartClear(scopes: scopesToClear, restartAfter: false)
                        }
                    }
                    return
                }
                self.performSmartClear(scopes: scopesToClear, restartAfter: false)
            }
        }
        #endif
    }

    private func confirmAndClearWhileRunning(scopes scopesToClear: [String], targetBytes: Int64) {
        guard let app else { return }
        setBusy(true)
        app.bridge.send(["command": "maintenance_preflight"]) { [weak self] preflightRes in
            guard let self else { return }
            self.setBusy(false)
            switch preflightRes {
            case .failure(let error):
                self.showPreflightBlockedAlert(error.localizedDescription)
            case .success(let preflightPayload):
                let confirm = NSAlert()
                confirm.alertStyle = .informational
                confirm.messageText = L10n.t("maintenance.simple.confirm_running_title", ["size": self.formatBytes(targetBytes)])
                let sshCount = preflightPayload["activeSshWindowsCount"] as? Int ?? 0
                let sshNote = sshCount > 0
                    ? "\n\n" + L10n.t("ssh.maintenance.active_windows_note", ["count": sshCount])
                    : ""
                confirm.informativeText = self.buildRunningClearConfirmationBody() + sshNote
                let confirmBtn = confirm.addButton(withTitle: L10n.t("maintenance.simple.confirm_restart_and_clean"))
                confirmBtn.hasDestructiveAction = true
                confirmBtn.keyEquivalent = ""
                let cancelBtn = confirm.addButton(withTitle: L10n.t("common.cancel"))
                cancelBtn.keyEquivalent = "\u{1b}"

                self.presentConfirmationAlert(confirm) { [weak self] response in
                    guard let self, !self.busy, response == .alertFirstButtonReturn else { return }
                    self.syncLiveRunningState()
                    if self.appRunning {
                        self.quitAntigravityAndSmartClear(scopes: scopesToClear)
                    } else {
                        self.setBusy(true)
                        Assistant.inspectLiveAntigravityProcessesAsync { [weak self] inspection in
                            guard let self else { return }
                            self.setBusy(false)
                            if inspection.hasUiProcesses {
                                self.quitAntigravityAndSmartClear(scopes: scopesToClear)
                            } else if !inspection.detachedDaemons.isEmpty {
                                self.cleanupDetachedDaemonsThenRun(
                                    statusText: L10n.t("maintenance.simple.status_cleaning"),
                                    uiStillRunningKey: "maintenance.error.quit_first_clear"
                                ) { [weak self] in
                                    self?.performSmartClear(scopes: scopesToClear, restartAfter: false)
                                }
                            } else {
                                self.performSmartClear(scopes: scopesToClear, restartAfter: false)
                            }
                        }
                    }
                }
            }
        }
    }

    func quitAntigravityAndSmartClear(scopes: [String]) {
        guard let app else { return }
        setBusy(true)
        app.suppressLifecycleAutoQuit(seconds: 90.0)
        setFeedback(L10n.t("maintenance.simple.status_restarting_clean"), color: Design.secondary)

        app.quitAntigravityAndWaitDetailed { [weak self] result in
            guard let self else { return }
            self.app?.suppressLifecycleAutoQuit(seconds: 90.0)
            switch result {
            case .exited:
                self.performSmartClear(scopes: scopes, restartAfter: true)
            case .uiStillRunning:
                self.setBusy(false)
                let msg = L10n.t("maintenance.error.quit_first_clear")
                self.setFeedback(msg, color: accessibleWarningColor(), isError: true)
                self.app?.showMessage(msg, error: true)
                self.fetch(force: true)
            case .detachedDaemonsRemaining(let kinds, let pids):
                self.setBusy(false)
                let msg = L10n.t("maintenance.error.detached_daemons_remaining", [
                    "kinds": Assistant.formatDetachedDaemonKinds(kinds),
                    "pids": Assistant.formatDetachedDaemonPids(pids)
                ])
                self.setFeedback(msg, color: accessibleWarningColor(), isError: true)
                self.app?.showMessage(msg, error: true)
                self.fetch(force: true)
            }
        }
    }

    func performSmartClear(scopes: [String], restartAfter: Bool) {
        guard let app else { return }
        setBusy(true)
        if restartAfter {
            app.suppressLifecycleAutoQuit(seconds: 90.0)
        } else {
            setFeedback(L10n.t("maintenance.simple.status_cleaning"), color: Design.secondary)
        }
        app.bridge.send([
            "command": "maintenance_smart_clear",
            "scopes": scopes,
            "retentionDays": selectedRetentionDays,
            "keepLocalSnapshots": 1
        ]) { [weak self] response in
            guard let self else { return }
            self.setBusy(false)
            switch response {
            case .failure(let error):
                self.setFeedback(error.localizedDescription, color: accessibleWarningColor(), isError: true)
                self.app?.showMessage(error.localizedDescription, error: true)
                self.fetch(force: true)
                if restartAfter {
                    self.relaunchAntigravityAndSyncState(delay: 0.5)
                }
            case .success(let value):
                if let dir = value["trashDir"] as? String, !dir.isEmpty {
                    self.activeTrashPath = dir
                }
                if let fallbackFlag = value["usingFallbackTrash"] as? Bool {
                    self.usingFallbackTrash = fallbackFlag
                }
                if let superseded = value["supersededSnapshotPaths"] as? [String], !superseded.isEmpty {
                    self.rotateSupersededSnapshotsToSystemTrashAsync(superseded)
                }
                let clearedBytes = Int64(intVal(value, "clearedBytes"))
                let msg: String
                if let serverMsg = value["message"] as? String, !serverMsg.isEmpty {
                    msg = serverMsg
                } else if clearedBytes > 0 {
                    msg = L10n.t("maintenance.simple.success_cleaned", ["size": self.formatBytes(clearedBytes)])
                } else {
                    msg = L10n.t("maintenance.simple.success_nothing")
                }
                self.setFeedback(msg, color: Design.secondary)
                self.app?.showMessage(msg)
                self.fetch(force: true)
                self.app?.overview?.fetch()
                self.app?.usagePage?.fetch(force: true)
                if restartAfter {
                    self.relaunchAntigravityAndSyncState(delay: 0.6)
                }
            }
        }
    }

    @objc func restoreLatestSnapshot() {
        guard isOnline, !busy, !confirmDialogOpen, !latestRestorableSnapshotId.isEmpty else { return }
        dismissDetailPopover()
        let snapshotId = latestRestorableSnapshotId
        syncLiveRunningState()

        #if NATIVE_UI_TEST
        executeRestoreRequest(snapshotId: snapshotId, restartAfter: false)
        #else
        if appRunning {
            confirmAndRestoreWhileRunning(snapshotId: snapshotId)
            return
        }
        setBusy(true)
        Assistant.inspectLiveAntigravityProcessesAsync { [weak self] inspection in
            guard let self else { return }
            self.setBusy(false)
            if inspection.hasUiProcesses {
                self.appRunning = true
                self.confirmAndRestoreWhileRunning(snapshotId: snapshotId)
                return
            }
            if !inspection.detachedDaemons.isEmpty {
                let alert = NSAlert()
                alert.alertStyle = .informational
                alert.messageText = L10n.t("maintenance.detached.confirm_restore_title")
                alert.informativeText = L10n.t("maintenance.detached.confirm_restore_body", [
                    "kinds": Assistant.formatDetachedDaemonKinds(inspection.detachedDaemonKinds),
                    "count": inspection.detachedDaemons.count
                ])
                let confirmBtn = alert.addButton(withTitle: L10n.t("maintenance.detached.confirm_action"))
                confirmBtn.hasDestructiveAction = true
                confirmBtn.keyEquivalent = ""
                let cancelBtn = alert.addButton(withTitle: L10n.t("common.cancel"))
                cancelBtn.keyEquivalent = "\u{1b}"
                self.presentConfirmationAlert(alert) { [weak self] resp in
                    guard let self, !self.busy, resp == .alertFirstButtonReturn else { return }
                    self.cleanupDetachedDaemonsThenRun(
                        statusText: L10n.t("maintenance.simple.status_undoing"),
                        uiStillRunningKey: "maintenance.restore.quit_body"
                    ) { [weak self] in
                        self?.executeRestoreRequest(snapshotId: snapshotId, restartAfter: false)
                    }
                }
                return
            }
            self.executeRestoreRequest(snapshotId: snapshotId, restartAfter: false)
        }
        #endif
    }

    private func confirmAndRestoreWhileRunning(snapshotId: String) {
        guard let app else { return }
        setBusy(true)
        app.bridge.send(["command": "maintenance_preflight"]) { [weak self] preflightRes in
            guard let self else { return }
            self.setBusy(false)
            switch preflightRes {
            case .failure(let error):
                self.showPreflightBlockedAlert(error.localizedDescription)
            case .success(let preflightPayload):
                let alert = NSAlert()
                alert.alertStyle = .informational
                alert.messageText = L10n.t("maintenance.simple.undo_running_title")
                let sshCount = preflightPayload["activeSshWindowsCount"] as? Int ?? 0
                let sshNote = sshCount > 0
                    ? "\n\n" + L10n.t("ssh.maintenance.active_windows_note", ["count": sshCount])
                    : ""
                alert.informativeText = L10n.t("maintenance.simple.undo_running_body") + sshNote
                let confirmBtn = alert.addButton(withTitle: L10n.t("maintenance.simple.confirm_restart_and_undo"))
                confirmBtn.hasDestructiveAction = true
                confirmBtn.keyEquivalent = ""
                let cancelBtn = alert.addButton(withTitle: L10n.t("common.cancel"))
                cancelBtn.keyEquivalent = "\u{1b}"
                self.presentConfirmationAlert(alert) { [weak self] resp in
                    guard let self, !self.busy, resp == .alertFirstButtonReturn else { return }
                    self.syncLiveRunningState()
                    if self.appRunning {
                        self.quitAntigravityAndRestore(snapshotId: snapshotId)
                    } else {
                        self.setBusy(true)
                        Assistant.inspectLiveAntigravityProcessesAsync { [weak self] inspection in
                            guard let self else { return }
                            self.setBusy(false)
                            if inspection.hasUiProcesses {
                                self.quitAntigravityAndRestore(snapshotId: snapshotId)
                            } else if !inspection.detachedDaemons.isEmpty {
                                self.cleanupDetachedDaemonsThenRun(
                                    statusText: L10n.t("maintenance.simple.status_undoing"),
                                    uiStillRunningKey: "maintenance.restore.quit_body"
                                ) { [weak self] in
                                    self?.executeRestoreRequest(snapshotId: snapshotId, restartAfter: false)
                                }
                            } else {
                                self.executeRestoreRequest(snapshotId: snapshotId, restartAfter: false)
                            }
                        }
                    }
                }
            }
        }
    }
}
