import Cocoa
import QuartzCore

final class BentoShareBarView: NSView {
    let fraction: CGFloat

    init(fraction: CGFloat) {
        self.fraction = max(0, min(1, fraction))
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 4.5).isActive = true
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 2 && bounds.height > 1 else { return }
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let radius = bounds.height / 2.0
        let trackRect = bounds.insetBy(dx: 0.25, dy: 0.25)
        let trackPath = NSBezierPath(roundedRect: trackRect, xRadius: radius, yRadius: radius)
        Design.track.setFill()
        trackPath.fill()
        NSColor(white: isDark ? 1.0 : 0.0, alpha: isDark ? 0.05 : 0.04).setStroke()
        trackPath.lineWidth = 0.5
        trackPath.stroke()

        guard fraction > 0.001 else { return }
        let fillW = max(bounds.height, min(bounds.width, bounds.width * fraction))
        let fillRect = NSRect(x: 0, y: 0, width: fillW, height: bounds.height)
        NSGraphicsContext.current?.saveGraphicsState()
        trackPath.addClip()
        let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius)
        let startTint = Design.blue.withAlphaComponent(0.75)
        let endTint = Design.blue
        if let grad = NSGradient(starting: startTint, ending: endTint) {
            grad.draw(in: fillPath, angle: 0)
        } else {
            endTint.setFill()
            fillPath.fill()
        }
        NSGraphicsContext.current?.restoreGraphicsState()
    }
}

final class BentoRowStackView: NSStackView {
    var onHeightChanged: ((CGFloat) -> Void)?
    override func layout() {
        super.layout()
        onHeightChanged?(bounds.height)
    }
}

/// Subtle neutral micro-badge marking the Hero card as local when SSH hosts are present under "All" / "Local".
final class LocalScopeMicroBadge: NSView {
    override var allowsVibrancy: Bool { false }
    let iconView = NSImageView()
    let label = text("", size: 10.5, weight: .medium)

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        let img = NSImage(systemSymbolName: "laptopcomputer", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10.5, weight: .medium))
        img?.isTemplate = true
        iconView.image = img
        iconView.setAccessibilityElement(false)
        iconView.translatesAutoresizingMaskIntoConstraints = false

        label.setAccessibilityElement(false)
        label.font = .systemFont(ofSize: 10.5, weight: .medium)
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        label.translatesAutoresizingMaskIntoConstraints = false

        addSubview(iconView)
        addSubview(label)
        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: 19),
            iconView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 6),
            iconView.centerYAnchor.constraint(equalTo: centerYAnchor),
            iconView.widthAnchor.constraint(equalToConstant: 12),
            iconView.heightAnchor.constraint(equalToConstant: 11),
            label.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 3.5),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6.5),
            label.centerYAnchor.constraint(equalTo: centerYAnchor)
        ])
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
        refreshTitleAndColors()
    }

    required init?(coder: NSCoder) { fatalError() }

    static let tintColor = Design.dynamicAlpha(Design.color(0x5C6470, 0xBEC2CC), 0.95, 0.92)
    static let fillColor = Design.dynamicAlpha(Design.color(0xF4F5F8, 0xFFFFFF), 1.0, 0.055)
    static let strokeColor = Design.dynamicAlpha(Design.color(0x000000, 0xFFFFFF), 0.065, 0.095)

    func refreshTitleAndColors() {
        let title = L10n.t("ssh.scope.local", fallback: "本机")
        if label.stringValue != title {
            label.stringValue = title
            invalidateIntrinsicContentSize()
        }
        setAccessibilityLabel(title)
        iconView.contentTintColor = Self.tintColor
        label.textColor = Self.tintColor
    }

    override var intrinsicContentSize: NSSize {
        NSSize(width: 6.0 + 12.0 + 3.5 + ceil(label.intrinsicContentSize.width) + 6.5, height: 19)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshTitleAndColors()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 2 && bounds.height > 2 else { return }
        let outerRect = bounds.insetBy(dx: 0.25, dy: 0.25)
        let path = NSBezierPath(roundedRect: outerRect, xRadius: 5.25, yRadius: 5.25)
        Self.fillColor.setFill()
        path.fill()
        Self.strokeColor.setStroke()
        path.lineWidth = 0.5
        path.stroke()
    }
}

final class CompanionStatusDotView: NSView {
    var state: SshHostState = .online {
        didSet {
            guard oldValue != state else { return }
            needsDisplay = true
        }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 6),
            heightAnchor.constraint(equalToConstant: 6)
        ])
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let color = SshEnvironmentVisuals.statusDotColor(for: state, appearance: effectiveAppearance)
        let dotRect = NSRect(x: 0.25, y: 0.25, width: bounds.width - 0.5, height: bounds.height - 0.5)
        if SshEnvironmentVisuals.isStatusDotFilled(for: state) {
            color.setFill()
            NSBezierPath(ovalIn: dotRect).fill()
        } else {
            color.setStroke()
            let ring = NSBezierPath(ovalIn: dotRect.insetBy(dx: 0.65, dy: 0.65))
            ring.lineWidth = 1.15
            ring.stroke()
        }
    }
}

final class DashboardPage: NSObject {
    var lastLiveQuotaRefreshBannerKey: String = ""
    static let tallBentoExpandThreshold: CGFloat = 322
    static let tallBentoCollapseThreshold: CGFloat = 314

    unowned let app: Assistant
    let view: NSView

    // 顶栏同源环境切换器 + 轻文本占比
    let contextPill = EnvironmentContextPill(style: .headerPill, compact: false, minWidth: 68, maxWidth: 168, height: 26)
    let contextMetaLabel = text("", size: 11.5, weight: .regular, color: .secondaryLabelColor)

    // Hero 账号与 5 桶配额
    let debugPortTitleLabel = text(L10n.t("status.debug_port_missing", fallback: "未开启调试端口"), size: 12.5, weight: .semibold, color: .labelColor)
    let debugPortBodyLabel = text(L10n.t("debug_port_missing.banner_body", fallback: "未带调试端口运行，请安全重启以连接；建议通过 GravityBox 启动 Antigravity。"), size: 11.5, color: Design.secondary, wrap: true)
    let safeRelaunchButton = button(L10n.t("assistant.safe_relaunch_btn", fallback: "安全重启以连接"), target: nil, action: #selector(safeRelaunchAntigravityPressed))
    let debugPortBannerBox: NSBox
    let activeAccountLabel = text(L10n.t("overview.loading_account"), size: 16, weight: .semibold)
    // B02: status/freshness warnings and the mailbox are two separate lines so a warning can
    // never be overwritten by the raw email (and so the badge always matches the visible copy).
    let accountStatusLabel = text("", size: 11, color: Design.secondary, wrap: true)
    let activeEmailLabel = text("", size: 11, color: .secondaryLabelColor, wrap: true)
    let privacyEyeButton: DesignButton
    let tierBadge = TierBadge(L10n.t("overview.tier_pending"), scale: .regular)
    let heroLocalScopeBadge = LocalScopeMicroBadge()
    let heroRemoteHostBadge = SshHostTagBadge(scale: .regular, showStatusDot: true)
    // F04: percentage = remaining quota, so the title carries the "剩余" semantics explicitly.
    let coreQuotaStack = NSStackView()
    let standaloneDivider = divider()
    let standaloneQuotaStack = NSStackView()
    let companionDivider = divider()
    let companionRowsStack = NSStackView()
    let companionMoreButton = DesignInlineButton(title: "", target: nil, action: nil)
    let companionSection = NSStackView()
    var companionFingerprint = ""
    var heroCardBox: NSBox?
    var environmentChangeGeneration: Int = 0
    var metricsContainer: NSView?
    let refreshQuotaButton: QuotaRefreshButton

    // 三磁贴 Bento 磁贴
    let todayTokensMetric = metricValue()
    let todayTokensDetail = metricDetail(L10n.t("overview.metric.total_tokens_placeholder"))
    let todayRequestsMetric = metricValue()
    let todayRequestsDetail = metricDetail(L10n.t("overview.metric.total_requests_placeholder"))
    let usageMetric = metricValue()
    let usageDetail = metricDetail(L10n.t("overview.metric.total_cost_placeholder"))
    var tokenMetricCard: MetricCardBox?
    var costMetricCard: MetricCardBox?
    var requestsMetricCard: MetricCardBox?

    // Bento 双栏数据看板（左侧今日 24h 时段消耗趋势 + 右侧今日活跃模型速览）
    let todayTrendChart = UsageTrendChartView()
    let trendTitleLabel = text(L10n.t("overview.trend.title"), size: 13, weight: .semibold, color: .labelColor)
    let trendDetailLabel = text("", size: 11, color: Design.secondary)
    let todayPeakBadge: NSTextField = {
        let lbl = text(L10n.t("overview.trend.24h_badge"), size: 11.5, weight: .medium, color: Design.secondary)
        lbl.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        return lbl
    }()
    var currentTrendPoints: [UsageTrendChartView.Point] = []
    var hoveredTrendPoint: UsageTrendChartView.Point? = nil
    let rightBentoTitleLabel = text(L10n.t("overview.bento.active_models"), size: 13, weight: .semibold, color: .labelColor)
    let rightBentoCountBadge: NSTextField = {
        let lbl = text(L10n.t("overview.bento.no_calls_badge"), size: 11.5, weight: .medium, color: Design.secondary)
        lbl.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        return lbl
    }()
    let bentoRightStack = NSStackView()
    let bentoRow: NSStackView
    var activeModelDisplayLimit: Int = 2
    var bentoFingerprint = ""

    var metricsKey = ""
    var metricsLoading = false
    var activeRequestEnvId: String? = nil
    var requestGeneration: Int = 0
    var lastMetricsFetchTime: Date = .distantPast
    var lastSuccessfulSummary: [String: Any]?
    var lastRenderedSummary: [String: Any]?
    var cachedSummariesByEnv: [String: [String: Any]] = [:]
    var cachedSummaryFetchTimeByEnv: [String: Date] = [:]
    var activeFetchErrorByEnv: [String: String] = [:]
    var lastRenderedContextKey: String = "all"
    let dataTimestampLabel = text("", size: 11, color: .secondaryLabelColor)
    let usageQualityLabel = text("", size: 11.5, color: .secondaryLabelColor, wrap: true)

    init(app: Assistant) {
        self.app = app
        refreshQuotaButton = QuotaRefreshButton(target: nil, action: #selector(refreshActiveQuota))
        refreshQuotaButton.controlSize = .small
        privacyEyeButton = makePrivacyEyeButton(target: nil, action: #selector(togglePrivacyMask), symbolSize: 13, buttonSize: 22)
        privacyEyeButton.setContentHuggingPriority(.required, for: .horizontal)
        privacyEyeButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        privacyEyeButton.isHidden = true

        let warnTint = accessibleWarningColor()
        let debugIconBox = tintedIconBox(
            size: 28,
            cornerRadius: 7,
            tint: warnTint,
            darkFillAlpha: 0.18,
            lightFillAlpha: 0.11,
            darkBorderAlpha: 0.30,
            lightBorderAlpha: 0.16
        )
        let debugIcon = symbol("exclamationmark.triangle.fill", size: 13.5, color: warnTint)
        debugIcon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
        debugIconBox.addSubview(debugIcon)
        NSLayoutConstraint.activate([
            debugIcon.centerXAnchor.constraint(equalTo: debugIconBox.centerXAnchor),
            debugIcon.centerYAnchor.constraint(equalTo: debugIconBox.centerYAnchor)
        ])
        debugPortTitleLabel.font = .systemFont(ofSize: 13, weight: .semibold)
        debugPortTitleLabel.lineBreakMode = .byTruncatingTail
        debugPortBodyLabel.font = .systemFont(ofSize: 11, weight: .regular)
        debugPortBodyLabel.maximumNumberOfLines = 2
        debugPortBodyLabel.lineBreakMode = .byWordWrapping
        debugPortBodyLabel.usesSingleLineMode = false
        debugPortBodyLabel.cell?.wraps = true
        debugPortBodyLabel.cell?.truncatesLastVisibleLine = true
        debugPortBodyLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        debugPortBodyLabel.setContentCompressionResistancePriority(.required, for: .vertical)
        let debugCopyCol = vertical([debugPortTitleLabel, debugPortBodyLabel], spacing: 2)
        debugCopyCol.alignment = .leading
        debugCopyCol.setContentHuggingPriority(.defaultLow, for: .horizontal)
        debugCopyCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        fillWidth(debugPortBodyLabel, in: debugCopyCol)
        safeRelaunchButton.controlSize = .small
        safeRelaunchButton.font = .systemFont(ofSize: 11.5, weight: .medium)
        safeRelaunchButton.image = NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: nil)
        safeRelaunchButton.imagePosition = .imageLeading
        safeRelaunchButton.setContentHuggingPriority(.required, for: .horizontal)
        safeRelaunchButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        safeRelaunchButton.toolTip = nil
        let debugSpacer = flexibleSpace()
        debugSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let debugRow = horizontal([debugIconBox, debugCopyCol, debugSpacer, safeRelaunchButton], spacing: 10)
        debugRow.alignment = .centerY
        debugRow.heightAnchor.constraint(greaterThanOrEqualToConstant: 32).isActive = true
        let debugBanner = group([debugRow], inset: 14)
        debugBanner.cornerRadius = Design.Radius.card
        debugBanner.borderWidth = 1
        debugBanner.borderColor = Design.dynamicAlpha(warnTint, 0.25, 0.34)
        debugBanner.fillColor = Design.dynamicAlpha(warnTint, 0.06, 0.11)
        debugBanner.isHidden = true
        debugPortBannerBox = debugBanner

        let titleLabel = text(L10n.t("overview.title"), size: 22, weight: .bold)
        titleLabel.identifier = NSUserInterfaceItemIdentifier("page-title")
        titleLabel.setContentHuggingPriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.required, for: .vertical)
        contextMetaLabel.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
        contextMetaLabel.lineBreakMode = .byTruncatingTail
        contextMetaLabel.maximumNumberOfLines = 1
        contextMetaLabel.setContentHuggingPriority(.required, for: .horizontal)
        contextMetaLabel.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
        contextMetaLabel.isHidden = true
        let headerRow = horizontal([titleLabel, contextPill, flexibleSpace(), contextMetaLabel], spacing: 10)
        headerRow.alignment = .centerY
        headerRow.detachesHiddenViews = true
        let stack = vertical([headerRow], spacing: Design.Spacing.standard)

        activeAccountLabel.font = .systemFont(ofSize: 15, weight: .semibold)
        activeAccountLabel.lineBreakMode = .byTruncatingTail
        activeAccountLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        activeAccountLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        accountStatusLabel.maximumNumberOfLines = 1
        accountStatusLabel.lineBreakMode = .byTruncatingTail
        accountStatusLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        accountStatusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        accountStatusLabel.isHidden = true
        enableTextCopy(activeEmailLabel, title: L10n.t("common.copy_full_email"))
        activeEmailLabel.font = .systemFont(ofSize: 11.5, weight: .regular)
        activeEmailLabel.maximumNumberOfLines = 1
        activeEmailLabel.lineBreakMode = .byTruncatingMiddle
        activeEmailLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        activeEmailLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let titleSpacer = flexibleSpace()
        titleSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        heroLocalScopeBadge.isHidden = true
        heroLocalScopeBadge.toolTip = nil
        heroRemoteHostBadge.isHidden = true
        heroRemoteHostBadge.toolTip = nil
        let heroRemoteMaxWidth = heroRemoteHostBadge.widthAnchor.constraint(lessThanOrEqualToConstant: 220)
        heroRemoteMaxWidth.priority = NSLayoutConstraint.Priority(750)
        heroRemoteMaxWidth.isActive = true
        let titleRow = horizontal([activeAccountLabel, tierBadge, heroLocalScopeBadge, heroRemoteHostBadge, privacyEyeButton, titleSpacer], spacing: 6)
        titleRow.alignment = .centerY
        titleRow.detachesHiddenViews = true
        tierBadge.setContentHuggingPriority(.required, for: .horizontal)
        tierBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        let identity = vertical([titleRow, activeEmailLabel, accountStatusLabel], spacing: 4)
        for row in identity.arrangedSubviews { fillWidth(row, in: identity) }
        identity.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let heroActions = horizontal([refreshQuotaButton], spacing: 6)
        heroActions.alignment = .centerY
        let accountTopRow = identityHeader(identity: identity, actions: heroActions)
        coreQuotaStack.orientation = .vertical
        coreQuotaStack.alignment = .leading
        coreQuotaStack.spacing = 9
        coreQuotaStack.detachesHiddenViews = true
        standaloneDivider.isHidden = true
        standaloneQuotaStack.orientation = .vertical
        standaloneQuotaStack.alignment = .leading
        standaloneQuotaStack.spacing = 6
        standaloneQuotaStack.isHidden = true
        standaloneQuotaStack.detachesHiddenViews = true
        Self.syncCoreGroupBars(QuotaPresentation.contract([:]).coreGroups, into: coreQuotaStack, compact: true)
        dataTimestampLabel.isHidden = true
        dataTimestampLabel.setContentHuggingPriority(.required, for: .vertical)
        dataTimestampLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        let quotaSectionStack = vertical([coreQuotaStack, standaloneDivider, standaloneQuotaStack], spacing: 8)
        quotaSectionStack.detachesHiddenViews = true
        for sub in quotaSectionStack.arrangedSubviews { fillWidth(sub, in: quotaSectionStack) }
        quotaSectionStack.setContentHuggingPriority(NSLayoutConstraint.Priority(480), for: .vertical)

        companionRowsStack.orientation = .vertical
        companionRowsStack.alignment = .leading
        companionRowsStack.spacing = 5
        companionRowsStack.detachesHiddenViews = true
        companionMoreButton.isBordered = false
        companionMoreButton.bezelStyle = .inline
        companionMoreButton.controlSize = .small
        companionMoreButton.font = .systemFont(ofSize: 11, weight: .medium)
        companionMoreButton.image = NSImage(systemSymbolName: "chevron.down", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold))
        companionMoreButton.image?.isTemplate = true
        companionMoreButton.imagePosition = .imageTrailing
        companionMoreButton.contentTintColor = Design.blue
        companionMoreButton.toolTip = nil
        companionMoreButton.action = #selector(companionMoreHostsPressed(_:))
        companionMoreButton.setContentHuggingPriority(.required, for: .horizontal)
        companionMoreButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        companionMoreButton.isHidden = true
        companionSection.orientation = .vertical
        companionSection.alignment = .leading
        companionSection.spacing = 6
        companionSection.detachesHiddenViews = true
        companionSection.addArrangedSubview(companionDivider)
        companionSection.addArrangedSubview(companionRowsStack)
        companionSection.addArrangedSubview(companionMoreButton)
        fillWidth(companionDivider, in: companionSection)
        fillWidth(companionRowsStack, in: companionSection)
        companionSection.isHidden = true

        let heroDivider = divider()
        let heroCard = group([accountTopRow, heroDivider, quotaSectionStack, dataTimestampLabel, companionSection], inset: 14, spacing: 8)
        heroCard.wantsLayer = true
        heroCardBox = heroCard
        if let heroInner = groupStack(heroCard) {
            heroInner.distribution = .fill
            heroInner.detachesHiddenViews = true
            heroInner.setCustomSpacing(8, after: accountTopRow)
            heroInner.setCustomSpacing(8, after: heroDivider)
            heroInner.setCustomSpacing(6, after: quotaSectionStack)
            heroInner.setCustomSpacing(8, after: dataTimestampLabel)
        }
        heroCard.cornerRadius = Design.Radius.card
        heroCard.borderWidth = 0.5
        heroCard.borderColor = Design.border
        stack.addArrangedSubview(debugPortBannerBox)
        stack.addArrangedSubview(heroCard)
        usageMetric.allowsDefaultTighteningForTruncation = true
        let token = compactMetric(L10n.t("overview.metric.today_tokens"), value: todayTokensMetric, detail: todayTokensDetail, kind: .tokens)
        let cost = compactMetric(L10n.t("overview.metric.today_cost"), value: usageMetric, detail: usageDetail, kind: .cost)
        let requests = compactMetric(L10n.t("overview.metric.today_requests"), value: todayRequestsMetric, detail: todayRequestsDetail, kind: .requests)
        tokenMetricCard = token as? MetricCardBox
        costMetricCard = cost as? MetricCardBox
        requestsMetricCard = requests as? MetricCardBox
        let metrics = horizontal([token, cost, requests], spacing: 12); metrics.distribution = .fillEqually; metrics.alignment = .top
        metricsContainer = metrics
        for card in [token, cost, requests] {
            card.topAnchor.constraint(equalTo: metrics.topAnchor).isActive = true
            card.bottomAnchor.constraint(equalTo: metrics.bottomAnchor).isActive = true
        }
        usageQualityLabel.isHidden = true
        usageQualityLabel.setContentHuggingPriority(.required, for: .vertical)
        stack.addArrangedSubview(usageQualityLabel)
        stack.addArrangedSubview(metrics)

        // 方案 A：Bento 双栏数据看板
        Self.configureBentoHeaderTitle(trendTitleLabel)
        todayPeakBadge.setContentHuggingPriority(.required, for: .horizontal)
        todayPeakBadge.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let trendSpacer = Self.makeBentoHeaderSpacer()
        let trendHeader = horizontal([trendTitleLabel, trendSpacer, todayPeakBadge], spacing: 6)
        trendHeader.setCustomSpacing(0, after: trendSpacer)
        trendHeader.alignment = .centerY
        trendHeader.heightAnchor.constraint(equalToConstant: 22).isActive = true

        // 保持左右 Bento 顶栏与分割线严格等高对齐，将时段实时读数置于分割线下方图表区顶部
        trendDetailLabel.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
        trendDetailLabel.lineBreakMode = .byTruncatingTail
        trendDetailLabel.maximumNumberOfLines = 1
        trendDetailLabel.setContentHuggingPriority(.required, for: .vertical)
        trendDetailLabel.setContentCompressionResistancePriority(.required, for: .vertical)
        trendDetailLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        // 限制柱图最大高度避免大窗口下柱体拉得过长，余出空间由内置读数与宿主弹性留白平滑消化
        todayTrendChart.useFlexibleHeight(minHeight: 84, maxHeight: 114)
        let trendChartHost = NSView()
        trendChartHost.translatesAutoresizingMaskIntoConstraints = false
        trendChartHost.setContentHuggingPriority(NSLayoutConstraint.Priority(200), for: .vertical)
        trendChartHost.addSubview(todayTrendChart)
        let fillChartH = todayTrendChart.heightAnchor.constraint(equalTo: trendChartHost.heightAnchor)
        // 必须显著低于 viewportMetricRatio(470) / tightQuotaHeight(480) / fitViewport(490)，避免限制柱图最大高度时反向抢占 Bento 高度导致 1-row FREE 无法自动展开 Top 3
        fillChartH.priority = NSLayoutConstraint.Priority(210)
        NSLayoutConstraint.activate([
            trendChartHost.heightAnchor.constraint(greaterThanOrEqualToConstant: 84),
            todayTrendChart.leadingAnchor.constraint(equalTo: trendChartHost.leadingAnchor),
            todayTrendChart.trailingAnchor.constraint(equalTo: trendChartHost.trailingAnchor),
            todayTrendChart.centerYAnchor.constraint(equalTo: trendChartHost.centerYAnchor),
            todayTrendChart.topAnchor.constraint(greaterThanOrEqualTo: trendChartHost.topAnchor),
            todayTrendChart.bottomAnchor.constraint(lessThanOrEqualTo: trendChartHost.bottomAnchor),
            fillChartH
        ])
        let trendDivider = divider()
        let trendCard = group([trendHeader, trendDivider, trendDetailLabel, trendChartHost], inset: 14, spacing: 8)
        if let trendStack = groupStack(trendCard) {
            trendStack.distribution = .fill
            trendStack.detachesHiddenViews = true
            trendStack.setCustomSpacing(4, after: trendDetailLabel)
        }
        trendCard.cornerRadius = Design.Radius.card
        trendCard.borderWidth = 0.5
        trendCard.borderColor = Design.border

        Self.configureBentoHeaderTitle(rightBentoTitleLabel)
        rightBentoCountBadge.setContentHuggingPriority(.required, for: .horizontal)
        rightBentoCountBadge.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let rightSpacer = Self.makeBentoHeaderSpacer()
        let rightHeader = horizontal([rightBentoTitleLabel, rightSpacer, rightBentoCountBadge], spacing: 6)
        rightHeader.setCustomSpacing(0, after: rightSpacer)
        rightHeader.alignment = .centerY
        rightHeader.heightAnchor.constraint(equalToConstant: 22).isActive = true
        bentoRightStack.orientation = .vertical
        bentoRightStack.alignment = .leading
        bentoRightStack.distribution = .fill
        bentoRightStack.spacing = 6
        bentoRightStack.setContentHuggingPriority(NSLayoutConstraint.Priority(200), for: .vertical)
        let rightCard = group([rightHeader, divider(), bentoRightStack], inset: 14, spacing: 8)
        groupStack(rightCard)?.distribution = .fill
        rightCard.cornerRadius = Design.Radius.card
        rightCard.borderWidth = 0.5
        rightCard.borderColor = Design.border

        let bento = BentoRowStackView(views: [trendCard, rightCard])
        bento.orientation = .horizontal
        bento.spacing = 12
        bento.distribution = .fillEqually
        bento.alignment = .top
        bento.setContentHuggingPriority(NSLayoutConstraint.Priority(200), for: .vertical)
        for card in [trendCard, rightCard] {
            card.topAnchor.constraint(equalTo: bento.topAnchor).isActive = true
            card.bottomAnchor.constraint(equalTo: bento.bottomAnchor).isActive = true
        }
        bentoRow = bento
        stack.addArrangedSubview(bento)

        view = dashboardScrollPage(stack, hero: heroCard, metrics: [token, cost, requests], bento: bento)
        super.init()

        todayTrendChart.onHoverPoint = { [weak self] point in
            self?.hoveredTrendPoint = point
            self?.syncTrendDetailLabel()
        }
        if let stickyScroll = view as? StickyHeaderScrollView {
            stickyScroll.onViewportHeightChanged = { [weak self] viewportH in
                self?.syncBentoModelLimitForViewport(viewportH)
            }
        }
        bento.onHeightChanged = { [weak self] height in
            guard let self, height > 1 else { return }
            let nextLimit: Int = (self.activeModelDisplayLimit == 2)
                ? (height >= Self.tallBentoExpandThreshold ? 3 : 2)
                : (height < Self.tallBentoCollapseThreshold ? 2 : 3)
            guard nextLimit != self.activeModelDisplayLimit else { return }
            DispatchQueue.main.async { [weak self] in
                self?.syncBentoModelLimit(forBentoHeight: height)
            }
        }
        refreshQuotaButton.target = self
        privacyEyeButton.target = self
        safeRelaunchButton.target = self
        companionMoreButton.target = self
        contextPill.onSelectScope = { [weak self] scope in
            self?.app.selectOverviewEnvironment(scope.overviewKey)
        }
        safeRelaunchButton.setAccessibilityLabel(L10n.t("assistant.safe_relaunch_btn", fallback: "安全重启 Antigravity 以连接"))
        _ = app.syncDashboardBootstrapAccountsFromCache()
        if let boot = app.cachedDashboardBootstrapSummary {
            if boot["usage"] != nil {
                lastSuccessfulSummary = boot
            }
            renderSummary(boot, isStaleFallback: false, isBootstrapPreview: true)
        }
        update()
    }

    @objc func togglePrivacyMask() {
        app.togglePrivacyMaskAccounts()
    }

    func refreshPrivacyMaskState() {
        applyPrivacyEyeButtonState(privacyEyeButton, masked: app.privacyMaskAccounts, symbolSize: 13, animated: true)
        applyPrivacyFadeTransition(to: [activeAccountLabel, activeEmailLabel, companionRowsStack])
        metricsKey = ""
        companionFingerprint = ""
        let envId = currentOverviewEnvironmentId()
        let activeErr = activeFetchErrorByEnv[envId]
        let hasActiveError = activeErr != nil
        if let cached = cachedSummariesByEnv[envId] ?? scopedLastSuccessfulSummary(for: envId) {
            renderSummary(cached, isStaleFallback: hasActiveError)
        } else if let remote = app.selectedOverviewRemoteSession() {
            renderRemoteHeroSection(remote, preserveErrorBanner: hasActiveError)
            if let rawErr = activeErr {
                applyStandaloneFetchErrorBanner(rawErr)
            }
        } else if let rawErr = activeErr {
            applyStandaloneFetchErrorBanner(rawErr)
        }
    }

    static func configureBentoHeaderTitle(_ label: NSTextField) {
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        label.allowsDefaultTighteningForTruncation = true
        label.cell?.wraps = false
        label.cell?.truncatesLastVisibleLine = true
        label.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        // Keep below .fittingSizeCompression (50) so window.fittingSize.width stays <= 880pt while strictly beating the header spacer (priority 1).
        label.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(49), for: .horizontal)
    }

    static func makeBentoHeaderSpacer() -> NSView {
        let spacer = NSView()
        spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        return spacer
    }

    func estimatedBentoHeight(forViewportHeight viewportH: CGFloat) -> CGFloat {
        let coreRows = coreQuotaStack.isHidden ? 0 : coreQuotaStack.arrangedSubviews.count
        let standaloneRows = standaloneQuotaStack.isHidden ? 0 : standaloneQuotaStack.arrangedSubviews.count
        let coreH: CGFloat = coreRows > 0 ? (CGFloat(coreRows) * 31.5 + CGFloat(max(0, coreRows - 1)) * 9.0) : 0
        let standH: CGFloat = standaloneRows > 0 ? (17.0 + CGFloat(standaloneRows) * 31.5 + CGFloat(max(0, standaloneRows - 1)) * 6.0) : 0
        let quotaH = coreH + standH
        let stampH: CGFloat = dataTimestampLabel.isHidden ? 0 : 20.0
        let statusH: CGFloat = accountStatusLabel.isHidden ? 0 : 18.0
        let companionH: CGFloat
        if companionSection.isHidden {
            companionH = 0
        } else {
            let rowCount = CGFloat(companionRowsStack.arrangedSubviews.count)
            let moreH: CGFloat = companionMoreButton.isHidden ? 0 : 20.0
            companionH = 15.0 + rowCount * 20.0 + max(0, rowCount - 1) * 5.0 + moreH
        }
        let heroH: CGFloat = 81.0 + quotaH + stampH + statusH + companionH
        let kpiH: CGFloat = min(148.0, max(103.0, viewportH * 0.21))
        let qualityH: CGFloat = usageQualityLabel.isHidden ? 0 : 26.0
        let debugBannerH: CGFloat = debugPortBannerBox.isHidden ? 0 : (max(56.0, debugPortBannerBox.bounds.height) + 12.0)
        return viewportH - 44.0 - debugBannerH - qualityH - heroH - kpiH
    }

    func syncBentoModelLimitForViewport(_ viewportH: CGFloat? = nil) {
        let resolvedViewportH = viewportH ?? ((view as? NSScrollView)?.contentView.bounds.height ?? 0)
        guard resolvedViewportH > 100 else { return }
        syncBentoModelLimit(forBentoHeight: estimatedBentoHeight(forViewportHeight: resolvedViewportH))
    }

    func syncBentoModelLimit(forBentoHeight height: CGFloat) {
        guard height > 1 else { return }
        let nextLimit: Int
        if activeModelDisplayLimit == 2 {
            nextLimit = height >= Self.tallBentoExpandThreshold ? 3 : 2
        } else {
            nextLimit = height < Self.tallBentoCollapseThreshold ? 2 : 3
        }
        guard nextLimit != activeModelDisplayLimit else { return }
        activeModelDisplayLimit = nextLimit
        updateReadinessMatrix()
        bentoRightStack.needsLayout = true
    }

    static func makeBentoSubRow(
        title: String,
        copyModelId: String? = nil,
        badgeText: String,
        badgeTint: NSColor,
        subtitle: String,
        trailingText: String,
        trailingTint: NSColor = Design.secondary,
        shareFraction: CGFloat? = nil
    ) -> NSView {
        let nameLabel = text(title, size: 12.5, weight: .semibold, color: .labelColor)
        nameLabel.lineBreakMode = .byTruncatingTail
        nameLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        nameLabel.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        if let copyModelId, !copyModelId.isEmpty {
            enableTextCopy(nameLabel, value: copyModelId, title: L10n.t("overview.copy_model_id"))
        }

        let pill = pillBadge(badgeText, color: badgeTint)
        pill.label.font = .systemFont(ofSize: 9.5, weight: .semibold)
        pill.isHidden = badgeText.isEmpty
        pill.setContentCompressionResistancePriority(.required, for: .horizontal)
        pill.setContentHuggingPriority(.required, for: .horizontal)

        let rightLabel = text(trailingText, size: 11, weight: .semibold, color: trailingTint)
        rightLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        rightLabel.lineBreakMode = .byTruncatingTail
        rightLabel.alignment = .right
        rightLabel.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
        rightLabel.setContentHuggingPriority(.required, for: .horizontal)

        let topRow = horizontal([nameLabel, pill, flexibleSpace(), rightLabel], spacing: 6)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        let subLabel = metricDetail(subtitle)
        subLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)

        var stackItems: [NSView] = [topRow]
        if let shareFraction {
            stackItems.append(BentoShareBarView(fraction: shareFraction))
        }
        stackItems.append(subLabel)

        let rowStack = vertical(stackItems, spacing: 3)
        rowStack.distribution = .equalSpacing
        for item in stackItems { fillWidth(item, in: rowStack) }
        if shareFraction != nil {
            let maxSpread = rowStack.heightAnchor.constraint(lessThanOrEqualToConstant: 52)
            maxSpread.priority = NSLayoutConstraint.Priority(485)
            maxSpread.isActive = true
            let comfortSpread = rowStack.heightAnchor.constraint(equalToConstant: 48)
            comfortSpread.priority = NSLayoutConstraint.Priority(450)
            comfortSpread.isActive = true
        }

        let box = NSView()
        let a11ySummary = [title, badgeText, subtitle, trailingText].filter { !$0.isEmpty }.joined(separator: L10n.shared.isEnglish ? ", " : "，")
        box.setAccessibilityElement(true)
        box.setAccessibilityRole(.group)
        box.setAccessibilityLabel(a11ySummary)
        box.toolTip = nil
        box.translatesAutoresizingMaskIntoConstraints = false
        box.setContentHuggingPriority(NSLayoutConstraint.Priority(200), for: .vertical)
        box.addSubview(rowStack)
        rowStack.translatesAutoresizingMaskIntoConstraints = false
        let comfortTop = rowStack.topAnchor.constraint(greaterThanOrEqualTo: box.topAnchor, constant: 4)
        comfortTop.priority = NSLayoutConstraint.Priority(460)
        let comfortBottom = rowStack.bottomAnchor.constraint(lessThanOrEqualTo: box.bottomAnchor, constant: -4)
        comfortBottom.priority = NSLayoutConstraint.Priority(460)
        NSLayoutConstraint.activate([
            box.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            rowStack.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 2),
            rowStack.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -2),
            rowStack.centerYAnchor.constraint(equalTo: box.centerYAnchor),
            rowStack.topAnchor.constraint(greaterThanOrEqualTo: box.topAnchor, constant: 2),
            rowStack.bottomAnchor.constraint(lessThanOrEqualTo: box.bottomAnchor, constant: -2),
            comfortTop,
            comfortBottom
        ])
        return box
    }
}
