import Cocoa

final class UsagePage: NSObject, NSPopoverDelegate {
    unowned let app: Assistant
    let view: NSView

    let periodSegment = DesignSegmentedControl(
        labels: [
            L10n.t("usage.period.today"),
            L10n.t("usage.period.7d_short"),
            L10n.t("usage.period.30d_short"),
            L10n.t("usage.period.all")
        ],
        trackingMode: .selectOne,
        target: nil,
        action: nil,
        equalWidthSegments: false,
        segmentHorizontalPadding: 9,
        minSegmentWidth: 38
    )
    /// 「更多 ▾」时间胶囊：官方配额周期 / 日历快捷范围 / 自定义日期；顶栏放不下时兼收 4 段常用周期。
    let customRangeButton = UsageCustomTriggerButton()
    /// 「环境 · 账号」合并作用域胶囊：单行顶栏中唯一的范围筛选入口，点开为分组原生菜单。
    let scopeButton = UsageCustomTriggerButton()
    /// 单行顶栏放不下时，4 段常用周期折叠进「更多」胶囊（类似 NSToolbar 溢出）。
    var isPeriodSegmentFolded = false
    var isEvaluatingHeaderFold = false
    private weak var headerRowRef: NSStackView?
    private weak var headerTitleRef: NSView?
    var headerFrameObserver: NSObjectProtocol?
    var customRangePopover: NSPopover?
    var customRangePopoverController: UsageCustomRangePopoverController?
    var remoteSessionsObserver: NSObjectProtocol?
    let environmentPill = EnvironmentContextPill(style: .headerPill, compact: false, minWidth: 68, maxWidth: 180, height: 26)
    let shareNoteLabel = text("", size: 11.5, color: .secondaryLabelColor)
    let accountPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    let contextBarRow: NSStackView
    let historicalEnvNoticeBox = DesignCardBox()
    let historicalEnvNoticeLabel = text("", size: 11.5, color: .secondaryLabelColor, wrap: true)
    let historicalEnvBadge = pillBadge(L10n.t("usage.env.historical_badge", fallback: "历史已归档"), color: Design.blue)
    let readErrorBannerBox = DesignCardBox()
    let readErrorBannerLabel = text("", size: 11.5, weight: .medium, color: accessibleWarningColor(), wrap: true)
    let readErrorRetryButton = DesignButton(title: L10n.t("usage.error.retry"), target: nil, action: #selector(refreshUsage))
    let refreshButton: InlineRefreshButton
    let exportButton = DesignButton(title: L10n.t("usage.export_btn"), target: nil, action: #selector(showExportMenu))

    // 顶部 4 张 KPI 指标卡
    let quotaEstimateButton = DesignDisclosureButton(
        title: L10n.t("usage.quota_est.entry_btn"),
        symbolName: "gauge.with.dots.needle.67percent",
        fallbackSymbolName: "gauge.medium",
        accessibilityHelp: L10n.t("usage.quota_est.entry_tooltip")
    )
    let totalTokensMetric = metricValue()
    let tokensDetail = text(L10n.t("usage.tokens.placeholder"), size: 11, color: .secondaryLabelColor, wrap: true)
    let costTitle = text(L10n.t("usage.section.cost"), size: 12, weight: .semibold)
    let costStatusBadge = pillBadge("", color: accessibleWarningColor())
    let usdMetric = metricValue()
    let usdDetail = text("", size: 11, color: .secondaryLabelColor, wrap: true)
    let cacheRateMetric = metricValue()
    let cacheTrack = UsageCacheTrack()
    let requestDetailsButton = DesignDisclosureButton(
        title: L10n.t("usage.request_details_btn"),
        symbolName: "list.bullet.rectangle.portrait",
        fallbackSymbolName: "doc.text"
    )
    let cacheRateDetail = text("", size: 11, color: .secondaryLabelColor, wrap: true)
    let requestsMetric = metricValue()
    let requestsDetail = text("", size: 10.5, color: Design.secondary, wrap: false)
    let speedMetric = metricValue()
    let speedDetail = text(L10n.t("usage.speed.no_samples"), size: 10.5, color: Design.secondary, wrap: false)
    var requestsSubcardBox: NSView?
    var speedSubcardBox: NSView?

    // 中部可视化图表
    let trendTitleLabel = text(L10n.t("usage.trend_title.today"), size: 11.5, weight: .medium, color: Design.secondary)
    let trendRangeSubtitleLabel = text("", size: 11, color: Design.secondary)
    let trendHoverDetailLabel = text("", size: 11, color: Design.secondary)
    let trendChart = UsageTrendChartView()
    let donutChart = ModelDonutChartView()
    let donutLegendStack = NSStackView()

    // Model summaries share the same card surface as the rest of the application.
    let effortModeSegment = DesignSegmentedControl(
        labels: [L10n.t("usage.model_view.folded"), L10n.t("usage.model_view.by_effort")],
        trackingMode: .selectOne,
        target: nil,
        action: nil,
        compact: true,
        equalWidthSegments: false,
        segmentHorizontalPadding: 12,
        minSegmentWidth: 48
    )
    let modelsBreakdownStack = NSStackView()
    let modelsCountLabel = text("", size: 11.5, color: .secondaryLabelColor)

    let statusSummary = text("", size: 11.5, color: .secondaryLabelColor, wrap: true)
    let footerBox = DesignCardBox()

    var latestReport: [String: Any] = [:]
    var latestReportIdentity: UsageQueryIdentity?
    var logController: UsageLogController?
    var quotaEquivalenceSheet: QuotaEquivalenceSheetController?
    var quotaRefreshSheetPollTimer: Timer?
    var quotaRefreshSheetPollStartedAt: Date?
    var loading = false
    var requestGeneration: Int = 0
    var pendingFilterFetchGeneration: Int = 0
    var pendingFilterFetchWorkItem: DispatchWorkItem?
    var selectedEnvironmentId: String = "all"
    var selectedAccountId: String = "all"
    var selectedPeriodIndex: Int {
        get {
            let seg = periodSegment.selectedSegment
            return seg >= 0 ? min(3, seg) : 4
        }
        set {
            let clamped = max(0, min(periods.count - 1, newValue))
            periodSegment.selectedSegment = clamped < 4 ? clamped : -1
        }
    }
    var customStartDate: String
    var customEndDate: String
    var activeQuotaCycle: UsageQuotaCycleOption?
    var selectedCalendarPreset: CustomDatePreset?
    /// 当从「全部账号」下钻官方配额周期时临时记录原账号范围，切回常用周期时自动恢复。
    var accountIdBeforeQuotaCycle: String?
    /// 当从特定环境范围下钻官方配额周期时临时记录原环境范围，切回常用周期时自动恢复。
    var environmentIdBeforeQuotaCycle: String?
    var rawReadErrorMessage: String?
    var rawReadErrorFallbackPeriod: String?
    var rawReadErrorLastOk: Date?
    var customStartSec: Int? { activeQuotaCycle?.startSec }
    var customEndExclusiveSec: Int? { activeQuotaCycle?.endExclusiveSec }
    var currentPeriod: String { periods[max(0, min(periods.count - 1, selectedPeriodIndex))] }
    var availableEnvironments: [[String: Any]] = []
    var availableAccounts: [[String: Any]] = []
    // E02: 与总览页一致的 15s 节流指纹，避免每次 3s tick 都重拉 usage_summary 并重建图表。
    var metricsKey = ""
    var renderedSnapshotKey = ""
    var lastFallbackRefetchKey = ""
    var restoreScroll = true
    var lastFetchTime: Date = .distantPast
    var lastSuccessfulFetchAt: Date?
    static let snapshotTimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = .current
        f.dateFormat = "HH:mm"
        return f
    }()
    var modelRows: [[String: Any]] = []
    var effortModelRows: [[String: Any]] = []
    var hasThinkingEffortVariants: Bool = false
    var isEffortSplitMode: Bool = false
    let periods = ["today", "7d", "30d", "all", "custom"]
    let palette: [NSColor] = [
        Design.color(0x2563EB, 0x3B82F6),
        Design.color(0x0D9488, 0x2DD4BF),
        Design.color(0x7C3AED, 0xA78BFA),
        Design.color(0xD97706, 0xFBBF24),
        Design.color(0x4F46E5, 0x818CF8),
        Design.color(0xDB2777, 0xF472B6)
    ]

    static let isoDayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    static func isoDayString(from date: Date) -> String {
        isoDayFormatter.string(from: date)
    }

    static func parseIsoDay(_ raw: String) -> Date? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count == 10, let base = isoDayFormatter.date(from: trimmed) else { return nil }
        return base.addingTimeInterval(12 * 3600)
    }

    static func defaultCustomDateRange(reference: Date = Date()) -> (start: String, end: String) {
        let cal = Calendar(identifier: .gregorian)
        let startDate = cal.date(byAdding: .day, value: -6, to: reference) ?? reference
        return (isoDayString(from: startDate), isoDayString(from: reference))
    }

    deinit {
        quotaRefreshSheetPollTimer?.invalidate()
        quotaRefreshSheetPollTimer = nil
        if let remoteSessionsObserver {
            NotificationCenter.default.removeObserver(remoteSessionsObserver)
        }
        if let headerFrameObserver {
            NotificationCenter.default.removeObserver(headerFrameObserver)
        }
    }

    init(app: Assistant) {
        self.app = app
        let defaultRange = Self.defaultCustomDateRange()
        let savedStart = app.usageCustomStartDate.trimmingCharacters(in: .whitespacesAndNewlines)
        let savedEnd = app.usageCustomEndDate.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasValidSaved = Self.parseIsoDay(savedStart) != nil && Self.parseIsoDay(savedEnd) != nil
        self.customStartDate = hasValidSaved ? savedStart : defaultRange.start
        self.customEndDate = hasValidSaved ? savedEnd : defaultRange.end
        if app.usageCustomStartDate != self.customStartDate {
            app.usageCustomStartDate = self.customStartDate
        }
        if app.usageCustomEndDate != self.customEndDate {
            app.usageCustomEndDate = self.customEndDate
        }
        self.isEffortSplitMode = app.usageModelEffortSplit
        let scopeEnv = app.usageFilterScope.rawEnvironmentId
        let legacyEnv = app.usageSelectedEnvironment.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedInitialEnv = (scopeEnv != "all" || legacyEnv.isEmpty) ? scopeEnv : legacyEnv
        self.selectedEnvironmentId = resolvedInitialEnv
        if app.usageFilterScope.rawEnvironmentId != resolvedInitialEnv {
            app.setUsageFilterScope(
                EnvironmentScope(rawEnvironmentId: resolvedInitialEnv),
                persist: false,
                syncOverview: false,
                syncUsagePage: false,
                syncMenuPanel: false
            )
        }
        let initialAcc = app.usageSelectedAccount.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedInitialAcc = (initialAcc.isEmpty || initialAcc == "unattributed") ? "all" : initialAcc
        self.selectedAccountId = normalizedInitialAcc
        if app.usageSelectedAccount != normalizedInitialAcc {
            app.usageSelectedAccount = normalizedInitialAcc
        }
        refreshButton = InlineRefreshButton(
            L10n.t("common.refresh"),
            width: 72,
            target: nil,
            action: #selector(refreshUsage)
        )
        refreshButton.toolTip = nil
        refreshButton.setAccessibilityLabel(L10n.t("common.refresh"))
        refreshButton.setContentHuggingPriority(.required, for: .horizontal)
        refreshButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        exportButton.bezelStyle = .rounded
        exportButton.isBordered = false
        exportButton.font = .systemFont(ofSize: 12, weight: .medium)
        exportButton.controlSize = .regular
        exportButton.toolTip = nil
        exportButton.setAccessibilityLabel(L10n.t("usage.export_btn"))
        exportButton.setContentHuggingPriority(.required, for: .horizontal)
        exportButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        let initialPeriodSeg = max(0, min(periods.count - 1, app.usageSelectedPeriod))
        if app.usageSelectedPeriod != initialPeriodSeg {
            app.usageSelectedPeriod = initialPeriodSeg
        }
        periodSegment.allowsNoSelection = true
        periodSegment.selectedSegment = initialPeriodSeg < 4 ? initialPeriodSeg : -1
        periodSegment.controlSize = .regular
        periodSegment.setAccessibilityLabel(L10n.t("usage.period_a11y"))
        periodSegment.setContentHuggingPriority(.required, for: .horizontal)
        periodSegment.setContentCompressionResistancePriority(.required, for: .horizontal)
        periodSegment.translatesAutoresizingMaskIntoConstraints = false
        periodSegment.heightAnchor.constraint(equalToConstant: UsageCustomTriggerButton.pillHeight).isActive = true

        customRangeButton.identifier = NSUserInterfaceItemIdentifier("usage-custom-range-trigger")
        customRangeButton.title = initialPeriodSeg == 4 ? L10n.t("usage.period.custom") : L10n.t("usage.period.more")
        customRangeButton.isActiveState = (initialPeriodSeg == 4)
        customRangeButton.setAccessibilityLabel(L10n.t("usage.period.more_a11y"))

        scopeButton.identifier = NSUserInterfaceItemIdentifier("usage-scope-trigger")
        scopeButton.iconName = "person.crop.circle"
        scopeButton.title = L10n.t("usage.scope.all_accounts_short")
        scopeButton.toolTip = nil
        scopeButton.setAccessibilityLabel(L10n.t("usage.scope.a11y"))
        scopeButton.maxDisplayWidth = 165
        scopeButton.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        scopeButton.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        scopeButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 76).isActive = true
        scopeButton.widthAnchor.constraint(lessThanOrEqualToConstant: 165).isActive = true
        scopeButton.isHidden = true

        environmentPill.setAccessibilityLabel(L10n.t("usage.env.a11y", fallback: "按环境筛选用量"))

        shareNoteLabel.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
        shareNoteLabel.maximumNumberOfLines = 1
        shareNoteLabel.lineBreakMode = .byTruncatingTail
        shareNoteLabel.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        shareNoteLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        shareNoteLabel.isHidden = true

        accountPopup.controlSize = .regular
        accountPopup.toolTip = nil
        accountPopup.setAccessibilityLabel(L10n.t("usage.account.a11y"))
        accountPopup.setContentHuggingPriority(.required, for: .horizontal)
        accountPopup.setContentCompressionResistancePriority(.required, for: .horizontal)

        effortModeSegment.selectedSegment = isEffortSplitMode ? 1 : 0
        effortModeSegment.controlSize = .small
        effortModeSegment.setAccessibilityLabel(L10n.t("usage.model_view.a11y"))
        effortModeSegment.toolTip = nil
        effortModeSegment.setAccessibilityHelp(L10n.t("usage.model_view.tooltip"))
        effortModeSegment.identifier = NSUserInterfaceItemIdentifier("usage-effort-mode-segment")
        effortModeSegment.setContentHuggingPriority(.required, for: .horizontal)
        effortModeSegment.setContentCompressionResistancePriority(.required, for: .horizontal)
        effortModeSegment.translatesAutoresizingMaskIntoConstraints = false
        effortModeSegment.heightAnchor.constraint(equalToConstant: 24).isActive = true
        effortModeSegment.isHidden = true

        // v1.3.1：环境/账号已合并进单行顶栏的 scopeButton；该栏仅保留为环境胶囊、占比与账号弹出按钮的状态模型宿主，永久隐藏。
        contextBarRow = horizontal([environmentPill, shareNoteLabel, flexibleSpace(), accountPopup], spacing: 8)
        contextBarRow.alignment = .centerY
        contextBarRow.detachesHiddenViews = true
        contextBarRow.identifier = NSUserInterfaceItemIdentifier("usage-context-bar")
        contextBarRow.translatesAutoresizingMaskIntoConstraints = false
        contextBarRow.heightAnchor.constraint(equalToConstant: 28).isActive = true
        contextBarRow.isHidden = true

        let histIcon = symbol("clock.badge.checkmark", size: 13, color: Design.blue)
        histIcon.setContentHuggingPriority(.required, for: .horizontal)
        historicalEnvNoticeLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        historicalEnvNoticeLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        historicalEnvBadge.label.font = .systemFont(ofSize: 10, weight: .semibold)
        historicalEnvBadge.setContentHuggingPriority(.required, for: .horizontal)
        historicalEnvBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        let histRow = horizontal([histIcon, historicalEnvNoticeLabel, flexibleSpace(), historicalEnvBadge], spacing: 8)
        histRow.alignment = .centerY
        historicalEnvNoticeBox.boxType = .custom
        historicalEnvNoticeBox.cornerRadius = 10
        historicalEnvNoticeBox.borderWidth = 0.75
        historicalEnvNoticeBox.borderColor = Design.dynamicAlpha(Design.blue, 0.22, 0.30)
        historicalEnvNoticeBox.fillColor = Design.dynamicAlpha(Design.blue, 0.05, 0.09)
        historicalEnvNoticeBox.enablesHoverHighlight = false
        historicalEnvNoticeBox.addSubview(histRow)
        histRow.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            histRow.leadingAnchor.constraint(equalTo: historicalEnvNoticeBox.leadingAnchor, constant: 12),
            histRow.trailingAnchor.constraint(equalTo: historicalEnvNoticeBox.trailingAnchor, constant: -12),
            histRow.topAnchor.constraint(equalTo: historicalEnvNoticeBox.topAnchor, constant: 9),
            histRow.bottomAnchor.constraint(equalTo: historicalEnvNoticeBox.bottomAnchor, constant: -9)
        ])
        historicalEnvNoticeBox.isHidden = true

        let readErrIcon = symbol("exclamationmark.triangle.fill", size: 12.5, color: accessibleWarningColor())
        readErrIcon.setContentHuggingPriority(.required, for: .horizontal)
        readErrIcon.setContentCompressionResistancePriority(.required, for: .horizontal)
        readErrorBannerLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        readErrorRetryButton.controlSize = .small
        readErrorRetryButton.font = .systemFont(ofSize: 11, weight: .medium)
        readErrorRetryButton.setContentHuggingPriority(.required, for: .horizontal)
        readErrorRetryButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        readErrorRetryButton.identifier = NSUserInterfaceItemIdentifier("usage-read-error-retry-btn")
        let readErrRow = horizontal([readErrIcon, readErrorBannerLabel, flexibleSpace(), readErrorRetryButton], spacing: 8)
        readErrRow.alignment = .centerY
        readErrorBannerBox.boxType = .custom
        readErrorBannerBox.cornerRadius = 10
        readErrorBannerBox.borderWidth = 0.75
        readErrorBannerBox.borderColor = Design.dynamicAlpha(Design.color(0xD97706, 0xF59E0B), 0.30, 0.38)
        readErrorBannerBox.fillColor = Design.dynamicAlpha(Design.color(0xD97706, 0xF59E0B), 0.08, 0.14)
        readErrorBannerBox.enablesHoverHighlight = false
        readErrorBannerBox.identifier = NSUserInterfaceItemIdentifier("usage-read-error-banner")
        readErrorBannerBox.addSubview(readErrRow)
        readErrRow.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            readErrRow.leadingAnchor.constraint(equalTo: readErrorBannerBox.leadingAnchor, constant: 12),
            readErrRow.trailingAnchor.constraint(equalTo: readErrorBannerBox.trailingAnchor, constant: -12),
            readErrRow.topAnchor.constraint(equalTo: readErrorBannerBox.topAnchor, constant: 8),
            readErrRow.bottomAnchor.constraint(equalTo: readErrorBannerBox.bottomAnchor, constant: -8)
        ])
        readErrorBannerBox.isHidden = true

        let titleLabel = text(L10n.t("usage.title"), size: 22, weight: .bold)
        titleLabel.identifier = NSUserInterfaceItemIdentifier("page-title")
        titleLabel.setContentHuggingPriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        let headerSpacer = NSView()
        headerSpacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        headerSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)

        // v1.3.1 单行顶栏：标题 · [环境·账号] [今日|近7天|近30天|全部] [更多] …… [刷新] [导出…]
        let timeCluster = horizontal([periodSegment, customRangeButton], spacing: 6)
        timeCluster.alignment = .centerY
        timeCluster.detachesHiddenViews = true
        timeCluster.identifier = NSUserInterfaceItemIdentifier("usage-time-cluster")
        timeCluster.setContentHuggingPriority(.required, for: .horizontal)
        timeCluster.setContentCompressionResistancePriority(.required, for: .horizontal)

        let filterCluster = horizontal([scopeButton, timeCluster], spacing: 8)
        filterCluster.alignment = .centerY
        filterCluster.detachesHiddenViews = true
        filterCluster.identifier = NSUserInterfaceItemIdentifier("usage-filter-cluster")
        filterCluster.setContentHuggingPriority(.required, for: .horizontal)
        filterCluster.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        let headerActions = horizontal([refreshButton, exportButton], spacing: 8)
        headerActions.alignment = .centerY
        headerActions.setContentHuggingPriority(.required, for: .horizontal)
        headerActions.setContentCompressionResistancePriority(.required, for: .horizontal)

        let headerRow = horizontal([titleLabel, filterCluster, headerSpacer, headerActions], spacing: 10)
        headerRow.alignment = .centerY
        headerRow.detachesHiddenViews = true
        headerRow.identifier = NSUserInterfaceItemIdentifier("usage-page-header")
        headerRow.setCustomSpacing(12, after: titleLabel)
        headerRow.setCustomSpacing(0, after: headerSpacer)

        let root = vertical([headerRow], spacing: Design.Spacing.standard)
        root.detachesHiddenViews = true
        root.addArrangedSubview(historicalEnvNoticeBox)
        root.addArrangedSubview(readErrorBannerBox)
        totalTokensMetric.font = .monospacedDigitSystemFont(ofSize: 30, weight: .semibold)
        trendTitleLabel.alignment = .right
        trendTitleLabel.isHidden = true
        trendRangeSubtitleLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        trendRangeSubtitleLabel.alignment = .right
        trendRangeSubtitleLabel.maximumNumberOfLines = 1
        trendRangeSubtitleLabel.lineBreakMode = .byTruncatingTail
        trendRangeSubtitleLabel.isHidden = true
        trendHoverDetailLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        trendHoverDetailLabel.alignment = .right
        trendHoverDetailLabel.maximumNumberOfLines = 1
        trendHoverDetailLabel.lineBreakMode = .byTruncatingTail
        trendHoverDetailLabel.isHidden = true
        quotaEstimateButton.identifier = NSUserInterfaceItemIdentifier("usage-quota-estimate-btn")
        let trendTitleStack = vertical([quotaEstimateButton, trendTitleLabel, trendRangeSubtitleLabel, trendHoverDetailLabel], spacing: 4)
        trendTitleStack.alignment = .trailing
        trendTitleStack.detachesHiddenViews = true
        trendTitleStack.identifier = NSUserInterfaceItemIdentifier("usage-trend-title-stack")
        trendTitleStack.setContentHuggingPriority(.required, for: .vertical)
        trendTitleStack.setContentCompressionResistancePriority(.required, for: .vertical)
        let tokenTitle = text(L10n.t("usage.section.token_usage"), size: 11, color: Design.secondary)
        tokenTitle.setContentHuggingPriority(.required, for: .horizontal)
        tokenTitle.setContentCompressionResistancePriority(.required, for: .horizontal)
        let trendLeftStack = vertical([tokenTitle, totalTokensMetric, tokensDetail], spacing: 4)
        trendLeftStack.setContentHuggingPriority(.required, for: .vertical)
        let trendHeader = horizontal([trendLeftStack, flexibleSpace(), trendTitleStack])
        trendHeader.alignment = .top

        trendChart.setFixedHeight(86)
        let trend = vertical([trendHeader, trendChart], spacing: 8)
        trend.detachesHiddenViews = true
        fillWidth(trendHeader, in: trend); fillWidth(trendChart, in: trend)
        root.addArrangedSubview(group([trend], inset: 14))
        costTitle.font = .systemFont(ofSize: 13, weight: .semibold)
        costTitle.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        costStatusBadge.label.font = .systemFont(ofSize: 10, weight: .semibold)
        costStatusBadge.isHidden = true
        costStatusBadge.setContentHuggingPriority(.required, for: .horizontal)
        costStatusBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        usdMetric.font = .monospacedDigitSystemFont(ofSize: 24, weight: .semibold)
        usdMetric.setContentCompressionResistancePriority(.required, for: .horizontal)
        donutLegendStack.orientation = .vertical; donutLegendStack.alignment = .leading; donutLegendStack.spacing = 5
        donutLegendStack.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let costHeading = horizontal([costTitle, costStatusBadge, flexibleSpace(), usdMetric], spacing: 6)
        costHeading.alignment = .centerY
        costHeading.detachesHiddenViews = true
        costHeading.heightAnchor.constraint(equalToConstant: 28).isActive = true
        let donutBody = horizontal([donutChart, donutLegendStack], spacing: 10)
        donutBody.alignment = .centerY
        donutBody.distribution = .fill
        donutBody.detachesHiddenViews = true
        donutChart.setContentHuggingPriority(.required, for: .horizontal)
        donutChart.setContentCompressionResistancePriority(.required, for: .horizontal)
        donutLegendStack.translatesAutoresizingMaskIntoConstraints = false
        donutLegendStack.setContentHuggingPriority(NSLayoutConstraint.Priority(100), for: .horizontal)
        donutLegendStack.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let donutBodyHost = NSView()
        donutBodyHost.translatesAutoresizingMaskIntoConstraints = false
        donutBodyHost.setContentHuggingPriority(NSLayoutConstraint.Priority(200), for: .vertical)
        donutBodyHost.addSubview(donutBody)
        let donutBodyTight = donutBodyHost.heightAnchor.constraint(equalTo: donutBody.heightAnchor)
        donutBodyTight.priority = NSLayoutConstraint.Priority(210)
        NSLayoutConstraint.activate([
            donutBody.leadingAnchor.constraint(equalTo: donutBodyHost.leadingAnchor),
            donutBody.trailingAnchor.constraint(equalTo: donutBodyHost.trailingAnchor),
            donutBody.centerYAnchor.constraint(equalTo: donutBodyHost.centerYAnchor),
            donutBody.topAnchor.constraint(greaterThanOrEqualTo: donutBodyHost.topAnchor),
            donutBody.bottomAnchor.constraint(lessThanOrEqualTo: donutBodyHost.bottomAnchor),
            donutBodyTight
        ])
        usdDetail.isHidden = true
        let donutContent = vertical([costHeading, divider(), donutBodyHost, usdDetail], spacing: 12)
        donutContent.detachesHiddenViews = true
        for row in donutContent.arrangedSubviews { fillWidth(row, in: donutContent) }

        cacheRateMetric.font = .monospacedDigitSystemFont(ofSize: 22, weight: .semibold)
        Self.applyRequestsMetricValue(requestsMetric, requests: nil)
        Self.applySpeedMetricValue(speedMetric, tps: nil)
        requestDetailsButton.identifier = NSUserInterfaceItemIdentifier("usage-request-details-btn")
        let requestTitle = text(L10n.t("usage.section.requests_cache"), size: 13, weight: .semibold)
        requestTitle.lineBreakMode = .byTruncatingTail
        requestTitle.allowsDefaultTighteningForTruncation = true
        requestTitle.maximumNumberOfLines = 1
        requestTitle.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
        let requestSpacer = flexibleSpace()
        let requestHeading = horizontal([requestTitle, requestSpacer, requestDetailsButton], spacing: 6)
        requestHeading.setCustomSpacing(0, after: requestSpacer)
        requestHeading.alignment = .centerY
        requestHeading.heightAnchor.constraint(equalToConstant: 28).isActive = true

        let cacheTitle = text(L10n.t("usage.section.cache_hit_rate"), size: 12, weight: .semibold, color: .labelColor)
        cacheTitle.identifier = NSUserInterfaceItemIdentifier("usage-cache-title")
        let cacheLeft = vertical([cacheTitle, cacheRateDetail], spacing: 3)
        let cacheHeading = horizontal([cacheLeft, flexibleSpace(), cacheRateMetric], spacing: 10)
        cacheHeading.alignment = .centerY
        let cacheStats = vertical([cacheHeading, cacheTrack], spacing: 9)
        fillWidth(cacheHeading, in: cacheStats); fillWidth(cacheTrack, in: cacheStats)

        // 当左侧费用卡因 5 行图例变高时，保留右侧首行与左侧图例首行同一 12pt 起跑线，把额外纵向空间放在进度条与下方双列子卡之间
        let cacheFlexGap = NSView()
        cacheFlexGap.translatesAutoresizingMaskIntoConstraints = false
        cacheFlexGap.setContentHuggingPriority(NSLayoutConstraint.Priority(200), for: .vertical)
        cacheFlexGap.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(200), for: .vertical)
        let collapseFlexGap = cacheFlexGap.heightAnchor.constraint(equalToConstant: 0)
        collapseFlexGap.priority = NSLayoutConstraint.Priority(210)
        collapseFlexGap.isActive = true

        func makeEfficiencySubcard(id: String, title: String, metric: NSTextField, detail: NSTextField, leadingInset: CGFloat) -> NSView {
            let titleLabel = text(title, size: 11, weight: .medium, color: Design.secondary)
            titleLabel.cell?.wraps = false
            titleLabel.maximumNumberOfLines = 1
            titleLabel.lineBreakMode = .byTruncatingTail
            titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            metric.cell?.wraps = false
            metric.maximumNumberOfLines = 1
            metric.lineBreakMode = .byTruncatingTail
            metric.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            detail.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
            detail.textColor = Design.secondary
            detail.cell?.wraps = false
            detail.maximumNumberOfLines = 1
            detail.lineBreakMode = .byTruncatingTail
            detail.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            let stack = vertical([titleLabel, metric, detail], spacing: 4)
            stack.setCustomSpacing(5, after: metric)
            fillWidth(titleLabel, in: stack)
            fillWidth(metric, in: stack)
            fillWidth(detail, in: stack)

            let box = NSView()
            box.identifier = NSUserInterfaceItemIdentifier(id)
            box.translatesAutoresizingMaskIntoConstraints = false
            box.setContentHuggingPriority(.required, for: .vertical)
            box.addSubview(stack)
            stack.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                stack.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: leadingInset),
                stack.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -4),
                stack.topAnchor.constraint(equalTo: box.topAnchor, constant: 6),
                stack.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -4)
            ])
            return box
        }

        let requestsSubcard = makeEfficiencySubcard(
            id: "requests-subcard",
            title: L10n.t("usage.section.total_requests"),
            metric: requestsMetric,
            detail: requestsDetail,
            leadingInset: 0
        )
        let speedSubcard = makeEfficiencySubcard(
            id: "speed-subcard",
            title: L10n.t("usage.section.output_speed"),
            metric: speedMetric,
            detail: speedDetail,
            leadingInset: 10
        )
        let subcardSeparator = NSBox()
        subcardSeparator.boxType = .custom
        subcardSeparator.borderWidth = 0
        subcardSeparator.fillColor = Design.border
        subcardSeparator.translatesAutoresizingMaskIntoConstraints = false
        subcardSeparator.widthAnchor.constraint(equalToConstant: 0.75).isActive = true

        let subcardsRow = horizontal([requestsSubcard, subcardSeparator, speedSubcard], spacing: 6)
        subcardsRow.distribution = .fill
        subcardsRow.alignment = .centerY
        subcardsRow.setContentHuggingPriority(.required, for: .vertical)
        requestsSubcard.widthAnchor.constraint(equalTo: speedSubcard.widthAnchor).isActive = true
        requestsSubcard.heightAnchor.constraint(equalTo: speedSubcard.heightAnchor).isActive = true
        subcardSeparator.heightAnchor.constraint(equalTo: requestsSubcard.heightAnchor, constant: -10).isActive = true

        let requestContent = vertical([requestHeading, divider(), cacheStats, cacheFlexGap, divider(), subcardsRow], spacing: 11)
        requestContent.setCustomSpacing(0, after: cacheStats)
        requestContent.detachesHiddenViews = true
        for row in requestContent.arrangedSubviews { fillWidth(row, in: requestContent) }
        let costCard = group([donutContent], inset: 15); let requestCard = group([requestContent], inset: 15); requestCard.identifier = NSUserInterfaceItemIdentifier("requests-cache-card")
        let middle = horizontal([costCard, requestCard], spacing: 12); middle.distribution = .fill; middle.alignment = .top
        costCard.heightAnchor.constraint(equalTo: requestCard.heightAnchor).isActive = true
        costCard.widthAnchor.constraint(equalTo: requestCard.widthAnchor, multiplier: 1.12).isActive = true
        root.addArrangedSubview(middle)
        modelsBreakdownStack.orientation = .vertical; modelsBreakdownStack.alignment = .leading; modelsBreakdownStack.spacing = 10
        modelsBreakdownStack.identifier = NSUserInterfaceItemIdentifier("model-usage-list")
        let breakdownHeader = horizontal([text(L10n.t("usage.section.model_breakdown"), size: 13, weight: .semibold), flexibleSpace(), modelsCountLabel, effortModeSegment], spacing: 10)
        breakdownHeader.identifier = NSUserInterfaceItemIdentifier("usage-breakdown-header")
        breakdownHeader.alignment = .centerY
        breakdownHeader.detachesHiddenViews = true
        let breakdown = vertical([breakdownHeader, modelsBreakdownStack], spacing: 12)
        for row in breakdown.arrangedSubviews { fillWidth(row, in: breakdown) }
        let footerRow = horizontal([statusSummary], spacing: 8)
        footerRow.alignment = .centerY
        footerBox.boxType = .custom
        footerBox.cornerRadius = 10
        footerBox.borderWidth = 0.5
        footerBox.borderColor = Design.border
        footerBox.fillColor = Design.subcard
        footerBox.contentViewMargins = NSSize(width: 12, height: 10)
        footerBox.addSubview(footerRow)
        footerRow.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            footerRow.leadingAnchor.constraint(equalTo: footerBox.leadingAnchor, constant: 12),
            footerRow.trailingAnchor.constraint(equalTo: footerBox.trailingAnchor, constant: -12),
            footerRow.topAnchor.constraint(equalTo: footerBox.topAnchor, constant: 10),
            footerRow.bottomAnchor.constraint(equalTo: footerBox.bottomAnchor, constant: -10)
        ])
        footerBox.isHidden = true
        let breakdownCard = group([breakdown])
        breakdownCard.identifier = NSUserInterfaceItemIdentifier("model-breakdown-card")
        root.addArrangedSubview(breakdownCard); root.addArrangedSubview(footerBox)

        view = scrollPage(root, stickySubHeader: contextBarRow)
        super.init()
        (view as? StickyHeaderScrollView)?.onDidLayout = { [weak self] in
            self?.updateHeaderFold()
        }
        headerRowRef = headerRow
        headerTitleRef = titleLabel
        headerRow.postsFrameChangedNotifications = true
        headerFrameObserver = NotificationCenter.default.addObserver(
            forName: NSView.frameDidChangeNotification,
            object: headerRow,
            queue: .main
        ) { [weak self] _ in
            self?.updateHeaderFold()
        }

        self.requestsSubcardBox = requestsSubcard
        self.speedSubcardBox = speedSubcard

        trendTitleLabel.stringValue = Self.trendTitleForPeriod(periods[initialPeriodSeg])
        let titleClick = NSClickGestureRecognizer(target: self, action: #selector(trendTitleClicked))
        trendTitleLabel.addGestureRecognizer(titleClick)
        syncCustomDateControls()
        exportButton.target = self
        readErrorRetryButton.target = self
        quotaEstimateButton.target = self
        quotaEstimateButton.action = #selector(showQuotaEquivalenceSheet)
        requestDetailsButton.target = self
        requestDetailsButton.action = #selector(showLog)
        customRangeButton.target = self
        customRangeButton.action = #selector(toggleCustomRangePopover)
        scopeButton.target = self
        scopeButton.action = #selector(showScopeMenu)
        accountPopup.target = self
        accountPopup.action = #selector(accountChanged(_:))
        effortModeSegment.target = self
        effortModeSegment.action = #selector(effortModeChanged(_:))
        environmentPill.onSelectScope = { [weak self] scope in
            self?.applyEnvironmentSelection(scope.rawEnvironmentId)
        }
        UsageFilterSupport.syncAccountPopup(
            accountPopup,
            accounts: [],
            cachedAccounts: app.cachedAccounts,
            selectedId: selectedAccountId,
            allTitle: L10n.t("usage.account.all"),
            maxWidth: 210,
            fitsSelectedTitleOnly: true
        )
        accountPopup.toolTip = nil
        refreshEnvironmentContextBarFromCurrentState()
        syncContextBarVisibility()
        func connect(_ view: NSView) { if let control = view as? NSButton, control.target == nil { control.target = self }; for child in view.subviews { connect(child) } }; connect(view)
        refreshButton.target = self
        periodSegment.target = self
        periodSegment.action = #selector(periodChanged(_:))

        remoteSessionsObserver = NotificationCenter.default.addObserver(
            forName: Assistant.remoteSessionsDidChangeNotification,
            object: app,
            queue: .main
        ) { [weak self, weak app] _ in
            guard let self, let _ = app else { return }
            if !self.latestReport.isEmpty {
                self.updateFilterBar(from: self.latestReport)
            } else {
                self.refreshEnvironmentContextBarFromCurrentState()
                self.syncContextBarVisibility()
            }
        }

        fetch()
    }

    func refreshPrivacyMaskState() {
        quotaEquivalenceSheet?.syncPrivacyMaskUI(animated: true)
        applyReadErrorBannerText()
        if !latestReport.isEmpty {
            _ = updateFilterBar(from: latestReport)
        } else {
            _ = UsageFilterSupport.syncAccountPopup(
                accountPopup,
                accounts: availableAccounts,
                cachedAccounts: app.cachedAccounts,
                selectedId: selectedAccountId,
                allTitle: L10n.t("usage.account.all"),
                maxWidth: 210,
                fitsSelectedTitleOnly: true
            )
            refreshEnvironmentContextBarFromCurrentState()
            syncContextBarVisibility()
        }
    }

    func scheduleFilterFetch(debounceMs: Int = 0) {
        pendingFilterFetchWorkItem?.cancel()
        pendingFilterFetchWorkItem = nil
        pendingFilterFetchGeneration &+= 1
        let scheduledGen = pendingFilterFetchGeneration
        // Invalidate any older in-flight fetch immediately and expose loading state
        // right away while deferring heavy IPC + chart work until rapid date stepping settles.
        requestGeneration += 1
        loading = true
        refreshButton.setBusy(true, available: app.reachable)
        exportButton.isEnabled = false
        let work = DispatchWorkItem { [weak self, weak app = self.app] in
            guard let self, let _ = app, scheduledGen == self.pendingFilterFetchGeneration else { return }
            self.pendingFilterFetchWorkItem = nil
            self.fetch(force: false, interruptInFlight: true)
        }
        pendingFilterFetchWorkItem = work
        #if NATIVE_UI_TEST
        DispatchQueue.main.async(execute: work)
        #else
        if debounceMs > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(debounceMs), execute: work)
        } else {
            DispatchQueue.main.async(execute: work)
        }
        #endif
    }

    func applyEnvironmentSelection(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.isEmpty ? "all" : trimmed
        guard normalized != selectedEnvironmentId else { return }
        environmentIdBeforeQuotaCycle = nil
        selectedEnvironmentId = normalized
        let scope = EnvironmentScope(rawEnvironmentId: normalized)
        app.setUsageFilterScope(
            scope,
            persist: true,
            syncOverview: true,
            syncUsagePage: false,
            syncMenuPanel: true
        )
        if activeQuotaCycle != nil {
            reconcileActiveQuotaCycleForCurrentScope()
        }
        refreshEnvironmentContextBarFromCurrentState()
        syncContextBarVisibility()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        scheduleFilterFetch()
    }

    func resolvedEnvironmentPillItems(
        environments: [[String: Any]],
        breakdown: [String: Any]?
    ) -> [EnvironmentContextPill.Item] {
        var baseItems = app.buildContextPillItems(
            includeAll: true,
            includeHistorical: true,
            includeSharePct: true
        )
        var seenIds = Set(baseItems.map(\.id))

        for env in environments {
            let id = ((env["environmentId"] as? String) ?? (env["id"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, !seenIds.contains(id) else { continue }
            let kindStr = ((env["kind"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard kindStr == "ssh" || id.hasPrefix("ssh:") || id.hasPrefix("host:") else { continue }
            seenIds.insert(id)
            let rawHost = ((env["host_label"] as? String)
                ?? (env["hostLabel"] as? String)
                ?? (env["label"] as? String)
                ?? id).trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanHost = SshEnvironmentResolver.cleanHostLabel(rawHost)
            let hostLabel = cleanHost.isEmpty ? id : cleanHost
            let rawState = (env["lifecycleState"] as? String) ?? (env["state"] as? String)
            let state: SshHostState
            if let rawState, !rawState.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                state = SshHostState(rawSessionState: rawState)
            } else if (env["online"] as? Bool) == true {
                state = .online
            } else {
                state = .historicalOnly
            }
            let winCount = state.isOfflineLike ? 0 : ((env["windowCount"] as? Int) ?? (env["window_count"] as? Int) ?? 1)
            baseItems.append(EnvironmentContextPill.Item(
                scope: .remote(environmentId: id),
                hostLabel: hostLabel,
                state: state,
                windowCount: winCount
            ))
        }

        let currentScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        if case .remote(let remoteEnvId) = currentScope, !seenIds.contains(currentScope.rawEnvironmentId) {
            let fallbackHost = SshEnvironmentResolver.cleanHostLabel(remoteEnvId)
            baseItems.append(EnvironmentContextPill.Item(
                scope: currentScope,
                hostLabel: fallbackHost.isEmpty ? remoteEnvId : fallbackHost,
                state: .historicalOnly,
                windowCount: 0
            ))
        }

        let sshItemsCount = max(
            baseItems.filter { $0.kind == .ssh }.count,
            environments.filter { (($0["kind"] as? String) ?? "") == "ssh" || (($0["id"] as? String) ?? "").hasPrefix("ssh:") }.count
        )
        let localSharePct = UsageFilterSupport.localSharePercent(environments: environments, breakdown: breakdown)
        let hasReportShare = !environments.isEmpty || breakdown != nil

        return baseItems.map { item in
            let reportSecondary: String?
            if hasReportShare {
                switch item.kind {
                case .all:
                    reportSecondary = (localSharePct != nil || sshItemsCount > 0) ? "100%" : nil
                case .local:
                    reportSecondary = localSharePct.map { "\($0)%" }
                case .ssh:
                    reportSecondary = UsageFilterSupport.sshSharePercentText(
                        for: item.id,
                        environments: environments,
                        breakdown: breakdown,
                        sshCount: max(1, sshItemsCount)
                    )
                }
            } else {
                reportSecondary = nil
            }
            let resolvedSecondary = reportSecondary ?? item.secondaryText
            guard resolvedSecondary != item.secondaryText else { return item }
            return EnvironmentContextPill.Item(
                scope: item.scope,
                hostLabel: item.hostLabel,
                state: item.state,
                windowCount: item.windowCount,
                email: item.email,
                secondaryText: resolvedSecondary
            )
        }
    }

    @discardableResult
    func refreshEnvironmentContextBarFromCurrentState() -> [EnvironmentContextPill.Item] {
        let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: latestReport)
        let items = resolvedEnvironmentPillItems(environments: availableEnvironments, breakdown: breakdown)
        let selectedScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        environmentPill.update(items: items, selectedScope: selectedScope)

        let sshTokensInBreakdown = breakdown.map { intVal($0, "ssh_tokens", fallback: intVal($0, "sshTokens")) } ?? 0
        let sshPctInBreakdown = breakdown.map { Int(round(doubleVal($0, "ssh_share_pct", fallback: doubleVal($0, "sshSharePct")))) } ?? 0
        let hasPositiveSshShare = sshTokensInBreakdown > 0 || sshPctInBreakdown > 0
        if !environmentPill.isHidden,
           selectedScope == .all,
           hasPositiveSshShare,
           let shareNote = UsageFilterSupport.environmentShareNote(breakdown: breakdown, selectedEnvironmentId: "all") {
            shareNoteLabel.stringValue = shareNote
            shareNoteLabel.isHidden = false
        } else {
            shareNoteLabel.stringValue = ""
            shareNoteLabel.isHidden = true
        }
        return items
    }

    func syncContextBarVisibility() {
        let realAccountIds = Set(
            (accountPopup.menu?.items ?? [])
                .compactMap { $0.representedObject as? String }
                .filter { !$0.isEmpty && $0 != "all" && $0 != "unattributed" }
        )
        let showEnvPill = !environmentPill.isHidden
        let showAccountPopup = realAccountIds.count > 1 || selectedAccountId != "all"
        let showEffortToggle = hasThinkingEffortVariants
        accountPopup.isHidden = !showAccountPopup
        effortModeSegment.isHidden = !showEffortToggle
        // v1.3.1：上下文栏不再显示，环境与账号合并进单行顶栏的 scopeButton。
        if !contextBarRow.isHidden {
            contextBarRow.isHidden = true
            (view as? StickyHeaderScrollView)?.refreshHeaderHeight()
        }
        scopeButton.isHidden = !(showEnvPill || showAccountPopup)
        syncScopeButton()
        updateHeaderFold()
    }

    // MARK: - v1.3.1 合并作用域胶囊（环境 · 账号）

    /// 账号简称：取 @ 前本地部分按 . _ - 切分的第一段；与其他账号第一段重名时退回完整本地部分；最多 10 字符。
    /// 基于账号菜单的显示标题计算，隐私遮挡开启时天然只用到已遮挡文本。
    static func scopeAccountShortLabel(_ title: String, others: [String]) -> String {
        func clip(_ t: String, _ n: Int) -> String { t.count <= n ? t : String(t.prefix(max(1, n - 1))) + "…" }
        func local(_ t: String) -> String {
            let trimmed = t.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let at = trimmed.firstIndex(of: "@") else { return trimmed }
            return String(trimmed[..<at])
        }
        func firstToken(_ t: String) -> String {
            let parts = t.split(whereSeparator: { ".-_".contains($0) })
            return parts.first.map(String.init) ?? t
        }
        let selfLocal = local(title)
        guard title.contains("@") else { return clip(selfLocal, 10) }
        let token = firstToken(selfLocal)
        let clash = others.contains { other in
            other.contains("@") && firstToken(local(other)) == token && local(other) != selfLocal
        }
        return clip(clash || token.isEmpty ? selfLocal : token, 10)
    }

    static func scopeEnvironmentShortLabel(_ title: String) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.count <= 12 ? trimmed : String(trimmed.prefix(11)) + "…"
    }

    func scopeAccountTitles() -> (selected: String?, others: [String]) {
        let items = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all" && id != "unattributed"
        }
        let selected = items.first { ($0.representedObject as? String) == selectedAccountId }?.title
        let others = items.filter { ($0.representedObject as? String) != selectedAccountId }.map(\.title)
        return (selected, others)
    }

    func syncScopeButton() {
        let envVisible = !environmentPill.isHidden
        let titles = scopeAccountTitles()
        let accountShort: String? = (selectedAccountId == "all") ? nil
            : titles.selected.map { Self.scopeAccountShortLabel($0, others: titles.others) }
        let envActive = envVisible && !EnvironmentScope(rawEnvironmentId: selectedEnvironmentId).isAll
        let nextTitle: String
        if envVisible {
            scopeButton.iconName = "square.3.layers.3d"
            let envTitle = Self.scopeEnvironmentShortLabel(environmentPill.displayTitle)
            nextTitle = accountShort.map { "\(envTitle) · \($0)" } ?? envTitle
        } else {
            scopeButton.iconName = "person.crop.circle"
            nextTitle = accountShort ?? L10n.t("usage.scope.all_accounts_short")
        }
        if scopeButton.title != nextTitle { scopeButton.title = nextTitle }
        scopeButton.isActiveState = envActive || selectedAccountId != "all"
        scopeButton.setAccessibilityLabel(L10n.t("usage.scope.a11y"))
        scopeButton.setAccessibilityValue(nextTitle)
    }

    /// 分组原生菜单：「环境」（含各环境 Token 占比）+「账号」，各组当前项打勾。
    func buildScopeMenu() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let envVisible = !environmentPill.isHidden
        let accountVisible = !accountPopup.isHidden
        if envVisible {
            if accountVisible {
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.environment")))
            }
            let envMenu = environmentPill.buildMenu()
            let envItems = envMenu.items
            envMenu.removeAllItems()
            for item in envItems {
                if item.representedObject is String {
                    item.target = self
                    item.action = #selector(scopeEnvironmentItemSelected(_:))
                    item.isEnabled = true
                }
                menu.addItem(item)
            }
        }
        if accountVisible {
            if envVisible {
                menu.addItem(.separator())
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.account")))
            }
            for (idx, source) in (accountPopup.menu?.items ?? []).enumerated() where !source.isSeparatorItem {
                let item = NSMenuItem(title: source.title, action: #selector(scopeAccountItemSelected(_:)), keyEquivalent: "")
                item.target = self
                item.tag = idx
                item.representedObject = source.representedObject
                item.isEnabled = true
                item.state = (accountPopup.indexOfSelectedItem == idx) ? .on : .off
                menu.addItem(item)
            }
        }
        return menu
    }

    @objc func showScopeMenu() {
        let menu = buildScopeMenu()
        guard !menu.items.isEmpty else { return }
        Design.popUpMenu(menu, below: scopeButton)
    }

    @objc func scopeEnvironmentItemSelected(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        environmentPill.selectItem(id: id, notify: true)
        syncScopeButton()
        updateHeaderFold()
    }

    @objc func scopeAccountItemSelected(_ sender: NSMenuItem) {
        guard sender.tag >= 0, sender.tag < accountPopup.numberOfItems else { return }
        accountPopup.selectItem(at: sender.tag)
        accountChanged(accountPopup)
        syncScopeButton()
        updateHeaderFold()
    }

    // MARK: - v1.3.1 单行顶栏自适应折叠

    /// 「更多」胶囊在未折叠状态下应显示的标题与激活态。
    func unfoldedTimeTriggerState() -> (title: String, active: Bool) {
        if currentPeriod == "custom" { return (customRangeButton.title, true) }
        return (L10n.t("usage.period.more"), false)
    }

    func updateHeaderFold() {
        guard !isEvaluatingHeaderFold, let headerRow = headerRowRef, let titleView = headerTitleRef else { return }
        let available = headerRow.bounds.width
        guard available > 1 else { return }
        isEvaluatingHeaderFold = true
        defer { isEvaluatingHeaderFold = false }
        let time = unfoldedTimeTriggerState()
        var need: CGFloat = titleView.intrinsicContentSize.width + 12
        if !scopeButton.isHidden { need += min(165, max(76, scopeButton.intrinsicContentSize.width)) + 8 }
        need += periodSegment.intrinsicContentSize.width + 6
        need += UsageCustomTriggerButton.fittingWidth(title: time.title, active: time.active)
        need += 10 + refreshButton.intrinsicContentSize.width + 8 + exportButton.intrinsicContentSize.width
        let shouldFold = need + 16 > available
        guard shouldFold != isPeriodSegmentFolded else { return }
        isPeriodSegmentFolded = shouldFold
        periodSegment.isHidden = shouldFold
        syncCustomDateControls()
    }

    static func trendTitleForPeriod(_ period: String) -> String {
        switch period {
        case "today": return L10n.t("usage.trend_title.today")
        case "7d": return L10n.t("usage.trend_title.7d")
        case "30d": return L10n.t("usage.trend_title.30d")
        case "all": return L10n.t("usage.trend_title.all")
        case "custom": return L10n.t("usage.trend_title.custom")
        default: return period
        }
    }

    static func optionalPositiveDoubleVal(_ dict: [String: Any], keys: [String]) -> Double? {
        for key in keys {
            if let num = dict[key] as? NSNumber {
                let d = num.doubleValue
                if d.isFinite && d > 0 { return d }
            } else if let str = dict[key] as? String, let d = Double(str), d.isFinite && d > 0 {
                return d
            }
        }
        return nil
    }

    static func applyRequestsMetricValue(_ label: NSTextField, requests: Int?) {
        let mainFont = NSFont.monospacedDigitSystemFont(ofSize: 18, weight: .semibold)
        let unitFont = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        guard let requests else {
            label.font = mainFont
            label.textColor = Design.primary
            label.stringValue = "—"
            return
        }
        let countStr = InterfaceText.formatCompactCount(requests, compactThreshold: 100_000)
        let full = L10n.t("usage.requests.value", ["count": countStr])
        let attr = NSMutableAttributedString(string: full, attributes: [
            .font: mainFont,
            .foregroundColor: Design.primary
        ])
        if let countRange = full.range(of: countStr) {
            let nsCount = NSRange(countRange, in: full)
            if nsCount.location > 0 {
                attr.addAttributes([.font: unitFont, .foregroundColor: Design.secondary], range: NSRange(location: 0, length: nsCount.location))
            }
            let suffixStart = nsCount.location + nsCount.length
            let fullLength = (full as NSString).length
            if suffixStart < fullLength {
                attr.addAttributes([.font: unitFont, .foregroundColor: Design.secondary], range: NSRange(location: suffixStart, length: fullLength - suffixStart))
            }
        }
        label.attributedStringValue = attr
    }

    static func applySpeedMetricValue(_ label: NSTextField, tps: Double?) {
        let mainFont = NSFont.monospacedDigitSystemFont(ofSize: 18, weight: .semibold)
        let unitFont = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        guard let tps, tps.isFinite, tps > 0 else {
            label.font = mainFont
            label.textColor = .tertiaryLabelColor
            label.stringValue = "—"
            return
        }
        let numStr = String(format: "%.1f", locale: Locale(identifier: "en_US_POSIX"), tps)
        let attr = NSMutableAttributedString(string: numStr, attributes: [
            .font: mainFont,
            .foregroundColor: Design.primary
        ])
        attr.append(NSAttributedString(string: " tok/s", attributes: [
            .font: unitFont,
            .foregroundColor: Design.secondary
        ]))
        label.attributedStringValue = attr
    }

    static let maxCustomDateRangeDays = 3660

    enum CustomDateRangeValidation {
        case valid(days: Int)
        case reversed
        case tooLarge(days: Int)
    }

    func customDateRangeValidation() -> CustomDateRangeValidation {
        guard !customStartDate.isEmpty,
              !customEndDate.isEmpty,
              customStartDate <= customEndDate,
              let start = Self.parseIsoDay(customStartDate),
              let end = Self.parseIsoDay(customEndDate) else {
            return .reversed
        }
        let cal = Calendar(identifier: .gregorian)
        let startDay = cal.startOfDay(for: start)
        let endDay = cal.startOfDay(for: end)
        let diff = cal.dateComponents([.day], from: startDay, to: endDay).day ?? 0
        let days = max(1, diff + 1)
        if days > Self.maxCustomDateRangeDays {
            return .tooLarge(days: days)
        }
        return .valid(days: days)
    }

    func isCustomDateRangeValid() -> Bool {
        if activeQuotaCycle != nil, let s = customStartSec, let e = customEndExclusiveSec, e > s {
            return true
        }
        if case .valid = customDateRangeValidation() { return true }
        return false
    }

    func customRangeDayCount() -> Int? {
        if case .valid(let days) = customDateRangeValidation() { return days }
        return nil
    }

    enum CustomDatePreset: Int, CaseIterable {
        case thisWeek = 0
        case lastWeek = 1
        case thisMonth = 2
        case lastMonth = 3
        case thisYear = 4
    }

    static func presetDateRange(
        _ preset: CustomDatePreset,
        now: Date = Date(),
        firstWeekday: Int = Calendar.current.firstWeekday
    ) -> (start: String, end: String) {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = .current
        cal.firstWeekday = firstWeekday
        let today = cal.startOfDay(for: now)
        let weekday = cal.component(.weekday, from: today)
        let weekOffset = (weekday - firstWeekday + 7) % 7
        switch preset {
        case .thisWeek:
            let start = cal.date(byAdding: .day, value: -weekOffset, to: today) ?? today
            return (isoDayString(from: start), isoDayString(from: today))
        case .lastWeek:
            let thisWeekStart = cal.date(byAdding: .day, value: -weekOffset, to: today) ?? today
            let start = cal.date(byAdding: .day, value: -7, to: thisWeekStart) ?? thisWeekStart
            let end = cal.date(byAdding: .day, value: -1, to: thisWeekStart) ?? thisWeekStart
            return (isoDayString(from: start), isoDayString(from: end))
        case .thisMonth:
            let comps = cal.dateComponents([.year, .month], from: today)
            let firstOfMonth = cal.date(from: comps) ?? today
            return (isoDayString(from: firstOfMonth), isoDayString(from: today))
        case .lastMonth:
            let comps = cal.dateComponents([.year, .month], from: today)
            let firstOfCurrent = cal.date(from: comps) ?? today
            let lastOfPrev = cal.date(byAdding: .day, value: -1, to: firstOfCurrent) ?? today
            let prevComps = cal.dateComponents([.year, .month], from: lastOfPrev)
            let firstOfPrev = cal.date(from: prevComps) ?? lastOfPrev
            return (isoDayString(from: firstOfPrev), isoDayString(from: lastOfPrev))
        case .thisYear:
            let comps = cal.dateComponents([.year], from: today)
            let firstOfYear = cal.date(from: DateComponents(year: comps.year, month: 1, day: 1)) ?? today
            return (isoDayString(from: firstOfYear), isoDayString(from: today))
        }
    }

    func matchedCalendarPreset() -> CustomDatePreset? {
        guard activeQuotaCycle == nil else { return nil }
        if let preferred = selectedCalendarPreset {
            let range = Self.presetDateRange(preferred)
            if customStartDate == range.start && customEndDate == range.end {
                return preferred
            }
        }
        for preset in CustomDatePreset.allCases {
            let range = Self.presetDateRange(preset)
            if customStartDate == range.start && customEndDate == range.end {
                return preset
            }
        }
        return nil
    }

    func presetShortTitle(_ preset: CustomDatePreset) -> String {
        switch preset {
        case .thisWeek: return L10n.t("usage.custom.preset.this_week")
        case .lastWeek: return L10n.t("usage.custom.preset.last_week")
        case .thisMonth: return L10n.t("usage.custom.preset.this_month")
        case .lastMonth: return L10n.t("usage.custom.preset.last_month")
        case .thisYear: return L10n.t("usage.custom.preset.this_year")
        }
    }

    struct QuotaCycleContext {
        let options: [UsageQuotaCycleOption]
        let poolEstimateOptions: [UsageQuotaCycleOption]
        let targetAccountId: String?
        let sourceEnvironmentId: String?
        let displayName: String
        let email: String
        let subscriptionTier: String?
    }

    func liveDashboardQuotaSource(matchingEmailLower targetLower: String) -> [String: Any]? {
        let candidates = [
            app.overview?.lastSuccessfulSummary?["accounts"] as? [String: Any],
            app.cachedDashboardBootstrapSummary?["accounts"] as? [String: Any]
        ].compactMap { $0 }
        for cand in candidates {
            let activeEmail = ((cand["activeEmail"] as? String) ?? (cand["email"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let liveEmail = (cand["liveAccountEmail"] as? String ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let matchesEmail = (!activeEmail.isEmpty && activeEmail.lowercased() == targetLower)
                || (activeEmail.isEmpty && !liveEmail.isEmpty && liveEmail.lowercased() == targetLower)
            guard matchesEmail else { continue }
            let contract = QuotaPresentation.contract(cand)
            guard !contract.displayGroups.isEmpty || contract.hasContract else { continue }
            var normalized = cand
            let resolvedEmail = activeEmail.isEmpty ? liveEmail : activeEmail
            if (normalized["email"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               !resolvedEmail.isEmpty {
                normalized["email"] = resolvedEmail
            }
            if (normalized["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               let activeName = (cand["activeName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !activeName.isEmpty {
                normalized["name"] = activeName
            }
            if (normalized["subscription_tier"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let tier = ((cand["activeTier"] as? String) ?? (cand["tier"] as? String) ?? app.statusValue.activeSubscriptionTier)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !tier.isEmpty {
                    normalized["subscription_tier"] = tier
                }
            }
            return normalized
        }
        return nil
    }

    func resolveQuotaCycleContext(now: Date = Date()) -> QuotaCycleContext {
        let explicitAccountFilter: String? = selectedAccountId != "all" ? selectedAccountId : nil
        var targetAccId: String? = explicitAccountFilter
        var sourceEnvId: String? = nil
        var rawQuotaSource: [String: Any]? = nil
        var fallbackName = ""
        var fallbackEmail = ""
        var fallbackTier = ""

        func findSavedAccount(matching idOrEmail: String) -> [String: Any]? {
            let lowered = idOrEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return app.cachedAccounts.first(where: {
                let id = (($0["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let email = (($0["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return id == idOrEmail || (!lowered.isEmpty && email == lowered)
            })
        }

        func findRemoteHostForQuotaCycle(matchingAccountId accId: String?, preferredEnvId: String?) -> CanonicalHostEnvironment? {
            let prefEnv = preferredEnvId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let eligibleHosts = app.canonicalRemoteHosts()
                .filter { host in
                    guard host.state.isLiveOrRecent, !host.rawSession.isEmpty else { return false }
                    let remoteContract = QuotaPresentation.contract(host.rawSession)
                    return !remoteContract.displayGroups.isEmpty || remoteContract.hasContract
                }
                .sorted { lhs, rhs in
                    let lhsPref = !prefEnv.isEmpty && prefEnv != "all" && prefEnv != "local" && lhs.environmentId == prefEnv
                    let rhsPref = !prefEnv.isEmpty && prefEnv != "all" && prefEnv != "local" && rhs.environmentId == prefEnv
                    if lhsPref != rhsPref { return lhsPref }
                    if lhs.state.sortPriority != rhs.state.sortPriority {
                        return lhs.state.sortPriority > rhs.state.sortPriority
                    }
                    return lhs.quotaLastUpdated > rhs.quotaLastUpdated
                }
            if let accId, !accId.isEmpty {
                let explicitSaved = findSavedAccount(matching: accId)
                let explicitEmailLower = ((explicitSaved?["email"] as? String) ?? accId)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .lowercased()
                return eligibleHosts.first { host in
                    let sshEmail = host.email.trimmingCharacters(in: .whitespacesAndNewlines)
                    let sshEmailLower = sshEmail.lowercased()
                    let sshSaved = sshEmail.isEmpty ? nil : findSavedAccount(matching: sshEmail)
                    let sshSavedId = ((sshSaved?["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let matchedLocalId = (host.matchedLocalAccountId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    return accId == sshSavedId
                        || (!matchedLocalId.isEmpty && accId == matchedLocalId)
                        || (!sshEmailLower.isEmpty && explicitEmailLower == sshEmailLower)
                }
            }
            guard !prefEnv.isEmpty, prefEnv != "all", prefEnv != "local" else { return nil }
            return eligibleHosts.first { $0.environmentId == prefEnv }
        }

        if selectedEnvironmentId != "all" && selectedEnvironmentId != "local" {
            if let host = app.canonicalRemoteHosts().first(where: { $0.environmentId == selectedEnvironmentId }),
               !host.rawSession.isEmpty {
                let remoteContract = QuotaPresentation.contract(host.rawSession)
                if !remoteContract.displayGroups.isEmpty || remoteContract.hasContract {
                    let sshEmail = host.email.trimmingCharacters(in: .whitespacesAndNewlines)
                    let sshEmailLower = sshEmail.lowercased()
                    let sshSaved = sshEmail.isEmpty ? nil : findSavedAccount(matching: sshEmail)
                    let sshSavedId = ((sshSaved?["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let explicitSaved = explicitAccountFilter.flatMap { findSavedAccount(matching: $0) }
                    let explicitEmailLower = ((explicitSaved?["email"] as? String) ?? explicitAccountFilter ?? "")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                        .lowercased()

                    // P1-2: Never pair SSH host B's quota percentage with a different explicitly selected account A.
                    let sshMatchesSelectedAccount: Bool
                    if let explicitId = explicitAccountFilter {
                        sshMatchesSelectedAccount = !sshEmailLower.isEmpty
                            && (explicitId == sshSavedId || explicitEmailLower == sshEmailLower)
                    } else {
                        sshMatchesSelectedAccount = true
                    }

                    if sshMatchesSelectedAccount {
                        rawQuotaSource = host.rawSession
                        sourceEnvId = selectedEnvironmentId
                        fallbackName = host.name
                        fallbackEmail = host.email
                        fallbackTier = host.tier
                        if targetAccId == nil {
                            if !sshSavedId.isEmpty {
                                targetAccId = sshSavedId
                            } else if !sshEmail.isEmpty {
                                targetAccId = sshEmail
                            }
                        }
                    }
                }
            }
        }

        if rawQuotaSource == nil {
            let liveEmail = app.statusValue.liveAccountEmail.trimmingCharacters(in: .whitespacesAndNewlines)
            let liveEmailLower = liveEmail.lowercased()
            let matchedLiveSaved = liveEmailLower.isEmpty ? nil : findSavedAccount(matching: liveEmail)

            if let accId = targetAccId {
                let lowered = accId.lowercased()
                if let matched = findSavedAccount(matching: accId) {
                    rawQuotaSource = matched
                } else if !liveEmailLower.isEmpty,
                          lowered == liveEmailLower,
                          matchedLiveSaved == nil,
                          let liveDash = liveDashboardQuotaSource(matchingEmailLower: liveEmailLower) {
                    // D3-2: Unsaved local live account keeps its own dashboard/status quota rather than falling back.
                    rawQuotaSource = liveDash
                    fallbackName = ((liveDash["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    fallbackEmail = liveEmail
                    fallbackTier = ((liveDash["subscription_tier"] as? String) ?? app.statusValue.activeSubscriptionTier)
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                } else if let active = app.resolvedMenuAccount() {
                    let id = ((active["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let email = ((active["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if id == accId || email == lowered {
                        rawQuotaSource = active
                    }
                }
                // D3-1: Drilling into an unsaved SSH account cycle switches selectedEnvironmentId to "all";
                // resolve back against live/recent canonicalRemoteHosts() (preferring environmentIdBeforeQuotaCycle).
                if rawQuotaSource == nil,
                   selectedEnvironmentId == "all",
                   let host = findRemoteHostForQuotaCycle(matchingAccountId: accId, preferredEnvId: environmentIdBeforeQuotaCycle) {
                    rawQuotaSource = host.rawSession
                    sourceEnvId = host.environmentId
                    fallbackName = host.name
                    fallbackEmail = host.email
                    fallbackTier = host.tier
                }
            } else if selectedEnvironmentId == "all",
                      let prefEnv = environmentIdBeforeQuotaCycle,
                      !prefEnv.isEmpty,
                      prefEnv != "all",
                      prefEnv != "local",
                      let host = findRemoteHostForQuotaCycle(matchingAccountId: nil, preferredEnvId: prefEnv) {
                rawQuotaSource = host.rawSession
                sourceEnvId = host.environmentId
                fallbackName = host.name
                fallbackEmail = host.email
                fallbackTier = host.tier
                let sshEmail = host.email.trimmingCharacters(in: .whitespacesAndNewlines)
                let sshSavedId = sshEmail.isEmpty ? "" : ((findSavedAccount(matching: sshEmail)?["id"] as? String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !sshSavedId.isEmpty {
                    targetAccId = sshSavedId
                } else if !sshEmail.isEmpty {
                    targetAccId = sshEmail
                }
            } else if !liveEmailLower.isEmpty, matchedLiveSaved == nil {
                // D3-2: Local live account is not saved; do not misattribute cachedAccounts.first via resolvedMenuAccount().
                targetAccId = liveEmail
                fallbackEmail = liveEmail
                fallbackTier = app.statusValue.activeSubscriptionTier.trimmingCharacters(in: .whitespacesAndNewlines)
                if let liveDash = liveDashboardQuotaSource(matchingEmailLower: liveEmailLower) {
                    rawQuotaSource = liveDash
                    fallbackName = ((liveDash["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let dashTier = (liveDash["subscription_tier"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    if !dashTier.isEmpty { fallbackTier = dashTier }
                }
            } else {
                if let active = app.resolvedMenuAccount() {
                    rawQuotaSource = active
                    let id = ((active["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let email = ((active["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    targetAccId = !id.isEmpty ? id : (!email.isEmpty ? email : nil)
                } else if !app.activeAccountId.isEmpty,
                          let matched = app.cachedAccounts.first(where: { ($0["id"] as? String) == app.activeAccountId }) {
                    rawQuotaSource = matched
                    targetAccId = app.activeAccountId
                } else if let firstAcc = app.cachedAccounts.first {
                    rawQuotaSource = firstAcc
                    targetAccId = (firstAcc["id"] as? String) ?? (firstAcc["email"] as? String)
                }
            }
        }

        let contract = rawQuotaSource.map { QuotaPresentation.contract($0) }
        let options = UsageQuotaCycleCatalog.buildOptions(
            contract: contract,
            targetAccountId: targetAccId,
            now: now,
            separateFamilies: false
        )
        let poolEstimateOptions = UsageQuotaCycleCatalog.buildOptions(
            contract: contract,
            targetAccountId: targetAccId,
            now: now,
            separateFamilies: true
        )
        let rawName = ((rawQuotaSource?["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawEmail = ((rawQuotaSource?["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawTier = ((rawQuotaSource?["subscription_tier"] as? String) ?? (rawQuotaSource?["tier"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = rawName.isEmpty ? fallbackName : rawName
        let email = rawEmail.isEmpty ? fallbackEmail : rawEmail
        let normalizedTier = AccountIdentity.normalizeTier(rawTier.isEmpty ? fallbackTier : rawTier)
        return QuotaCycleContext(
            options: options,
            poolEstimateOptions: poolEstimateOptions,
            targetAccountId: targetAccId,
            sourceEnvironmentId: sourceEnvId,
            displayName: displayName,
            email: email,
            subscriptionTier: normalizedTier.isEmpty ? nil : normalizedTier
        )
    }

    func reconcileActiveQuotaCycleForCurrentScope() {
        guard let current = activeQuotaCycle else { return }
        let ctx = resolveQuotaCycleContext()
        if selectedAccountId == "all" && ctx.sourceEnvironmentId == nil {
            activeQuotaCycle = nil
            syncCustomDateControls()
            return
        }
        let matched = ctx.poolEstimateOptions.first(where: { $0.id == current.id && $0.isAvailable })
            ?? ctx.options.first(where: { $0.id == current.id && $0.isAvailable })
            ?? ctx.options.first(where: { $0.window == current.window && $0.isAvailable })
            ?? ctx.poolEstimateOptions.first(where: { $0.window == current.window && $0.isAvailable })
        if let matched, matched.targetAccountId == ctx.targetAccountId {
            activeQuotaCycle = matched
            if let s = matched.startSec, let e = matched.endExclusiveSec {
                customStartDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(s)))
                customEndDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(max(s, e - 1))))
            }
        } else {
            activeQuotaCycle = nil
        }
        syncCustomDateControls()
    }

    func resolveQuotaCycleCatalog(now: Date = Date()) -> [UsageQuotaCycleOption] {
        resolveQuotaCycleContext(now: now).options
    }

    @objc func showQuotaEquivalenceSheet() {
        guard let window = app.window, window.activeSheetWindow == nil else { return }
        dismissCustomRangePopover()
        let ctx = resolveQuotaCycleContext()
        let controller = QuotaEquivalenceSheetController(
            app: app,
            cycleOptions: ctx.poolEstimateOptions,
            targetAccountId: ctx.targetAccountId,
            accountDisplayName: ctx.displayName,
            accountEmail: ctx.email,
            subscriptionTier: ctx.subscriptionTier,
            onInspectCycle: { [weak self] option in
                self?.applyQuotaCycleOption(option)
            },
            onRequestRefreshQuota: { [weak self] in
                self?.requestQuotaRefreshFromEstimateSheet()
            },
            onRebuildForLocaleChange: { [weak self] in
                self?.resolveQuotaCycleContext().poolEstimateOptions
            }
        )
        quotaEquivalenceSheet = controller
        controller.show(in: window) { [weak self, weak controller] in
            guard let self, let controller else { return }
            if self.quotaEquivalenceSheet === controller {
                self.quotaRefreshSheetPollTimer?.invalidate()
                self.quotaRefreshSheetPollTimer = nil
                self.quotaRefreshSheetPollStartedAt = nil
                self.quotaEquivalenceSheet = nil
            }
        }
    }

    func requestQuotaRefreshFromEstimateSheet() {
        guard let sheetCtrl = quotaEquivalenceSheet, app.reachable else { return }
        sheetCtrl.setQuotaRefreshing(true)
        let currentCtx = resolveQuotaCycleContext()
        if let sourceEnvId = currentCtx.sourceEnvironmentId,
           sourceEnvId != "all",
           sourceEnvId != "local" {
            app.refreshRemoteQuota(environmentId: sourceEnvId, onError: { [weak self, weak sheetCtrl] errMsg in
                let finish = {
                    guard let self, let sheetCtrl, self.quotaEquivalenceSheet === sheetCtrl else { return }
                    let refreshed = self.resolveQuotaCycleContext()
                    sheetCtrl.setQuotaRefreshing(false)
                    sheetCtrl.setQuotaRefreshError(errMsg)
                    sheetCtrl.reload(
                        cycleOptions: refreshed.poolEstimateOptions,
                        targetAccountId: refreshed.targetAccountId,
                        accountDisplayName: refreshed.displayName,
                        accountEmail: refreshed.email,
                        subscriptionTier: refreshed.subscriptionTier
                    )
                }
                if Thread.isMainThread { finish() } else { DispatchQueue.main.async(execute: finish) }
            })
            return
        }
        if let targetId = currentCtx.targetAccountId,
           !targetId.isEmpty,
           app.cachedAccounts.contains(where: { ($0["id"] as? String) == targetId }) {
            app.refreshSingleAccountQuota(id: targetId) { [weak self, weak sheetCtrl] response in
                let finish = {
                    guard let self, let sheetCtrl, self.quotaEquivalenceSheet === sheetCtrl else { return }
                    let errMsg: String?
                    switch response {
                    case .failure(let error):
                        errMsg = error.localizedDescription
                    case .success(let value):
                        if value["standbyDeferred"] as? Bool == true {
                            let notice = (value["notice"] as? String ?? value["message"] as? String)?
                                .trimmingCharacters(in: .whitespacesAndNewlines)
                            errMsg = (notice?.isEmpty == false) ? notice : nil
                        } else {
                            let accErr = (value["account"] as? [String: Any])?["quota_refresh_error"] as? String
                            let cleaned = accErr?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                            errMsg = cleaned.isEmpty ? nil : cleaned
                        }
                    }
                    let refreshed = self.resolveQuotaCycleContext()
                    sheetCtrl.setQuotaRefreshing(false)
                    sheetCtrl.setQuotaRefreshError(errMsg)
                    sheetCtrl.reload(
                        cycleOptions: refreshed.poolEstimateOptions,
                        targetAccountId: refreshed.targetAccountId,
                        accountDisplayName: refreshed.displayName,
                        accountEmail: refreshed.email,
                        subscriptionTier: refreshed.subscriptionTier
                    )
                }
                if Thread.isMainThread { finish() } else { DispatchQueue.main.async(execute: finish) }
            }
            return
        }
        if !app.quotaRefreshing && app.pendingAccountTaskId != nil {
            sheetCtrl.setQuotaRefreshing(false)
            sheetCtrl.setQuotaRefreshError(L10n.t("assistant_account.refresh_in_progress"))
            return
        }
        app.refreshAccountQuotas()
        quotaRefreshSheetPollTimer?.invalidate()
        quotaRefreshSheetPollStartedAt = Date()
        let timer = Timer(timeInterval: 0.35, repeats: true) { [weak self, weak sheetCtrl, weak app = self.app] t in
            guard let self, let sheetCtrl, let app else {
                t.invalidate()
                return
            }
            guard self.quotaEquivalenceSheet === sheetCtrl else {
                t.invalidate()
                self.quotaRefreshSheetPollTimer = nil
                self.quotaRefreshSheetPollStartedAt = nil
                return
            }
            let elapsed = self.quotaRefreshSheetPollStartedAt.map { Date().timeIntervalSince($0) } ?? 0
            if !app.quotaRefreshing || elapsed >= 45 {
                let refreshErr: String? = app.quotaRefreshError ?? (elapsed >= 45 ? L10n.t("assistant_account.refresh_task_missing") : nil)
                t.invalidate()
                self.quotaRefreshSheetPollTimer = nil
                self.quotaRefreshSheetPollStartedAt = nil
                app.fetchAccountList(notifyPage: false) { [weak self, weak sheetCtrl, weak app] _ in
                    guard let self, let sheetCtrl, app != nil, self.quotaEquivalenceSheet === sheetCtrl else { return }
                    let refreshed = self.resolveQuotaCycleContext()
                    sheetCtrl.setQuotaRefreshing(false)
                    sheetCtrl.setQuotaRefreshError(refreshErr)
                    sheetCtrl.reload(
                        cycleOptions: refreshed.poolEstimateOptions,
                        targetAccountId: refreshed.targetAccountId,
                        accountDisplayName: refreshed.displayName,
                        accountEmail: refreshed.email,
                        subscriptionTier: refreshed.subscriptionTier
                    )
                }
            }
        }
        quotaRefreshSheetPollTimer = timer
        RunLoop.main.add(timer, forMode: .common)
        RunLoop.main.add(timer, forMode: .eventTracking)
    }

    func dismissCustomRangePopover(restoreFocus: Bool = false) {
        if let pop = customRangePopover, pop.isShown {
            pop.performClose(nil)
        }
        customRangePopover = nil
        customRangePopoverController = nil
        if restoreFocus {
            customRangeButton.window?.makeFirstResponder(customRangeButton)
        }
    }

    func popoverDidClose(_ notification: Notification) {
        if (notification.object as? NSPopover) === customRangePopover {
            customRangePopover = nil
            customRangePopoverController = nil
        }
    }

    @objc func toggleCustomRangePopover() {
        if let pop = customRangePopover, pop.isShown {
            dismissCustomRangePopover()
            return
        }
        openCustomRangePopover()
    }

    @objc func trendTitleClicked() {
        guard currentPeriod == "custom" else { return }
        openCustomRangePopover()
    }

    func openCustomRangePopover() {
        dismissCustomRangePopover()
        let options = resolveQuotaCycleCatalog()
        let controller = UsageCustomRangePopoverController(
            startDate: customStartDate,
            endDate: customEndDate,
            cycleOptions: options,
            activeCycleId: currentPeriod == "custom" ? activeQuotaCycle?.id : nil,
            activeCalendarPreset: currentPeriod == "custom" ? matchedCalendarPreset() : nil
        )
        controller.onSelectCycle = { [weak self] option in
            self?.applyQuotaCycleOption(option)
        }
        controller.onSelectPreset = { [weak self] preset in
            self?.applyCustomDatePreset(preset)
        }
        controller.onApplyDates = { [weak self] start, end in
            self?.applyCustomDateRange(startDate: start, endDate: end)
        }
        controller.onDismiss = { [weak self] in
            self?.dismissCustomRangePopover(restoreFocus: true)
        }
        controller.activeCommonPeriodIndex = currentPeriod == "custom" ? nil : selectedPeriodIndex
        if isPeriodSegmentFolded {
            controller.commonPeriodTitles = ["today", "7d", "30d", "all"].map { L10n.t("usage.custom.common.\($0)") }
            controller.onSelectCommonPeriod = { [weak self] idx in
                guard let self else { return }
                self.dismissCustomRangePopover()
                self.periodSegment.selectedSegment = idx
                self.periodChanged(self.periodSegment)
            }
        }

        controller.loadViewIfNeeded()
        let popover = NSPopover()
        popover.behavior = .transient
        popover.animates = Design.shouldAnimate(in: customRangeButton)
        popover.delegate = self
        popover.contentViewController = controller
        customRangePopover = popover
        customRangePopoverController = controller
        popover.show(relativeTo: customRangeButton.bounds, of: customRangeButton, preferredEdge: .maxY)
    }

    func restoreScopeBeforeQuotaCycleIfNeeded() {
        var didChangeScope = false
        if let previousAcc = accountIdBeforeQuotaCycle {
            accountIdBeforeQuotaCycle = nil
            if selectedAccountId != previousAcc {
                selectedAccountId = previousAcc
                app.usageSelectedAccount = previousAcc
                _ = UsageFilterSupport.syncAccountPopup(
                    accountPopup,
                    accounts: availableAccounts,
                    cachedAccounts: app.cachedAccounts,
                    selectedId: selectedAccountId,
                    allTitle: L10n.t("usage.account.all"),
                    maxWidth: 210,
                    fitsSelectedTitleOnly: true
                )
                didChangeScope = true
            }
        }
        if let previousEnv = environmentIdBeforeQuotaCycle {
            environmentIdBeforeQuotaCycle = nil
            if selectedEnvironmentId != previousEnv {
                selectedEnvironmentId = previousEnv
                app.setUsageFilterScope(
                    EnvironmentScope(rawEnvironmentId: previousEnv),
                    persist: false,
                    syncOverview: false,
                    syncUsagePage: false,
                    syncMenuPanel: true
                )
                refreshEnvironmentContextBarFromCurrentState()
                didChangeScope = true
            }
        }
        if didChangeScope {
            syncContextBarVisibility()
        }
    }

    func applyQuotaCycleOption(_ option: UsageQuotaCycleOption) {
        guard option.isAvailable, let sSec = option.startSec, let eSec = option.endExclusiveSec, eSec > sSec else {
            return
        }
        dismissCustomRangePopover()
        var scopeChanged = false
        if selectedEnvironmentId != "all" {
            if environmentIdBeforeQuotaCycle == nil {
                environmentIdBeforeQuotaCycle = selectedEnvironmentId
            }
            selectedEnvironmentId = "all"
            app.setUsageFilterScope(
                .all,
                persist: false,
                syncOverview: false,
                syncUsagePage: false,
                syncMenuPanel: true
            )
            refreshEnvironmentContextBarFromCurrentState()
            scopeChanged = true
        }
        if selectedAccountId == "all", let targetAcc = option.targetAccountId, !targetAcc.isEmpty {
            if accountIdBeforeQuotaCycle == nil {
                accountIdBeforeQuotaCycle = "all"
            }
            selectedAccountId = targetAcc
            _ = UsageFilterSupport.syncAccountPopup(
                accountPopup,
                accounts: availableAccounts,
                cachedAccounts: app.cachedAccounts,
                selectedId: selectedAccountId,
                allTitle: L10n.t("usage.account.all"),
                maxWidth: 210,
                fitsSelectedTitleOnly: true
            )
            scopeChanged = true
        }
        if scopeChanged {
            syncContextBarVisibility()
        }
        activeQuotaCycle = option
        selectedCalendarPreset = nil
        selectedPeriodIndex = 4
        app.usageSelectedPeriod = 4
        periodSegment.selectedSegment = -1
        customStartDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(sSec)))
        customEndDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(max(sSec, eSec - 1))))
        app.usageCustomStartDate = customStartDate
        app.usageCustomEndDate = customEndDate
        syncCustomDateControls()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        scheduleFilterFetch()
    }

    func applyCustomDatePreset(_ preset: CustomDatePreset) {
        let range = Self.presetDateRange(preset)
        applyCustomDateRange(startDate: range.start, endDate: range.end, selectedPreset: preset)
    }

    func applyCustomDateRange(startDate: String, endDate: String, selectedPreset: CustomDatePreset? = nil) {
        dismissCustomRangePopover()
        activeQuotaCycle = nil
        selectedCalendarPreset = selectedPreset
        restoreScopeBeforeQuotaCycleIfNeeded()
        customStartDate = startDate
        customEndDate = endDate
        app.usageCustomStartDate = customStartDate
        app.usageCustomEndDate = customEndDate
        selectedPeriodIndex = 4
        app.usageSelectedPeriod = 4
        periodSegment.selectedSegment = -1
        syncCustomDateControls()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        if !isCustomDateRangeValid() {
            pendingFilterFetchWorkItem?.cancel()
            pendingFilterFetchWorkItem = nil
            pendingFilterFetchGeneration &+= 1
            requestGeneration += 1
            loading = false
            refreshButton.setBusy(false, available: app.reachable)
            syncExportButtonState(for: "custom", environmentId: selectedEnvironmentId, accountId: selectedAccountId)
            return
        }
        scheduleFilterFetch()
    }

    func syncCustomDateControls() {
        let isCustom = (currentPeriod == "custom")
        customRangeButton.isActiveState = isCustom
        customRangeButton.iconName = (isCustom && activeQuotaCycle != nil) ? "timer" : "calendar"
        if isCustom {
            trendTitleLabel.isHidden = false
            if let cyc = activeQuotaCycle {
                customRangeButton.title = cyc.buttonShortTitle
                trendTitleLabel.stringValue = cyc.trendTitle
                let parts = [
                    cyc.rangeSummaryText,
                    cyc.countdownText,
                    cyc.familyKey != "all" ? L10n.t("usage.custom.cycle.all_models_note") : ""
                ].filter { !$0.isEmpty }
                trendRangeSubtitleLabel.stringValue = parts.joined(separator: " · ")
                trendRangeSubtitleLabel.isHidden = trendRangeSubtitleLabel.stringValue.isEmpty
            } else {
                if let preset = matchedCalendarPreset() {
                    customRangeButton.title = presetShortTitle(preset)
                } else {
                    customRangeButton.title = L10n.t("usage.period.custom")
                }
                trendTitleLabel.stringValue = Self.trendTitleForPeriod("custom")
                if let days = customRangeDayCount() {
                    let countStr = days == 1
                        ? L10n.t("usage.custom.single_day")
                        : L10n.t("usage.custom.days_count", ["days": days])
                    trendRangeSubtitleLabel.stringValue = "\(customStartDate) → \(customEndDate) · \(countStr)"
                    trendRangeSubtitleLabel.isHidden = false
                } else {
                    trendRangeSubtitleLabel.stringValue = ""
                    trendRangeSubtitleLabel.isHidden = true
                }
            }
            requestDetailsButton.isEnabled = isCustomDateRangeValid()
        } else {
            dismissCustomRangePopover()
            customRangeButton.title = isPeriodSegmentFolded
                ? L10n.t("usage.period.\(currentPeriod)")
                : L10n.t("usage.period.more")
            trendTitleLabel.stringValue = Self.trendTitleForPeriod(currentPeriod)
            trendTitleLabel.isHidden = true
            trendRangeSubtitleLabel.stringValue = ""
            trendRangeSubtitleLabel.isHidden = true
            requestDetailsButton.isEnabled = true
        }
        updateHeaderFold()
    }

    func syncTrendHoverDetail(_ point: UsageTrendChartView.Point?) {
        guard let point else {
            trendHoverDetailLabel.stringValue = ""
            trendHoverDetailLabel.isHidden = true
            return
        }
        if point.isFuture {
            trendHoverDetailLabel.stringValue = L10n.t(
                "menu_panel.hover.future",
                ["label": point.tooltipLabel],
                fallback: "\(point.tooltipLabel) · 尚未到达"
            )
        } else {
            let tokens = InterfaceText.formatCompactTokens(point.tokens, formatSmallWithLocale: true)
            trendHoverDetailLabel.stringValue = L10n.t(
                "menu_panel.hover.tokens",
                ["label": point.tooltipLabel, "tokens": tokens],
                fallback: "\(point.tooltipLabel) · \(tokens) Token"
            )
        }
        trendHoverDetailLabel.isHidden = false
    }
    func applyExternalFilter(period: Int? = nil, environmentId: String? = nil) {
        if let period {
            let clamped = max(0, min(periods.count - 1, period))
            selectedPeriodIndex = clamped
            periodSegment.selectedSegment = clamped < 4 ? clamped : -1
            if clamped < 4 {
                activeQuotaCycle = nil
                restoreScopeBeforeQuotaCycleIfNeeded()
            }
            app.usageSelectedPeriod = clamped
            syncCustomDateControls()
        }
        if let environmentId {
            let trimmed = environmentId.trimmingCharacters(in: .whitespacesAndNewlines)
            let normalized = trimmed.isEmpty ? "all" : trimmed
            if normalized != selectedEnvironmentId {
                environmentIdBeforeQuotaCycle = nil
            }
            selectedEnvironmentId = normalized
            let scope = EnvironmentScope(rawEnvironmentId: normalized)
            if app.usageFilterScope != scope || app.usageSelectedEnvironment != normalized {
                app.setUsageFilterScope(
                    scope,
                    persist: false,
                    syncOverview: false,
                    syncUsagePage: false,
                    syncMenuPanel: true
                )
            }
            if activeQuotaCycle != nil {
                reconcileActiveQuotaCycleForCurrentScope()
            }
            refreshEnvironmentContextBarFromCurrentState()
            syncContextBarVisibility()
        }
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        fetch(force: false, interruptInFlight: true)
    }

    @objc func periodChanged(_ sender: DesignSegmentedControl) {
        let segIdx = max(0, min(3, sender.selectedSegment))
        selectedPeriodIndex = segIdx
        activeQuotaCycle = nil
        restoreScopeBeforeQuotaCycleIfNeeded()
        app.usageSelectedPeriod = segIdx
        syncCustomDateControls()
        lastFallbackRefetchKey = ""
        scheduleFilterFetch()
    }

    @objc func effortModeChanged(_ sender: DesignSegmentedControl) {
        let split = sender.selectedSegment == 1
        guard split != isEffortSplitMode else { return }
        isEffortSplitMode = split
        app.usageModelEffortSplit = split
        guard !latestReport.isEmpty else { return }
        let summary = latestReport["summary"] as? [String: Any] ?? [:]
        let total = intVal(summary, "totalTokens")
        let usd = doubleVal(summary, "estimatedUsd")
        updateChartsAndBreakdown(summary: summary, value: latestReport, segIdx: selectedPeriodIndex, totalTokens: total, totalUsd: usd)
    }

    @objc func accountChanged(_ sender: NSPopUpButton) {
        let next = ((sender.selectedItem?.representedObject as? String) ?? "all").trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = (next.isEmpty || next == "unattributed") ? "all" : next
        if let cell = sender.cell as? DesignPopUpCell {
            cell.visualStyle = .headerPill
            cell.customHeight = 26
            cell.fitsSelectedTitleOnly = true
            cell.isActiveState = (normalized != "all")
        }
        _ = Design.syncPopUpWidth(sender, maxWidth: 210)
        sender.toolTip = nil
        sender.needsDisplay = true
        guard normalized != selectedAccountId else { return }
        accountIdBeforeQuotaCycle = nil
        selectedAccountId = normalized
        app.usageSelectedAccount = normalized
        if activeQuotaCycle != nil {
            reconcileActiveQuotaCycleForCurrentScope()
        }
        syncContextBarVisibility()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        scheduleFilterFetch()
    }

    @objc func refreshUsage() {
        guard !loading else { return }
        lastFallbackRefetchKey = ""
        fetch(force: true)
    }

    /// E02: 仅在数据/时间范围/任务状态变化或距上次刷新 ≥15s 时重新拉取；hover 与滚动不再每 3 秒被打断。
    func update(force: Bool = false) {
        let appEnv = app.usageFilterScope.rawEnvironmentId
        if appEnv != selectedEnvironmentId {
            environmentIdBeforeQuotaCycle = nil
            selectedEnvironmentId = appEnv
            if activeQuotaCycle != nil {
                reconcileActiveQuotaCycleForCurrentScope()
            }
            refreshEnvironmentContextBarFromCurrentState()
            syncContextBarVisibility()
            lastFallbackRefetchKey = ""
            renderedSnapshotKey = ""
            fetch(force: force, interruptInFlight: true)
            return
        }
        if force {
            pendingFilterFetchGeneration &+= 1
            fetch(force: true, interruptInFlight: true)
            return
        }
        guard !loading else { return }
        let key = metricsKeyForCurrentPeriod()
        let timeExpired = Date().timeIntervalSince(lastFetchTime) >= 15.0
        if !timeExpired && key == metricsKey { return }
        fetch(force: false)
    }

    func metricsKeyForCurrentPeriod() -> String {
        let period = currentPeriod
        let dateSuffix: String
        if period == "custom" {
            if let sSec = customStartSec, let eSec = customEndExclusiveSec {
                dateSuffix = "_ts_\(sSec)_\(eSec)"
            } else {
                dateSuffix = "_\(customStartDate)_\(customEndDate)"
            }
        } else {
            dateSuffix = ""
        }
        return "\(period)\(dateSuffix)_\(selectedEnvironmentId)_\(selectedAccountId)_\(app.activeAccountId)_\(app.statusValue.activeAccountEmail)_\(app.statusValue.remoteSyncRevision)_\(app.reachable)"
    }

    func formatCompactTokens(_ count: Int) -> String {
        InterfaceText.formatCompactTokens(count, formatSmallWithLocale: true)
    }

    /// F14: one currency format everywhere on the usage surfaces.
    func formatUsd(_ value: Double) -> String {
        InterfaceText.formatUsd(value)
    }

    func syncExportButtonState(for period: String, environmentId: String? = nil, accountId: String? = nil) {
        let envId = environmentId ?? selectedEnvironmentId
        let accId = accountId ?? selectedAccountId
        let summary = latestReport["summary"] as? [String: Any] ?? [:]
        let invalidCustom = (period == "custom" && !isCustomDateRangeValid())
        exportButton.isEnabled = !loading
            && !invalidCustom
            && UsageQueryIdentity(
                period: period,
                environmentId: envId,
                accountId: accId,
                customStartDate: customStartDate,
                customEndDate: customEndDate,
                customStartSec: customStartSec,
                customEndExclusiveSec: customEndExclusiveSec
            ).matches(latestReport)
            && latestReport["snapshotId"] != nil
            && (summary["availability"] as? String) != "unavailable"
    }
}
