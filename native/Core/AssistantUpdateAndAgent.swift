import Cocoa
import OSLog

extension Assistant {

    func relaunchAntigravityAfterSwitch(attemptsRemaining: Int = 3) {
        #if NATIVE_UI_TEST
        openedApplications += 1
        return
        #else
        suppressLifecycleAutoQuit(seconds: 30.0)
        let launchPath = DesktopApplicationTarget.preferredLaunchPath(fallbackChannel: Self.applicationChannel)
        let launchEnv = currentAntigravityLaunchEnvironment()
        let hasCredentialProxy = launchEnv.values.contains { SystemProxyResolver.hasEmbeddedCredentials($0) }
        if attemptsRemaining <= 1 && !hasCredentialProxy {
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
                proc.arguments = Self.makeOpenCommandArguments(launchPath: launchPath, environment: launchEnv)
                proc.standardOutput = FileHandle.nullDevice
                proc.standardError = FileHandle.nullDevice
                let launchError: Error? = {
                    do {
                        try proc.run()
                        proc.waitUntilExit()
                        return proc.terminationStatus == 0 ? nil : BackendFailure(message: "open exited with \(proc.terminationStatus)")
                    } catch {
                        return error
                    }
                }()
                DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 1.2) { [weak self] in
                    guard let self else { return }
                    let running = Self.isAntigravityRunning()
                    if !running {
                        DispatchQueue.main.async {
                            let detail = launchError?.localizedDescription ?? L10n.t("assistant.relaunch_manual")
                            self.showMessage(L10n.t("assistant.relaunch_failed", ["detail": detail]), error: true)
                        }
                    }
                }
            }
            return
        }

        let config = Self.makeOpenConfiguration(environment: launchEnv)
        NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: launchPath), configuration: config) { [weak self] app, error in
            guard let self else { return }
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 1.2) { [weak self] in
                guard let self else { return }
                let running = Self.isAntigravityRunning() || (app != nil && app?.isTerminated == false)
                if running {
                    return
                }
                if attemptsRemaining > 1 {
                    DispatchQueue.main.async {
                        self.relaunchAntigravityAfterSwitch(attemptsRemaining: attemptsRemaining - 1)
                    }
                } else if let error {
                    DispatchQueue.main.async {
                        self.showMessage(L10n.t("assistant.relaunch_failed", ["detail": error.localizedDescription]), error: true)
                    }
                }
            }
        }
        #endif
    }
    static let lifecycleAgentLabel = "local.gravitybox.lifecycle"

    #if NATIVE_UI_TEST
    static var isAntigravityRunningOverrideForTesting: (() -> Bool)? {
        get { isAntigravityRunningTestingOverride }
        set { isAntigravityRunningTestingOverride = newValue }
    }
    #endif

    static func isAntigravityRunning() -> Bool {
        #if NATIVE_UI_TEST
        if let override = isAntigravityRunningTestingOverride {
            return override()
        }
        #endif
        return DesktopApplicationTarget.isRegisteredRunning()
    }

    func cleanupLegacyLifecycleAgent() {
        #if !NATIVE_UI_TEST
        DispatchQueue.global(qos: .utility).async {
            AntigravityLifecycleAgent.cleanupPlistAndBootout()
        }
        #endif
    }

    func scheduleSelfHealingRestart(reason: String) {
        guard !quitting, !bridge.isRestarting, !selfHealingPending else { return }
        let now = Date()
        if now.timeIntervalSince(lastAutoRestartAt) > 60.0 {
            autoRestartAttempts = 0
        }
        guard autoRestartAttempts < 3 else {
            lifecycleLogger.error("后台子进程短时间内连续异常退出 3 次，停止自动拉起并保留报错: \(reason, privacy: .private)")
            return
        }
        autoRestartAttempts += 1
        lastAutoRestartAt = now
        selfHealingPending = true
        let attempt = autoRestartAttempts
        lifecycleLogger.warning("后台子进程异常退出 (\(reason, privacy: .private))，将在 1 秒后尝试自动自愈重启 (第 \(attempt, privacy: .public)/3 次)...")
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
            guard let self else { return }
            self.selfHealingPending = false
            guard !self.quitting, !self.reachable, !self.bridge.isOwnedProcessRunning else { return }
            self.bridge.launch { [weak self] result in
                guard let self else { return }
                switch result {
                case .success:
                    lifecycleLogger.info("后台子进程自愈重启成功，重新同步状态与用量。")
                    self.syncBackendProxyConfiguration()
                    self.refresh()
                    if self.contentVisible && self.currentPage == 2 {
                        self.usagePage?.fetch()
                    }
                    if self.isMenuPanelShown, let panel = self.menuPanelController {
                        let periodKey = MenuPanelController.periods[max(0, min(MenuPanelController.periods.count - 1, panel.selectedPeriod))]
                        self.fetchUsageSummary(period: periodKey, environmentId: panel.selectedEnvironmentId, force: true, allowCached: false)
                    }
                case .failure(let error):
                    lifecycleLogger.error("后台子进程自愈重启失败: \(error.localizedDescription, privacy: .private)")
                }
            }
        }
    }
    func syncUpdatePromptControls() {
        aboutPage?.refreshUpdateState()
        updateSheetController?.refreshState()
        if updateManager.availableRelease != nil {
            installUpdateButton?.badgeText = ""
            installUpdateButton?.toolTip = nil
            installUpdateButton?.isHidden = false
        } else {
            installUpdateButton?.badgeText = ""
            installUpdateButton?.toolTip = nil
            installUpdateButton?.isHidden = true
        }
    }

    func presentUpdateSheet() {
        guard configuration != nil, bridge != nil else { return }
        guard updateManager.availableRelease != nil else {
            checkForUpdatesFromMenu()
            return
        }
        showPanel()
        guard let hostWindow = window else { return }
        if let active = hostWindow.activeSheetWindow, active !== updateSheetController?.sheet {
            dismissAllSheetsAndPopovers()
        }
        let controller = updateSheetController ?? UpdateSheetController(app: self)
        updateSheetController = controller
        controller.show(in: hostWindow)
    }

    func recordStarPromptClicked() {
        if configuration.value.markStarPromptDismissed() {
            try? configuration.save()
        }
        aboutPage?.refreshStarButtonAppearance()
        updateSheetController?.refreshState(animatedResize: false)
    }

    @objc func installUpdateFromSidebar() {
        guard updateManager.availableRelease != nil else {
            checkForUpdatesFromMenu()
            return
        }
        presentUpdateSheet()
    }
    func configureAutoUpdateTimer() {
        autoUpdateTimer?.invalidate()
        autoUpdateTimer = nil
        #if !NATIVE_UI_TEST
        guard configuration?.value.autoUpdateEnabled == true else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
            guard let self, !self.quitting, self.configuration?.value.autoUpdateEnabled == true else { return }
            self.updateManager.checkForUpdates(silent: true)
        }
        let t = Timer(timeInterval: 6 * 3600.0, repeats: true) { [weak self] _ in
            guard let self, !self.quitting, self.configuration?.value.autoUpdateEnabled == true else { return }
            self.updateManager.checkForUpdates(silent: true)
        }
        t.tolerance = 300.0
        RunLoop.main.add(t, forMode: .common)
        autoUpdateTimer = t
        #endif
    }
    func suppressLifecycleAutoQuit(seconds: TimeInterval) {
        let candidate = Date().addingTimeInterval(seconds)
        extendLifecycleAutoQuitSuppression(until: candidate)
    }
    @objc func checkForUpdatesFromMenu() {
        if updateManager.isInstallLocked {
            #if !NATIVE_UI_TEST
            NSSound.beep()
            Design.activateApplicationForcingFront()
            #endif
            window?.makeKeyAndOrderFront(nil)
            return
        }
        if window?.activeSheetWindow != nil {
            dismissAllSheetsAndPopovers()
        }
        showAbout()
        updateManager.checkForUpdates(silent: false)
    }
    @objc func quit() {
        performQuit()
    }

    func dismissAllSheetsAndPopovers(forceForUpdateQuit: Bool = false) {
        insightsPage?.annualSheet?.dismissSheet()
        cachePage?.dismissDetailPopover()
        closeMenuPopover()
        guard let window else { return }
        let isInstallingUpdate = updateManager.isInstallLocked
        let isMaintenanceBusy = cachePage?.busy == true
        var safetyCounter = 0
        while let rootSheet = window.activeSheetWindow, safetyCounter < 8 {
            safetyCounter += 1
            var leaf = rootSheet
            var depth = 0
            while let child = leaf.activeSheetWindow, depth < 8 {
                leaf = child
                depth += 1
            }
            // 8-03 / MAC-03: 安装或活跃缓存维护期间通用收起流程必须尊重不可关闭契约，仅退出更新专用路径允许强制收尾。
            if !forceForUpdateQuit {
                if isInstallingUpdate && leaf === updateSheetController?.sheet {
                    break
                }
                if isMaintenanceBusy && leaf === preferencesController?.maintenanceSheet?.sheet {
                    break
                }
            }
            let parent = leaf.sheetParent ?? window
            parent.endSheet(leaf)
            leaf.orderOut(nil)
        }
    }

    func quitForUpdate() {
        quitting = true
        suppressLifecycleAutoQuit(seconds: 60)
        timer?.invalidate(); timer = nil
        quotaRefreshTimer?.invalidate(); quotaRefreshTimer = nil
        quotaRefreshPollTimer?.invalidate(); quotaRefreshPollTimer = nil
        autoUpdateTimer?.invalidate(); autoUpdateTimer = nil
        uiBootstrapSaveWorkItem?.cancel(); uiBootstrapSaveWorkItem = nil
        updateManager.downloadTask?.cancel()
        removeQuotaScheduleObservers()
        if configSaveWorkItem != nil {
            configSaveWorkItem?.cancel()
            configSaveWorkItem = nil
            try? configuration?.save()
        }
        dismissAllSheetsAndPopovers(forceForUpdateQuit: true)
        window?.orderOut(nil)
        #if NATIVE_UI_TEST
        return
        #else
        bridge.forceStop(timeout: 2.0) { [weak self] in
            self?.backendStopCompleted = true
            self?.directorySource?.cancel()
            self?.directorySource = nil
            self?.stateWatchQueue.async { [weak self] in
                self?.stateWatchWorkItem?.cancel()
                self?.stateWatchWorkItem = nil
            }
            NSApp.terminate(nil)
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.35) {
                Darwin._exit(0)
            }
        }
        #endif
    }

    func finishTerminate(allow: Bool) {
        if allow {
            backendStopCompleted = true
            directorySource?.cancel()
            directorySource = nil
            stateWatchQueue.async { [weak self] in
                self?.stateWatchWorkItem?.cancel()
                self?.stateWatchWorkItem = nil
            }
        } else {
            backendStopCompleted = false
            quitting = false
        }
        if pendingTerminateReply {
            pendingTerminateReply = false
            NSApp.reply(toApplicationShouldTerminate: allow)
        } else if allow {
            NSApp.terminate(nil)
        }
    }

    private func isUpdateInstallLocked() -> Bool {
        updateManager.isInstallLocked
    }

    func performQuit() {
        guard !quitting else { return }
        if isUpdateInstallLocked() {
            NSSound.beep()
            return
        }
        stopBackendAndQuit()
    }
    func stopBackendAndQuit() {
        guard !quitting else { return }
        if isUpdateInstallLocked() {
            NSSound.beep()
            return
        }
        quitting = true
        backendStopCompleted = false
        timer?.invalidate(); timer = nil
        quotaRefreshTimer?.invalidate(); quotaRefreshTimer = nil
        quotaRefreshPollTimer?.invalidate(); quotaRefreshPollTimer = nil
        autoUpdateTimer?.invalidate(); autoUpdateTimer = nil
        uiBootstrapSaveWorkItem?.cancel(); uiBootstrapSaveWorkItem = nil
        updateManager.downloadTask?.cancel()
        removeQuotaScheduleObservers()
        if configSaveWorkItem != nil {
            configSaveWorkItem?.cancel()
            configSaveWorkItem = nil
            try? configuration?.save()
        }
        guard bridge != nil else {
            dismissAllSheetsAndPopovers()
            finishTerminate(allow: true)
            return
        }
        let hasActiveWriteTransaction = accountSwitchInFlight || pendingAccountTaskId != nil || (cachePage?.busy == true)
        if hasActiveWriteTransaction {
            bridge.send(["command": "stop"]) { [weak self] result in
                guard let self else { return }
                if case .success = result {
                    self.dismissAllSheetsAndPopovers(forceForUpdateQuit: true)
                    self.finishTerminate(allow: true)
                } else if !self.bridge.isOwnedProcessRunning {
                    self.dismissAllSheetsAndPopovers(forceForUpdateQuit: true)
                    self.finishTerminate(allow: true)
                } else {
                    self.backendStopCompleted = false
                    self.quitting = false
                    self.installQuotaScheduleObservers()
                    self.configureRefreshTimer()
                    self.configureQuotaRefreshTimer()
                    self.configureAutoUpdateTimer()
                    self.showPanel()
                    self.showMessage(L10n.t("assistant.quit_pending_restore"), error: true)
                    self.finishTerminate(allow: false)
                }
            }
            return
        }
        dismissAllSheetsAndPopovers()
        bridge.forceStop(timeout: 2.5) { [weak self] in
            self?.finishTerminate(allow: true)
        }
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if backendStopCompleted { return .terminateNow }
        if quitting {
            pendingTerminateReply = true
            return .terminateLater
        }
        if isUpdateInstallLocked() {
            NSSound.beep()
            return .terminateCancel
        }
        pendingTerminateReply = true
        stopBackendAndQuit()
        return .terminateLater
    }
}
