import Cocoa

final class MenuPanelController: NSViewController {
    static let panelWidth: CGFloat = 424
    static let defaultPanelHeight: CGFloat = 535
    static let periods = ["today", "7d", "30d", "all"]
    static var periodLabels: [String] {
        [
            L10n.t("menu_panel.period.today", fallback: "今日"),
            L10n.t("menu_panel.period.7d", fallback: "近 7 天"),
            L10n.t("menu_panel.period.30d", fallback: "近 30 天"),
            L10n.t("menu_panel.period.all", fallback: "全部")
        ]
    }

    unowned let app: Assistant

    // Top Chrome
    let brandLabel = text("GravityBox", size: 15, weight: .semibold, color: .labelColor)
    let headerContextDivider = MenuHeaderVerticalDividerView()
    let contextPill = EnvironmentContextPill(style: .menuHeaderPill, compact: true, minWidth: 68, maxWidth: 154, height: 24)
    let headerRefreshButton: InlineRefreshButton
    let moreButton: DesignButton
    let tabSelector: MenuSegmentedTabsView
    var contextPillTransitionEpoch: Int = 0
    var isTransitioningTab: Bool = false

    // Scrollable Content Host
    let contentScroll = MenuSilentScrollView()
    let documentContainer = TopAlignedDocument()
    let usageRoot = NSStackView()
    let quotaRoot = NSStackView()
    let accountsRoot = NSStackView()

    // Tab 0: Usage Controls
    let periodSelector: MenuSegmentedTabsView
    var lastKnownUsageEnvironments: [[String: Any]] = []
    var lastKnownUsageBreakdown: [String: Any]? = nil
    let usageScopeLabel = text(L10n.t("menu_panel.usage_scope_default", fallback: "全部环境用量汇总"), size: 11, color: Design.secondary, wrap: true)
    let tokensTile: MenuMetricTileView
    let requestsTile: MenuMetricTileView
    let costTile: MenuMetricTileView
    let cacheTile: MenuMetricTileView
    let trendTitleLabel = text(L10n.t("menu_panel.trend.today", fallback: "今日趋势"), size: 12.5, weight: .semibold, color: .labelColor)
    let trendCoverageLabel = text("", size: 10.5, color: Design.secondary)
    let chartDimensionToggle: MenuSegmentedTabsView
    let trendChart = MenuTrendChartView()
    let modelsHeaderCountLabel = text("", size: 11, color: Design.secondary)
    let modelsListStack = NSStackView()
    var modelRowViewsByName: [String: MenuModelUsageItemView] = [:]
    var modelDividerViewsByName: [String: NSView] = [:]
    var renderedModelNames: [String] = []
    let toggleModelsButton = button(L10n.t("menu_panel.expand_other_models", fallback: "展开其余模型"), target: nil, action: #selector(toggleAllModelsPressed))
    let usageFooterLabel = text("", size: 11, color: Design.secondary, wrap: true)

    // Tab 1: Quota Controls
    var showHistoricalQuotaFallbackNotice = false
    var usageEnvFallbackNotice: String? = nil
    let quotaAccountNameLabel = text(L10n.t("menu_panel.quota.loading", fallback: "正在读取账号…"), size: 15, weight: .semibold, color: .labelColor)
    let quotaTierBadge = tierBadge("", scale: .regular)
    let quotaStatusBadge = pillBadge("", color: Design.blue)
    let quotaEmailLabel = text("", size: 11, color: .secondaryLabelColor, wrap: true)
    let quotaPrivacyEyeButton: DesignButton
    /// @testonly 保留供 native-ui 单测读取首个配额进度条快照，生产界面统一通过 quotaGroupsContainer 渲染。
    var quotaGemini5h = MenuMeterRow(title: L10n.t("common.period.5h", fallback: "5 小时"))
    var quotaGeminiWeekly = MenuMeterRow(title: L10n.t("common.period.weekly", fallback: "每周"))
    var quotaClaude5h = MenuMeterRow(title: L10n.t("common.period.5h", fallback: "5 小时"))
    var quotaClaudeWeekly = MenuMeterRow(title: L10n.t("common.period.weekly", fallback: "每周"))
    let quotaUnifiedContentStack = NSStackView()
    let quotaWarningLabel = text("", size: 11, color: accessibleWarningColor(), wrap: true)
    let quotaFooterLabel = text("", size: 11, color: .secondaryLabelColor, wrap: true)
    let quotaGroupsContainer = NSStackView()
    let quotaEmptyButton = button(L10n.t("menu_panel.quota.go_add_account", fallback: "前往账号页添加…"), target: nil, action: #selector(openAccountsFromQuotaEmpty))

    // Tab 2: Accounts Controls
    let accountsCountLabel = text(L10n.t("menu_panel.accounts.count", ["count": 0], fallback: "0 个账号"), size: 11, color: Design.secondary)
    let accountsPrivacyEyeButton: DesignButton
    let accountsCardsStack = NSStackView()
    let accountsRemoteSectionStack = NSStackView()
    let accountsRemoteMoreHostsButton = MenuRemoteMoreHostsButton()
    let accountsLocalOnlyNoteLabel = text("", size: 10.5, color: Design.secondary, wrap: false)
    var accountCardsById: [String: MenuExpandableAccountCardView] = [:]
    var renderedAccountIds: [String] = []
    var remoteJumpRowsByEnvId: [String: MenuRemoteHostJumpRow] = [:]
    var renderedRemoteJumpVisibleIds: [String] = []
    var renderedRemoteJumpHasMore: Bool = false
    var renderedRemoteJumpFingerprint: String = ""
    var remoteJumpHeaderLabel: NSTextField?
    var remoteJumpCountLabel: NSTextField?
    var remoteJumpHeaderRow: NSView?
    var remoteJumpMoreRow: NSView?

    // Debug-Port-Missing Guidance Banner
    let debugPortTitleLabel = text(L10n.t("status.debug_port_missing", fallback: "未开启调试端口"), size: 12, weight: .semibold, color: .labelColor)
    let debugPortBodyLabel = text(L10n.t("debug_port_missing.banner_body", fallback: "未带调试端口运行，请安全重启以连接；建议通过 GravityBox 启动 Antigravity。"), size: 11, color: Design.secondary, wrap: true)
    let safeRelaunchBtn = button(L10n.t("assistant.safe_relaunch_btn", fallback: "安全重启以连接"), target: nil, action: #selector(safeRelaunchAntigravityFromBanner))
    let debugPortBannerBox: NSBox

    // Bottom Bar
    let openAntigravityBtn = button(L10n.t("sidebar.open_antigravity", fallback: "打开 Antigravity"), target: nil, action: #selector(openAntigravityFromFooter))
    let openMainBtn = button(L10n.t("menu_panel.footer.open_main", fallback: "打开主界面 ↗"), target: nil, action: #selector(openMainFromFooter))
    private final class SeasonalAnnualDotButton: NSButton {
        private let dotLayer = CALayer()
        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            isBordered = false
            title = ""
            wantsLayer = true
            dotLayer.cornerRadius = 3
            dotLayer.bounds = CGRect(x: 0, y: 0, width: 6, height: 6)
            layer?.addSublayer(dotLayer)
            translatesAutoresizingMaskIntoConstraints = false
            // 视觉保持 6x6pt 克制圆点，点击热区扩展至 18x18pt 以符合 Apple HIG 可点击精度
            NSLayoutConstraint.activate([
                widthAnchor.constraint(equalToConstant: 18),
                heightAnchor.constraint(equalToConstant: 18)
            ])
            refreshTint()
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
        override func layout() {
            super.layout()
            dotLayer.position = CGPoint(x: bounds.midX, y: bounds.midY)
        }
        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            refreshTint()
        }
        override func updateLayer() {
            super.updateLayer()
            refreshTint()
        }
        func refreshTint() {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                dotLayer.backgroundColor = Design.blue.cgColor
            }
        }
    }

    private lazy var seasonalAnnualDot: SeasonalAnnualDotButton = {
        let v = SeasonalAnnualDotButton(frame: .zero)
        v.target = self
        v.action = #selector(openInsightsFromSeasonalDot)
        v.isHidden = true
        return v
    }()

    // State
    var measuredPanelSize = NSSize(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
    var selectedTab: Int = 0
    var selectedPeriod: Int = 0
    var selectedEnvironmentId: String = "all"
    var selectedChartDimension: MenuTrendChartView.Dimension = .tokens
    var showAllModels: Bool = false
    var expandedAccountIds: Set<String> = []
    var renderedUsageSnapshotKey = ""
    var renderedUsageModelKey = ""
    var renderedQuotaTabKey = ""
    var lastMeasuredContentFingerprint = ""
    var quotaHeaderEmail: String = ""

    static let timeFormatter: DateFormatter = InterfaceText.shortTimeFormatter
    static let dateTimeFormatter: DateFormatter = InterfaceText.shortDateTimeFormatter

    static func usageCacheKey(period: String, environmentId: String) -> String {
        let trimmed = environmentId.trimmingCharacters(in: .whitespacesAndNewlines)
        let env = trimmed.isEmpty ? "all" : trimmed
        return env == "all" ? period : "\(period)|env=\(env)|acc=all"
    }

    var currentUsageCacheKey: String {
        Self.usageCacheKey(period: Self.periods[selectedPeriod], environmentId: selectedEnvironmentId)
    }

    init(app: Assistant) {
        self.app = app
        let initialTab = max(0, min(2, app.configuration?.value.menuSelectedTab ?? 0))
        let initialPeriod = max(0, min(3, app.configuration?.value.menuUsagePeriod ?? 0))
        let initialEnvRaw = (app.configuration?.value.menuUsageEnvironmentId ?? app.usageFilterScope.rawEnvironmentId).trimmingCharacters(in: .whitespacesAndNewlines)
        let initialDim: MenuTrendChartView.Dimension = (app.configuration?.value.menuTrendMetric == "requests") ? .requests : .tokens
        self.selectedTab = initialTab
        self.selectedPeriod = initialPeriod
        let resolvedEnv = initialEnvRaw.isEmpty ? "all" : initialEnvRaw
        self.selectedEnvironmentId = resolvedEnv
        self.selectedChartDimension = initialDim
        app.setUsageFilterScope(EnvironmentScope(rawEnvironmentId: resolvedEnv), persist: false, syncOverview: false, syncUsagePage: false, syncMenuPanel: false)

        self.headerRefreshButton = InlineRefreshButton(L10n.t("common.refresh", fallback: "刷新"), width: 78, target: nil, action: #selector(refreshPressed))
        self.moreButton = DesignButton(title: "", target: nil, action: #selector(morePressed))
        self.moreButton.image = NSImage(systemSymbolName: "ellipsis", accessibilityDescription: L10n.t("menu.more_actions", fallback: "更多操作"))
        self.moreButton.imagePosition = .imageOnly
        self.tabSelector = MenuSegmentedTabsView(
            items: [
                L10n.t("menu_panel.tab.usage", fallback: "用量"),
                L10n.t("menu_panel.tab.quota", fallback: "配额"),
                L10n.t("menu_panel.tab.accounts", fallback: "账号")
            ],
            style: .primaryTabs,
            selected: initialTab,
            accessibilityLabel: L10n.t("menu_panel.tabs_a11y", fallback: "菜单栏一级分页")
        )
        self.periodSelector = MenuSegmentedTabsView(items: Self.periodLabels, style: .secondaryRange, selected: initialPeriod, accessibilityLabel: L10n.t("menu_panel.period_a11y", fallback: "用量统计时间范围"))
        self.chartDimensionToggle = MenuSegmentedTabsView(
            items: [
                L10n.t("menu_panel.dim.tokens", fallback: "Token"),
                L10n.t("menu_panel.dim.requests", fallback: "请求")
            ],
            style: .compactToggle,
            selected: initialDim == .requests ? 1 : 0,
            accessibilityLabel: L10n.t("menu_panel.dim_a11y", fallback: "趋势图统计维度")
        )

        self.tokensTile = MenuMetricTileView(key: "tokens", title: L10n.t("menu_panel.tile.tokens", fallback: "Token 用量"))
        self.requestsTile = MenuMetricTileView(key: "requests", title: L10n.t("menu_panel.tile.requests", fallback: "请求数"))
        self.costTile = MenuMetricTileView(key: "cost", title: L10n.t("menu_panel.tile.cost", fallback: "API 费用估算"))
        self.cacheTile = MenuMetricTileView(key: "cache", title: L10n.t("menu_panel.tile.cache", fallback: "缓存命中率"))
        self.quotaPrivacyEyeButton = makePrivacyEyeButton(target: nil, action: #selector(togglePrivacyMask), symbolSize: 12.5, buttonSize: 22)
        self.accountsPrivacyEyeButton = makePrivacyEyeButton(target: nil, action: #selector(togglePrivacyMask), symbolSize: 12.5, buttonSize: 22)

        let warnTint = accessibleWarningColor()
        let warnIconBox = tintedIconBox(
            size: 26,
            cornerRadius: 7,
            tint: warnTint,
            darkFillAlpha: 0.18,
            lightFillAlpha: 0.11,
            darkBorderAlpha: 0.30,
            lightBorderAlpha: 0.16
        )
        let warnIcon = symbol("exclamationmark.triangle.fill", size: 12.5, color: warnTint)
        warnIcon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
        warnIconBox.addSubview(warnIcon)
        NSLayoutConstraint.activate([
            warnIcon.centerXAnchor.constraint(equalTo: warnIconBox.centerXAnchor),
            warnIcon.centerYAnchor.constraint(equalTo: warnIconBox.centerYAnchor)
        ])
        debugPortTitleLabel.lineBreakMode = .byTruncatingTail
        debugPortBodyLabel.maximumNumberOfLines = 3
        debugPortBodyLabel.lineBreakMode = .byTruncatingTail
        debugPortBodyLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let debugTextCol = vertical([debugPortTitleLabel, debugPortBodyLabel], spacing: 1.5)
        debugTextCol.alignment = .leading
        debugTextCol.setContentHuggingPriority(.defaultLow, for: .horizontal)
        debugTextCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let debugRow = horizontal([warnIconBox, debugTextCol, safeRelaunchBtn], spacing: 9)
        debugRow.alignment = .centerY
        let bannerBox = group([debugRow], inset: 10)
        bannerBox.cornerRadius = Design.Radius.popover
        bannerBox.borderWidth = 1
        bannerBox.borderColor = Design.dynamicAlpha(warnTint, 0.26, 0.34)
        bannerBox.fillColor = Design.dynamicAlpha(warnTint, 0.065, 0.12)
        bannerBox.isHidden = true
        self.debugPortBannerBox = bannerBox

        super.init(nibName: nil, bundle: nil)

        headerRefreshButton.target = self
        quotaPrivacyEyeButton.target = self
        quotaPrivacyEyeButton.setContentHuggingPriority(.required, for: .horizontal)
        quotaPrivacyEyeButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        quotaPrivacyEyeButton.isHidden = true
        accountsPrivacyEyeButton.target = self
        accountsPrivacyEyeButton.setContentHuggingPriority(.required, for: .horizontal)
        accountsPrivacyEyeButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        accountsPrivacyEyeButton.isHidden = true
        headerRefreshButton.refusesFirstResponder = false
        headerRefreshButton.toolTip = nil
        headerRefreshButton.setAccessibilityLabel(L10n.t("common.refresh", fallback: "刷新"))
        headerRefreshButton.setContentHuggingPriority(.required, for: .horizontal)
        headerRefreshButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        headerRefreshButton.setContentHuggingPriority(.required, for: .vertical)
        headerRefreshButton.setContentCompressionResistancePriority(.required, for: .vertical)
        headerRefreshButton.wantsLayer = true
        moreButton.target = self
        moreButton.refusesFirstResponder = false
        moreButton.setAccessibilityLabel(L10n.t("menu.more_actions", fallback: "更多操作"))
        moreButton.toolTip = nil
        moreButton.wantsLayer = true
        moreButton.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            moreButton.widthAnchor.constraint(equalToConstant: 28),
            moreButton.heightAnchor.constraint(equalToConstant: 28)
        ])

        toggleModelsButton.target = self
        toggleModelsButton.controlSize = .small
        quotaEmptyButton.target = self
        quotaEmptyButton.controlSize = .small
        safeRelaunchBtn.target = self
        safeRelaunchBtn.controlSize = .small
        safeRelaunchBtn.font = .systemFont(ofSize: 11, weight: .medium)
        safeRelaunchBtn.image = NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: nil)
        safeRelaunchBtn.imagePosition = .imageLeading
        safeRelaunchBtn.setContentHuggingPriority(.required, for: .horizontal)
        safeRelaunchBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
        safeRelaunchBtn.toolTip = nil
        safeRelaunchBtn.setAccessibilityLabel(L10n.t("assistant.safe_relaunch_btn", fallback: "安全重启以连接"))
        openAntigravityBtn.title = L10n.t("sidebar.open_antigravity", fallback: "打开 Antigravity")
        openAntigravityBtn.target = self
        openAntigravityBtn.controlSize = .small
        openMainBtn.target = self
        openMainBtn.controlSize = .small

        tabSelector.onSelect = { [weak self] idx in self?.selectTab(idx, persist: true) }
        periodSelector.onSelect = { [weak self] idx in self?.selectPeriod(idx, persist: true) }
        chartDimensionToggle.onSelect = { [weak self] idx in
            self?.selectChartDimension(idx == 1 ? .requests : .tokens, persist: true)
        }
        trendChart.onHoverBucket = { [weak self] bucket in
            guard let self else { return }
            if let b = bucket {
                if b.isFuture {
                    self.trendCoverageLabel.stringValue = L10n.t("menu_panel.hover.future", ["label": b.tooltipLabel], fallback: "\(b.tooltipLabel) · 尚未到达")
                } else if self.selectedChartDimension == .tokens {
                    self.trendCoverageLabel.stringValue = L10n.t("menu_panel.hover.tokens", ["label": b.tooltipLabel, "tokens": InterfaceText.formatCompactTokens(b.value, formatSmallWithLocale: true)], fallback: "\(b.tooltipLabel) · \(InterfaceText.formatCompactTokens(b.value, formatSmallWithLocale: true)) Token")
                } else {
                    self.trendCoverageLabel.stringValue = L10n.t("menu_panel.hover.requests", ["label": b.tooltipLabel, "count": InterfaceText.formatInteger(b.value)], fallback: "\(b.tooltipLabel) · \(InterfaceText.formatInteger(b.value)) 次请求")
                }
                self.trendCoverageLabel.isHidden = false
                self.trendCoverageLabel.alphaValue = 1.0
            } else {
                self.trendCoverageLabel.stringValue = ""
                self.trendCoverageLabel.alphaValue = 0.0
                self.trendCoverageLabel.isHidden = true
            }
        }
    }
    required init?(coder: NSCoder) { fatalError() }

    func resolvedActiveScreen() -> NSScreen? {
        if app.isMenuPanelShown, let panelScreen = app.menuPanel?.screen {
            return panelScreen
        }
        return app.item?.button?.window?.screen ?? viewIfLoaded?.window?.screen ?? NSScreen.main
    }

    func resolvedTargetHeight() -> CGFloat {
        let activeScreen = resolvedActiveScreen()
        let screenMax = (activeScreen?.visibleFrame.height ?? 780) - 48
        return min(Self.defaultPanelHeight, max(480, screenMax))
    }

    override func loadView() {
        let fixedHeight = resolvedTargetHeight()
        let rootSurface = MenuPanelRootView()
        rootSurface.frame = NSRect(x: 0, y: 0, width: Self.panelWidth, height: fixedHeight)
        let initialSize = NSSize(width: Self.panelWidth, height: fixedHeight)
        self.measuredPanelSize = initialSize
        self.preferredContentSize = initialSize

        // 1. Header Bar
        let brandIcon: NSImageView = {
            if let markImg = Design.brandMarkImage() {
                let iv = NSImageView(image: markImg)
                iv.imageScaling = .scaleProportionallyUpOrDown
                iv.translatesAutoresizingMaskIntoConstraints = false
                NSLayoutConstraint.activate([
                    iv.widthAnchor.constraint(equalToConstant: 17),
                    iv.heightAnchor.constraint(equalToConstant: 17)
                ])
                iv.setAccessibilityElement(false)
                return iv
            }
            let fallback = symbol("app.fill", size: 13.5, color: Design.blue)
            fallback.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
            return fallback
        }()
        brandLabel.setContentHuggingPriority(.required, for: .horizontal)
        brandLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        headerContextDivider.isHidden = true
        contextPill.setAccessibilityLabel(L10n.t("ssh.scope.a11y", fallback: "切换环境"))
        contextPill.onSelectScope = { [weak self] scope in
            guard let self else { return }
            switch self.selectedTab {
            case 0:
                self.selectUsageEnvironment(scope.rawEnvironmentId, persist: true)
            case 1:
                self.showHistoricalQuotaFallbackNotice = false
                self.app.setActiveNodeScope(scope, userInitiated: true, notifyUI: true)
            default:
                break
            }
        }

        let topBar = NSView()
        topBar.translatesAutoresizingMaskIntoConstraints = false
        for sub in [brandIcon, brandLabel, headerContextDivider, contextPill, headerRefreshButton, moreButton] {
            sub.translatesAutoresizingMaskIntoConstraints = false
            topBar.addSubview(sub)
        }
        NSLayoutConstraint.activate([
            topBar.heightAnchor.constraint(equalToConstant: 28),
            brandIcon.leadingAnchor.constraint(equalTo: topBar.leadingAnchor),
            brandIcon.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            brandLabel.leadingAnchor.constraint(equalTo: brandIcon.trailingAnchor, constant: 6),
            brandLabel.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            headerContextDivider.leadingAnchor.constraint(equalTo: brandLabel.trailingAnchor, constant: 8),
            headerContextDivider.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            headerContextDivider.widthAnchor.constraint(equalToConstant: 1),
            headerContextDivider.heightAnchor.constraint(equalToConstant: 14),
            contextPill.leadingAnchor.constraint(equalTo: headerContextDivider.trailingAnchor, constant: 8),
            contextPill.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            contextPill.trailingAnchor.constraint(lessThanOrEqualTo: headerRefreshButton.leadingAnchor, constant: -6),
            moreButton.trailingAnchor.constraint(equalTo: topBar.trailingAnchor),
            moreButton.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            headerRefreshButton.trailingAnchor.constraint(equalTo: moreButton.leadingAnchor, constant: -6),
            headerRefreshButton.centerYAnchor.constraint(equalTo: topBar.centerYAnchor)
        ])

        let headerStack = vertical([topBar, tabSelector], spacing: 9)
        fillWidth(topBar, in: headerStack)
        fillWidth(tabSelector, in: headerStack)
        let headerHost = NSView()
        headerHost.translatesAutoresizingMaskIntoConstraints = false
        headerHost.setContentCompressionResistancePriority(.required, for: .vertical)
        headerHost.setContentHuggingPriority(.required, for: .vertical)
        headerHost.addSubview(headerStack)
        headerStack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            headerHost.heightAnchor.constraint(equalToConstant: 84),
            headerStack.leadingAnchor.constraint(equalTo: headerHost.leadingAnchor, constant: 14),
            headerStack.trailingAnchor.constraint(equalTo: headerHost.trailingAnchor, constant: -14),
            headerStack.topAnchor.constraint(equalTo: headerHost.topAnchor, constant: 10),
            headerStack.bottomAnchor.constraint(equalTo: headerHost.bottomAnchor, constant: -5)
        ])

        // 2. Build Tab 0 (Usage)
        buildUsageTab()

        // 3. Build Tab 1 (Quota)
        buildQuotaTab()

        // 4. Build Tab 2 (Accounts)
        buildAccountsTab()

        // 5. Middle Scrollable Host
        contentScroll.wantsLayer = true
        contentScroll.contentView.wantsLayer = true
        contentScroll.drawsBackground = false
        contentScroll.hasVerticalScroller = true
        contentScroll.autohidesScrollers = true
        contentScroll.automaticallyAdjustsContentInsets = false
        contentScroll.translatesAutoresizingMaskIntoConstraints = false
        contentScroll.setContentHuggingPriority(.defaultLow, for: .vertical)
        contentScroll.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        documentContainer.wantsLayer = true
        documentContainer.translatesAutoresizingMaskIntoConstraints = false
        contentScroll.documentView = documentContainer

        let contentStack = vertical([debugPortBannerBox, usageRoot, quotaRoot, accountsRoot], spacing: 8)
        contentStack.detachesHiddenViews = true
        documentContainer.addSubview(contentStack)
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        for pageView in [debugPortBannerBox, usageRoot, quotaRoot, accountsRoot] {
            fillWidth(pageView, in: contentStack)
        }
        NSLayoutConstraint.activate([
            documentContainer.widthAnchor.constraint(equalTo: contentScroll.contentView.widthAnchor),
            contentStack.leadingAnchor.constraint(equalTo: documentContainer.leadingAnchor, constant: 14),
            contentStack.trailingAnchor.constraint(equalTo: documentContainer.trailingAnchor, constant: -14),
            contentStack.topAnchor.constraint(equalTo: documentContainer.topAnchor, constant: 10),
            contentStack.bottomAnchor.constraint(equalTo: documentContainer.bottomAnchor, constant: -10)
        ])

        // 6. Footer Bar
        openAntigravityBtn.image = NSImage(systemSymbolName: "arrow.up.forward.app", accessibilityDescription: nil)
        openAntigravityBtn.imagePosition = .imageLeading
        let mainActionCluster = horizontal([seasonalAnnualDot, openMainBtn], spacing: 6)
        mainActionCluster.alignment = .centerY
        mainActionCluster.detachesHiddenViews = true
        let footerRow = horizontal([openAntigravityBtn, flexibleSpace(), mainActionCluster], spacing: 10)
        footerRow.alignment = .centerY
        let footerHost = MenuPanelFooterHostView()
        footerHost.translatesAutoresizingMaskIntoConstraints = false
        footerHost.setContentCompressionResistancePriority(.required, for: .vertical)
        footerHost.setContentHuggingPriority(.required, for: .vertical)
        footerHost.addSubview(footerRow)
        footerRow.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            footerHost.heightAnchor.constraint(equalToConstant: 42),
            footerRow.leadingAnchor.constraint(equalTo: footerHost.leadingAnchor, constant: 14),
            footerRow.trailingAnchor.constraint(equalTo: footerHost.trailingAnchor, constant: -14),
            footerRow.centerYAnchor.constraint(equalTo: footerHost.centerYAnchor)
        ])

        for sub in [headerHost, contentScroll, footerHost] {
            rootSurface.addSubview(sub)
        }
        NSLayoutConstraint.activate([
            headerHost.topAnchor.constraint(equalTo: rootSurface.topAnchor),
            headerHost.leadingAnchor.constraint(equalTo: rootSurface.leadingAnchor),
            headerHost.trailingAnchor.constraint(equalTo: rootSurface.trailingAnchor),

            contentScroll.topAnchor.constraint(equalTo: headerHost.bottomAnchor),
            contentScroll.leadingAnchor.constraint(equalTo: rootSurface.leadingAnchor),
            contentScroll.trailingAnchor.constraint(equalTo: rootSurface.trailingAnchor),
            contentScroll.bottomAnchor.constraint(equalTo: footerHost.topAnchor),

            footerHost.leadingAnchor.constraint(equalTo: rootSurface.leadingAnchor),
            footerHost.trailingAnchor.constraint(equalTo: rootSurface.trailingAnchor),
            footerHost.bottomAnchor.constraint(equalTo: rootSurface.bottomAnchor)
        ])
        rootSurface.installRimOverlay()
        self.view = rootSurface
        syncDebugPortBanner()
        syncTopContextPill(animate: false)
        applyActiveTabVisibility()
    }

    override func viewDidLayout() {
        super.viewDidLayout()
        Self.clearTooltips(in: contextPill)
    }

    static func clearTooltips(in root: NSView) {
        if root.toolTip != nil { root.toolTip = nil }
        for sub in root.subviews {
            clearTooltips(in: sub)
        }
    }

    func buildUsageTab() {
        usageRoot.orientation = .vertical
        usageRoot.alignment = .leading
        usageRoot.spacing = 6
        usageRoot.detachesHiddenViews = true

        let row1 = horizontal([tokensTile, requestsTile], spacing: 7)
        row1.distribution = .fillEqually
        let row2 = horizontal([costTile, cacheTile], spacing: 7)
        row2.distribution = .fillEqually

        let trendTitleCol = vertical([trendTitleLabel, trendCoverageLabel], spacing: 2)
        trendTitleCol.alignment = .leading
        trendTitleCol.detachesHiddenViews = true
        trendCoverageLabel.alphaValue = 0.0
        trendCoverageLabel.isHidden = true
        trendCoverageLabel.lineBreakMode = .byTruncatingTail
        trendCoverageLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let trendHeader = horizontal([trendTitleCol, flexibleSpace(), chartDimensionToggle], spacing: 8)
        trendHeader.alignment = .centerY
        trendHeader.translatesAutoresizingMaskIntoConstraints = false
        trendHeader.heightAnchor.constraint(greaterThanOrEqualToConstant: 34).isActive = true
        let trendContent = vertical([trendHeader, trendChart], spacing: 4)
        trendContent.detachesHiddenViews = true
        fillWidth(trendHeader, in: trendContent)
        fillWidth(trendChart, in: trendContent)
        let trendCard = group([trendContent], inset: 9)
        trendCard.cornerRadius = Design.Radius.popover
        trendCard.fillColor = Design.popoverCardBackground
        trendCard.borderColor = Design.popoverCardBorder

        modelsHeaderCountLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        let modelsHeader = horizontal([text(L10n.t("menu_panel.models_header", fallback: "模型用量"), size: 12.5, weight: .semibold, color: .labelColor), flexibleSpace(), modelsHeaderCountLabel], spacing: 8)
        modelsHeader.alignment = .centerY
        modelsListStack.orientation = .vertical
        modelsListStack.alignment = .leading
        modelsListStack.spacing = 4
        modelsListStack.detachesHiddenViews = true
        toggleModelsButton.isHidden = true

        let modelsContent = vertical([modelsHeader, divider(), modelsListStack, toggleModelsButton], spacing: 4)
        modelsContent.detachesHiddenViews = true
        fillWidth(modelsHeader, in: modelsContent)
        fillWidth(modelsListStack, in: modelsContent)
        let modelsCard = group([modelsContent], inset: 9)
        modelsCard.cornerRadius = Design.Radius.popover
        modelsCard.fillColor = Design.popoverCardBackground
        modelsCard.borderColor = Design.popoverCardBorder

        usageScopeLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        usageScopeLabel.lineBreakMode = .byTruncatingTail
        usageScopeLabel.maximumNumberOfLines = 2
        usageScopeLabel.isHidden = true

        usageFooterLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        usageFooterLabel.alignment = .right
        usageFooterLabel.textColor = Design.secondary

        for section in [periodSelector, usageScopeLabel, row1, row2, trendCard, modelsCard, usageFooterLabel] {
            usageRoot.addArrangedSubview(section)
            fillWidth(section, in: usageRoot)
        }
        usageRoot.setCustomSpacing(6, after: modelsCard)
    }

    func buildQuotaTab() {
        quotaRoot.orientation = .vertical
        quotaRoot.alignment = .leading
        quotaRoot.spacing = 10
        quotaRoot.detachesHiddenViews = true

        quotaAccountNameLabel.lineBreakMode = .byTruncatingTail
        quotaAccountNameLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        quotaTierBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        quotaStatusBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        quotaEmailLabel.font = .systemFont(ofSize: 11.5, weight: .regular)
        quotaEmailLabel.lineBreakMode = .byTruncatingMiddle

        let copyMenu = NSMenu()
        let copyItem = NSMenuItem(title: L10n.t("common.copy_full_email", fallback: "复制完整邮箱"), action: #selector(copyQuotaHeaderEmail), keyEquivalent: "")
        copyItem.target = self
        copyMenu.addItem(copyItem)
        quotaEmailLabel.menu = copyMenu

        let nameRowSpacer = flexibleSpace()
        nameRowSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let nameRow = horizontal([quotaAccountNameLabel, quotaTierBadge, quotaStatusBadge, quotaPrivacyEyeButton, nameRowSpacer], spacing: 6)
        nameRow.alignment = .centerY
        nameRow.detachesHiddenViews = true
        let identityStack = vertical([nameRow, quotaEmailLabel], spacing: 4)
        fillWidth(nameRow, in: identityStack)
        fillWidth(quotaEmailLabel, in: identityStack)
        let identityCard = group([identityStack], inset: 12)
        identityCard.cornerRadius = Design.Radius.medium
        identityCard.fillColor = Design.popoverCardBackground
        identityCard.borderColor = Design.popoverCardBorder

        quotaUnifiedContentStack.orientation = .vertical
        quotaUnifiedContentStack.alignment = .leading
        quotaUnifiedContentStack.spacing = 8
        quotaUnifiedContentStack.detachesHiddenViews = true

        let quotaUnifiedCard = group([quotaUnifiedContentStack], inset: 12)
        quotaUnifiedCard.cornerRadius = Design.Radius.medium
        quotaUnifiedCard.fillColor = Design.popoverCardBackground
        quotaUnifiedCard.borderColor = Design.popoverCardBorder

        quotaGroupsContainer.orientation = .vertical
        quotaGroupsContainer.alignment = .leading
        quotaGroupsContainer.spacing = 0
        quotaGroupsContainer.addArrangedSubview(quotaUnifiedCard)
        fillWidth(quotaUnifiedCard, in: quotaGroupsContainer)

        quotaWarningLabel.isHidden = true
        quotaEmptyButton.isHidden = true
        quotaFooterLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        quotaFooterLabel.alignment = .right
        quotaFooterLabel.textColor = Design.secondary

        for section in [identityCard, quotaGroupsContainer, quotaEmptyButton, quotaWarningLabel, quotaFooterLabel] {
            quotaRoot.addArrangedSubview(section)
            fillWidth(section, in: quotaRoot)
        }
    }

    func buildAccountsTab() {
        accountsRoot.orientation = .vertical
        accountsRoot.alignment = .leading
        accountsRoot.spacing = 8
        accountsRoot.detachesHiddenViews = true

        accountsCountLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        accountsCountLabel.setContentHuggingPriority(.required, for: .horizontal)
        accountsCountLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        accountsLocalOnlyNoteLabel.font = .systemFont(ofSize: 10.5, weight: .regular)
        accountsLocalOnlyNoteLabel.maximumNumberOfLines = 1
        accountsLocalOnlyNoteLabel.lineBreakMode = .byTruncatingTail
        accountsLocalOnlyNoteLabel.setContentHuggingPriority(.required, for: .horizontal)
        accountsLocalOnlyNoteLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        accountsLocalOnlyNoteLabel.isHidden = true

        let sectionTitleLabel = text(L10n.t("menu_panel.accounts.section_title", fallback: "已保存账号"), size: 12.5, weight: .semibold, color: .labelColor)
        sectionTitleLabel.setContentHuggingPriority(.required, for: .horizontal)
        sectionTitleLabel.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        let countCluster = horizontal([accountsCountLabel, accountsLocalOnlyNoteLabel], spacing: 4)
        countCluster.alignment = .firstBaseline
        countCluster.detachesHiddenViews = true
        let topRow = horizontal([sectionTitleLabel, accountsPrivacyEyeButton, flexibleSpace(), countCluster], spacing: 6)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        accountsCardsStack.orientation = .vertical
        accountsCardsStack.alignment = .leading
        accountsCardsStack.spacing = 8
        accountsCardsStack.detachesHiddenViews = true

        accountsRemoteSectionStack.orientation = .vertical
        accountsRemoteSectionStack.alignment = .leading
        accountsRemoteSectionStack.spacing = 4
        accountsRemoteSectionStack.detachesHiddenViews = true
        accountsRemoteSectionStack.isHidden = true
        accountsRemoteMoreHostsButton.onSelect = { [weak self] envId in
            guard let self else { return }
            self.app.setActiveNodeScope(.remote(environmentId: envId), userInitiated: true, notifyUI: false)
            self.selectTab(1, persist: true)
        }

        for section in [topRow, accountsCardsStack, accountsRemoteSectionStack] {
            accountsRoot.addArrangedSubview(section)
            fillWidth(section, in: accountsRoot)
        }
    }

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
        app.fetchUsageSummary(period: periodKey, environmentId: selectedEnvironmentId, force: false)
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
        app.fetchUsageSummary(period: periodKey, environmentId: normalized, force: false)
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
    private func updateSeasonalAnnualDotVisibility() {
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

    @objc private func openInsightsFromSeasonalDot() {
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
            let cacheKey = currentUsageCacheKey
            let busy = app.usageManualRefreshPeriods.contains(cacheKey)
            headerRefreshButton.setBusy(busy, available: true)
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

