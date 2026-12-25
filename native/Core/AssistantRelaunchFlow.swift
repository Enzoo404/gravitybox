import Cocoa
import OSLog

extension Assistant {
    func effectiveConfiguredLanguage() -> String {
        if let pendingLanguageTarget { return pendingLanguageTarget }
        if let configured = configuration?.value.appLanguage?.trimmingCharacters(in: .whitespacesAndNewlines),
           !configured.isEmpty {
            return configured
        }
        return L10n.shared.configuredLanguage
    }

    func setGlobalLanguage(_ configured: String) {
        let trimmed = configured.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetLanguage = trimmed.isEmpty ? "system" : trimmed
        let previousConfigured = effectiveConfiguredLanguage()
        let previousStatus = statusValue
        let previousLocale = bridge?.preferredLocale

        languageCommandGeneration += 1
        let commandGen = languageCommandGeneration
        pendingLanguageTarget = targetLanguage
        configuration.value.appLanguage = targetLanguage
        try? configuration.save()
        bridge?.preferredLocale = targetLanguage

        let resolved = L10n.shared.setLanguage(targetLanguage, notify: true)
        let explicitDisabled = configuration.value.translationEnabled == false
        let wantsTranslation = resolved != "en" && !explicitDisabled
        statusValue.configuredLanguage = targetLanguage
        statusValue.locale = resolved
        statusValue.translationEnabled = wantsTranslation
        if statusValue.mode == "debug-port-missing" {
            if !wantsTranslation && !effectiveHudEnabled() {
                statusValue.mode = "paused"
            }
        } else if wantsTranslation {
            if statusValue.mode == "paused" || statusValue.mode == "error" || statusValue.mode == "starting" {
                statusValue.mode = "waiting"
            }
        } else {
            statusValue.mode = "paused"
        }
        applyLocalizedChrome()

        let sendCommand = { [weak self] in
            guard let self, commandGen == self.languageCommandGeneration else { return }
            self.bridge.send([
                "command": "language_set",
                "language": targetLanguage,
                "systemLocales": Locale.preferredLanguages
            ]) { [weak self] result in
                DispatchQueue.main.async {
                    guard let self, commandGen == self.languageCommandGeneration else { return }
                    self.pendingLanguageTarget = nil
                    switch result {
                    case .success(let value):
                        if let raw = value["status"] as? [String: Any] {
                            self.reachable = true
                            self.recoveryAttempts = 0
                            self.statusValue = self.mergeStatusSnapshot(raw, previous: self.statusValue)
                            self.updateViews()
                        }
                        self.refresh()
                    case .failure(let error):
                        self.configuration.value.appLanguage = previousConfigured
                        try? self.configuration.save()
                        self.bridge?.preferredLocale = previousLocale
                        _ = L10n.shared.setLanguage(previousConfigured, notify: true)
                        self.statusValue.configuredLanguage = previousStatus.configuredLanguage
                        self.statusValue.locale = previousStatus.locale
                        self.statusValue.translationEnabled = previousStatus.translationEnabled
                        self.statusValue.mode = previousStatus.mode
                        self.applyLocalizedChrome()
                        self.showMessage(error.localizedDescription, error: true)
                        self.refresh()
                    }
                }
            }
        }
        if !reachable && !bridge.isOwnedProcessRunning {
            recoveryAttempts = 0
            nextRecoveryAt = .distantPast
            bridge.launch { _ in sendCommand() }
        } else {
            sendCommand()
        }
    }

    @objc func selectGlobalLanguageFromMenu(_ sender: NSMenuItem) {
        guard let code = sender.representedObject as? String else { return }
        setGlobalLanguage(code)
    }

    func effectiveTranslationEnabled() -> Bool {
        if let pending = pendingTranslationTarget { return pending }
        if L10n.shared.currentLocale == "en" || statusValue.locale == "en" { return false }
        if let live = statusValue.translationEnabled { return live }
        if let configured = configuration?.value.translationEnabled { return configured }
        return true
    }

    func setTranslationEnabled(_ enable: Bool) {
        let previousStatus = statusValue
        let previousConfig = configuration.value.translationEnabled
        translationCommandGeneration += 1
        let commandGen = translationCommandGeneration
        pendingTranslationTarget = enable
        statusValue.translationEnabled = enable
        configuration.value.translationEnabled = enable
        try? configuration.save()
        if !enable {
            if statusValue.mode != "debug-port-missing" {
                statusValue.mode = "paused"
            }
            if statusValue.localizationState != "native_upstream" {
                statusValue.localizationState = "paused"
            }
        } else if statusValue.mode == "paused" {
            statusValue.mode = "waiting"
        }
        updateViews()
        let cmd = enable ? "resume" : "pause"
        bridge.send(["command": cmd]) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, commandGen == self.translationCommandGeneration else { return }
                self.pendingTranslationTarget = nil
                switch result {
                case .success(let value):
                    if let raw = value["status"] as? [String: Any] {
                        self.reachable = true
                        self.recoveryAttempts = 0
                        self.statusValue = self.mergeStatusSnapshot(raw, previous: self.statusValue)
                    }
                    self.updateViews()
                case .failure(let error):
                    self.statusValue.translationEnabled = previousStatus.translationEnabled
                    self.statusValue.mode = previousStatus.mode
                    self.statusValue.localizationState = previousStatus.localizationState
                    self.configuration.value.translationEnabled = previousConfig
                    try? self.configuration.save()
                    self.updateViews()
                    self.showMessage(error.localizedDescription, error: true)
                }
            }
        }
    }

    func effectiveHudEnabled() -> Bool {
        if let pending = pendingHudTarget { return pending }
        if let live = statusValue.hudEnabled { return live }
        return configuration?.value.hudEnabled ?? true
    }
    func setHudEnabled(_ enable: Bool) {
        let previousStatus = statusValue
        let previousConfig = configuration.value.hudEnabled
        hudCommandGeneration += 1
        let commandGen = hudCommandGeneration
        pendingHudTarget = enable
        statusValue.hudEnabled = enable
        configuration.value.hudEnabled = enable
        try? configuration.save()
        updateViews()
        bridge.send(["command": "hud_set", "enabled": enable]) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, commandGen == self.hudCommandGeneration else { return }
                self.pendingHudTarget = nil
                switch result {
                case .success(let value):
                    if let raw = value["status"] as? [String: Any] {
                        self.reachable = true
                        self.recoveryAttempts = 0
                        self.statusValue = self.mergeStatusSnapshot(raw, previous: self.statusValue)
                    }
                    self.updateViews()
                case .failure(let error):
                    self.statusValue.hudEnabled = previousStatus.hudEnabled
                    self.configuration.value.hudEnabled = previousConfig
                    try? self.configuration.save()
                    self.updateViews()
                    self.showMessage(error.localizedDescription, error: true)
                }
            }
        }
    }
    @objc func toggleHud() {
        setHudEnabled(!effectiveHudEnabled())
    }
    var isSafeRelaunchInFlight: Bool {
        safeRelaunchInFlightIds.contains(ObjectIdentifier(self))
    }

    @objc func handleAppIconReopen() {
        let hasVisibleMainWindow = window?.isVisible == true && window?.isMiniaturized != true
        let action = Self.reopenLaunchAction(
            launchAntigravityOnStart: configuration?.value.launchAntigravityOnStart == true,
            hasVisibleMainWindow: hasVisibleMainWindow,
            isAntigravityRunning: Self.isAntigravityRunning()
        )
        switch action {
        case .launchAntigravityInBackground:
            launchAntigravityDirectly()
        case .showMainPanel:
            showPanel()
        }
    }

    func launchAntigravityDirectly() {
        #if NATIVE_UI_TEST
        openedApplications += 1
        #else
        suppressLifecycleAutoQuit(seconds: 30.0)
        let launchPath = DesktopApplicationTarget.preferredLaunchPath(fallbackChannel: Self.applicationChannel)
        let config = Self.makeOpenConfiguration(environment: currentAntigravityLaunchEnvironment())
        NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: launchPath), configuration: config) { [weak self] _, error in
            if let error {
                DispatchQueue.main.async { self?.showMessage(error.localizedDescription, error: true) }
            }
        }
        #endif
    }

    @objc func openAntigravity() {
        let proxyResolution = currentProxyResolution()
        #if NATIVE_UI_TEST
        let key = ObjectIdentifier(self)
        let running = safeRelaunchTestingHooksById[key]?.isRunning?() ?? true
        if running && (statusValue.mode == "debug-port-missing" || needsProxyRelaunch(resolution: proxyResolution)) {
            safeRelaunchAntigravityForDebug()
            return
        }
        launchAntigravityDirectly()
        #else
        let running = Self.isAntigravityRunning()
        guard running else {
            launchAntigravityDirectly()
            return
        }
        let key = ObjectIdentifier(self)
        guard !openAntigravityProbeInFlightIds.contains(key) else { return }
        openAntigravityProbeInFlightIds.insert(key)
        let wantsTranslation = effectiveTranslationEnabled()
        let wantsConnection = effectiveHudEnabled() || wantsTranslation
        let isDebugPortMissingMode = statusValue.mode == "debug-port-missing"
        let appPath = targetApplication.path
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let needsDebugPortRelaunch: Bool
            if isDebugPortMissingMode {
                needsDebugPortRelaunch = true
            } else if wantsConnection {
                needsDebugPortRelaunch = !(Self.hasLiveDevToolsPort() || Self.hasLiveAntigravityWithDebugPort())
            } else {
                needsDebugPortRelaunch = false
            }
            let needsProxy: Bool
            if needsDebugPortRelaunch {
                needsProxy = false
            } else if case .active = proxyResolution {
                switch SystemProxyResolver.inspectRunningAntigravity(expected: proxyResolution, appPath: appPath) {
                case .missing, .mismatch:
                    needsProxy = true
                case .notRunning, .matched, .overriddenByShell, .unknown:
                    needsProxy = false
                }
            } else {
                needsProxy = false
            }
            DispatchQueue.main.async {
                openAntigravityProbeInFlightIds.remove(key)
                guard let self, !self.quitting else { return }
                if Self.isAntigravityRunning() && (needsDebugPortRelaunch || needsProxy) {
                    self.safeRelaunchAntigravityForDebug()
                } else {
                    self.launchAntigravityDirectly()
                }
            }
        }
        #endif
    }

    @objc func safeRelaunchAntigravityForDebug() {
        let key = ObjectIdentifier(self)
        guard !safeRelaunchInFlightIds.contains(key) else { return }
        safeRelaunchInFlightIds.insert(key)
        updateViews()

        #if NATIVE_UI_TEST
        guard safeRelaunchTestingHooksById[key] != nil else {
            safeRelaunchInFlightIds.remove(key)
            updateViews()
            return
        }
        performSafeRelaunchAfterConfirm(key: key)
        #else
        if statusValue.sshWindowsCount > 0 {
            let masked = privacyMaskAccounts
            let hostsSummary = statusValue.activeSshHosts.isEmpty
                ? "SSH"
                : statusValue.activeSshHosts
                    .map { SshEnvironmentResolver.displayHostLabel($0, masked: masked) }
                    .joined(separator: L10n.shared.isEnglish ? ", " : "、")
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = L10n.t("ssh.relaunch.confirm_title", fallback: "确认安全重启 Antigravity？")
            alert.informativeText = L10n.t("ssh.relaunch.active_windows_warning", ["count": statusValue.sshWindowsCount, "hosts": hostsSummary])
            let confirmBtn = alert.addButton(withTitle: L10n.t("ssh.relaunch.confirm_btn", fallback: "继续安全重启"))
            confirmBtn.hasDestructiveAction = true
            confirmBtn.keyEquivalent = ""
            let cancelBtn = alert.addButton(withTitle: L10n.t("common.cancel"))
            cancelBtn.keyEquivalent = "\u{1b}"
            presentSheetAlert(alert) { [weak self] resp in
                guard resp == .alertFirstButtonReturn else {
                    safeRelaunchInFlightIds.remove(key)
                    self?.updateViews()
                    return
                }
                self?.performSafeRelaunchAfterConfirm(key: key)
            }
            return
        }
        performSafeRelaunchAfterConfirm(key: key)
        #endif
    }

    func performSafeRelaunchAfterConfirm(key: ObjectIdentifier) {
        suppressLifecycleAutoQuit(seconds: 30.0)

        let terminateTargets: (Bool) -> Void = { activateFirst in
            #if NATIVE_UI_TEST
            if let hook = safeRelaunchTestingHooksById[key]?.terminate {
                hook()
                return
            }
            #endif
            let matchingApps = NSRunningApplication.runningApplications(withBundleIdentifier: DesktopApplicationTarget().bundleIdentifier)
                .filter { DesktopApplicationTarget.matchesAny($0) && !$0.isTerminated }
            for app in matchingApps {
                if activateFirst {
                    _ = app.activate(options: [])
                }
                _ = app.terminate()
            }
        }

        let start = Date()
        terminateTargets(false)

        #if NATIVE_UI_TEST
        let hooks = safeRelaunchTestingHooksById[key]
        let maxWaitSeconds = hooks?.timeoutSeconds ?? 15.0
        let pollIntervalMs = hooks?.pollIntervalMilliseconds ?? 150
        let settleDelayMs = 20

        func isStillRunningForTest() -> Bool {
            let currentHooks = safeRelaunchTestingHooksById[key]
            let mainRunning = currentHooks?.isRunning?() ?? Self.isAntigravityRunning()
            let subRunning = currentHooks?.hasSubprocesses?() ?? false
            return mainRunning || subRunning
        }

        func pollStepTest() {
            if !isStillRunningForTest() {
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(settleDelayMs)) { [weak self] in
                    guard let self else {
                        safeRelaunchInFlightIds.remove(key)
                        return
                    }
                    self.suppressLifecycleAutoQuit(seconds: 20.0)
                    self.relaunchAntigravityForSafeDebug(
                        attemptsRemaining: 3,
                        attemptNumber: 1,
                        key: key
                    )
                }
                return
            }
            if Date().timeIntervalSince(start) >= maxWaitSeconds {
                safeRelaunchInFlightIds.remove(key)
                updateViews()
                showMessage(
                    L10n.t("assistant.safe_relaunch_timeout", fallback: "Antigravity 在 15 秒内未能退出，未强制关闭。请先保存工作并手动退出 Antigravity，再通过「打开 Antigravity」重新启动。"),
                    error: true
                )
                refresh()
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(pollIntervalMs)) { [weak self] in
                guard self != nil else {
                    safeRelaunchInFlightIds.remove(key)
                    return
                }
                pollStepTest()
            }
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(min(50, pollIntervalMs))) { [weak self] in
            guard self != nil else {
                safeRelaunchInFlightIds.remove(key)
                return
            }
            pollStepTest()
        }
        #else
        let appPaths = DesktopApplicationTarget.allTargets.map(\.path)
        let queue = DispatchQueue(label: "local.gravitybox.safe-relaunch", qos: .userInitiated)
        let maxWaitSeconds: TimeInterval = 15.0
        let pollIntervalMs = 150
        let settleDelayMs = 300
        var retriedTerminate = false

        func pollStep() {
            // Safe relaunch only resets the Electron UI shell for --remote-debugging-port; ignore detached language_server / sidecar_sdk trees.
            let registeredRunning = DesktopApplicationTarget.isRegisteredRunning()
            let stillRunning = registeredRunning
                || Self.hasLiveAntigravitySubprocesses(appPaths: appPaths, includeLanguageServer: false)
            if !stillRunning {
                queue.asyncAfter(deadline: .now() + .milliseconds(settleDelayMs)) { [weak self] in
                    DispatchQueue.main.async {
                        guard let self else {
                            safeRelaunchInFlightIds.remove(key)
                            return
                        }
                        self.suppressLifecycleAutoQuit(seconds: 20.0)
                        self.relaunchAntigravityForSafeDebug(
                            attemptsRemaining: 3,
                            attemptNumber: 1,
                            key: key
                        )
                    }
                }
                return
            }
            let elapsed = Date().timeIntervalSince(start)
            if elapsed >= maxWaitSeconds {
                let roles = Self.liveBlockingProcessRoles(appPaths: appPaths, includeLanguageServer: false)
                let roleSummary = roles.isEmpty ? (registeredRunning ? "registered-app" : "unknown") : roles.joined(separator: ",")
                lifecycleLogger.warning("安全重启等待 Antigravity 退出超时 (15s)，未强制关闭；阻塞进程角色: \(roleSummary, privacy: .public)")
                DispatchQueue.main.async { [weak self] in
                    safeRelaunchInFlightIds.remove(key)
                    guard let self else { return }
                    self.updateViews()
                    self.showMessage(
                        L10n.t("assistant.safe_relaunch_timeout", fallback: "Antigravity 在 15 秒内未能退出，未强制关闭。请先保存工作并手动退出 Antigravity，再通过「打开 Antigravity」重新启动。"),
                        error: true
                    )
                    self.refresh()
                }
                return
            }
            if !retriedTerminate && elapsed >= 2.0 && registeredRunning {
                retriedTerminate = true
                DispatchQueue.main.async {
                    terminateTargets(true)
                }
            }
            queue.asyncAfter(deadline: .now() + .milliseconds(pollIntervalMs)) { [weak self] in
                guard self != nil else {
                    DispatchQueue.main.async { safeRelaunchInFlightIds.remove(key) }
                    return
                }
                pollStep()
            }
        }

        queue.asyncAfter(deadline: .now() + .milliseconds(50)) { [weak self] in
            guard self != nil else {
                DispatchQueue.main.async { safeRelaunchInFlightIds.remove(key) }
                return
            }
            pollStep()
        }
        #endif
    }

    func relaunchAntigravityForSafeDebug(
        attemptsRemaining: Int = 3,
        attemptNumber: Int = 1,
        key: ObjectIdentifier
    ) {
        #if NATIVE_UI_TEST
        let hooks = safeRelaunchTestingHooksById[key]
        let retryDelayMs = hooks?.relaunchRetryDelayMilliseconds ?? 20
        if let attemptHook = hooks?.relaunchAttempt {
            attemptHook(attemptNumber) { [weak self] launched in
                DispatchQueue.main.async {
                    guard let self else {
                        safeRelaunchInFlightIds.remove(key)
                        return
                    }
                    if launched {
                        safeRelaunchInFlightIds.remove(key)
                        self.openedApplications += 1
                        self.updateViews()
                        self.refresh()
                    } else if attemptsRemaining > 1 {
                        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(retryDelayMs)) { [weak self] in
                            guard let self else {
                                safeRelaunchInFlightIds.remove(key)
                                return
                            }
                            self.relaunchAntigravityForSafeDebug(
                                attemptsRemaining: attemptsRemaining - 1,
                                attemptNumber: attemptNumber + 1,
                                key: key
                            )
                        }
                    } else {
                        safeRelaunchInFlightIds.remove(key)
                        self.updateViews()
                        self.showMessage(
                            L10n.t("assistant.safe_relaunch_failed", ["detail": L10n.t("assistant.relaunch_manual")]),
                            error: true
                        )
                        self.refresh()
                    }
                }
            }
            return
        }
        safeRelaunchInFlightIds.remove(key)
        launchAntigravityDirectly()
        updateViews()
        refresh()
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
                let result = Self.waitForDebugReadyLaunch(maxWaitSeconds: 6.0)
                guard let self else {
                    DispatchQueue.main.async { safeRelaunchInFlightIds.remove(key) }
                    return
                }
                self.handleSafeDebugLaunchVerification(
                    result: result,
                    launchError: launchError,
                    attemptsRemaining: attemptsRemaining,
                    attemptNumber: attemptNumber,
                    key: key
                )
            }
            return
        }

        let config = Self.makeOpenConfiguration(environment: launchEnv)
        NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: launchPath), configuration: config) { [weak self] _, openError in
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let result = Self.waitForDebugReadyLaunch(maxWaitSeconds: 5.0)
                guard let self else {
                    DispatchQueue.main.async { safeRelaunchInFlightIds.remove(key) }
                    return
                }
                self.handleSafeDebugLaunchVerification(
                    result: result,
                    launchError: openError,
                    attemptsRemaining: attemptsRemaining,
                    attemptNumber: attemptNumber,
                    key: key
                )
            }
        }
        #endif
    }

    #if !NATIVE_UI_TEST
    static func waitForDebugReadyLaunch(maxWaitSeconds: TimeInterval = 5.0) -> (running: Bool, debugReady: Bool) {
        let deadline = Date().addingTimeInterval(maxWaitSeconds)
        while Date() < deadline {
            let running = isAntigravityRunning()
            let debugReady = running && (hasLiveDevToolsPort() || hasLiveAntigravityWithDebugPort())
            if debugReady {
                return (true, true)
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
        let running = isAntigravityRunning()
        let debugReady = running && (hasLiveDevToolsPort() || hasLiveAntigravityWithDebugPort())
        return (running, debugReady)
    }
    func handleSafeDebugLaunchVerification(
        result: (running: Bool, debugReady: Bool),
        launchError: Error?,
        attemptsRemaining: Int,
        attemptNumber: Int,
        key: ObjectIdentifier
    ) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                safeRelaunchInFlightIds.remove(key)
                return
            }
            if result.debugReady {
                safeRelaunchInFlightIds.remove(key)
                self.updateViews()
                self.refresh()
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
                    self?.refresh()
                }
                return
            }
            if !result.running && attemptsRemaining > 1 {
                self.relaunchAntigravityForSafeDebug(
                    attemptsRemaining: attemptsRemaining - 1,
                    attemptNumber: attemptNumber + 1,
                    key: key
                )
                return
            }
            safeRelaunchInFlightIds.remove(key)
            self.updateViews()
            let detail = launchError?.localizedDescription ?? L10n.t("assistant.relaunch_manual")
            self.showMessage(L10n.t("assistant.safe_relaunch_failed", ["detail": detail]), error: true)
            self.refresh()
        }
    }
    #endif
}
