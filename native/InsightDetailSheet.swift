import Cocoa
import UniformTypeIdentifiers

// MARK: - Live Hero Scrubbing Payload

// MARK: - Scrollable Zero-Clip Apple Insight Detail Sheet (880×580 Safe + Key Takeaway Strip + 8 Upgraded Charts)
final class InsightDetailSheetController: NSObject, NSWindowDelegate {
    unowned let app: Assistant
    let sheet: SheetWindow
    let cardId: String
    var card: [String: Any]
    let range: String
    let accountId: String
    let environmentId: String
    var scopeLabel: String?
    var scopePillView: InsightDynamicPillView?
    var scopePillLabel: NSTextField?
    var snapshotId: String?
    var onSnapshotExpired: (() -> Void)?
    var onRequireSnapshotRefresh: (() -> Void)?
    var onDismiss: (() -> Void)?

    let chartView = InsightDetailChartCanvasView()
    let subModeSegment: DesignSegmentedControl?
    let kpiValueLabel = text("—", size: 28, weight: .bold)
    let kpiPillView = InsightDynamicPillView()
    let kpiPillLabel = text("", size: 11.5, weight: .semibold)
    let chartLegendRow = NSStackView()
    let hoverContextLabel = text("", size: 11.5, weight: .medium, color: Design.secondary)
    var defaultLegendView: NSView?
    var hasColorLegend = false

    let contextNoteLabel = text("", size: 11, weight: .medium, color: Design.secondary, wrap: true)
    let takeawayStrip: InsightKeyTakeawayStripView
    let metricsDivider = divider()
    let metricsHost = vertical([], spacing: 6)

    let infoButton = DesignButton(title: "", target: nil, action: nil)
    var infoPopover: NSPopover?
    var copyButton: DesignButton!
    var exportButton: NSButton!
    var doneBtn: NSButton!
    let exportStatusLabel = text("", size: 11.5, color: Design.secondary)

    var restingHero = (primary: "—", pill: "", tint: Design.blue)
    var subModeIndex = 0
    var exporting = false
    var isDismissed = false
    var awaitingSnapshotRefresh = false
    weak var hostWindow: NSWindow?

    init(
        app: Assistant,
        cardId: String,
        card: [String: Any],
        range: String,
        accountId: String,
        environmentId: String,
        scopeLabel: String? = nil,
        snapshotId: String? = nil
    ) {
        self.app = app
        self.cardId = cardId
        self.card = card
        self.range = range
        self.accountId = accountId
        self.environmentId = environmentId
        self.scopeLabel = scopeLabel
        self.snapshotId = snapshotId
        self.takeawayStrip = InsightKeyTakeawayStripView(accent: insightsCardTone(for: cardId))

        let win = SheetWindow(
            contentRect: NSRect(x: 0, y: 0, width: 760, height: 500),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        win.isReleasedWhenClosed = false
        win.backgroundColor = .clear
        win.isOpaque = false
        win.title = card["title"] as? String ?? ""
        self.sheet = win

        let data = card["data"] as? [String: Any] ?? [:]
        var initialSubMode = 0
        let subLabels: [String]?
        switch cardId {
        case "quota_value":
            let series = data["series"] as? [[String: Any]] ?? []
            if series.count > 1 {
                let tiers = Set(series.map { ($0["subscription_tier"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased() }.filter { !$0.isEmpty })
                let showTier = tiers.count > 1
                subLabels = series.map { s in
                    let name = s["pool_display_name"] as? String ?? "Pool"
                    let rawWk = (s["window_kind"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let wk: String = {
                        if rawWk.lowercased() == "weekly" {
                            return L10n.shared.isEnglish ? "Weekly" : "周"
                        }
                        return rawWk
                    }()
                    let tier = (s["subscription_tier"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let base = wk.isEmpty ? name : "\(name) · \(wk)"
                    return (showTier && !tier.isEmpty) ? "\(base) \(tier)" : base
                }
            } else {
                subLabels = nil
            }
        case "compute_value":
            let breakdown = data["cost_breakdown"] as? [String: Any]
            let hasBreakdown = (breakdown?["has_breakdown"] as? Bool) == true
            if hasBreakdown {
                subLabels = [
                    L10n.t("insights.ui.sub.bill_compare", fallback: "账单对比"),
                    L10n.t("insights.ui.sub.save_rate", fallback: "降本率"),
                    L10n.t("insights.ui.sub.cost_breakdown", fallback: "成本解剖")
                ]
            } else {
                subLabels = [
                    L10n.t("insights.ui.sub.bill_compare", fallback: "账单对比"),
                    L10n.t("insights.ui.sub.save_rate", fallback: "降本率")
                ]
            }
        case "model_mix":
            let handoffs = data["handoff_pairs"] as? [[String: Any]] ?? []
            var mixTabs = [
                L10n.t("insights.ui.sub.evolution", fallback: "趋势演变"),
                L10n.t("insights.ui.sub.model_share", fallback: "模型占比")
            ]
            if !handoffs.isEmpty {
                mixTabs.append(L10n.t("insights.ui.sub.model_handoff", fallback: "模型接力"))
            }
            subLabels = mixTabs
            let defMode = intVal(data, "default_sub_mode", fallback: 0)
            initialSubMode = (defMode == 1) ? 1 : 0
        case "cache_hit":
            let psBuckets = data["prompt_size_buckets"] as? [[String: Any]] ?? []
            var cacheTabs = [
                L10n.t("insights.ui.sub.stability_trend", fallback: "稳定性趋势"),
                L10n.t("insights.ui.sub.model_compare", fallback: "模型对比")
            ]
            if !psBuckets.isEmpty {
                cacheTabs.append(L10n.t("insights.ui.sub.prompt_size", fallback: "上下文长度"))
            }
            subLabels = cacheTabs
        case "coding_rhythm":
            let daily = data["daily"] as? [[String: Any]] ?? []
            if !daily.isEmpty {
                subLabels = [
                    L10n.t("insights.ui.sub.heatmap", fallback: "作息热力"),
                    L10n.t("insights.ui.sub.hourly", fallback: "24h 节律"),
                    L10n.t("insights.ui.sub.activity_calendar", fallback: "活跃日历")
                ]
            } else {
                subLabels = [
                    L10n.t("insights.ui.sub.heatmap", fallback: "作息热力"),
                    L10n.t("insights.ui.sub.hourly", fallback: "24h 节律")
                ]
            }
        case "session_depth":
            let byModel = data["by_model"] as? [[String: Any]] ?? []
            let topTasks = data["top_tasks"] as? [[String: Any]] ?? []
            var labels: [String] = [
                L10n.t("insights.ui.sub.depth_distribution", fallback: "步数分布")
            ]
            if !byModel.isEmpty {
                labels.append(L10n.t("insights.ui.sub.depth_by_model", fallback: "按模型深潜"))
            }
            if !topTasks.isEmpty {
                labels.append(L10n.t("insights.ui.sub.longest_tasks", fallback: "最长任务"))
            }
            subLabels = labels.count >= 2 ? labels : nil
        case "token_velocity":
            subLabels = [
                L10n.t("insights.ui.sub.model_speed", fallback: "模型测速"),
                L10n.t("insights.ui.sub.speed_trend", fallback: "速率走势"),
                L10n.t("insights.ui.sub.ttft_trend", fallback: "首字延迟")
            ]
        default:
            subLabels = nil
        }

        if let subLabels {
            self.subModeSegment = DesignSegmentedControl(
                labels: subLabels,
                trackingMode: .selectOne,
                target: nil,
                action: nil,
                compact: true,
                equalWidthSegments: false,
                segmentHorizontalPadding: subLabels.count >= 4 ? 12 : 16,
                minSegmentWidth: subLabels.count >= 4 ? 48 : 54
            )
        } else {
            self.subModeSegment = nil
        }

        super.init()
        self.subModeIndex = initialSubMode
        win.delegate = self
        win.onCancelOperation = { [weak self] in
            if let pop = self?.infoPopover, pop.isShown {
                pop.performClose(nil)
                return
            }
            self?.dismissSheet()
        }

        if let subModeSegment {
            subModeSegment.selectedSegment = initialSubMode
            subModeSegment.target = self
            subModeSegment.action = #selector(subModeChanged)
            subModeSegment.setContentHuggingPriority(.required, for: .horizontal)
            subModeSegment.setContentCompressionResistancePriority(.required, for: .horizontal)
        }

        // 1. Fixed Header: Title + Scope Pill + Quiet ⓘ Left, Copy Image + Export… Right
        let titleLbl = text(card["title"] as? String ?? "", size: 18.5, weight: .bold)
        titleLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        infoButton.target = self
        infoButton.action = #selector(toggleInfoPopover)
        infoButton.isQuietAccessory = true
        infoButton.preferredIconButtonSize = 22
        infoButton.controlSize = .small
        infoButton.imagePosition = .imageOnly
        if let infoImg = NSImage(systemSymbolName: "info.circle", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 13.5, weight: .regular)) {
            infoImg.isTemplate = true
            infoButton.image = infoImg
        }
        infoButton.contentTintColor = Design.secondary
        infoButton.identifier = NSUserInterfaceItemIdentifier("insight-detail-info-btn")
        infoButton.setAccessibilityLabel(L10n.t("insights.ui.info.a11y", fallback: "核算口径说明"))
        infoButton.setContentHuggingPriority(.required, for: .horizontal)
        infoButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        var titleItems: [NSView] = [titleLbl, infoButton]
        let scopePill = InsightDynamicPillView()
        scopePill.tintColor = Design.secondary
        scopePill.fillAlpha = 0.11
        scopePill.cornerRadiusValue = 8.5
        let sLbl = text(scopeLabel ?? "", size: 10.5, weight: .medium, color: Design.secondary)
        sLbl.lineBreakMode = .byTruncatingTail
        sLbl.translatesAutoresizingMaskIntoConstraints = false
        scopePill.addSubview(sLbl)
        NSLayoutConstraint.activate([
            sLbl.leadingAnchor.constraint(equalTo: scopePill.leadingAnchor, constant: 7),
            sLbl.trailingAnchor.constraint(equalTo: scopePill.trailingAnchor, constant: -7),
            sLbl.topAnchor.constraint(equalTo: scopePill.topAnchor, constant: 2),
            sLbl.bottomAnchor.constraint(equalTo: scopePill.bottomAnchor, constant: -2),
            scopePill.widthAnchor.constraint(lessThanOrEqualToConstant: 210)
        ])
        scopePill.isHidden = (scopeLabel ?? "").isEmpty
        self.scopePillView = scopePill
        self.scopePillLabel = sLbl
        titleItems.append(scopePill)
        let titleRow = horizontal(titleItems, spacing: 6)
        titleRow.alignment = .centerY

        let cpBtn = DesignButton(
            title: L10n.t("insights.ui.export.copy_card", fallback: "复制卡片图片"),
            target: self,
            action: #selector(copyCardImage)
        )
        cpBtn.bezelStyle = .rounded
        cpBtn.isBordered = false
        cpBtn.font = .systemFont(ofSize: 11.5, weight: .medium)
        cpBtn.imagePosition = .imageLeading
        if let img = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .medium)) {
            img.isTemplate = true
            cpBtn.image = img
        }
        cpBtn.setContentHuggingPriority(.required, for: .horizontal)
        cpBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
        cpBtn.identifier = NSUserInterfaceItemIdentifier("insight-detail-copy-btn")
        self.copyButton = cpBtn

        exportButton = button(L10n.t("usage.export_btn", fallback: "导出…"), target: self, action: #selector(showExportMenu))
        exportButton.setContentHuggingPriority(.required, for: .horizontal)
        exportButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        exportButton.identifier = NSUserInterfaceItemIdentifier("insight-detail-export-btn")

        let headerActions = horizontal([cpBtn, exportButton], spacing: 8)
        headerActions.alignment = .centerY
        let headerRow = horizontal([titleRow, flexibleSpace(), headerActions], spacing: 12)
        headerRow.alignment = .centerY

        // 2. Body: Single Unified Focal Hero Canvas (fits 880x580 cleanly without scrolling)
        let heroContent = vertical([], spacing: 8)
        heroContent.detachesHiddenViews = true

        kpiValueLabel.font = cardId == "dev_profile"
            ? .systemFont(ofSize: 23, weight: .bold)
            : .monospacedDigitSystemFont(ofSize: 27, weight: .bold)
        kpiValueLabel.lineBreakMode = .byTruncatingTail
        kpiValueLabel.setContentHuggingPriority(.required, for: .horizontal)
        kpiValueLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        kpiPillLabel.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
        kpiPillLabel.lineBreakMode = .byTruncatingTail
        kpiPillLabel.translatesAutoresizingMaskIntoConstraints = false
        kpiPillView.addSubview(kpiPillLabel)
        NSLayoutConstraint.activate([
            kpiPillLabel.leadingAnchor.constraint(equalTo: kpiPillView.leadingAnchor, constant: 9),
            kpiPillLabel.trailingAnchor.constraint(equalTo: kpiPillView.trailingAnchor, constant: -9),
            kpiPillLabel.topAnchor.constraint(equalTo: kpiPillView.topAnchor, constant: 3),
            kpiPillLabel.bottomAnchor.constraint(equalTo: kpiPillView.bottomAnchor, constant: -3)
        ])
        kpiPillView.setContentHuggingPriority(.required, for: .horizontal)
        kpiPillView.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        let stackSubModeBelow = (cardId == "quota_value" && (subLabels?.count ?? 0) > 2)
        var kpiItems: [NSView] = [kpiValueLabel, kpiPillView, flexibleSpace()]
        if let subModeSegment, !stackSubModeBelow { kpiItems.append(subModeSegment) }
        let kpiHeader = horizontal(kpiItems, spacing: 10)
        kpiHeader.alignment = .centerY
        kpiHeader.detachesHiddenViews = true
        heroContent.addArrangedSubview(kpiHeader)
        fillWidth(kpiHeader, in: heroContent)

        if let subModeSegment, stackSubModeBelow {
            let subModeRow = horizontal([subModeSegment, flexibleSpace()], spacing: 8)
            subModeRow.alignment = .centerY
            heroContent.addArrangedSubview(subModeRow)
            fillWidth(subModeRow, in: heroContent)
            heroContent.setCustomSpacing(6, after: kpiHeader)
            heroContent.setCustomSpacing(8, after: subModeRow)
        }

        chartLegendRow.orientation = .horizontal
        chartLegendRow.alignment = .centerY
        chartLegendRow.spacing = 12
        chartLegendRow.detachesHiddenViews = true
        chartLegendRow.translatesAutoresizingMaskIntoConstraints = false
        chartLegendRow.heightAnchor.constraint(equalToConstant: 18).isActive = true

        hoverContextLabel.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        hoverContextLabel.alignment = .right
        hoverContextLabel.lineBreakMode = .byTruncatingTail
        hoverContextLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        hoverContextLabel.isHidden = true

        heroContent.addArrangedSubview(chartLegendRow)
        fillWidth(chartLegendRow, in: heroContent)
        heroContent.setCustomSpacing(6, after: chartLegendRow)

        chartView.wantsLayer = true
        chartView.translatesAutoresizingMaskIntoConstraints = false
        chartView.heightAnchor.constraint(greaterThanOrEqualToConstant: cardId == "dev_profile" ? 186 : 184).isActive = true
        chartView.setContentHuggingPriority(.init(1), for: .vertical)
        chartView.setContentCompressionResistancePriority(.defaultHigh, for: .vertical)
        chartView.onHoverChanged = { [weak self] payload in
            self?.handleHover(payload)
        }
        heroContent.addArrangedSubview(chartView)
        fillWidth(chartView, in: heroContent)

        // Optional compact single-line contextual note (anomaly / handoffs / modifiers)
        contextNoteLabel.maximumNumberOfLines = 1
        contextNoteLabel.lineBreakMode = .byTruncatingTail
        contextNoteLabel.isHidden = true
        heroContent.addArrangedSubview(contextNoteLabel)
        fillWidth(contextNoteLabel, in: heroContent)

        // Single-Line High-Density Key Takeaway Strip (updates dynamically per sub-mode / quota pool)
        takeawayStrip.wantsLayer = true
        takeawayStrip.isHidden = true
        if let insights = card["insights"] as? [[String: Any]], let first = insights.first {
            let t = first["title"] as? String ?? ""
            let d = first["detail"] as? String ?? ""
            takeawayStrip.configure(title: t, detail: d)
        }
        heroContent.addArrangedSubview(takeawayStrip)
        fillWidth(takeawayStrip, in: heroContent)

        // Dynamic 3-column metrics / dev_profile highlights strip
        metricsDivider.isHidden = true
        metricsHost.detachesHiddenViews = true
        metricsHost.isHidden = true
        heroContent.addArrangedSubview(metricsDivider)
        fillWidth(metricsDivider, in: heroContent)
        heroContent.addArrangedSubview(metricsHost)
        fillWidth(metricsHost, in: heroContent)

        let heroBox = DesignCardBox()
        heroBox.boxType = .custom
        heroBox.titlePosition = .noTitle
        heroBox.cornerRadius = Design.Radius.card
        heroBox.borderWidth = 0.5
        heroBox.borderColor = Design.border
        heroBox.fillColor = Design.card
        heroBox.contentViewMargins = .zero
        heroBox.shadow = Design.cardShadow()
        heroBox.translatesAutoresizingMaskIntoConstraints = false
        heroBox.addSubview(heroContent)
        pin(heroContent, to: heroBox, inset: 14)

        let scrollBody = SheetFeatheredScrollView(topFadeHeight: 8, bottomFadeHeight: 12, rampDistance: 10)
        scrollBody.translatesAutoresizingMaskIntoConstraints = false
        let doc = TopAlignedDocument()
        doc.translatesAutoresizingMaskIntoConstraints = false
        doc.addSubview(heroBox)
        scrollBody.documentView = doc
        NSLayoutConstraint.activate([
            doc.widthAnchor.constraint(equalTo: scrollBody.contentView.widthAnchor),
            doc.heightAnchor.constraint(greaterThanOrEqualTo: scrollBody.contentView.heightAnchor),
            heroBox.leadingAnchor.constraint(equalTo: doc.leadingAnchor, constant: 1),
            heroBox.trailingAnchor.constraint(equalTo: doc.trailingAnchor, constant: -1),
            heroBox.topAnchor.constraint(equalTo: doc.topAnchor, constant: 2),
            heroBox.bottomAnchor.constraint(equalTo: doc.bottomAnchor, constant: -2)
        ])

        // 3. Fixed Footer
        let footerSep = divider()
        exportStatusLabel.stringValue = defaultFooterNote()
        exportStatusLabel.lineBreakMode = .byTruncatingTail
        exportStatusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        doneBtn = button(L10n.t("pricing_sheet.done", fallback: "完成"), target: self, action: #selector(dismissSheet))
        doneBtn.bezelColor = Design.blue
        doneBtn.keyEquivalent = "\r"
        doneBtn.setContentHuggingPriority(.required, for: .horizontal)
        doneBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        let footerRow = horizontal([exportStatusLabel, flexibleSpace(), doneBtn], spacing: 12)
        footerRow.alignment = .centerY

        let surface = SheetVisualEffectView()
        for v in [headerRow, scrollBody, footerSep, footerRow] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            surface.addSubview(v)
        }
        NSLayoutConstraint.activate([
            headerRow.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 20),
            headerRow.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -20),
            headerRow.topAnchor.constraint(equalTo: surface.topAnchor, constant: 14),

            scrollBody.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 20),
            scrollBody.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -20),
            scrollBody.topAnchor.constraint(equalTo: headerRow.bottomAnchor, constant: 10),
            scrollBody.bottomAnchor.constraint(equalTo: footerSep.topAnchor, constant: -9),

            footerSep.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 20),
            footerSep.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -20),
            footerSep.bottomAnchor.constraint(equalTo: footerRow.topAnchor, constant: -10),

            footerRow.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 20),
            footerRow.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -20),
            footerRow.bottomAnchor.constraint(equalTo: surface.bottomAnchor, constant: -14)
        ])

        sheet.contentView = surface
        sheet.initialFirstResponder = doneBtn
        Design.applyControls(surface)

        // Populate initial bottom strip (metrics or dev_profile highlights)
        if cardId == "dev_profile" {
            let highlights = data["highlights"] as? [[String: Any]] ?? []
            rebuildMetricsStrip(
                items: Array(highlights.prefix(3)),
                heading: nil
            )
        } else {
            let metricsArr = (card["metrics"] as? [[String: Any]]) ?? []
            rebuildMetricsStrip(items: Array(metricsArr.prefix(3)), heading: nil)
        }

        renderChart()
    }

    func defaultFooterNote() -> String {
        L10n.t("insights.ui.detail.footer_note", fallback: "基于本地账本核算")
    }

    func applyHeroDisplay(primary: String, pill: String?, tint: NSColor) {
        kpiValueLabel.stringValue = primary
        let cleanPill = (pill ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        kpiPillLabel.stringValue = cleanPill
        kpiPillLabel.textColor = tint
        kpiPillView.tintColor = tint
        kpiPillView.isHidden = cleanPill.isEmpty
    }

    func handleHover(_ payload: InsightChartHoverPayload?) {
        if let payload {
            applyHeroDisplay(primary: payload.primaryValue, pill: payload.secondaryPill, tint: restingHero.tint)
            if !hasColorLegend {
                defaultLegendView?.isHidden = true
                hoverContextLabel.alignment = .left
            } else {
                defaultLegendView?.isHidden = false
                hoverContextLabel.alignment = .right
            }
            hoverContextLabel.stringValue = payload.contextLine
            hoverContextLabel.isHidden = false
        } else {
            applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
            hoverContextLabel.isHidden = true
            defaultLegendView?.isHidden = false
        }
    }

    @objc func toggleInfoPopover() {
        if let pop = infoPopover, pop.isShown {
            pop.performClose(nil)
            return
        }
        var infoKey = "insights.ui.info.\(cardId)"
        if cardId == "session_depth" {
            let data = card["data"] as? [String: Any] ?? [:]
            let env = data["environment_share"] as? [String: Any] ?? [:]
            let hasSsh = (env["has_ssh"] as? Bool) == true && doubleVal(env, "ssh_share_pct") > 0.05
            if !hasSsh { infoKey = "insights.ui.info.session_depth_local" }
        }
        let bodyText = L10n.t(
            infoKey,
            fallback: L10n.t("insights.ui.detail.footer_note", fallback: "基于本地账本核算")
        )
        let titleLbl = text(L10n.t("insights.ui.info.a11y", fallback: "核算口径说明"), size: 12, weight: .semibold)
        let bodyLbl = text(bodyText, size: 11.5, color: Design.secondary, wrap: true)
        let stack = vertical([titleLbl, bodyLbl], spacing: 5)
        fillWidth(titleLbl, in: stack)
        fillWidth(bodyLbl, in: stack)

        let vc = NSViewController()
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 296, height: 100))
        content.addSubview(stack)
        pin(stack, to: content, inset: 14)
        content.widthAnchor.constraint(equalToConstant: 296).isActive = true
        vc.view = content

        let pop = NSPopover()
        pop.behavior = .transient
        pop.contentViewController = vc
        pop.show(relativeTo: infoButton.bounds, of: infoButton, preferredEdge: .maxY)
        infoPopover = pop
    }

    func rebuildMetricsStrip(items: [[String: Any]], heading: String?) {
        for v in metricsHost.arrangedSubviews {
            metricsHost.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        guard !items.isEmpty else {
            metricsDivider.isHidden = true
            metricsHost.isHidden = true
            return
        }
        metricsDivider.isHidden = false
        metricsHost.isHidden = false

        if let heading, !heading.isEmpty {
            let hLbl = text(heading, size: 10.5, weight: .semibold, color: Design.secondary)
            metricsHost.addArrangedSubview(hLbl)
            fillWidth(hLbl, in: metricsHost)
        }

        let strip = NSStackView()
        strip.orientation = .horizontal
        strip.alignment = .centerY
        strip.distribution = .fill
        strip.spacing = 0
        strip.translatesAutoresizingMaskIntoConstraints = false

        var cols: [NSView] = []
        for (idx, m) in items.enumerated() {
            if idx > 0 {
                let vSep = verticalDivider()
                strip.addArrangedSubview(vSep)
                vSep.heightAnchor.constraint(equalTo: strip.heightAnchor, constant: -14).isActive = true
            }
            let mLbl = text(m["label"] as? String ?? "", size: 11, weight: .medium, color: Design.secondary)
            mLbl.lineBreakMode = .byTruncatingTail
            mLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            let mVal = text(m["value"] as? String ?? "—", size: 15.5, weight: .semibold)
            mVal.font = .monospacedDigitSystemFont(ofSize: 15.5, weight: .semibold)
            mVal.lineBreakMode = .byTruncatingTail
            mVal.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            let mDet = text(m["detail"] as? String ?? "", size: 11, color: Design.secondary)
            mDet.lineBreakMode = .byTruncatingTail
            mDet.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            let colStack = vertical([mLbl, mVal, mDet], spacing: 2)
            for child in colStack.arrangedSubviews { fillWidth(child, in: colStack) }

            let colWrap = NSView()
            colWrap.translatesAutoresizingMaskIntoConstraints = false
            colWrap.addSubview(colStack)
            let lead: CGFloat = idx == 0 ? 0 : 12
            let trail: CGFloat = idx == items.count - 1 ? 0 : 12
            NSLayoutConstraint.activate([
                colStack.leadingAnchor.constraint(equalTo: colWrap.leadingAnchor, constant: lead),
                colStack.trailingAnchor.constraint(equalTo: colWrap.trailingAnchor, constant: -trail),
                colStack.topAnchor.constraint(equalTo: colWrap.topAnchor, constant: 2),
                colStack.bottomAnchor.constraint(equalTo: colWrap.bottomAnchor, constant: -2)
            ])
            strip.addArrangedSubview(colWrap)
            cols.append(colWrap)
        }
        if cols.count > 1 {
            for col in cols.dropFirst() {
                col.widthAnchor.constraint(equalTo: cols[0].widthAnchor).isActive = true
            }
        }
        metricsHost.addArrangedSubview(strip)
        fillWidth(strip, in: metricsHost)
    }

    func setContextNote(_ textValue: String?) {
        let trimmed = (textValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        contextNoteLabel.stringValue = trimmed
        contextNoteLabel.isHidden = trimmed.isEmpty
    }

    func setStyledChartLegend(_ items: [(String, NSColor, Bool)]?, fallbackText: String? = nil) {
        for v in chartLegendRow.arrangedSubviews {
            chartLegendRow.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        var legendViews: [NSView] = []
        if let items, !items.isEmpty {
            hasColorLegend = true
            for (label, color, hollow) in items {
                let dot = InsightLegendDotView(color: color, hollow: hollow)
                let lbl = text(label, size: 11, weight: .medium, color: Design.secondary)
                lbl.lineBreakMode = .byTruncatingTail
                let pair = horizontal([dot, lbl], spacing: 5)
                legendViews.append(pair)
            }
        } else {
            hasColorLegend = false
            let hint = text(fallbackText ?? L10n.t("insights.ui.detail.hover_hint", fallback: "移动指针查看周期明细"), size: 11.5, color: Design.secondary)
            legendViews.append(hint)
        }
        let legendWrap = horizontal(legendViews, spacing: 12)
        legendWrap.setContentHuggingPriority(.required, for: .horizontal)
        legendWrap.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
        defaultLegendView = legendWrap
        hoverContextLabel.isHidden = true
        chartLegendRow.addArrangedSubview(legendWrap)
        chartLegendRow.addArrangedSubview(flexibleSpace())
        chartLegendRow.addArrangedSubview(hoverContextLabel)
    }

    func setChartLegend(_ items: [(String, NSColor)]?, fallbackText: String? = nil) {
        setStyledChartLegend(items?.map { ($0.0, $0.1, false) }, fallbackText: fallbackText)
    }

    func setHeatmapLegend(tint: NSColor, lowLabel: String, highLabel: String) {
        for v in chartLegendRow.arrangedSubviews {
            chartLegendRow.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        hasColorLegend = true
        let low = text(lowLabel, size: 10.5, weight: .medium, color: Design.secondary)
        let high = text(highLabel, size: 10.5, weight: .medium, color: Design.secondary)
        let swatches: [NSView] = ([0.0, 0.24, 0.46, 0.70, 0.95] as [CGFloat]).map {
            InsightHeatmapSwatchView(tint: tint, opacity: $0)
        }
        let swatchStack = horizontal(swatches, spacing: 3)
        let legendWrap = horizontal([low, swatchStack, high], spacing: 6)
        legendWrap.setContentHuggingPriority(.required, for: .horizontal)
        legendWrap.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
        defaultLegendView = legendWrap
        hoverContextLabel.isHidden = true
        chartLegendRow.addArrangedSubview(legendWrap)
        chartLegendRow.addArrangedSubview(flexibleSpace())
        chartLegendRow.addArrangedSubview(hoverContextLabel)
    }

    static func formatCompactUsd(_ val: Double) -> String {
        guard val.isFinite else { return "$0.00" }
        let sign = val < 0 ? "-" : ""
        let absVal = abs(val)
        if absVal >= 1000 {
            let fmt = NumberFormatter()
            fmt.numberStyle = .decimal
            fmt.maximumFractionDigits = 0
            return "\(sign)$\(fmt.string(from: NSNumber(value: round(absVal))) ?? String(format: "%.0f", absVal))"
        }
        return absVal >= 10 ? String(format: "%@$%.1f", sign, absVal) : String(format: "%@$%.2f", sign, absVal)
    }

    static func formatCompactTokens(_ count: Double) -> String {
        if count >= 1_000_000_000 { return String(format: "%.2fB", count / 1_000_000_000.0) }
        if count >= 1_000_000 { return String(format: "%.1fM", count / 1_000_000.0) }
        if count >= 1_000 { return String(format: "%.1fK", count / 1_000.0) }
        return "\(Int(round(count)))"
    }
}
