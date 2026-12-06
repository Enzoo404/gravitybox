import Cocoa
import QuartzCore

// MARK: - Lightweight Vector Sparkline for Insight Cards
final class InsightSparklineView: NSView {
    var values: [Double] = [] {
        didSet { needsDisplay = true }
    }
    var tintColor: NSColor = Design.blue {
        didSet { needsDisplay = true }
    }
    var barMode: Bool = false {
        didSet { needsDisplay = true }
    }

    override var isOpaque: Bool { false }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 8, bounds.height > 6 else { return }
        guard !values.isEmpty else {
            let lineY = bounds.midY
            Design.border.setStroke()
            let p = NSBezierPath()
            p.move(to: NSPoint(x: 0, y: lineY))
            p.line(to: NSPoint(x: bounds.width, y: lineY))
            p.lineWidth = 1
            p.setLineDash([3, 3], count: 2, phase: 0)
            p.stroke()
            return
        }

        let maxVal = max(0.001, values.max() ?? 1.0)
        let minVal = min(0.0, values.min() ?? 0.0)
        let span = max(0.001, maxVal - minVal)

        if barMode || values.count < 2 {
            let count = values.count
            let gap: CGFloat = 3
            let bw = max(3, (bounds.width - gap * CGFloat(max(0, count - 1))) / CGFloat(max(1, count)))
            for (idx, val) in values.enumerated() {
                let norm = CGFloat(max(0.0, (val - minVal) / span))
                let bh = max(3, norm * (bounds.height - 2))
                let x = CGFloat(idx) * (bw + gap)
                let rect = NSRect(x: x, y: 1, width: bw, height: bh)
                tintColor.withAlphaComponent(0.28 + 0.65 * norm).setFill()
                NSBezierPath(roundedRect: rect, xRadius: 2, yRadius: 2).fill()
            }
            return
        }

        let insetY: CGFloat = 3
        let plotH = max(2, bounds.height - insetY * 2)
        let stepX = bounds.width / CGFloat(max(1, values.count - 1))
        let linePath = NSBezierPath()
        let areaPath = NSBezierPath()

        for (idx, val) in values.enumerated() {
            let x = CGFloat(idx) * stepX
            let norm = CGFloat(max(0.0, (val - minVal) / span))
            let y = insetY + norm * plotH
            let pt = NSPoint(x: x, y: y)
            if idx == 0 {
                linePath.move(to: pt)
                areaPath.move(to: NSPoint(x: x, y: 0))
                areaPath.line(to: pt)
            } else {
                linePath.line(to: pt)
                areaPath.line(to: pt)
            }
        }
        areaPath.line(to: NSPoint(x: bounds.width, y: 0))
        areaPath.close()

        if let grad = NSGradient(
            starting: tintColor.withAlphaComponent(0.24),
            ending: tintColor.withAlphaComponent(0.01)
        ) {
            grad.draw(in: areaPath, angle: 270)
        }
        tintColor.setStroke()
        linePath.lineWidth = 1.75
        linePath.lineCapStyle = .round
        linePath.lineJoinStyle = .round
        linePath.stroke()
    }
}

// MARK: - Clickable Insight Bento Tile Card
final class InsightTileCardView: DesignCardBox {
    let cardId: String
    var onSelect: ((String) -> Void)?

    private let iconBadge = NSView()
    private let iconImageView = NSImageView()
    private let titleLabel = text("", size: 13.5, weight: .semibold)
    private let chevronView = NSImageView()
    private let headlineLabel = text("—", size: 22, weight: .bold)
    private let unitLabel = text("", size: 11, weight: .medium, color: Design.secondary)
    private let sparklineView = InsightSparklineView()
    private let summaryLabel = text("", size: 11.5, color: Design.secondary, wrap: false)
    private var trackingArea: NSTrackingArea?
    private var hovered = false {
        didSet {
            guard oldValue != hovered else { return }
            layer?.borderWidth = hovered ? 1.0 : 0.0
            layer?.borderColor = hovered ? Design.blue.withAlphaComponent(0.42).cgColor : nil
            needsDisplay = true
        }
    }

    init(cardId: String, symbolName: String, tint: NSColor, barSparkline: Bool = false) {
        self.cardId = cardId
        super.init(frame: .zero)
        boxType = .custom
        titlePosition = .noTitle
        cornerRadius = Design.Radius.card
        borderWidth = 0.5
        borderColor = Design.border
        fillColor = Design.card
        contentViewMargins = .zero
        shadow = Design.cardShadow()
        translatesAutoresizingMaskIntoConstraints = false
        wantsLayer = true
        setAccessibilityElement(true)
        setAccessibilityRole(.button)

        iconBadge.wantsLayer = true
        iconBadge.layer?.cornerRadius = 7
        iconBadge.layer?.backgroundColor = tint.withAlphaComponent(0.14).cgColor
        iconBadge.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            iconBadge.widthAnchor.constraint(equalToConstant: 24),
            iconBadge.heightAnchor.constraint(equalToConstant: 24)
        ])

        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)) {
            img.isTemplate = true
            iconImageView.image = img
        }
        iconImageView.contentTintColor = tint
        iconImageView.translatesAutoresizingMaskIntoConstraints = false
        iconBadge.addSubview(iconImageView)
        NSLayoutConstraint.activate([
            iconImageView.centerXAnchor.constraint(equalTo: iconBadge.centerXAnchor),
            iconImageView.centerYAnchor.constraint(equalTo: iconBadge.centerYAnchor)
        ])

        if let chev = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10.5, weight: .semibold)) {
            chev.isTemplate = true
            chevronView.image = chev
        }
        chevronView.contentTintColor = Design.secondary
        chevronView.translatesAutoresizingMaskIntoConstraints = false

        headlineLabel.font = .monospacedDigitSystemFont(ofSize: 22, weight: .bold)
        headlineLabel.lineBreakMode = .byTruncatingTail
        headlineLabel.maximumNumberOfLines = 1
        unitLabel.lineBreakMode = .byTruncatingTail
        unitLabel.maximumNumberOfLines = 1
        summaryLabel.lineBreakMode = .byTruncatingTail
        summaryLabel.maximumNumberOfLines = 1

        sparklineView.tintColor = tint
        sparklineView.barMode = barSparkline
        sparklineView.translatesAutoresizingMaskIntoConstraints = false
        sparklineView.heightAnchor.constraint(equalToConstant: 32).isActive = true

        let topRow = horizontal([iconBadge, titleLabel, flexibleSpace(), chevronView], spacing: 8)
        topRow.alignment = .centerY

        let kpiRow = horizontal([headlineLabel, unitLabel, flexibleSpace()], spacing: 6)
        kpiRow.alignment = .bottom

        let contentStack = vertical([topRow, kpiRow, sparklineView, summaryLabel], spacing: 8)
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        for child in contentStack.arrangedSubviews { fillWidth(child, in: contentStack) }

        contentView?.addSubview(contentStack)
        if let cv = contentView {
            NSLayoutConstraint.activate([
                contentStack.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 14),
                contentStack.trailingAnchor.constraint(equalTo: cv.trailingAnchor, constant: -14),
                contentStack.topAnchor.constraint(equalTo: cv.topAnchor, constant: 13),
                contentStack.bottomAnchor.constraint(equalTo: cv.bottomAnchor, constant: -13)
            ])
        }
        heightAnchor.constraint(greaterThanOrEqualToConstant: 144).isActive = true
    }

    required init?(coder: NSCoder) { fatalError() }

    func apply(card: [String: Any]) {
        let title = card["title"] as? String ?? cardId
        titleLabel.stringValue = title
        headlineLabel.stringValue = card["headline_value"] as? String ?? "—"
        let unit = card["headline_unit"] as? String ?? ""
        unitLabel.stringValue = unit
        unitLabel.isHidden = unit.isEmpty
        summaryLabel.stringValue = card["summary_line"] as? String ?? ""
        if let rawPoints = card["sparkline"] as? [NSNumber] {
            sparklineView.values = rawPoints.map(\.doubleValue)
        } else {
            sparklineView.values = []
        }
        setAccessibilityLabel("\(title): \(headlineLabel.stringValue)")
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect],
            owner: self
        )
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) {
        hovered = true
        NSCursor.pointingHand.push()
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        NSCursor.pop()
    }

    override func mouseUp(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        if bounds.contains(pt) {
            onSelect?(cardId)
        }
    }
}

// MARK: - Insights Main Page (6th Primary Tab)
final class InsightsPage: NSObject {
    unowned let app: Assistant
    var view: NSView!

    private static let ranges = ["30d", "90d", "365d", "all"]
    private static let cardSpecs: [(id: String, symbol: String, tint: NSColor, bar: Bool)] = [
        ("quota_value", "gauge.with.dots.needle.67percent", Design.blue, false),
        ("compute_value", "dollarsign.circle", Design.GlassIconTone.emerald.color, true),
        ("model_mix", "cpu", .systemIndigo, false),
        ("cache_hit", "bolt.circle", .systemTeal, false),
        ("coding_rhythm", "calendar.badge.clock", Design.blue, true),
        ("token_velocity", "speedometer", .systemOrange, false),
        ("session_depth", "bubble.left.and.text.bubble.right", .systemPurple, true),
        ("dev_profile", "person.text.rectangle", Design.GlassIconTone.emerald.color, true)
    ]

    private let rangeSegment: DesignSegmentedControl
    private let accountPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    private let envPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    private var refreshButton: InlineRefreshButton!

    // Annual report hero banner
    private let annualHeroBox = DesignCardBox()
    private let annualEyebrowLabel = text("", size: 11, weight: .semibold, color: Design.blue)
    private let annualTitleLabel = text("", size: 16, weight: .bold)
    private let annualSubtitleLabel = text("", size: 12, color: Design.secondary, wrap: true)
    private var openAnnualBtn: NSButton!

    private let statusLabel = text("", size: 11.5, color: Design.secondary)
    private var tileCards: [String: InsightTileCardView] = [:]

    var selectedRangeIndex: Int = 1 // default: 90d
    var selectedAccountId: String = "all"
    var selectedEnvironmentId: String = "all"
    private var availableAccounts: [[String: Any]] = []
    private var availableEnvironments: [[String: Any]] = []
    private var latestReport: [String: Any]?
    private(set) var loading = false
    private var fetchGeneration = 0
    private var detailSheet: InsightDetailSheetController?
    private var annualSheet: AnnualReportSheetController?
    private var privacyObserver: NSObjectProtocol?

    init(app: Assistant) {
        self.app = app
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
            compact: true,
            equalWidthSegments: false,
            segmentHorizontalPadding: 10,
            minSegmentWidth: 44
        )
        super.init()

        rangeSegment.selectedSegment = selectedRangeIndex
        rangeSegment.target = self
        rangeSegment.action = #selector(rangeChanged)

        accountPopup.target = self
        accountPopup.action = #selector(accountChanged)
        accountPopup.translatesAutoresizingMaskIntoConstraints = false
        rebuildAccountPopup()

        envPopup.target = self
        envPopup.action = #selector(environmentChanged)
        envPopup.translatesAutoresizingMaskIntoConstraints = false
        envPopup.isHidden = true

        refreshButton = InlineRefreshButton(
            L10n.t("common.refresh", fallback: "刷新"),
            width: 72,
            target: self,
            action: #selector(manualRefresh)
        )

        let filterCluster = horizontal([rangeSegment, accountPopup, envPopup], spacing: 8)
        filterCluster.alignment = .centerY
        filterCluster.detachesHiddenViews = true

        let header = pageHeader(
            title: L10n.t("nav.insights", fallback: "洞察"),
            titleAccessory: nil,
            actions: horizontal([filterCluster, refreshButton], spacing: 8)
        )

        // Annual report hero banner
        let cal = Calendar.current
        let now = Date()
        let month = cal.component(.month, from: now)
        let day = cal.component(.day, from: now)
        let isYearEndSeason = (month == 12 && day >= 10) || (month == 1 && day <= 20)
        let currentYear = cal.component(.year, from: now)
        let reportYear = (month == 1 && day <= 20) ? (currentYear - 1) : currentYear

        annualHeroBox.boxType = .custom
        annualHeroBox.titlePosition = .noTitle
        annualHeroBox.cornerRadius = Design.Radius.card
        annualHeroBox.borderWidth = 0.5
        annualHeroBox.borderColor = isYearEndSeason ? Design.blue.withAlphaComponent(0.36) : Design.border
        annualHeroBox.fillColor = Design.card
        annualHeroBox.contentViewMargins = .zero
        annualHeroBox.shadow = Design.cardShadow()
        annualHeroBox.wantsLayer = true
        annualEyebrowLabel.stringValue = L10n.t(
            "insights.ui.annual_banner.eyebrow",
            ["year": "\(reportYear)"],
            fallback: "\(reportYear) · 年度开发档案"
        )
        annualTitleLabel.stringValue = L10n.t(
            "insights.ui.annual_banner.title",
            ["year": "\(reportYear)"],
            fallback: "你的 \(reportYear) Antigravity 年度报告"
        )
        annualSubtitleLabel.stringValue = L10n.t(
            "insights.ui.annual_banner.subtitle",
            fallback: "回顾年度算力账单、主力模型、编码节律与专属开发画像，支持导出单图、长图与多页 PDF"
        )
        openAnnualBtn = button(
            L10n.t("insights.ui.annual_banner.cta", fallback: "查看年度报告 →"),
            target: self,
            action: #selector(openAnnualReport)
        )
        openAnnualBtn.bezelColor = Design.blue
        openAnnualBtn.setContentHuggingPriority(.required, for: .horizontal)

        let heroTextStack = vertical([annualEyebrowLabel, annualTitleLabel, annualSubtitleLabel], spacing: 4)
        let heroRow = horizontal([heroTextStack, flexibleSpace(), openAnnualBtn], spacing: 14)
        heroRow.alignment = .centerY
        heroRow.translatesAutoresizingMaskIntoConstraints = false
        annualHeroBox.contentView?.addSubview(heroRow)
        if let cv = annualHeroBox.contentView {
            NSLayoutConstraint.activate([
                heroRow.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 16),
                heroRow.trailingAnchor.constraint(equalTo: cv.trailingAnchor, constant: -16),
                heroRow.topAnchor.constraint(equalTo: cv.topAnchor, constant: 14),
                heroRow.bottomAnchor.constraint(equalTo: cv.bottomAnchor, constant: -14)
            ])
        }

        // 2x4 Bento card grid (4 rows x 2 equal columns)
        var gridRows: [NSView] = []
        for rowIdx in stride(from: 0, to: Self.cardSpecs.count, by: 2) {
            let leftSpec = Self.cardSpecs[rowIdx]
            let leftCard = InsightTileCardView(cardId: leftSpec.id, symbolName: leftSpec.symbol, tint: leftSpec.tint, barSparkline: leftSpec.bar)
            leftCard.onSelect = { [weak self] id in self?.openCardDetail(id) }
            tileCards[leftSpec.id] = leftCard

            var rowItems: [NSView] = [leftCard]
            if rowIdx + 1 < Self.cardSpecs.count {
                let rightSpec = Self.cardSpecs[rowIdx + 1]
                let rightCard = InsightTileCardView(cardId: rightSpec.id, symbolName: rightSpec.symbol, tint: rightSpec.tint, barSparkline: rightSpec.bar)
                rightCard.onSelect = { [weak self] id in self?.openCardDetail(id) }
                tileCards[rightSpec.id] = rightCard
                rowItems.append(rightCard)
            }
            let rowStack = NSStackView(views: rowItems)
            rowStack.orientation = .horizontal
            rowStack.distribution = .fillEqually
            rowStack.alignment = .top
            rowStack.spacing = 12
            gridRows.append(rowStack)
        }
        let gridStack = vertical(gridRows, spacing: 12)
        for row in gridRows { fillWidth(row, in: gridStack) }

        let root = vertical([header, annualHeroBox, gridStack, statusLabel], spacing: 14)
        root.detachesHiddenViews = true
        for child in root.arrangedSubviews { fillWidth(child, in: root) }

        self.view = scrollPage(root)

        privacyObserver = NotificationCenter.default.addObserver(
            forName: Assistant.privacyMaskDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.rebuildAccountPopup()
        }

        fetch(force: false)
    }

    deinit {
        if let privacyObserver {
            NotificationCenter.default.removeObserver(privacyObserver)
        }
    }

    func update() {
        if latestReport == nil && !loading {
            fetch(force: false)
        }
    }

    private var currentRangeKey: String {
        let idx = max(0, min(Self.ranges.count - 1, selectedRangeIndex))
        return Self.ranges[idx]
    }

    @objc private func rangeChanged() {
        selectedRangeIndex = max(0, min(Self.ranges.count - 1, rangeSegment.selectedSegment))
        fetch(force: false)
    }

    @objc private func accountChanged() {
        selectedAccountId = (accountPopup.selectedItem?.representedObject as? String) ?? "all"
        fetch(force: false)
    }

    @objc private func environmentChanged() {
        selectedEnvironmentId = (envPopup.selectedItem?.representedObject as? String) ?? "all"
        fetch(force: false)
    }

    @objc private func manualRefresh() {
        fetch(force: true)
    }

    @objc func openAnnualReport() {
        guard let parentWindow = app.window, parentWindow.activeSheetWindow == nil else { return }
        let meta = latestReport?["meta"] as? [String: Any]
        let availableYears = (meta?["available_years"] as? [NSNumber])?.map(\.intValue) ?? []
        let sheet = AnnualReportSheetController(
            app: app,
            availableYears: availableYears,
            accountId: selectedAccountId,
            environmentId: selectedEnvironmentId
        )
        annualSheet = sheet
        sheet.onDismiss = { [weak self] in self?.annualSheet = nil }
        sheet.present(on: parentWindow)
    }

    func openCardDetail(_ cardId: String) {
        guard let parentWindow = app.window, parentWindow.activeSheetWindow == nil else { return }
        guard let report = latestReport,
              let cards = report["cards"] as? [String: Any],
              let card = cards[cardId] as? [String: Any] else { return }
        let sheet = InsightDetailSheetController(
            app: app,
            cardId: cardId,
            card: card,
            range: currentRangeKey,
            accountId: selectedAccountId,
            environmentId: selectedEnvironmentId
        )
        detailSheet = sheet
        sheet.onDismiss = { [weak self] in self?.detailSheet = nil }
        sheet.present(on: parentWindow)
    }

    func fetch(force: Bool) {
        guard app.reachable else {
            statusLabel.stringValue = L10n.t("insights.ui.waiting_service", fallback: "正在等待本机服务…")
            return
        }
        loading = true
        fetchGeneration += 1
        let gen = fetchGeneration
        refreshButton.setBusy(true, available: true)
        statusLabel.stringValue = L10n.t("insights.ui.loading", fallback: "正在基于本地账本核算洞察…")

        let payload: [String: Any] = [
            "command": "insights_summary",
            "range": currentRangeKey,
            "accountId": selectedAccountId,
            "environmentId": selectedEnvironmentId,
            "force": force
        ]
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, gen == self.fetchGeneration else { return }
                self.loading = false
                self.refreshButton.setBusy(false, available: self.app.reachable)
                switch result {
                case .success(let value):
                    guard let report = value["report"] as? [String: Any] else { return }
                    self.latestReport = report
                    self.applyReport(report)
                case .failure(let error):
                    self.statusLabel.stringValue = error.localizedDescription
                }
            }
        }
    }

    private func applyReport(_ report: [String: Any]) {
        if let cards = report["cards"] as? [String: Any] {
            for (id, tile) in tileCards {
                if let card = cards[id] as? [String: Any] {
                    tile.apply(card: card)
                }
            }
        }
        if let accounts = report["available_accounts"] as? [[String: Any]] {
            availableAccounts = accounts
            rebuildAccountPopup()
        }
        let filters = report["filters"] as? [String: Any]
        let hasSsh = (filters?["has_ssh_data"] as? Bool) == true
        if let envs = report["available_environments"] as? [[String: Any]] {
            availableEnvironments = envs
            rebuildEnvironmentPopup(hasSsh: hasSsh)
        } else {
            envPopup.isHidden = !hasSsh
        }
        if let meta = report["meta"] as? [String: Any] {
            let reqs = intVal(meta, "total_requests")
            let days = intVal(meta, "active_days")
            let start = meta["actual_start_date"] as? String ?? ""
            let end = meta["actual_end_date"] as? String ?? ""
            if reqs > 0 && !start.isEmpty && !end.isEmpty {
                statusLabel.stringValue = L10n.t(
                    "insights.ui.footer_coverage",
                    ["start": start, "end": end, "days": "\(days)", "requests": "\(reqs)"],
                    fallback: "本地账本覆盖 \(start) – \(end) · 活跃 \(days) 天 · \(reqs) 次调用"
                )
            } else {
                statusLabel.stringValue = L10n.t("insights.ui.empty_footer", fallback: "当前筛选条件下暂无本地用量记录")
            }
        }
    }

    func refreshPrivacyMaskState() {
        rebuildAccountPopup()
    }

    private func rebuildAccountPopup() {
        accountPopup.removeAllItems()
        let allItem = NSMenuItem(title: L10n.t("usage.account.all", fallback: "全部账号"), action: nil, keyEquivalent: "")
        allItem.representedObject = "all"
        accountPopup.menu?.addItem(allItem)

        for acc in availableAccounts {
            let id = acc["id"] as? String ?? ""
            if id.isEmpty || id == "all" { continue }
            let rawLabel = (acc["email"] as? String) ?? (acc["label"] as? String) ?? id
            let display = AccountIdentity.displayName(name: acc["name"] as? String, email: rawLabel, masked: AccountIdentity.isPrivacyMaskEnabled)
            let item = NSMenuItem(title: display, action: nil, keyEquivalent: "")
            item.representedObject = id
            accountPopup.menu?.addItem(item)
        }
        if let idx = accountPopup.itemArray.firstIndex(where: { ($0.representedObject as? String) == selectedAccountId }) {
            accountPopup.selectItem(at: idx)
        } else {
            accountPopup.selectItem(at: 0)
            selectedAccountId = "all"
        }
    }

    private func rebuildEnvironmentPopup(hasSsh: Bool) {
        envPopup.isHidden = !hasSsh
        guard hasSsh else {
            selectedEnvironmentId = "all"
            return
        }
        envPopup.removeAllItems()
        let opts: [(String, String)] = [
            ("all", L10n.t("ssh.scope.all", fallback: "全部环境")),
            ("local", L10n.t("ssh.scope.local", fallback: "本机")),
            ("ssh", L10n.t("insights.ui.env.ssh_only", fallback: "仅 SSH 远端"))
        ]
        for (id, title) in opts {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            item.representedObject = id
            envPopup.menu?.addItem(item)
        }
        for env in availableEnvironments {
            let id = env["id"] as? String ?? ""
            let kind = env["kind"] as? String ?? ""
            if kind != "ssh" || id.isEmpty { continue }
            let label = (env["label"] as? String) ?? (env["host_label"] as? String) ?? id
            let item = NSMenuItem(title: label, action: nil, keyEquivalent: "")
            item.representedObject = id
            envPopup.menu?.addItem(item)
        }
        if let idx = envPopup.itemArray.firstIndex(where: { ($0.representedObject as? String) == selectedEnvironmentId }) {
            envPopup.selectItem(at: idx)
        } else {
            envPopup.selectItem(at: 0)
            selectedEnvironmentId = "all"
        }
    }
}
