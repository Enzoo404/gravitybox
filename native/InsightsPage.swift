import Cocoa
import QuartzCore

// MARK: - Bespoke Apple-Grade Micro-Visual Canvas for 8 Insight Bento Cards (Pure Graphics, Single-Line Footer Rhythm)

// MARK: - Insights Main Page (2x4 Apple Bento + Year-End Invitation Card + Single-Line Sticky Header)
final class InsightsPage: NSObject {
    unowned let app: Assistant
    var view: NSView!

    static let ranges = ["30d", "90d", "365d", "all"]
    /// 开启全部年度总结用户入口（洞察页顶栏按钮、季节性邀请横幅与菜单栏提示圆点）。
    static let annualReportEntryEnabled = true
    static let annualSeenDefaultsKey = "gravitybox.annualReportSeenYear"
    static let annualDismissedDefaultsKey = "gravitybox.annualReportDismissedYear"

    struct CardGroupSpec: Equatable {
        let id: String
        let title: String
        let cardIds: [String]
    }

    let rangeSegment: DesignSegmentedControl
    /// 复用「用量」页同款「环境 · 账号」合并作用域胶囊：位于标题与时间分段之间。
    let scopeButton = UsageCustomTriggerButton()
    let accountPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    let environmentPill = EnvironmentContextPill(style: .headerPill, compact: false, minWidth: 68, maxWidth: 180, height: 26)
    var annualButton: DesignButton!
    var refreshButton: InlineRefreshButton!
    let seasonalReportYear: Int
    var hasRemoteEnvironment = false
    var environmentPillItems: [EnvironmentContextPill.Item] = []

    var yearEndCardView: InsightYearEndCardView!
    var yearEndDismissed = false

    let errorBannerBox = DesignCardBox()
    let errorBannerLabel = text("", size: 11.5, color: .labelColor)
    var errorRetryButton: DesignButton!

    let bentoContainer = vertical([], spacing: 12)
    var tileCards: [String: InsightTileCardView] = [:]
    var currentGroups: [CardGroupSpec] = []

    struct CommittedInsightsScope: Equatable {
        let range: String
        let accountId: String
        let environmentId: String
        let snapshotId: String?
    }

    var selectedRangeIndex: Int
    var selectedAccountId: String
    var selectedEnvironmentId: String
    var availableAccounts: [[String: Any]] = []
    var availableEnvironments: [[String: Any]] = []
    var latestReport: [String: Any]?
    var committedScope: CommittedInsightsScope?
    var bannerErrorRaw: String?
    var isShowingHistoricalOnlyNotice = false
    var lastFetchedAt: Date = .distantPast
    var lastFailedAt: Date = .distantPast
    var wasReachableAtLastUpdate = false
    var loading = false
    var fetchGeneration = 0
    var needsInitialLiveFetch: Bool {
        lastFetchedAt == .distantPast && !loading
    }
    var detailSheet: InsightDetailSheetController?
    var annualSheet: AnnualReportSheetController?
    var privacyObserver: NSObjectProtocol?

    init(app: Assistant) {
        self.app = app
        self.selectedRangeIndex = max(0, min(Self.ranges.count - 1, app.insightsSelectedRangeIndex))
        self.selectedAccountId = app.insightsSelectedAccount.isEmpty ? "all" : app.insightsSelectedAccount
        let savedEnv = app.insightsSelectedEnvironment.trimmingCharacters(in: .whitespacesAndNewlines)
        self.selectedEnvironmentId = (savedEnv.isEmpty || savedEnv == "ssh") ? "all" : savedEnv
        if savedEnv == "ssh" {
            app.insightsSelectedEnvironment = "all"
        }

        let cal = Calendar.current
        let now = Date()
        let month = cal.component(.month, from: now)
        let day = cal.component(.day, from: now)
        let currentYear = cal.component(.year, from: now)
        self.seasonalReportYear = (month == 1 && day <= 20) ? (currentYear - 1) : currentYear

        self.rangeSegment = DesignSegmentedControl(
            labels: [
                L10n.t("insights.ui.range.30d", fallback: "30 天"),
                L10n.t("insights.ui.range.90d", fallback: "90 天"),
                L10n.t("insights.ui.range.365d", fallback: "1 年"),
                L10n.t("insights.ui.range.all", fallback: "全部")
            ],
            trackingMode: .selectOne,
            target: nil,
            action: nil,
            compact: false,
            equalWidthSegments: false,
            segmentHorizontalPadding: 13,
            minSegmentWidth: 38
        )
        super.init()

        rangeSegment.selectedSegment = selectedRangeIndex
        rangeSegment.target = self
        rangeSegment.action = #selector(rangeChanged)
        rangeSegment.setAccessibilityLabel(L10n.t("insights.ui.range_a11y", fallback: "时间范围"))
        rangeSegment.setContentHuggingPriority(.required, for: .horizontal)
        rangeSegment.setContentCompressionResistancePriority(.required, for: .horizontal)
        rangeSegment.translatesAutoresizingMaskIntoConstraints = false
        rangeSegment.heightAnchor.constraint(equalToConstant: UsageCustomTriggerButton.pillHeight).isActive = true

        scopeButton.identifier = NSUserInterfaceItemIdentifier("insights-scope-trigger")
        scopeButton.iconName = "person.crop.circle"
        scopeButton.title = L10n.t("usage.scope.all_accounts_short", fallback: "全部账号")
        scopeButton.toolTip = nil
        scopeButton.setAccessibilityLabel(L10n.t("insights.ui.filter_scope_a11y", fallback: "按环境与账号筛选洞察"))
        scopeButton.maxDisplayWidth = 165
        scopeButton.target = self
        scopeButton.action = #selector(showScopeMenu)
        scopeButton.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        scopeButton.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        scopeButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 76).isActive = true
        scopeButton.widthAnchor.constraint(lessThanOrEqualToConstant: 165).isActive = true
        scopeButton.isHidden = true

        accountPopup.target = self
        accountPopup.action = #selector(accountChanged)
        rebuildAccountPopup()

        environmentPill.onSelectScope = { [weak self] scope in
            guard let self else { return }
            let nextId = scope.rawEnvironmentId
            guard nextId != self.selectedEnvironmentId else { return }
            self.selectedEnvironmentId = nextId
            self.app.insightsSelectedEnvironment = nextId
            self.syncScopeButton()
            if let cached = self.app.cachedInsightsBootstrapReport(
                range: self.currentRangeKey,
                accountId: self.selectedAccountId,
                environmentId: self.selectedEnvironmentId
            ) {
                self.latestReport = cached
                self.committedScope = CommittedInsightsScope(
                    range: self.currentRangeKey,
                    accountId: self.selectedAccountId,
                    environmentId: self.selectedEnvironmentId,
                    snapshotId: nil
                )
                self.applyReport(cached)
            }
            self.fetch(force: false)
        }
        rebuildEnvironmentPill(breakdown: nil, hasSshFlag: false)
        syncScopeButton()

        let annualTitle = isSeasonalWindow(now: now)
            ? L10n.t("insights.ui.annual_entry_year", ["year": "\(seasonalReportYear)"], fallback: "\(seasonalReportYear) 年度回顾")
            : L10n.t("insights.ui.annual_entry", fallback: "年度回顾")
        let annualBtn = DesignButton(title: annualTitle, target: self, action: #selector(openAnnualReport))
        annualBtn.bezelStyle = .rounded
        annualBtn.isBordered = false
        annualBtn.font = .systemFont(ofSize: 11.5, weight: .medium)
        annualBtn.imagePosition = .imageLeading
        if let sym = NSImage(systemSymbolName: "sparkles", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold)) {
            sym.isTemplate = true
            annualBtn.image = sym
        }
        annualBtn.setContentHuggingPriority(.required, for: .horizontal)
        annualBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
        annualBtn.setAccessibilityLabel(annualTitle)
        annualBtn.identifier = NSUserInterfaceItemIdentifier("insights-annual-report-btn")
        annualBtn.isHidden = !Self.annualReportEntryEnabled
        self.annualButton = annualBtn
        updateAnnualButtonAccent()

        refreshButton = InlineRefreshButton(
            L10n.t("common.refresh", fallback: "刷新"),
            width: 72,
            target: self,
            action: #selector(manualRefresh)
        )
        refreshButton.setAccessibilityLabel(L10n.t("insights.ui.refresh_a11y", fallback: "刷新洞察数据"))

        // Compact single-line sticky header unified with UsagePage: Title -> [Scope Pill] -> [Range Segment] -> Actions
        let titleLabel = text(L10n.t("nav.insights", fallback: "洞察"), size: 22, weight: .bold)
        titleLabel.identifier = NSUserInterfaceItemIdentifier("page-title")
        titleLabel.setContentHuggingPriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        let filterCluster = horizontal([scopeButton, rangeSegment], spacing: 8)
        filterCluster.alignment = .centerY
        filterCluster.detachesHiddenViews = true
        filterCluster.identifier = NSUserInterfaceItemIdentifier("insights-filter-cluster")
        filterCluster.setContentHuggingPriority(.required, for: .horizontal)
        filterCluster.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        let actionsCluster = horizontal([annualBtn, refreshButton], spacing: 6)
        actionsCluster.alignment = .centerY
        actionsCluster.detachesHiddenViews = true
        actionsCluster.setContentHuggingPriority(.required, for: .horizontal)
        actionsCluster.setContentCompressionResistancePriority(.required, for: .horizontal)

        let headerSpacer = NSView()
        headerSpacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        headerSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)

        let headerRow = horizontal([titleLabel, filterCluster, headerSpacer, actionsCluster], spacing: 10)
        headerRow.alignment = .centerY
        headerRow.detachesHiddenViews = true
        headerRow.setCustomSpacing(12, after: titleLabel)
        headerRow.setCustomSpacing(0, after: headerSpacer)

        // Seasonal Year-End Invitation Card (12/1–1/20, unread only)
        buildYearEndInvitationCard()
        updateYearEndCardVisibility()

        // Inline Error Banner with Retry
        buildErrorBanner()

        // 2-Column Paired Apple Bento Grid
        bentoContainer.detachesHiddenViews = true
        let initialCachedReport = app.cachedInsightsBootstrapReport(
            range: currentRangeKey,
            accountId: selectedAccountId,
            environmentId: selectedEnvironmentId
        )
        if let cached = initialCachedReport {
            latestReport = cached
            committedScope = CommittedInsightsScope(
                range: currentRangeKey,
                accountId: selectedAccountId,
                environmentId: selectedEnvironmentId,
                snapshotId: nil
            )
            applyReport(cached)
        } else {
            rebuildBentoLayout(groups: defaultCardGroups())
        }

        let root = vertical([headerRow, yearEndCardView, errorBannerBox, bentoContainer], spacing: 12)
        root.detachesHiddenViews = true
        for child in root.arrangedSubviews { fillWidth(child, in: root) }

        self.view = scrollPage(root)

        privacyObserver = NotificationCenter.default.addObserver(
            forName: Assistant.privacyMaskDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.refreshPrivacyMaskState()
        }

        wasReachableAtLastUpdate = app.reachable
        fetch(force: false)
    }

    deinit {
        if let privacyObserver {
            NotificationCenter.default.removeObserver(privacyObserver)
        }
        let openAnnual = annualSheet
        annualSheet = nil
        if let openAnnual {
            if Thread.isMainThread {
                openAnnual.dismissSheet()
            } else {
                DispatchQueue.main.async { openAnnual.dismissSheet() }
            }
        }
    }

    func buildYearEndInvitationCard() {
        let card = InsightYearEndCardView(year: seasonalReportYear)
        card.onOpen = { [weak self] in self?.openAnnualReportFromBanner() }
        card.onDismiss = { [weak self] in self?.dismissYearEndCard() }
        self.yearEndCardView = card
    }

    func buildErrorBanner() {
        errorBannerBox.boxType = .custom
        errorBannerBox.titlePosition = .noTitle
        errorBannerBox.cornerRadius = 10
        errorBannerBox.borderWidth = 0.75
        errorBannerBox.borderColor = Design.dynamicAlpha(Design.color(0xD97706, 0xF59E0B), 0.30, 0.38)
        errorBannerBox.fillColor = Design.dynamicAlpha(Design.color(0xD97706, 0xF59E0B), 0.08, 0.14)
        errorBannerBox.contentViewMargins = .zero
        errorBannerBox.enablesHoverHighlight = false
        errorBannerBox.identifier = NSUserInterfaceItemIdentifier("insights-error-banner")

        let errIcon = symbol("exclamationmark.triangle.fill", size: 12.5, color: accessibleWarningColor())
        errIcon.setContentHuggingPriority(.required, for: .horizontal)
        errIcon.setContentCompressionResistancePriority(.required, for: .horizontal)

        errorBannerLabel.lineBreakMode = .byTruncatingTail
        errorBannerLabel.maximumNumberOfLines = 2
        errorBannerLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let retryBtn = DesignButton(
            title: L10n.t("insights.ui.retry", fallback: "重试"),
            target: self,
            action: #selector(errorBannerAction)
        )
        retryBtn.controlSize = .small
        retryBtn.font = .systemFont(ofSize: 11, weight: .medium)
        retryBtn.setContentHuggingPriority(.required, for: .horizontal)
        retryBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
        retryBtn.identifier = NSUserInterfaceItemIdentifier("insights-error-retry-btn")
        self.errorRetryButton = retryBtn

        let row = horizontal([errIcon, errorBannerLabel, flexibleSpace(), retryBtn], spacing: 8)
        row.alignment = .centerY
        row.translatesAutoresizingMaskIntoConstraints = false
        errorBannerBox.addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: errorBannerBox.leadingAnchor, constant: 12),
            row.trailingAnchor.constraint(equalTo: errorBannerBox.trailingAnchor, constant: -12),
            row.topAnchor.constraint(equalTo: errorBannerBox.topAnchor, constant: 8),
            row.bottomAnchor.constraint(equalTo: errorBannerBox.bottomAnchor, constant: -8)
        ])
        errorBannerBox.isHidden = true
    }

    func defaultCardGroups() -> [CardGroupSpec] {
        [
            CardGroupSpec(
                id: "spotlight",
                title: "",
                cardIds: ["dev_profile", "model_mix"]
            ),
            CardGroupSpec(
                id: "efficiency_value",
                title: "",
                cardIds: ["compute_value", "cache_hit"]
            ),
            CardGroupSpec(
                id: "rhythm_experience",
                title: "",
                cardIds: ["coding_rhythm", "session_depth", "token_velocity", "quota_value"]
            )
        ]
    }

    func parseCardGroups(from report: [String: Any]) -> [CardGroupSpec] {
        guard let rawGroups = report["card_groups"] as? [[String: Any]], !rawGroups.isEmpty else {
            return defaultCardGroups()
        }
        var parsed: [CardGroupSpec] = []
        var seen = Set<String>()
        for g in rawGroups {
            let gid = (g["id"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let title = (g["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let cards = (g["cards"] as? [[String: Any]] ?? []).compactMap { c -> String? in
                guard let cid = c["id"] as? String, !cid.isEmpty, !seen.contains(cid) else { return nil }
                seen.insert(cid)
                return cid
            }
            if !gid.isEmpty && !cards.isEmpty {
                parsed.append(CardGroupSpec(id: gid, title: title, cardIds: cards))
            }
        }
        return parsed.isEmpty ? defaultCardGroups() : parsed
    }

    func makeOrReuseCard(id: String, style: InsightTileCardView.LayoutStyle) -> InsightTileCardView {
        if let existing = tileCards[id], existing.layoutStyle == style {
            return existing
        }
        let card = InsightTileCardView(
            cardId: id,
            tint: insightsCardTone(for: id),
            layoutStyle: style
        )
        card.setSkeleton(latestReport == nil, animated: false)
        card.onSelect = { [weak self] cid in self?.openCardDetail(cid) }
        tileCards[id] = card
        return card
    }

    func rebuildBentoLayout(groups: [CardGroupSpec]) {
        guard groups != currentGroups else { return }
        currentGroups = groups

        for v in bentoContainer.arrangedSubviews {
            bentoContainer.removeArrangedSubview(v)
            v.removeFromSuperview()
        }

        // Uniform 2x4 equal-width, equal-height Apple Bento grid with aligned center gutter.
        let orderedCardIds = groups.flatMap(\.cardIds)
        var idx = 0
        while idx < orderedCardIds.count {
            let leftId = orderedCardIds[idx]
            let leftStyle: InsightTileCardView.LayoutStyle = leftId == "dev_profile" ? .spotlightProfile : .standard
            let leftCard = makeOrReuseCard(id: leftId, style: leftStyle)
            if idx + 1 < orderedCardIds.count {
                let rightId = orderedCardIds[idx + 1]
                let rightStyle: InsightTileCardView.LayoutStyle = rightId == "dev_profile" ? .spotlightProfile : .standard
                let rightCard = makeOrReuseCard(id: rightId, style: rightStyle)
                let row = NSStackView(views: [leftCard, rightCard])
                row.orientation = .horizontal
                row.distribution = .fillEqually
                row.alignment = .top
                row.spacing = 12
                row.translatesAutoresizingMaskIntoConstraints = false
                NSLayoutConstraint.activate([
                    leftCard.widthAnchor.constraint(equalTo: rightCard.widthAnchor),
                    leftCard.heightAnchor.constraint(equalTo: rightCard.heightAnchor)
                ])
                bentoContainer.addArrangedSubview(row)
                fillWidth(row, in: bentoContainer)
                idx += 2
            } else {
                bentoContainer.addArrangedSubview(leftCard)
                fillWidth(leftCard, in: bentoContainer)
                idx += 1
            }
        }
    }

    func isSeasonalWindow(now: Date = Date()) -> Bool {
        let cal = Calendar.current
        let month = cal.component(.month, from: now)
        let day = cal.component(.day, from: now)
        return month == 12 || (month == 1 && day <= 20)
    }

    var isYearEndCardVisible: Bool {
        guard Self.annualReportEntryEnabled else { return false }
        let dismissedYear = UserDefaults.standard.integer(forKey: Self.annualDismissedDefaultsKey)
        return isSeasonalWindow() && dismissedYear != seasonalReportYear && !yearEndDismissed
    }

    func updateAnnualButtonAccent() {
        let seenYear = UserDefaults.standard.integer(forKey: Self.annualSeenDefaultsKey)
        // Avoid double-blue visual competition while the pure-white invitation card is visible
        let highlight = Self.annualReportEntryEnabled && isSeasonalWindow() && seenYear != seasonalReportYear && !isYearEndCardVisible
        annualButton.softAccentTint = highlight ? Design.blue : nil
        annualButton.softAccentForeground = highlight ? Design.blue : nil
        annualButton.contentTintColor = highlight ? Design.blue : nil
        annualButton.bezelColor = nil
    }

    func updateYearEndCardVisibility() {
        yearEndCardView.isHidden = !isYearEndCardVisible
        updateAnnualButtonAccent()
    }

    func markSeasonalReportSeen() {
        if isSeasonalWindow() {
            UserDefaults.standard.set(seasonalReportYear, forKey: Self.annualSeenDefaultsKey)
        }
        updateAnnualButtonAccent()
    }

    func markSeasonalCardDismissed() {
        if isSeasonalWindow() {
            UserDefaults.standard.set(seasonalReportYear, forKey: Self.annualDismissedDefaultsKey)
        }
        yearEndDismissed = true
        updateYearEndCardVisibility()
    }

    func update() {
        let becameReachable = app.reachable && !wasReachableAtLastUpdate
        wasReachableAtLastUpdate = app.reachable
        if !loading {
            refreshButton.setBusy(false, available: app.reachable)
        }
        if !errorBannerBox.isHidden {
            renderErrorBanner()
        }
        if becameReachable {
            lastFailedAt = .distantPast
        }
        let stale = Date().timeIntervalSince(lastFetchedAt) >= 30.0
        let inFailureCooldown = !becameReachable && Date().timeIntervalSince(lastFailedAt) < 15.0
        if !loading && (becameReachable || ((latestReport == nil || stale) && !inFailureCooldown)) {
            fetch(force: becameReachable)
        }
    }

    var currentRangeKey: String {
        let idx = max(0, min(Self.ranges.count - 1, selectedRangeIndex))
        return Self.ranges[idx]
    }

    func rangeLabel(for rangeKey: String) -> String {
        switch rangeKey {
        case "30d": return L10n.t("insights.ui.range.30d", fallback: "30 天")
        case "365d": return L10n.t("insights.ui.range.365d", fallback: "1 年")
        case "all": return L10n.t("insights.ui.range.all", fallback: "全部")
        default: return L10n.t("insights.ui.range.90d", fallback: "90 天")
        }
    }

    func sanitizedFilterScopeLabel(
        includeRange: Bool,
        rangeKey: String? = nil,
        accountId: String? = nil,
        environmentId: String? = nil
    ) -> String? {
        let resolvedRange = rangeKey ?? currentRangeKey
        let resolvedAccount = accountId ?? selectedAccountId
        let resolvedEnv = environmentId ?? selectedEnvironmentId
        var parts: [String] = []
        if includeRange {
            parts.append(rangeLabel(for: resolvedRange))
        }
        if resolvedAccount != "all" {
            if let acc = availableAccounts.first(where: { ($0["id"] as? String) == resolvedAccount }) {
                let rawLabel = (acc["email"] as? String) ?? (acc["label"] as? String) ?? resolvedAccount
                let display = AccountIdentity.displayName(
                    name: acc["name"] as? String,
                    email: rawLabel,
                    masked: AccountIdentity.isPrivacyMaskEnabled
                )
                parts.append(display)
            } else if let item = accountPopup.itemArray.first(where: { ($0.representedObject as? String) == resolvedAccount }), !item.title.isEmpty {
                parts.append(item.title)
            } else if resolvedAccount == selectedAccountId, let selectedTitle = accountPopup.selectedItem?.title, !selectedTitle.isEmpty {
                parts.append(selectedTitle)
            }
        }
        if resolvedEnv != "all" {
            if resolvedEnv == "local" {
                parts.append(L10n.t("ssh.scope.local", fallback: "本机"))
            } else if let item = environmentPillItems.first(where: { $0.id == resolvedEnv }) {
                parts.append(
                    SshEnvironmentResolver.displayHostLabel(
                        item.hostLabel,
                        environmentId: item.id,
                        masked: AccountIdentity.isPrivacyMaskEnabled
                    )
                )
            } else if resolvedEnv == selectedEnvironmentId {
                parts.append(UsageFilterSupport.scopeEnvironmentShortLabel(environmentPill.displayTitle))
            } else {
                parts.append(
                    SshEnvironmentResolver.displayHostLabel(
                        resolvedEnv,
                        environmentId: resolvedEnv,
                        masked: AccountIdentity.isPrivacyMaskEnabled
                    )
                )
            }
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    @objc func rangeChanged() {
        selectedRangeIndex = max(0, min(Self.ranges.count - 1, rangeSegment.selectedSegment))
        app.insightsSelectedRangeIndex = selectedRangeIndex
        if let cached = app.cachedInsightsBootstrapReport(
            range: currentRangeKey,
            accountId: selectedAccountId,
            environmentId: selectedEnvironmentId
        ) {
            latestReport = cached
            committedScope = CommittedInsightsScope(
                range: currentRangeKey,
                accountId: selectedAccountId,
                environmentId: selectedEnvironmentId,
                snapshotId: nil
            )
            applyReport(cached)
        }

        wasReachableAtLastUpdate = app.reachable
        fetch(force: false)
    }

    @objc func accountChanged() {
        selectedAccountId = (accountPopup.selectedItem?.representedObject as? String) ?? "all"
        app.insightsSelectedAccount = selectedAccountId
        syncScopeButton()
        if let cached = app.cachedInsightsBootstrapReport(
            range: currentRangeKey,
            accountId: selectedAccountId,
            environmentId: selectedEnvironmentId
        ) {
            latestReport = cached
            committedScope = CommittedInsightsScope(
                range: currentRangeKey,
                accountId: selectedAccountId,
                environmentId: selectedEnvironmentId,
                snapshotId: nil
            )
            applyReport(cached)
        }

        wasReachableAtLastUpdate = app.reachable
        fetch(force: false)
    }

    @objc func manualRefresh() {
        fetch(force: true)
    }

    @objc func errorBannerAction() {
        if !app.reachable {
            app.refresh()
            return
        }
        fetch(force: true)
    }

    @objc func dismissYearEndCard() {
        markSeasonalCardDismissed()
    }

    @objc func openAnnualReportFromBanner() {
        openAnnualReport()
    }

    @objc func openAnnualReport() {
        guard Self.annualReportEntryEnabled else { return }
        guard let parentWindow = app.window, parentWindow.activeSheetWindow == nil else { return }
        markSeasonalReportSeen()
        if let existing = annualSheet {
            if existing.accountId == selectedAccountId && existing.environmentId == selectedEnvironmentId {
                existing.focusExistingWindow()
                return
            }
            existing.dismissSheet()
        }
        let scopeMatchesCurrent = committedScope?.accountId == selectedAccountId && committedScope?.environmentId == selectedEnvironmentId
        let meta = scopeMatchesCurrent ? (latestReport?["meta"] as? [String: Any]) : nil
        let availableYears = (meta?["available_years"] as? [NSNumber])?.map(\.intValue) ?? []
        let initialYear: Int? = isSeasonalWindow() ? seasonalReportYear : availableYears.first
        let sheet = AnnualReportSheetController(
            app: app,
            availableYears: availableYears,
            accountId: selectedAccountId,
            environmentId: selectedEnvironmentId,
            initialYear: initialYear,
            scopeLabel: sanitizedFilterScopeLabel(includeRange: false)
        )
        annualSheet = sheet
        sheet.onDismiss = { [weak self] in self?.annualSheet = nil }
        sheet.present(on: parentWindow)
    }

    func openCardDetail(_ cardId: String) {
        guard let parentWindow = app.window, parentWindow.activeSheetWindow == nil else { return }
        // D03: Strictly bind detail card, scope label, and export params to the committed scope of latestReport
        guard let report = latestReport,
              let scope = committedScope,
              let cards = report["cards"] as? [String: Any],
              let card = cards[cardId] as? [String: Any] else { return }
        let sheet = InsightDetailSheetController(
            app: app,
            cardId: cardId,
            card: card,
            range: scope.range,
            accountId: scope.accountId,
            environmentId: scope.environmentId,
            scopeLabel: sanitizedFilterScopeLabel(
                includeRange: true,
                rangeKey: scope.range,
                accountId: scope.accountId,
                environmentId: scope.environmentId
            ),
            snapshotId: scope.snapshotId
        )
        detailSheet = sheet
        sheet.onSnapshotExpired = { [weak self] in
            self?.fetch(force: true)
        }
        sheet.onRequireSnapshotRefresh = { [weak self] in
            guard let self else { return }
            if !self.loading {
                self.fetch(force: false)
            }
        }
        sheet.onDismiss = { [weak self] in self?.detailSheet = nil }
        sheet.present(on: parentWindow)
    }
}
