import Cocoa
import ServiceManagement
import Carbon

/// Single continuous window-wide frosted glass canvas with a subtle 28–30% stabilizing veil
/// and automatic solid fallback when Reduce Transparency is enabled.
private final class WindowGlassCanvasView: NSVisualEffectView {
    private let tintVeil = WindowGlassTintVeil()
    private var displayOptionsObserver: NSObjectProtocol?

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

    private func refreshGlassSurface() {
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

private final class WindowGlassTintVeil: NSView {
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
private final class ContentDepthBackdropView: NSView {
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
    var languageCommandGeneration = 0
    var pendingHudTarget: Bool?
    var hudCommandGeneration = 0
    var pendingTranslationTarget: Bool?
    var translationCommandGeneration = 0
    var pendingLocalizedRebuildAfterMaintenance = false
    var nextRecoveryAt = Date.distantPast
    #if NATIVE_UI_TEST
    var confirmSwitchForTesting: ((String, @escaping (Bool) -> Void) -> Void)?
    #endif
    var quotaRefreshing = false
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
    var activeNodeFollowFocus: Bool { !userPinnedContext }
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
        return Bundle.main.resourceURL!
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
        refresh()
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
    private weak var statusItemAttentionBadgeView: StatusItemAttentionDotView?

    private final class StatusItemAttentionDotView: NSView {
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

    func baseMenuConnectedIcon() -> NSImage? {
        if let cached = cachedBaseMenuIcon { return cached }
        guard let base = NSImage(contentsOf: resources.appendingPathComponent("icons/menu-connected.png")) else { return nil }
        base.size = NSSize(width: 20, height: 20)
        base.isTemplate = true
        cachedBaseMenuIcon = base
        return base
    }

    private func ensureStatusItemAttentionBadge(in button: NSButton) -> StatusItemAttentionDotView {
        if let existing = button.subviews.compactMap({ $0 as? StatusItemAttentionDotView }).first {
            if existing.frame != button.bounds {
                existing.frame = button.bounds
            }
            return existing
        }
        let dotView = StatusItemAttentionDotView(frame: button.bounds)
        dotView.identifier = NSUserInterfaceItemIdentifier("status-item-attention-dot")
        dotView.autoresizingMask = [.width, .height]
        dotView.isHidden = true
        dotView.setAccessibilityElement(false)
        button.addSubview(dotView)
        if button === item?.button {
            statusItemAttentionBadgeView = dotView
        }
        return dotView
    }

    static let breathingOpacityAnimKey = "gb.statusItem.breatheOpacity"

    func stopBreathingPulseAnimation(on button: NSButton, targetAlpha: CGFloat) {
        breathingMotion?.cancel()
        breathingMotion = nil
        button.layer?.removeAnimation(forKey: Self.breathingOpacityAnimKey)
        button.alphaValue = targetAlpha
    }

    func updateStatusItemState(buttonOverride: NSButton? = nil) {
        guard let button = buttonOverride ?? item?.button else { return }
        let baseIcon = baseMenuConnectedIcon()
        if button.image !== baseIcon {
            button.image = baseIcon
        }

        let needsDebugPortAttention = reachable && statusValue.mode == "debug-port-missing"
        let dotView = ensureStatusItemAttentionBadge(in: button)
        if dotView.isHidden == needsDebugPortAttention {
            dotView.isHidden = !needsDebugPortAttention
            dotView.needsDisplay = true
        }

        let targetAlpha: CGFloat = reachable ? 1.0 : 0.50
        #if NATIVE_UI_TEST
        button.alphaValue = targetAlpha
        #else
        if quotaRefreshing && reachable && Design.shouldAnimate(in: button) {
            if !isBreathing {
                isBreathing = true
                startBreathingPulse(baseAlpha: targetAlpha, buttonOverride: buttonOverride)
            }
        } else {
            if isBreathing {
                isBreathing = false
                stopBreathingPulseAnimation(on: button, targetAlpha: targetAlpha)
            } else if abs(button.alphaValue - targetAlpha) > 0.02 {
                button.alphaValue = targetAlpha
            }
        }
        #endif
    }

    func startBreathingPulse(baseAlpha: CGFloat, buttonOverride: NSButton? = nil) {
        guard isBreathing, let button = buttonOverride ?? item?.button else { return }
        guard Design.shouldAnimate(in: button) else {
            isBreathing = false
            stopBreathingPulseAnimation(on: button, targetAlpha: baseAlpha)
            return
        }
        breathingMotion?.cancel()
        breathingMotion = nil
        // 使用 GPU 合成层 CABasicAnimation 替代 120Hz 主线程 CADisplayLink 回调，零主线程唤醒开销。
        button.wantsLayer = true
        button.alphaValue = baseAlpha
        if let layer = button.layer {
            layer.removeAnimation(forKey: Self.breathingOpacityAnimKey)
            let anim = CABasicAnimation(keyPath: "opacity")
            anim.fromValue = Float(baseAlpha)
            anim.toValue = Float(max(0.35, baseAlpha * 0.55))
            anim.duration = 0.9
            anim.autoreverses = true
            anim.repeatCount = .infinity
            anim.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            anim.isRemovedOnCompletion = false
            layer.add(anim, forKey: Self.breathingOpacityAnimKey)
        }
    }
    #if NATIVE_UI_TEST
    func triggerBreathingPulseForTesting(baseAlpha: CGFloat, button: NSButton) {
        isBreathing = true
        startBreathingPulse(baseAlpha: baseAlpha, buttonOverride: button)
    }
    #endif
    func scheduleConfigurationSave() {
        configSaveWorkItem?.cancel()
        let saveWork = DispatchWorkItem { [weak self] in try? self?.configuration.save() }
        configSaveWorkItem = saveWork
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: saveWork)
    }

    @objc func statusItemClicked(_ sender: Any?) {
        toggleMenuPopover()
    }

    func toggleMenuPopover() {
        if isMenuPanelShown {
            closeMenuPopover()
        } else {
            openMenuPopover()
        }
    }

    func ensureMenuPanelController() -> MenuPanelController {
        if let existing = menuPanelController { return existing }
        let controller = MenuPanelController(app: self)
        menuPanelController = controller
        return controller
    }

    func attachMenuPanelContent(_ controller: MenuPanelController, to panel: MenuFloatingPanel) {
        let view = controller.view
        if controller.preferredContentSize != .zero {
            controller.preferredContentSize = .zero
        }
        view.translatesAutoresizingMaskIntoConstraints = true
        view.autoresizingMask = [.width, .height]
        let contentSize = panel.contentRect(forFrameRect: panel.frame).size
        if abs(view.frame.width - contentSize.width) > 0.5 || abs(view.frame.height - contentSize.height) > 0.5 || view.frame.origin != .zero {
            view.frame = NSRect(origin: .zero, size: contentSize)
        }
        if panel.contentView !== view {
            panel.contentView = view
        }
    }

    func ensureMenuPanel(hosting controller: MenuPanelController) -> MenuFloatingPanel {
        if let existing = menuPanel {
            attachMenuPanelContent(controller, to: existing)
            return existing
        }
        let panel = MenuFloatingPanel(
            contentRect: NSRect(x: 0, y: 0, width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight),
            styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered,
            defer: false
        )
        panel.isFloatingPanel = true
        panel.becomesKeyOnlyIfNeeded = false
        panel.worksWhenModal = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.minSize = NSSize(width: MenuPanelController.panelWidth, height: 240)
        panel.maxSize = NSSize(width: MenuPanelController.panelWidth, height: 1200)
        panel.contentMinSize = NSSize(width: MenuPanelController.panelWidth, height: 240)
        panel.contentMaxSize = NSSize(width: MenuPanelController.panelWidth, height: 1200)
        // Match NSPopover/statusBar layer (25) so screenshot window pickers (e.g. WeChat) can snap to the card while NSMenu popups (.popUpMenu) remain above it.
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .canJoinAllApplications, .ignoresCycle]
        #if NATIVE_UI_TEST
        Assistant.configureHeadlessWindowIfNeeded(panel)
        #endif
        attachMenuPanelContent(controller, to: panel)
        menuPanel = panel
        return panel
    }

    func resizeMenuPanel(to newSize: NSSize, animate: Bool) {
        menuPanelResizeMotion?.cancel()
        menuPanelResizeMotion = nil
        if let fade = menuPanelFadeMotion {
            fade.cancel()
            menuPanelFadeMotion = nil
            menuPanel?.alphaValue = 1.0
        }
        menuPanelTargetSize = newSize
        guard let panel = menuPanel else { return }
        let current = panel.frame
        let anchorMaxY = menuPanelAnchorMaxY ?? current.maxY
        let screenFrame = (panel.screen ?? item?.button?.window?.screen ?? NSScreen.main)?.visibleFrame
            ?? NSScreen.screens.first?.visibleFrame
        var nextX = current.origin.x
        if let screenFrame {
            nextX = min(max(screenFrame.minX + 8, nextX), screenFrame.maxX - newSize.width - 8)
        }
        let minAllowedY = screenFrame.map { $0.minY + 8 } ?? -CGFloat.greatestFiniteMagnitude
        let maxAllowedH = screenFrame.map { max(300, anchorMaxY - ($0.minY + 8)) } ?? CGFloat.greatestFiniteMagnitude
        let frameForHeight: (CGFloat) -> NSRect = { rawH in
            let clampedH = round(min(rawH, maxAllowedH))
            let nextY = max(minAllowedY, round(anchorMaxY - clampedH))
            return NSRect(x: nextX, y: nextY, width: newSize.width, height: clampedH)
        }
        let targetFrame = frameForHeight(newSize.height)
        if abs(current.width - targetFrame.width) <= 0.5
            && abs(current.height - targetFrame.height) <= 0.5
            && abs(current.origin.x - targetFrame.origin.x) <= 0.5
            && abs(current.origin.y - targetFrame.origin.y) <= 0.5 {
            return
        }
        guard animate, Design.shouldAnimate(in: panel.contentView), panel.isVisible else {
            panel.setFrame(targetFrame, display: true)
            panel.invalidateShadow()
            return
        }
        let motion = DesignMotion()
        menuPanelResizeMotion = motion
        motion.animate(in: panel.contentView, from: current.height, to: targetFrame.height, curve: .slide, threshold: 0.5) { [weak panel] h in
            guard let panel else { return }
            panel.setFrame(frameForHeight(h), display: true)
        } completion: { [weak self, weak panel] in
            self?.menuPanelResizeMotion = nil
            guard let panel else { return }
            panel.setFrame(targetFrame, display: true)
            panel.invalidateShadow()
        }
    }

    func retainSheetController(_ controller: AnyObject, for sheetWindow: NSWindow) {
        activeSheetControllers[ObjectIdentifier(sheetWindow)] = controller
    }

    func releaseSheetController(for sheetWindow: NSWindow) {
        activeSheetControllers.removeValue(forKey: ObjectIdentifier(sheetWindow))
    }

    func presentRetainedSheet(
        controller: AnyObject,
        sheet sheetWindow: NSWindow,
        in parent: NSWindow,
        completionHandler: ((NSApplication.ModalResponse) -> Void)? = nil
    ) {
        if isMenuPanelShown {
            closeMenuPopover(animated: false)
        }
        retainSheetController(controller, for: sheetWindow)
        #if NATIVE_UI_TEST
        Assistant.configureHeadlessWindowIfNeeded(parent)
        Assistant.configureHeadlessWindowIfNeeded(sheetWindow)
        #else
        if !NSApp.isActive {
            Design.activateApplicationForcingFront()
        }
        #endif
        let borderlessReturnButtons = Self.collectBorderlessReturnButtons(in: sheetWindow.contentView)
        parent.beginSheet(sheetWindow) { [weak self, weak sheetWindow] response in
            if let sheetWindow {
                self?.releaseSheetController(for: sheetWindow)
            }
            completionHandler?(response)
            DispatchQueue.main.async { [weak self] in
                self?.flushPendingLocalizedRebuildIfReady()
            }
        }
        // P1-27: AppKit beginSheet may reset keyEquivalent="\r" on borderless NSButtons; restore uniformly.
        for btn in borderlessReturnButtons {
            btn.keyEquivalent = "\r"
        }
    }

    private static func collectBorderlessReturnButtons(in view: NSView?) -> [NSButton] {
        guard let view else { return [] }
        var result: [NSButton] = []
        if let btn = view as? NSButton, !btn.isBordered, btn.keyEquivalent == "\r" {
            result.append(btn)
        }
        for sub in view.subviews {
            result.append(contentsOf: collectBorderlessReturnButtons(in: sub))
        }
        return result
    }

    func openMenuPopover() {
        guard let button = item?.button else { return }
        menuPanelVisibilityGeneration &+= 1
        let openGen = menuPanelVisibilityGeneration
        isClosingMenuPanel = false
        menuPanelResizeMotion?.cancel()
        menuPanelResizeMotion = nil
        menuPanelFadeMotion?.cancel()
        menuPanelFadeMotion = nil

        let controller = ensureMenuPanelController()
        let panel = ensureMenuPanel(hosting: controller)
        menuTracking = true
        configureRefreshTimer()
        controller.panelWillOpen()

        let desiredSize = controller.measuredPanelSize
        var finalFrame = NSRect(origin: panel.frame.origin, size: desiredSize)
        var resolvedTopY: CGFloat?
        if let btnWin = button.window {
            let btnRect = btnWin.convertToScreen(button.convert(button.bounds, to: nil))
            let fallbackScreen = NSScreen.screens.first(where: { NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) })
                ?? NSScreen.main
                ?? NSScreen.screens.first
            let screen = btnWin.screen ?? fallbackScreen
            let screenFrame = screen?.visibleFrame
                ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            // P2-24: When Bartender / Ice hides or moves the status item off-screen (e.g. negative Y),
            // anchor safely to the active screen's top-right safe area instead of squashing to 300pt at bottom-left.
            let isValidAnchor = !btnRect.isEmpty
                && btnRect.minY >= screenFrame.minY + 120
                && btnRect.minY <= screenFrame.maxY + 80
                && btnRect.maxX >= screenFrame.minX
                && btnRect.minX <= screenFrame.maxX
            let topY: CGFloat
            let x: CGFloat
            if isValidAnchor {
                topY = min(round(btnRect.minY - 5), round(screenFrame.maxY - 4))
                let maxAvailableH = max(300, topY - (screenFrame.minY + 8))
                let finalSize = NSSize(width: desiredSize.width, height: min(desiredSize.height, maxAvailableH))
                x = min(max(screenFrame.minX + 8, round(btnRect.midX - finalSize.width / 2)), screenFrame.maxX - finalSize.width - 8)
                let y = max(screenFrame.minY + 8, round(topY - finalSize.height))
                finalFrame = NSRect(origin: NSPoint(x: x, y: y), size: finalSize)
            } else {
                topY = round(screenFrame.maxY - 4)
                let maxAvailableH = max(300, topY - (screenFrame.minY + 8))
                let finalSize = NSSize(width: desiredSize.width, height: min(desiredSize.height, maxAvailableH))
                x = max(screenFrame.minX + 8, round(screenFrame.maxX - finalSize.width - 8))
                let y = max(screenFrame.minY + 8, round(topY - finalSize.height))
                finalFrame = NSRect(origin: NSPoint(x: x, y: y), size: finalSize)
            }
            resolvedTopY = topY
        }
        menuPanelAnchorMaxY = resolvedTopY
        menuPanelTargetSize = finalFrame.size

        #if !NATIVE_UI_TEST
        let shouldFade = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if panel.isVisible {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0
                ctx.allowsImplicitAnimation = false
                panel.animator().alphaValue = shouldFade ? 0.0 : 1.0
            }
        }
        if shouldFade {
            panel.alphaValue = 0.0
            panel.setFrame(NSRect(x: finalFrame.origin.x, y: finalFrame.origin.y + 4, width: finalFrame.width, height: finalFrame.height), display: true)
            panel.orderFrontRegardless()
            panel.makeKey()
            panel.invalidateShadow()
            let fadeMotion = DesignMotion()
            menuPanelFadeMotion = fadeMotion
            fadeMotion.animate(in: panel.contentView, from: 0.0, to: 1.0, curve: .press, threshold: 0.005) { [weak self, weak panel] t in
                guard let self, self.menuPanelVisibilityGeneration == openGen, let panel else { return }
                panel.alphaValue = t
                panel.setFrameOrigin(NSPoint(x: finalFrame.origin.x, y: round(finalFrame.origin.y + 4.0 * (1.0 - t))))
            } completion: { [weak self, weak panel] in
                guard let self, self.menuPanelVisibilityGeneration == openGen else { return }
                self.menuPanelFadeMotion = nil
                guard let panel else { return }
                panel.alphaValue = 1.0
                panel.setFrameOrigin(finalFrame.origin)
                panel.invalidateShadow()
            }
        } else {
            panel.alphaValue = 1.0
            panel.setFrame(finalFrame, display: true)
            panel.orderFrontRegardless()
            panel.makeKey()
            panel.invalidateShadow()
        }
        button.highlight(true)
        DispatchQueue.main.async { [weak self] in
            guard let self, self.menuPanelVisibilityGeneration == openGen, self.isMenuPanelShown else { return }
            self.item?.button?.highlight(true)
        }
        #else
        panel.setFrame(finalFrame, display: false)
        panel.alphaValue = Assistant.headlessOffscreenUI ? 0.0 : 1.0
        #endif

        controller.view.window?.makeFirstResponder(nil)
        installPopoverMonitors()
        refresh()
        checkAndTriggerOverdueQuotaRefreshIfNeeded()
    }

    func closeMenuPopover(animated: Bool = true) {
        menuPanelVisibilityGeneration &+= 1
        let closeGen = menuPanelVisibilityGeneration
        menuPanelResizeMotion?.cancel()
        menuPanelResizeMotion = nil
        menuPanelFadeMotion?.cancel()
        menuPanelFadeMotion = nil
        menuPanelAnchorMaxY = nil
        menuPanelTargetSize = nil
        removePopoverMonitors()
        item?.button?.highlight(false)
        if menuTracking {
            menuTracking = false
            configureRefreshTimer()
            menuPanelController?.panelDidClose()
        }
        guard let panel = menuPanel, panel.isVisible else {
            isClosingMenuPanel = false
            return
        }
        #if !NATIVE_UI_TEST
        if animated && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            isClosingMenuPanel = true
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.10
                ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
                panel.animator().alphaValue = 0.0
            }, completionHandler: { [weak self, weak panel] in
                DispatchQueue.main.async {
                    guard let self, self.menuPanelVisibilityGeneration == closeGen else { return }
                    self.isClosingMenuPanel = false
                    panel?.orderOut(nil)
                    panel?.alphaValue = 1.0
                }
            })
            return
        }
        #endif
        isClosingMenuPanel = false
        panel.orderOut(nil)
        #if NATIVE_UI_TEST
        panel.alphaValue = Assistant.headlessOffscreenUI ? 0.0 : 1.0
        #else
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0
            ctx.allowsImplicitAnimation = false
            panel.animator().alphaValue = 1.0
        }
        panel.alphaValue = 1.0
        #endif
    }

    static func shouldSuppressMenuPopoverDismiss(isTrackingPopUpMenu: Bool = Design.isTrackingPopUpMenu) -> Bool {
        isTrackingPopUpMenu
    }

    func installPopoverMonitors() {
        removePopoverMonitors()
        popoverGlobalClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] _ in
            guard let self, self.isMenuPanelShown else { return }
            if Self.shouldSuppressMenuPopoverDismiss() { return }
            if NSApp.windows.contains(where: { $0.isVisible && $0.level.rawValue >= NSWindow.Level.popUpMenu.rawValue }) { return }
            let mouseLoc = NSEvent.mouseLocation
            if let popWin = self.menuPanel, popWin.frame.contains(mouseLoc) { return }
            if let btnWin = self.item?.button?.window, btnWin.frame.contains(mouseLoc) { return }
            self.closeMenuPopover()
        }
        popoverLocalClickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] event in
            guard let self, self.isMenuPanelShown else { return event }
            if Self.shouldSuppressMenuPopoverDismiss() { return event }
            if event.window === self.menuPanel { return event }
            if let btnWin = self.item?.button?.window, event.window === btnWin { return event }
            if let win = event.window, win.level.rawValue >= NSWindow.Level.popUpMenu.rawValue { return event }
            self.closeMenuPopover()
            return event
        }
        popoverLocalKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.isMenuPanelShown,
                  let popWin = self.menuPanel,
                  event.window === popWin else { return event }
            if event.keyCode == 53 { // Escape
                self.closeMenuPopover()
                return nil
            }
            let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if mods == [.command, .shift], event.charactersIgnoringModifiers?.lowercased() == "m" {
                self.togglePrivacyMaskAccounts()
                return nil
            }
            if mods == .command,
               let key = event.charactersIgnoringModifiers?.lowercased() {
                switch key {
                case "1":
                    self.menuPanelController?.selectTab(0, persist: true)
                    return nil
                case "2":
                    self.menuPanelController?.selectTab(1, persist: true)
                    return nil
                case "3":
                    self.menuPanelController?.selectTab(2, persist: true)
                    return nil
                case ",":
                    self.closeMenuPopover()
                    self.showSettings()
                    return nil
                case "o":
                    let tab = self.menuPanelController?.selectedTab ?? 0
                    let scope: EnvironmentScope = tab == 1
                        ? self.activeNodeScope
                        : EnvironmentScope(rawEnvironmentId: self.menuPanelController?.selectedEnvironmentId)
                    self.openMainWindowFromMenuPanel(
                        tab: tab,
                        scope: scope,
                        usagePeriod: self.menuPanelController?.selectedPeriod ?? 0,
                        carryLocalToOverview: true
                    )
                    return nil
                case "r":
                    self.menuPanelController?.refreshCurrentTab()
                    return nil
                case "q":
                    self.closeMenuPopover()
                    self.quit()
                    return nil
                default:
                    break
                }
            }
            return event
        }
        let wsCenter = NSWorkspace.shared.notificationCenter
        let myPid = ProcessInfo.processInfo.processIdentifier
        popoverWorkspaceObservers = [
            wsCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
                guard let self, self.isMenuPanelShown else { return }
                guard !Self.shouldSuppressMenuPopoverDismiss() else { return }
                let activeApp = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                guard let activePid = activeApp?.processIdentifier, activePid != myPid else { return }
                // Allow non-activating overlay/screenshot capture utilities (WeChat capture, macOS Screenshot, CleanShot, Xnip) to inspect and snap to the menu panel without auto-closing it; real clicks outside are already handled by popoverGlobalClickMonitor.
                let bundleId = (activeApp?.bundleIdentifier ?? "").lowercased()
                let isOverlayCaptureHelper = activeApp?.activationPolicy != .regular
                    || bundleId.contains("screencapture")
                    || bundleId.contains("screenshot")
                    || bundleId.contains("cleanshot")
                    || bundleId.contains("snip")
                    || bundleId.contains("xnip")
                if !isOverlayCaptureHelper {
                    self.closeMenuPopover()
                }
            },
            wsCenter.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self, self.isMenuPanelShown else { return }
                self.closeMenuPopover()
            }
        ]
        popoverAppObservers = [
            NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification, object: nil, queue: .main) { [weak self] note in
                guard let self, self.isMenuPanelShown,
                      let win = note.object as? NSWindow,
                      win === self.window else { return }
                self.closeMenuPopover()
            }
        ]
    }

    func removePopoverMonitors() {
        if let monitor = popoverGlobalClickMonitor {
            NSEvent.removeMonitor(monitor)
            popoverGlobalClickMonitor = nil
        }
        if let monitor = popoverLocalClickMonitor {
            NSEvent.removeMonitor(monitor)
            popoverLocalClickMonitor = nil
        }
        if let monitor = popoverLocalKeyMonitor {
            NSEvent.removeMonitor(monitor)
            popoverLocalKeyMonitor = nil
        }
        let wsCenter = NSWorkspace.shared.notificationCenter
        for obs in popoverWorkspaceObservers { wsCenter.removeObserver(obs) }
        popoverWorkspaceObservers.removeAll()
        for obs in popoverAppObservers { NotificationCenter.default.removeObserver(obs) }
        popoverAppObservers.removeAll()
    }

    func buildMoreMenu() -> NSMenu {
        let menu = NSMenu(title: L10n.t("menu.more_actions"))
        menu.showsStateColumn = true
        let stateSize = NSSize(width: 13, height: 13)
        let checkmark = NSImage(systemSymbolName: "checkmark", accessibilityDescription: nil)
        checkmark?.size = stateSize; checkmark?.isTemplate = true
        let emptyCheck = NSImage(size: stateSize, flipped: false) { _ in true }

        let langSubmenu = NSMenu(title: L10n.t("menu.language"))
        langSubmenu.showsStateColumn = true
        let configured = pendingLanguageTarget ?? configuration?.value.appLanguage ?? L10n.shared.configuredLanguage
        let sysItem = NSMenuItem(title: L10n.t("language.system"), action: #selector(selectGlobalLanguageFromMenu(_:)), keyEquivalent: "")
        sysItem.target = self
        sysItem.representedObject = "system"
        sysItem.onStateImage = checkmark
        sysItem.offStateImage = emptyCheck
        sysItem.state = configured == "system" ? .on : .off
        langSubmenu.addItem(sysItem)
        langSubmenu.addItem(.separator())
        for meta in L10n.shared.supportedLocales {
            let entry = NSMenuItem(title: meta.nativeName, action: #selector(selectGlobalLanguageFromMenu(_:)), keyEquivalent: "")
            entry.target = self
            entry.representedObject = meta.code
            entry.onStateImage = checkmark
            entry.offStateImage = emptyCheck
            entry.state = configured == meta.code ? .on : .off
            langSubmenu.addItem(entry)
        }
        let langItem = NSMenuItem(title: L10n.t("menu.language"), action: nil, keyEquivalent: "")
        langItem.submenu = langSubmenu
        menu.addItem(langItem)

        let hudToggle = add(menu, L10n.t("settings.hud.title"), #selector(toggleHud))
        hudToggle.onStateImage = checkmark
        hudToggle.offStateImage = emptyCheck
        hudToggle.state = effectiveHudEnabled() ? NSControl.StateValue.on : NSControl.StateValue.off
        hudToggle.isEnabled = reachable

        menu.addItem(.separator())
        add(menu, L10n.t("menu.settings"), #selector(showSettingsFromMenuPanel), ",")
        menu.addItem(.separator())
        add(menu, L10n.t("menu.quit"), #selector(quitFromMenuPanel), "q")
        return menu
    }

    @objc func showSettingsFromMenuPanel() {
        closeMenuPopover(animated: false)
        showSettings()
    }

    @objc func quitFromMenuPanel() {
        closeMenuPopover(animated: false)
        quit()
    }

    func openMainWindowFromMenuPanel(tab: Int, usagePeriod: Int, usageEnvironmentId: String? = nil) {
        let scope = EnvironmentScope(rawEnvironmentId: usageEnvironmentId)
        openMainWindowFromMenuPanel(
            tab: tab,
            scope: tab == 1 ? activeNodeScope : scope,
            usagePeriod: usagePeriod,
            carryLocalToOverview: false
        )
    }

    /// Wave 2 symmetrical entry: carries the active environment scope from MenuPanel into Usage or Overview.
    func openMainWindowFromMenuPanel(
        tab: Int,
        scope: EnvironmentScope,
        usagePeriod: Int = 0,
        carryLocalToOverview: Bool = true
    ) {
        closeMenuPopover(animated: false)
        switch tab {
        case 0:
            let targetPeriod = max(0, min(3, usagePeriod))
            usageSelectedPeriod = targetPeriod
            let resolvedEnv = scope.rawEnvironmentId
            usageSelectedEnvironment = resolvedEnv
            usageFilterScope = scope
            if let configuration, configuration.value.menuUsageEnvironmentId != resolvedEnv {
                configuration.value.menuUsageEnvironmentId = resolvedEnv
                scheduleConfigurationSave()
            }
            usageScrollOrigin = .zero
            usagePage?.periodSegment.selectedSegment = targetPeriod
            let hadUsagePage = (usagePage != nil)
            selectPage(2)
            if hadUsagePage, let usagePage {
                usagePage.applyExternalFilter(period: targetPeriod, environmentId: resolvedEnv)
            }
        case 1:
            switch scope {
            case .remote(let envId):
                if canonicalRemoteHosts().contains(where: { $0.environmentId == envId }) {
                    selectOverviewEnvironment("env:\(envId)")
                } else {
                    selectOverviewEnvironment("all")
                }
            case .local:
                selectOverviewEnvironment(carryLocalToOverview ? "local" : "all")
            case .all:
                selectOverviewEnvironment("all")
            }
            selectPage(0)
        case 2:
            selectPage(1)
        default:
            selectPage(0)
        }
    }

    @objc func showPanel() {
        guard !quitting else { return }
        if isMenuPanelShown {
            closeMenuPopover(animated: false)
        }
        if window == nil {
            let window = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 1024, height: 710),
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            #if NATIVE_UI_TEST
            Assistant.configureHeadlessWindowIfNeeded(window)
            #endif
            window.titlebarAppearsTransparent = true
            window.isReleasedWhenClosed = false
            window.delegate = self
            window.minSize = NSSize(width: 880, height: 580)
            #if NATIVE_UI_TEST
            if !Assistant.headlessOffscreenUI {
                window.setFrameAutosaveName("GravityBox.MainWindow.v08")
            }
            #else
            window.setFrameAutosaveName("GravityBox.MainWindow.v08")
            #endif
            window.toolbar = nil
            window.titleVisibility = .hidden
            window.title = "GravityBox"
            window.titlebarSeparatorStyle = .none
            window.isMovableByWindowBackground = true

            let rootController = NSViewController()
            let canvas = WindowGlassCanvasView()
            rootController.view = canvas

            let sidebarContainer = NSView()
            sidebarContainer.translatesAutoresizingMaskIntoConstraints = false
            canvas.addSubview(sidebarContainer)

            let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("navigation"))
            column.resizingMask = .autoresizingMask
            sidebar.addTableColumn(column)
            sidebar.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
            sidebar.headerView = nil
            sidebar.rowHeight = 36
            sidebar.style = .plain
            sidebar.backgroundColor = .clear
            sidebar.selectionHighlightStyle = .none
            sidebar.intercellSpacing = NSSize(width: 0, height: 4)
            sidebar.dataSource = self
            sidebar.delegate = self
            sidebar.setAccessibilityLabel(L10n.t("nav.accessibility", fallback: "导航"))
            sidebar.addSubview(pillSelectionView, positioned: .below, relativeTo: nil)
            pillSelectionView.autoresizingMask = [.width]

            let scroll = NSScrollView()
            scroll.documentView = sidebar
            scroll.hasVerticalScroller = false
            scroll.drawsBackground = false

            let brandHeader = NSView()
            let brandIconView: NSImageView = {
                if let mark = Design.brandMarkImage() {
                    let iv = NSImageView(image: mark)
                    iv.imageScaling = .scaleProportionallyUpOrDown
                    return iv
                } else {
                    return symbol("app.fill", size: 16, color: Design.blue)
                }
            }()
            brandIconView.translatesAutoresizingMaskIntoConstraints = false
            let brandLabel = text("GravityBox", size: 14.5, weight: .semibold, color: .labelColor)
            brandLabel.translatesAutoresizingMaskIntoConstraints = false
            brandHeader.addSubview(brandIconView)
            brandHeader.addSubview(brandLabel)
            NSLayoutConstraint.activate([
                brandIconView.leadingAnchor.constraint(equalTo: brandHeader.leadingAnchor, constant: 12),
                brandIconView.centerYAnchor.constraint(equalTo: brandHeader.centerYAnchor),
                brandIconView.widthAnchor.constraint(equalToConstant: 20),
                brandIconView.heightAnchor.constraint(equalToConstant: 20),
                brandLabel.leadingAnchor.constraint(equalTo: brandIconView.trailingAnchor, constant: 8),
                brandLabel.centerYAnchor.constraint(equalTo: brandHeader.centerYAnchor),
                brandLabel.trailingAnchor.constraint(lessThanOrEqualTo: brandHeader.trailingAnchor, constant: -8),
                brandHeader.heightAnchor.constraint(equalToConstant: 28)
            ])

            let installBtn = SidebarLaunchButton(
                title: L10n.t("sidebar.install_update", fallback: "发现新版本"),
                symbolName: "arrow.down.app",
                isUpdatePrompt: true,
                target: self,
                action: #selector(installUpdateFromSidebar)
            )
            installBtn.isHidden = true
            installUpdateButton = installBtn

            let globalOpenBtn = SidebarLaunchButton(title: L10n.t("sidebar.open_antigravity", fallback: "打开 Antigravity"), target: self, action: #selector(openAntigravity))
            launchApplicationButton = globalOpenBtn

            serviceFootnoteLabel.alignment = .left
            serviceFootnoteLabel.lineBreakMode = .byTruncatingTail
            serviceFootnoteLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            updateServiceFootnote()

            let footnoteBox = NSView()
            footnoteBox.addSubview(serviceFootnoteLabel)
            serviceFootnoteLabel.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                serviceFootnoteLabel.leadingAnchor.constraint(equalTo: footnoteBox.leadingAnchor, constant: 12),
                serviceFootnoteLabel.trailingAnchor.constraint(lessThanOrEqualTo: footnoteBox.trailingAnchor, constant: -8),
                serviceFootnoteLabel.topAnchor.constraint(equalTo: footnoteBox.topAnchor),
                serviceFootnoteLabel.bottomAnchor.constraint(equalTo: footnoteBox.bottomAnchor)
            ])

            let bottomStack = vertical([footnoteBox, installBtn, globalOpenBtn], spacing: 6)
            bottomStack.detachesHiddenViews = true
            footnoteBox.isHidden = reachable
            let sideStack = vertical([brandHeader, scroll, bottomStack], spacing: 10)
            sidebarContainer.addSubview(sideStack)
            sideStack.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                sideStack.leadingAnchor.constraint(equalTo: sidebarContainer.leadingAnchor, constant: 12),
                sideStack.trailingAnchor.constraint(equalTo: sidebarContainer.trailingAnchor, constant: -10),
                sideStack.topAnchor.constraint(equalTo: canvas.safeAreaLayoutGuide.topAnchor, constant: 14),
                sideStack.bottomAnchor.constraint(equalTo: sidebarContainer.bottomAnchor, constant: -14)
            ])
            fillWidth(brandHeader, in: sideStack)
            fillWidth(scroll, in: sideStack)
            fillWidth(bottomStack, in: sideStack)
            fillWidth(footnoteBox, in: bottomStack)
            fillWidth(installBtn, in: bottomStack)
            fillWidth(globalOpenBtn, in: bottomStack)
            syncUpdatePromptControls()
            scroll.setContentHuggingPriority(.defaultLow, for: .vertical)

            let contentRoot = ContentDepthBackdropView()
            contentRoot.translatesAutoresizingMaskIntoConstraints = false
            canvas.addSubview(contentRoot)
            let rootStack = vertical([pageHost], spacing: 0)
            contentRoot.addSubview(rootStack)
            rootStack.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                sidebarContainer.leadingAnchor.constraint(equalTo: canvas.leadingAnchor),
                sidebarContainer.topAnchor.constraint(equalTo: canvas.topAnchor),
                sidebarContainer.bottomAnchor.constraint(equalTo: canvas.bottomAnchor),
                sidebarContainer.widthAnchor.constraint(equalToConstant: 204),
                contentRoot.leadingAnchor.constraint(equalTo: sidebarContainer.trailingAnchor),
                contentRoot.trailingAnchor.constraint(equalTo: canvas.trailingAnchor),
                contentRoot.topAnchor.constraint(equalTo: canvas.topAnchor),
                contentRoot.bottomAnchor.constraint(equalTo: canvas.bottomAnchor),
                rootStack.leadingAnchor.constraint(equalTo: contentRoot.leadingAnchor),
                rootStack.trailingAnchor.constraint(equalTo: contentRoot.trailingAnchor),
                rootStack.topAnchor.constraint(equalTo: contentRoot.topAnchor),
                rootStack.bottomAnchor.constraint(equalTo: contentRoot.bottomAnchor)
            ])
            fillWidth(pageHost, in: rootStack)
            pageHost.setContentHuggingPriority(.defaultLow, for: .vertical)
            window.contentViewController = rootController
            self.window = window
            Design.applyControls(canvas)
            currentPage = min(names.count - 1, max(0, configuration.value.lastPage))
            sidebar.selectRowIndexes(IndexSet(integer: currentPage), byExtendingSelection: false)
            navigate(currentPage)
            updateNavigationAppearance()
            #if NATIVE_UI_TEST
            let restored = Assistant.headlessOffscreenUI ? false : window.setFrameUsingName("GravityBox.MainWindow.v08")
            #else
            let restored = window.setFrameUsingName("GravityBox.MainWindow.v08")
            #endif
            if window.frame.width < window.minSize.width || window.frame.height < window.minSize.height {
                var clampedFrame = window.frame
                clampedFrame.size.width = max(clampedFrame.size.width, window.minSize.width)
                clampedFrame.size.height = max(clampedFrame.size.height, window.minSize.height)
                window.setFrame(clampedFrame, display: false)
            }
            #if NATIVE_UI_TEST
            if Assistant.headlessOffscreenUI {
                window.setFrameOrigin(NSPoint(x: -24000, y: -24000))
            } else {
                let visible = NSScreen.screens.contains {
                    $0.visibleFrame.intersection(window.frame).width >= 120 &&
                    $0.visibleFrame.intersection(window.frame).height >= 100
                }
                if !restored || !visible { window.center() }
            }
            #else
            let visible = NSScreen.screens.contains {
                $0.visibleFrame.intersection(window.frame).width >= 120 &&
                $0.visibleFrame.intersection(window.frame).height >= 100
            }
            if !restored || !visible { window.center() }
            #endif
        }
        #if !NATIVE_UI_TEST
        let wasAccessory = NSApp.activationPolicy() != .regular
        if wasAccessory {
            NSApp.setActivationPolicy(.regular)
        }
        if window?.isMiniaturized == true {
            window?.deminiaturize(nil)
        }
        Design.activateApplicationForcingFront()
        window?.makeKeyAndOrderFront(nil)
        if wasAccessory {
            let ensureFrontActivation: () -> Void = { [weak self] in
                guard let self, let win = self.window, win.isVisible, !self.quitting else { return }
                if !NSApp.isActive {
                    Design.activateApplicationForcingFront()
                }
                if !win.isKeyWindow {
                    win.makeKeyAndOrderFront(nil)
                }
            }
            DispatchQueue.main.async(execute: ensureFrontActivation)
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(80), execute: ensureFrontActivation)
        }
        #endif
        configureRefreshTimer()
        if quotaRefreshTimer == nil { configureQuotaRefreshTimer() }
        refresh()
    }
    func numberOfRows(in tableView: NSTableView) -> Int { names.count }
    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        let view = SidebarRowView()
        view.navigationSelected = sidebar.selectedRow == row
        return view
    }
    func navTextColor(selected: Bool) -> NSColor {
        guard selected else { return Design.dynamicAlpha(Design.primary, 0.84) }
        return NSColor(name: nil) { app in
            app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? .white
                : Design.blue
        }
    }
    func navIconColor(selected: Bool) -> NSColor {
        guard selected else { return Design.secondary }
        return Design.activeBlue
    }
    func navSymbolName(row: Int, selected: Bool) -> String {
        let outline = ["square.grid.2x2", "person.2", "chart.bar", "chart.xyaxis.line", "gearshape", "info.circle"][row]
        let filled = ["square.grid.2x2.fill", "person.2.fill", "chart.bar.fill", "chart.xyaxis.line", "gearshape.fill", "info.circle.fill"][row]
        return selected ? filled : outline
    }
    func navSymbolWeight(row: Int, selected: Bool) -> NSFont.Weight {
        guard selected else { return .medium }
        return row == 3 ? .bold : .semibold
    }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let cell = NSTableCellView()
        let selected = sidebar.selectedRow == row
        let label = text(names[row], size: 13, weight: selected ? .semibold : .medium, color: navTextColor(selected: selected))
        cell.textField = label
        let icon = symbol(navSymbolName(row: row, selected: selected), size: 14.5, color: navIconColor(selected: selected))
        icon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 14.5, weight: navSymbolWeight(row: row, selected: selected))
        cell.imageView = icon
        let content = horizontal([icon, label], spacing: 10)
        content.alignment = .centerY
        cell.addSubview(content)
        content.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            content.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 12),
            content.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
            content.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -10)
        ])
        cell.setAccessibilityLabel(names[row])
        return cell
    }
    func tableViewSelectionDidChange(_ notification: Notification) {
        updateNavigationAppearance()
        let row = sidebar.selectedRow
        if row >= 0 { navigate(row) }
    }
    func updateNavigationAppearance() {
        let selected = sidebar.selectedRow
        if selected >= 0 && selected < names.count {
            let rowRect = sidebar.rect(ofRow: selected)
            if rowRect.width > 0 && rowRect.height > 0 {
                pillSelectionView.isHidden = false
                pillSelectionView.slide(to: rowRect, in: sidebar)
            }
        } else {
            pillSelectionView.isHidden = true
        }
        for row in names.indices {
            let isCurrent = row == selected
            (sidebar.rowView(atRow: row, makeIfNecessary: false) as? SidebarRowView)?.navigationSelected = isCurrent
            if let cell = sidebar.view(atColumn: 0, row: row, makeIfNecessary: false) as? NSTableCellView {
                cell.textField?.font = .systemFont(ofSize: 13, weight: isCurrent ? .semibold : .medium)
                cell.textField?.textColor = navTextColor(selected: isCurrent)
                if let image = cell.imageView {
                    image.image = NSImage(systemSymbolName: navSymbolName(row: row, selected: isCurrent), accessibilityDescription: nil)
                    image.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 14.5, weight: navSymbolWeight(row: row, selected: isCurrent))
                    image.contentTintColor = navIconColor(selected: isCurrent)
                }
            }
        }
    }

    func currentContentPage() -> NSView? {
        switch currentPage {
        case 1: return accountsPage?.view
        case 2: return usagePage?.view
        case 3: return insightsPage?.view
        case 4: return preferencesController?.view
        case 5: return aboutPage?.view
        default: return overview?.view
        }
    }

    func flushPendingLocalizedRebuildIfReady() {
        guard pendingLocalizedRebuildAfterMaintenance else { return }
        guard window?.activeSheetWindow == nil,
              preferencesController?.maintenanceSheet == nil,
              preferencesController?.pricingSheet == nil,
              cachePage?.busy != true else {
            return
        }
        pendingLocalizedRebuildAfterMaintenance = false
        applyLocalizedChrome()
    }

    func applyLocalizedChrome() {
        installApplicationMenu()
        if window != nil {
            let hasActiveSheet = window?.activeSheetWindow != nil
            let deferPrefsSheetRebuild = hasActiveSheet || preferencesController?.maintenanceSheet != nil || preferencesController?.pricingSheet != nil
            let deferStorageCacheRebuild = deferPrefsSheetRebuild || cachePage?.busy == true
            sidebar.setAccessibilityLabel(L10n.t("nav.accessibility", fallback: "导航"))
            sidebar.reloadData()
            if names.indices.contains(currentPage) {
                sidebar.selectRowIndexes(IndexSet(integer: currentPage), byExtendingSelection: false)
            }
            updateNavigationAppearance()
            installUpdateButton?.setDisplayTitle(L10n.t("sidebar.install_update", fallback: "发现新版本"))
            launchApplicationButton?.setDisplayTitle(L10n.t("sidebar.open_antigravity", fallback: "打开 Antigravity"))
            if hasActiveSheet {
                pendingLocalizedRebuildAfterMaintenance = true
                preferencesController?.update()
                updateSheetController?.refreshState(animatedResize: false)
            } else {
                if let usagePage {
                    usageSelectedPeriod = usagePage.selectedPeriodIndex
                    usageSelectedEnvironment = usagePage.environmentIdBeforeQuotaCycle ?? usagePage.selectedEnvironmentId
                    usageSelectedAccount = usagePage.accountIdBeforeQuotaCycle ?? usagePage.selectedAccountId
                    if let scroll = usagePage.view as? NSScrollView {
                        usageScrollOrigin = scroll.contentView.bounds.origin
                    }
                }
                if let insightsPage {
                    insightsSelectedRangeIndex = insightsPage.selectedRangeIndex
                    insightsSelectedAccount = insightsPage.selectedAccountId
                    insightsSelectedEnvironment = insightsPage.selectedEnvironmentId
                    insightsPage.annualSheet?.dismissSheet()
                }
                overview = nil
                accountsPage = nil
                usagePage = nil
                insightsPage = nil
                if !deferStorageCacheRebuild {
                    cachePage = nil
                }
                if !deferPrefsSheetRebuild {
                    pendingLocalizedRebuildAfterMaintenance = deferStorageCacheRebuild
                    preferencesController = nil
                } else {
                    pendingLocalizedRebuildAfterMaintenance = true
                    preferencesController?.update()
                }
                aboutPage = nil
                updateSheetController = nil
                navigate(currentPage, force: true)
            }
        }
        menuPanelResizeMotion?.cancel()
        menuPanelResizeMotion = nil
        menuPanelFadeMotion?.cancel()
        menuPanelFadeMotion = nil
        if isMenuPanelShown, let panel = menuPanel {
            menuPanelController = nil
            let refreshed = ensureMenuPanelController()
            attachMenuPanelContent(refreshed, to: panel)
            refreshed.panelWillOpen()
            resizeMenuPanel(to: refreshed.measuredPanelSize, animate: false)
        } else {
            menuPanelController = nil
            menuPanel?.contentView = nil
        }
        updateViews()
    }

    func selectPage(_ index: Int) {
        guard names.indices.contains(index), window?.activeSheetWindow == nil else { return }; showPanel()
        if sidebar.selectedRow == index { navigate(index) }
        else { sidebar.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false) }
        updateNavigationAppearance()
    }
    @objc func menuNavigate(_ item: NSMenuItem) { selectPage(item.tag) }
    func navigate(_ index: Int, force: Bool = false) {
        guard names.indices.contains(index) else { return }
        let navSignpost = PerformanceSignpost.begin("NavigatePage")
        defer { PerformanceSignpost.end("NavigatePage", navSignpost) }
        let hadContent = !pageHost.subviews.isEmpty
        if index == currentPage && hadContent && !force { return }
        let previousPage = currentPage
        if let usagePage {
            usageSelectedPeriod = usagePage.selectedPeriodIndex
            usageSelectedEnvironment = usagePage.environmentIdBeforeQuotaCycle ?? usagePage.selectedEnvironmentId
            usageSelectedAccount = usagePage.accountIdBeforeQuotaCycle ?? usagePage.selectedAccountId
            if let scroll = usagePage.view as? NSScrollView { usageScrollOrigin = scroll.contentView.bounds.origin }
        }
        if let insightsPage {
            insightsSelectedRangeIndex = insightsPage.selectedRangeIndex
            insightsSelectedAccount = insightsPage.selectedAccountId
            insightsSelectedEnvironment = insightsPage.selectedEnvironmentId
        }
        currentPage = index
        if configuration.value.lastPage != index {
            configuration.value.lastPage = index
            scheduleConfigurationSave()
        }
        let content: NSView
        let isNewPage: Bool
        switch index {
        case 1:
            isNewPage = accountsPage == nil
            let page = accountsPage ?? AccountsPage(app: self)
            accountsPage = page
            if !isNewPage { page.update() }
            content = page.view
        case 2:
            isNewPage = usagePage == nil
            let page = usagePage ?? UsagePage(app: self)
            usagePage = page
            if !isNewPage { page.update() }
            content = page.view
        case 3:
            isNewPage = insightsPage == nil
            let page = insightsPage ?? InsightsPage(app: self)
            insightsPage = page
            if !isNewPage { page.update() }
            content = page.view
        case 4:
            isNewPage = preferencesController == nil
            let page = preferencesController ?? PreferencesController(app: self)
            preferencesController = page
            page.update()
            content = page.view
        case 5:
            isNewPage = aboutPage == nil
            let page = aboutPage ?? AboutPage(app: self)
            aboutPage = page
            page.update()
            content = page.view
        default:
            isNewPage = overview == nil
            let page = overview ?? DashboardPage(app: self)
            overview = page
            if !isNewPage { page.update() }
            content = page.view
        }
        let oldViews = pageHost.subviews.filter { $0 !== content }
        let animateFade = hadContent && Design.shouldAnimate(in: pageHost)
        if !animateFade {
            for oldView in oldViews {
                oldView.layer?.removeAllAnimations()
                oldView.removeFromSuperview()
                oldView.alphaValue = 1.0
            }
        }
        content.layer?.removeAllAnimations()
        content.wantsLayer = true
        if content.superview !== pageHost {
            pageHost.addSubview(content)
            pin(content, to: pageHost)
        } else {
            pageHost.addSubview(content)
        }
        if isNewPage { Design.applyControls(content) }
        pageHost.layoutSubtreeIfNeeded()
        window?.makeFirstResponder(sidebar); window?.title = "GravityBox"; updateViews()
        if animateFade {
            let offsetY: CGFloat = index > previousPage ? -6.0 : 6.0
            content.alphaValue = 0.0
            content.layer?.transform = CATransform3DMakeTranslation(0, offsetY, 0)
            for oldView in oldViews {
                oldView.layer?.removeAllAnimations()
                oldView.wantsLayer = true
            }
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.22
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                content.animator().alphaValue = 1.0
                content.layer?.transform = CATransform3DIdentity
                for oldView in oldViews {
                    oldView.animator().alphaValue = 0.0
                }
            }, completionHandler: { [weak self] in
                guard let self else { return }
                content.layer?.transform = CATransform3DIdentity
                let active = self.currentContentPage()
                for oldView in oldViews {
                    if oldView !== active && oldView.superview === self.pageHost {
                        oldView.removeFromSuperview()
                        oldView.alphaValue = 1.0
                        oldView.layer?.transform = CATransform3DIdentity
                    }
                }
            })
        } else {
            content.alphaValue = 1.0
            content.layer?.transform = CATransform3DIdentity
        }
    }
}

#if !NATIVE_UI_TEST
@main struct GravityBoxMain {
    static func main() {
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
        let delegate = (customState != nil && !customState!.isEmpty)
            ? Assistant(state: URL(fileURLWithPath: customState!, isDirectory: true))
            : Assistant()
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}

#endif
