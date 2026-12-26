import Cocoa
import ServiceManagement
import Carbon

/// Single continuous window-wide frosted glass canvas with a subtle 28–30% stabilizing veil
/// and automatic solid fallback when Reduce Transparency is enabled.
final class WindowGlassCanvasView: NSVisualEffectView {
    let tintVeil = WindowGlassTintVeil()
    var displayOptionsObserver: NSObjectProtocol?

    override init(frame frameRect: NSRect = .zero) {
        super.init(frame: frameRect)
        material = .sidebar
        blendingMode = .behindWindow
        state = .active
        wantsLayer = true
        tintVeil.translatesAutoresizingMaskIntoConstraints = false
        addSubview(tintVeil)
        NSLayoutConstraint.activate([
            tintVeil.leadingAnchor.constraint(equalTo: leadingAnchor),
            tintVeil.trailingAnchor.constraint(equalTo: trailingAnchor),
            tintVeil.topAnchor.constraint(equalTo: topAnchor),
            tintVeil.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])
        displayOptionsObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.refreshGlassSurface()
        }
    }
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        if let displayOptionsObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(displayOptionsObserver)
        }
    }

    func refreshGlassSurface() {
        tintVeil.needsDisplay = true
        needsDisplay = true
        func markSubtreeNeedsDisplay(_ view: NSView) {
            view.needsDisplay = true
            for sub in view.subviews {
                markSubtreeNeedsDisplay(sub)
            }
        }
        subviews.forEach(markSubtreeNeedsDisplay)
    }
}

final class WindowGlassTintVeil: NSView {
    override var isOpaque: Bool { false }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if Design.shouldReduceTransparency {
            Design.background.setFill()
            dirtyRect.fill()
            return
        }
        (isDark
            ? NSColor(srgbRed: 0.085, green: 0.095, blue: 0.120, alpha: 0.28)
            : NSColor(srgbRed: 0.965, green: 0.975, blue: 0.990, alpha: 0.30)).setFill()
        dirtyRect.fill()
    }
}

/// Whisper-subtle feathered depth tint on the content side (zero vertical hairline or hard seam).
final class ContentDepthBackdropView: NSView {
    override var isOpaque: Bool { false }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
    override func draw(_ dirtyRect: NSRect) {
        guard !Design.shouldReduceTransparency else { return }
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let targetColor = isDark
            ? NSColor.black.withAlphaComponent(0.055)
            : NSColor.white.withAlphaComponent(0.055)
        let featherWidth: CGFloat = min(24, bounds.width)
        if featherWidth > 0, let grad = NSGradient(starting: targetColor.withAlphaComponent(0), ending: targetColor) {
            grad.draw(in: NSRect(x: 0, y: 0, width: featherWidth, height: bounds.height), angle: 0)
        }
        if bounds.width > featherWidth {
            targetColor.setFill()
            NSRect(x: featherWidth, y: 0, width: bounds.width - featherWidth, height: bounds.height).fill()
        }
    }
}

extension NSWindow {
    var activeSheetWindow: NSWindow? {
        attachedSheet ?? NSApp.windows.first { $0.sheetParent === self }
    }
}

#if NATIVE_UI_TEST
extension Assistant {
    /// 非交互原生 UI 测试默认静默全透明运行，禁止任何窗口、Sheet 或 Popover 出现在桌面屏幕；
    /// 仅当显式传入 `--interactive` 时才正常展示窗口。
    static var headlessOffscreenUI: Bool = !CommandLine.arguments.contains("--interactive")

    static func configureHeadlessWindowIfNeeded(_ window: NSWindow) {
        guard headlessOffscreenUI else { return }
        window.alphaValue = 0
        window.hasShadow = false
        window.ignoresMouseEvents = true
        window.animationBehavior = .none
        window.sharingType = .none
        window.collectionBehavior.insert([.transient, .ignoresCycle, .stationary])
    }
}
#endif

final class MenuFloatingPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            if !isKeyWindow {
                makeKey()
            }
        default:
            break
        }
        super.sendEvent(event)
    }
}

final class Assistant: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTableViewDataSource, NSTableViewDelegate {
    var names: [String] {
        [
            L10n.t("nav.overview"),
            L10n.t("nav.accounts"),
            L10n.t("nav.usage"),
            L10n.t("nav.insights"),
            L10n.t("nav.settings"),
            L10n.t("nav.about")
        ]
    }
    var bridge: BackendBridge!
    var configuration: ConfigurationStore!
    static let privacyMaskDidChangeNotification = Notification.Name("GravityBoxPrivacyMaskDidChange")
    weak var privacyMaskMenuItem: NSMenuItem?
    var privacyMaskAccounts: Bool { configuration?.value.privacyMaskAccounts ?? false }
    var item: NSStatusItem!
    var menuPanel: MenuFloatingPanel?
    var isClosingMenuPanel = false
    var menuPanelVisibilityGeneration = 0
    var menuPanelAnchorMaxY: CGFloat?
    var menuPanelTargetSize: NSSize?
    var menuPanelResizeMotion: DesignMotion?
    var menuPanelFadeMotion: DesignMotion?
    var isMenuPanelShown: Bool { menuPanel?.isVisible == true && !isClosingMenuPanel }
    var menuPanelController: MenuPanelController?
    var activeSheetControllers: [ObjectIdentifier: AnyObject] = [:]
    var window: NSWindow?
    var idleWindowReleaseWorkItem: DispatchWorkItem?
    var idleWindowReleaseDelaySeconds: TimeInterval = 300.0
    var sidebar = NSTableView()
    let pillSelectionView = PillSelectionView()
    var pageHost = NSView()
    var contentVisible: Bool { window?.isVisible == true && window?.isMiniaturized != true && window?.occlusionState.contains(.visible) == true }
    var currentPage = 0
    var dashboardPage: DashboardPage? { overview }
    var overview: DashboardPage?
    var accountsPage: AccountsPage?
    var usageSelectedPeriod = 0
    var usageCustomStartDate: String = ""
    var usageCustomEndDate: String = ""
    var usageModelEffortSplit: Bool = false
    var usageSelectedEnvironment: String = "all"
    var usageSelectedAccount: String = "all"
    var usageScrollOrigin = NSPoint.zero
    var usagePage: UsagePage?
    var insightsSelectedRangeIndex: Int = 1
    var insightsSelectedAccount: String = "all"
    var insightsSelectedEnvironment: String = "all"
    var insightsPage: InsightsPage?
    var cachePage: CachePage?
    var preferencesController: PreferencesController?
    var aboutPage: AboutPage?
    var updateSheetController: UpdateSheetController?
    var cachedDashboardBootstrapSummary: [String: Any]?
    var cachedAccountsBootstrapPayload: [String: Any]?
    var cachedInsightsBootstrapReports: [String: [String: Any]] = [:]
    var bootstrappedAccounts = false
    var bootstrappedUsagePeriods = Set<String>()
    var lastMaintenanceScanPayload: [String: Any]?
    var lastMaintenanceScanAt: Date = .distantPast
    let uiBootstrapQueue = DispatchQueue(label: "local.gravitybox.ui-bootstrap", qos: .utility)
    var uiBootstrapSaveWorkItem: DispatchWorkItem?
    var pendingClearInsightsOnDisk = false
    var insightsDiskClearGeneration: Int = 0
    var insightsDiskClearRetryCount: Int = 0
    var cachedAccounts: [[String: Any]] = []
    var hasLoadedAccountsOnce = false
    var activeAccountId: String = ""
    var cachedRecommendedAccountId: String? = nil
    var recommendationPreviewInFlight = false
    var lastRecommendedAccountsFingerprint = ""
    var pendingAccountTaskId: String?
    var accountSwitchInFlight = false
    var menuTracking = false
    var cachedUsageReportsByPeriod: [String: [String: Any]] = [:]
    var usageLastFetchTimeByPeriod: [String: Date] = [:]
    var usageLastSuccessAtByPeriod: [String: Date] = [:]
    var usageNextRetryAtByPeriod: [String: Date] = [:]
    var usageRemoteSyncRevisionByPeriod: [String: Int] = [:]
    var usageInFlightByPeriod: [String: Bool] = [:]
    var usageGenerationByPeriod: [String: Int] = [:]
    var usagePendingForceByPeriod = Set<String>()
    var usageManualRefreshPeriods = Set<String>()
    var usageFetchErrorsByPeriod: [String: String] = [:]
    var usageWaitersByPeriod: [String: [(Result<[String: Any], Error>) -> Void]] = [:]
    var usageAutoHealAttemptsByPeriod: [String: Int] = [:]
    var usageAutoHealPendingPeriods = Set<String>()
    var singleAccountRefreshErrors: [String: String] = [:]
    var singleAccountRefreshNotices: [String: String] = [:]
    var popoverGlobalClickMonitor: Any?
    var popoverLocalClickMonitor: Any?
    var popoverLocalKeyMonitor: Any?
    var popoverWorkspaceObservers: [NSObjectProtocol] = []
    var popoverAppObservers: [NSObjectProtocol] = []
    var quotaRefreshStartedAt: Date?
    var recoveryAttempts = 0
    var autoRestartAttempts = 0
    var lastAutoRestartAt = Date.distantPast
    var selfHealingPending = false
    var pendingLanguageTarget: String?
    var rollbackLanguageTarget: String?
    var rollbackLanguageLocale: String?
    var rollbackLanguageStatusConfigured: String?
    var rollbackLanguageStatusLocale: String?
    var rollbackLanguageStatusMode: String?
    var languageCommandGeneration = 0
    var pendingHudTarget: Bool?
    var rollbackHudConfigValue: Bool?
    var rollbackHudStatusValue: Bool?
    var hudCommandGeneration = 0
    var pendingLocalizedRebuildAfterMaintenance = false
    var nextRecoveryAt = Date.distantPast
    #if NATIVE_UI_TEST
    var confirmSwitchForTesting: ((String, @escaping (Bool) -> Void) -> Void)?
    #endif
    var quotaRefreshing = false
    var quotaRefreshGeneration = 0
    var lastObservedBackendPid: Int32?
    var refreshingAccountIds = Set<String>()
    var quotaRefreshError: String?
    var quotaRefreshPollTimer: Timer?
    var selectedContextKey: String = "local"
    var userPinnedContext = false
    var overviewEnvironmentKey: String = "all"
    var remoteSessions: [[String: Any]] = []
    var remoteQuotaRefreshing = false
    var environmentsRevision: Int = 0
    var lastEnvironmentsPayloadRevision: Int = -1
    var statusEnvironmentInstanceId: String?
    var statusEnvironmentRevision = -1
    var focusedEnvironmentId: String = "local"
    var backendEnvironmentNodes: [CanonicalHostEnvironment] = []
    var hasAuthoritativeEnvironmentsPayload: Bool = false
    var activeNodeScope: EnvironmentScope = .local
    var usageFilterScope: EnvironmentScope = .all
    var usageAvailableEnvironments: [[String: Any]] = []
    var usageEnvironmentShareById: [String: Double] = [:]
    var isBreathing = false
    var breathingMotion: DesignMotion?
    var lastTaskRevision = -1
    var lastStatusEtag = ""
    var lastStatusIncludeAccounts = false
    var statusValue = LiveStatus()
    var taskRows: [[String: Any]] = []
    var reachable = false
    var quotaRefreshTimer: Timer?
    var lastAutoQuotaRefreshTriggerAt: Date = .distantPast
    var nextScheduledQuotaRefreshAt: Date?
    var pendingAutoQuotaRefresh = false
    var workspaceWakeObserver: NSObjectProtocol?
    var appBecomeActiveObserver: NSObjectProtocol?
    var pendingViewUpdateAfterPopUpMenu = false
    var popUpMenuCloseObserver: NSObjectProtocol?
    var lastResetOverdueRefreshByAccount: [String: (signature: String, at: Date)] = [:]
    var quotaStaleThresholdSeconds: TimeInterval {
        let minutes = configuration?.value.quotaRefreshMinutes ?? 0
        return minutes > 15 ? TimeInterval(minutes * 60 + 120) : TimeInterval(15 * 60)
    }
    var autoUpdateTimer: Timer?
    lazy var updateManager = AppUpdateManager(app: self)
    var timer: Timer?
    var directorySource: DispatchSourceFileSystemObject?
    var refreshInFlight = false
    var pendingRefreshRequested = false
    var pendingTaskPollRequested = false
    var quitting = false
    var pendingTerminateReply = false
    var backendStopCompleted = false
    let serviceFootnoteLabel = text("", size: 10.5, color: Design.secondary)
    var configSaveWorkItem: DispatchWorkItem?
    var rawLastOperationError: String?
    var lastOperationError: String?
    var presentedError: String?
    var lastAccountListFetchAt: Date = .distantPast
    var lastFetchedAccountsRevision = ""
    var lastObservedPricingRevision = ""
    var lastFetchedLiveEmail = ""
    var accountListInFlight = false
    var accountListPendingRefetch = false
    var accountListActiveNotifyPage = false
    var accountListPendingNotifyPage = false
    var accountListGeneration = 0
    var accountListInFlightRevision = ""
    var accountListInFlightLiveEmail = ""
    var accountListActiveWaiters: [(Result<[String: Any], Error>) -> Void] = []
    var accountListPendingWaiters: [(Result<[String: Any], Error>) -> Void] = []
    let stateWatchQueue = DispatchQueue(label: "local.gravitybox.state-watch", qos: .utility)
    var stateWatchWorkItem: DispatchWorkItem?
    let suppressLifecycleAutoQuitLock = NSLock()
    var _suppressLifecycleAutoQuitUntil: Date = .distantPast
    var suppressLifecycleAutoQuitUntil: Date {
        get {
            suppressLifecycleAutoQuitLock.lock()
            defer { suppressLifecycleAutoQuitLock.unlock() }
            return _suppressLifecycleAutoQuitUntil
        }
        set {
            suppressLifecycleAutoQuitLock.lock()
            defer { suppressLifecycleAutoQuitLock.unlock() }
            _suppressLifecycleAutoQuitUntil = newValue
        }
    }

    func extendLifecycleAutoQuitSuppression(until candidate: Date) {
        suppressLifecycleAutoQuitLock.lock()
        defer { suppressLifecycleAutoQuitLock.unlock() }
        if candidate > _suppressLifecycleAutoQuitUntil {
            _suppressLifecycleAutoQuitUntil = candidate
        }
    }
    static var applicationChannel = "stable"
    static var selectedTarget: DesktopApplicationTarget { DesktopApplicationTarget(channel: applicationChannel) }
    var targetApplication: DesktopApplicationTarget { Self.selectedTarget }
    weak var installUpdateButton: SidebarLaunchButton?
    weak var launchApplicationButton: SidebarLaunchButton?
    let state: URL
    init(state: URL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/GravityBox")) { self.state = state; super.init() }
    var resources: URL {
        #if NATIVE_UI_TEST
        if let path = ProcessInfo.processInfo.environment["GRAVITYBOX_UI_RESOURCES"] { return URL(fileURLWithPath: path) }
        #endif
        return Bundle.main.resourceURL ?? Bundle.main.bundleURL
    }
    #if NATIVE_UI_TEST
    var openedApplications = 0
    #endif

    static func processArguments(for pid: pid_t) -> [String] {
        BackendBridge.processArguments(for: pid)
    }

    static func isMainPeerApplication(_ app: NSRunningApplication, excludingPid myPid: pid_t) -> Bool {
        let pid = app.processIdentifier
        guard pid > 0, pid != myPid, !app.isTerminated, app.activationPolicy != .prohibited else { return false }
        let args = processArguments(for: pid)
        if args.contains("--lifecycle-agent") { return false }
        return true
    }

    static func findExistingMainPeer(excludingPid myPid: pid_t = getpid()) -> NSRunningApplication? {
        let bundleId = Bundle.main.bundleIdentifier ?? "local.gravitybox.app"
        return NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first {
            isMainPeerApplication($0, excludingPid: myPid)
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let restartedAfterUpdate = CommandLine.arguments.contains("--restarted-after-update")
        if restartedAfterUpdate {
            for _ in 0..<25 {
                if Self.findExistingMainPeer() == nil { break }
                RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.1))
            }
        }
        if Self.findExistingMainPeer() != nil {
            if !CommandLine.arguments.contains("--launched-by-antigravity") {
                DistributedNotificationCenter.default().postNotificationName(NSNotification.Name("local.gravitybox.show-panel"), object: nil, userInfo: nil, deliverImmediately: true)
            }
            quitting = true; backendStopCompleted = true; NSApp.terminate(nil); return
        }
        NSApp.setActivationPolicy(.accessory)
        do { configuration = try ConfigurationStore(state: state) }
        catch { let alert = NSAlert(error: error); alert.runModal(); quitting = true; backendStopCompleted = true; NSApp.terminate(nil); return }
        let effectiveChannel = DesktopApplicationTarget.effectiveChannel(configured: configuration.value.applicationChannel)
        if effectiveChannel != configuration.value.applicationChannel {
            configuration.value.applicationChannel = effectiveChannel
            try? configuration.save()
        }
        Self.applicationChannel = effectiveChannel
        _ = migrateLegacyProxyCredentialsIfNeeded()
        AccountIdentity.isPrivacyMaskEnabled = configuration.value.privacyMaskAccounts
        let configuredLanguage = resolveAndPersistInitialLanguage()
        bridge = BackendBridge(resources: resources, state: state)
        bridge.preferredLocale = configuredLanguage
        bridge.onExit = { [weak self] message in
            guard let self, !self.quitting else { return }
            self.reachable = false; self.failPendingQuotaRefresh(message); self.updateViews()
            self.scheduleSelfHealingRestart(reason: message)
        }
        if configuration.value.navigationVersion != 6 {
            configuration.value.migrateNavigation(); try? configuration.save()
        }
        syncUsageFilterScopeFromConfiguration()
        loadUIBootstrapSnapshot()
        installApplicationMenu()
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = baseMenuConnectedIcon()
        item.button?.setAccessibilityLabel("GravityBox")
        item.button?.target = self
        item.button?.action = #selector(statusItemClicked(_:))
        item.button?.sendAction(on: [.leftMouseDown, .rightMouseDown])
        updateStatusItemState()
        DistributedNotificationCenter.default().addObserver(self, selector: #selector(handleAppIconReopen), name: NSNotification.Name("local.gravitybox.show-panel"), object: nil)
        bridge.launch { [weak self] result in
            guard let self else { return }
            switch result {
            case .success:
                self.syncBackendProxyConfiguration()
                self.refresh()
            case .failure(let error):
                self.showMessage(error.localizedDescription, error: true)
            }
        }
        watchState()
        let data = NSAppleEventManager.shared().currentAppleEvent?.paramDescriptor(forKeyword: AEKeyword(keyAEPropData))
        let loginLaunch = data?.enumCodeValue == OSType(keyAELaunchedAsLogInItem)
        let launchedByAntigravity = CommandLine.arguments.contains("--launched-by-antigravity")
        switch Self.startupLaunchAction(
            launchAntigravityOnStart: configuration.value.launchAntigravityOnStart,
            loginLaunch: loginLaunch,
            restartedAfterUpdate: restartedAfterUpdate,
            launchedByAntigravity: launchedByAntigravity
        ) {
        case .launchAntigravityInBackground:
            launchAntigravityDirectly()
        case .stayInMenuBar:
            break
        case .showMainPanel:
            showPanel()
        }
        installQuotaScheduleObservers()
        cleanupLegacyLifecycleAgent()
        // 登录项启动时没有窗口，历史上因此从未创建定时器，菜单栏配额永远不更新。
        configureRefreshTimer()
        if quotaRefreshTimer == nil { configureQuotaRefreshTimer() }
        configureAutoUpdateTimer()
    }
    func resolveAndPersistInitialLanguage() -> String {
        let i18nDir = resources.appendingPathComponent("i18n", isDirectory: true)
        if FileManager.default.fileExists(atPath: i18nDir.path) {
            L10n.shared.reloadPacks(directory: i18nDir)
        } else {
            L10n.shared.reloadPacks()
        }
        if let configured = configuration.value.appLanguage?.trimmingCharacters(in: .whitespacesAndNewlines),
           !configured.isEmpty {
            _ = L10n.shared.setLanguage(configured, notify: false)
            return configured
        }
        var migrated = "system"
        let runtimePrefsURL = state.appendingPathComponent("runtime-preferences.json")
        if let data = try? Data(contentsOf: runtimePrefsURL),
           let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let lang = raw["language"] as? String, !lang.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                migrated = lang.trimmingCharacters(in: .whitespacesAndNewlines)
            } else if let enabled = raw["translationEnabled"] as? Bool {
                migrated = enabled ? "zh-Hans" : "en"
            }
        }
        configuration.value.appLanguage = migrated
        try? configuration.save()
        _ = L10n.shared.setLanguage(migrated, notify: false)
        return migrated
    }

    func installApplicationMenu() {
        let main = NSMenu()
        let app = NSMenu(); let appItem = NSMenuItem(); appItem.submenu = app; main.addItem(appItem)
        add(app, L10n.t("menu.about"), #selector(about), "")
        add(app, L10n.t("menu.check_updates"), #selector(checkForUpdatesFromMenu), "")
        app.addItem(.separator()); add(app, L10n.t("menu.settings"), #selector(showSettings), ",")
        app.addItem(.separator()); add(app, L10n.t("menu.hide"), #selector(NSApplication.hide(_:)), "h", target: NSApp)
        add(app, L10n.t("menu.quit"), #selector(quit), "q")
        let editTitle = L10n.t("menu.edit")
        let edit = NSMenu(title: editTitle); let editItem = NSMenuItem(title: editTitle, action: nil, keyEquivalent: ""); editItem.submenu = edit; main.addItem(editItem)
        for (title, selector, key) in [(L10n.t("menu.undo"), Selector(("undo:")), "z"), (L10n.t("menu.cut"), #selector(NSText.cut(_:)), "x"), (L10n.t("menu.copy"), #selector(NSText.copy(_:)), "c"), (L10n.t("menu.paste"), #selector(NSText.paste(_:)), "v"), (L10n.t("menu.select_all"), #selector(NSText.selectAll(_:)), "a")] { let value = NSMenuItem(title: title, action: selector, keyEquivalent: key); edit.addItem(value) }
        let viewTitle = L10n.t("menu.view")
        let view = NSMenu(title: viewTitle); let viewItem = NSMenuItem(title: viewTitle, action: nil, keyEquivalent: ""); viewItem.submenu = view; main.addItem(viewItem)
        for (index, name) in names.enumerated() { let value = add(view, name, #selector(menuNavigate(_:)), String(index + 1)); value.tag = index }
        view.addItem(.separator())
        let maskTitle = privacyMaskAccounts
            ? L10n.t("accounts.privacy.show", fallback: "显示账号信息")
            : L10n.t("accounts.privacy.hide", fallback: "隐藏账号信息")
        let maskItem = NSMenuItem(title: maskTitle, action: #selector(togglePrivacyMaskAccounts(_:)), keyEquivalent: "m")
        maskItem.target = self
        maskItem.keyEquivalentModifierMask = [.command, .shift]
        maskItem.state = privacyMaskAccounts ? .on : .off
        view.addItem(maskItem)
        privacyMaskMenuItem = maskItem
        let windowTitle = L10n.t("menu.window")
        let windows = NSMenu(title: windowTitle); let windowItem = NSMenuItem(title: windowTitle, action: nil, keyEquivalent: ""); windowItem.submenu = windows; main.addItem(windowItem)
        add(windows, L10n.t("menu.close_window"), #selector(NSWindow.performClose(_:)), "w", target: nil)
        add(windows, L10n.t("menu.minimize"), #selector(NSWindow.performMiniaturize(_:)), "m", target: nil)
        add(windows, L10n.t("menu.zoom"), #selector(NSWindow.performZoom(_:)), "", target: nil)
        NSApp.windowsMenu = windows
        NSApp.mainMenu = main
    }
    @objc func togglePrivacyMaskAccounts(_ sender: Any? = nil) {
        setPrivacyMaskAccounts(!privacyMaskAccounts)
    }
    func setPrivacyMaskAccounts(_ masked: Bool) {
        guard configuration != nil else { return }
        let previous = configuration.value.privacyMaskAccounts
        var saveError: Error?
        if previous != masked {
            configuration.value.privacyMaskAccounts = masked
            do {
                try configuration.save()
            } catch {
                saveError = error
                if !masked {
                    // Turning off privacy protection requires confirmed persistence; keep current protection active on disk write failure.
                    configuration.value.privacyMaskAccounts = true
                    showMessage(
                        L10n.t(
                            "accounts.privacy.save_failed_disable",
                            fallback: "保存配置失败，已保持隐私遮挡开启，请检查目录权限后重试"
                        ),
                        error: true
                    )
                    return
                }
            }
        }
        AccountIdentity.isPrivacyMaskEnabled = masked
        if let rawErr = rawLastOperationError {
            let renderedErr = maskSensitiveText(rawErr, masked: masked)
            lastOperationError = renderedErr
            pageHost.setAccessibilityHelp(renderedErr)
        }
        if let privacyMaskMenuItem {
            privacyMaskMenuItem.title = masked
                ? L10n.t("accounts.privacy.show", fallback: "显示账号信息")
                : L10n.t("accounts.privacy.hide", fallback: "隐藏账号信息")
            privacyMaskMenuItem.state = masked ? .on : .off
        }
        overview?.refreshPrivacyMaskState()
        accountsPage?.refreshPrivacyMaskState()
        usagePage?.refreshPrivacyMaskState()
        insightsPage?.refreshPrivacyMaskState()
        preferencesController?.update()
        aboutPage?.refreshUpdateState()
        updateSheetController?.refreshState(animatedResize: false)
        menuPanelController?.refreshPrivacyMaskState()
        updateQuotaRefreshControls()
        NotificationCenter.default.post(name: Self.privacyMaskDidChangeNotification, object: self)
        if reachable {
            bridge.send(["command": "privacy_mask_set", "enabled": masked]) { _ in }
        }
        if saveError != nil && masked {
            showMessage(
                L10n.t(
                    "accounts.privacy.save_failed_enabled",
                    fallback: "隐私遮挡已在本次会话生效，但保存配置失败（重启后可能还原），请检查目录权限后重试"
                ),
                error: true
            )
        }
    }
    @discardableResult func add(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String = "", target: AnyObject? = nil) -> NSMenuItem {
        let entry = NSMenuItem(title: title, action: action, keyEquivalent: key); entry.target = target ?? self
        // Responder-chain window commands must not target the application delegate.
        if action == #selector(NSWindow.performClose(_:))
            || action == #selector(NSWindow.performMiniaturize(_:))
            || action == #selector(NSWindow.performZoom(_:)) {
            entry.target = nil
        }
        menu.addItem(entry); return entry
    }
    func resolvedActiveAccount() -> [String: Any]? {
        let pool = !cachedAccounts.isEmpty ? cachedAccounts : (accountsPage?.accounts ?? [])
        guard !pool.isEmpty else { return nil }
        if !statusValue.liveAccountEmail.isEmpty,
           let matched = pool.first(where: { ($0["email"] as? String ?? "").caseInsensitiveCompare(statusValue.liveAccountEmail) == .orderedSame }) {
            return fusedAccount(matched)
        }
        let targetId = !activeAccountId.isEmpty ? activeAccountId : (accountsPage?.activeId ?? "")
        if !targetId.isEmpty,
           let matched = pool.first(where: { $0["id"] as? String == targetId }) {
            return fusedAccount(matched)
        }
        return pool.first.map { fusedAccount($0) }
    }

    func resolvedMenuAccount() -> [String:Any]? {
        if !statusValue.liveAccountEmail.isEmpty,
           let matched = cachedAccounts.first(where: { ($0["email"] as? String ?? "").caseInsensitiveCompare(statusValue.liveAccountEmail) == .orderedSame }) {
            return fusedAccount(matched)
        }
        if !activeAccountId.isEmpty,
           let matched = cachedAccounts.first(where: { $0["id"] as? String == activeAccountId }) {
            return fusedAccount(matched)
        }
        return cachedAccounts.first.map { fusedAccount($0) }
    }

    var cachedBaseMenuIcon: NSImage?
    weak var statusItemAttentionBadgeView: StatusItemAttentionDotView?

    final class StatusItemAttentionDotView: NSView {
        override var isOpaque: Bool { false }
        override var allowsVibrancy: Bool { false }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            needsDisplay = true
        }

        override func draw(_ dirtyRect: NSRect) {
            let dotSize: CGFloat = 4.0
            let originX = bounds.width - dotSize - 2.0
            let originY = isFlipped ? 2.5 : (bounds.height - dotSize - 2.5)
            let dotRect = NSRect(x: originX, y: originY, width: dotSize, height: dotSize)
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let dotColor = isDark
                ? NSColor(srgbRed: 1.0, green: 0.624, blue: 0.039, alpha: 1.0)
                : NSColor(srgbRed: 0.945, green: 0.455, blue: 0.045, alpha: 1.0)
            dotColor.setFill()
            NSBezierPath(ovalIn: dotRect).fill()
        }
    }
}

#if !NATIVE_UI_TEST
public enum GravityBoxEntrypoint {
    public static func run() {
        if CommandLine.arguments.contains("--print-version") {
            let ver = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "unknown"
            print("GravityBox \(ver)")
            exit(0)
        }
        if let i = CommandLine.arguments.firstIndex(of: "--install-update"), i + 1 < CommandLine.arguments.count {
            if let envLang = ProcessInfo.processInfo.environment["GRAVITYBOX_LANGUAGE"]?.trimmingCharacters(in: .whitespacesAndNewlines),
               !envLang.isEmpty {
                _ = L10n.shared.setLanguage(envLang, notify: false)
            }
            do { try UpdateInstaller.run(receiptURL: URL(fileURLWithPath: CommandLine.arguments[i + 1])); exit(0) }
            catch { fputs(L10n.t("assistant.update_incomplete_stderr", fallback: "GravityBox 更新未完成；恢复材料已保留。\n"), stderr); exit(1) }
        }
        if CommandLine.arguments.contains("--lifecycle-agent") {
            AntigravityLifecycleAgent.run()
        }
        let app = NSApplication.shared
        let customState = ProcessInfo.processInfo.environment["GRAVITYBOX_STATE_DIR"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let delegate: Assistant
        if let customState, !customState.isEmpty {
            delegate = Assistant(state: URL(fileURLWithPath: customState, isDirectory: true))
        } else {
            delegate = Assistant()
        }
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
#endif
