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
    weak var headerRowRef: NSStackView?
    weak var headerTitleRef: NSView?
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
        quotaEstimateButton.identifier = NSUserInterfaceItemIdentifier("usage-quota-estimate-btn")
        let trendTitleStack = vertical([quotaEstimateButton, trendTitleLabel, trendRangeSubtitleLabel], spacing: 4)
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
        let subcardSeparator = verticalDivider()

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
}
