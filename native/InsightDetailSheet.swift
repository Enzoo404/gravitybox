import Cocoa
import UniformTypeIdentifiers

// MARK: - Interactive Chart View for Insight Detail Sheet
final class InsightDetailChartCanvasView: NSView {
    enum Mode {
        case line(points: [(label: String, value: Double, rough: Bool, tooltip: String)], tint: NSColor, refLine: (Double, String)?)
        case bars(items: [(label: String, primary: Double, secondary: Double, tooltip: String)], primaryTint: NSColor, secondaryTint: NSColor)
        case horizontalBars(items: [(label: String, sharePct: Double, rightText: String, tint: NSColor)])
        case heatmap(matrix: [[Int]], tint: NSColor)
        case highlights(items: [(label: String, value: String, detail: String)], traits: [String])
        case empty(message: String)
    }

    var mode: Mode = .empty(message: "") {
        didSet {
            hoveredIndex = nil
            needsDisplay = true
        }
    }
    var onHoverTextChanged: ((String?) -> Void)?

    private var hoveredIndex: Int? {
        didSet {
            if oldValue != hoveredIndex { needsDisplay = true }
        }
    }
    private var hitRects: [(rect: NSRect, text: String)] = []
    private var trackingArea: NSTrackingArea?

    override var isOpaque: Bool { false }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self
        )
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        if let found = hitRects.enumerated().first(where: { $0.element.rect.contains(pt) }) {
            hoveredIndex = found.offset
            onHoverTextChanged?(found.element.text)
        } else {
            hoveredIndex = nil
            onHoverTextChanged?(nil)
        }
    }

    override func mouseExited(with event: NSEvent) {
        hoveredIndex = nil
        onHoverTextChanged?(nil)
    }

    override func draw(_ dirtyRect: NSRect) {
        hitRects = []
        guard bounds.width > 40, bounds.height > 40 else { return }

        switch mode {
        case .empty(let msg):
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12.5, weight: .regular),
                .foregroundColor: Design.secondary
            ]
            let s = msg as NSString
            let sz = s.size(withAttributes: attrs)
            s.draw(at: NSPoint(x: (bounds.width - sz.width) / 2, y: (bounds.height - sz.height) / 2), withAttributes: attrs)

        case .line(let points, let tint, let refLine):
            guard !points.isEmpty else { return }
            let padL: CGFloat = 54
            let padR: CGFloat = 16
            let padT: CGFloat = 22
            let padB: CGFloat = 26
            let plotW = bounds.width - padL - padR
            let plotH = bounds.height - padT - padB
            let maxVal = max(0.01, max(points.map(\.value).max() ?? 1, refLine?.0 ?? 0) * 1.15)
            let axisAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                .foregroundColor: Design.secondary
            ]

            for i in 0...3 {
                let y = padB + plotH * CGFloat(i) / 3.0
                Design.border.withAlphaComponent(0.6).setStroke()
                let g = NSBezierPath()
                g.move(to: NSPoint(x: padL, y: y))
                g.line(to: NSPoint(x: padL + plotW, y: y))
                g.lineWidth = 0.75
                g.stroke()
                let label = String(format: "%.1f", maxVal * Double(i) / 3.0) as NSString
                let sz = label.size(withAttributes: axisAttrs)
                label.draw(at: NSPoint(x: padL - sz.width - 8, y: y - sz.height / 2), withAttributes: axisAttrs)
            }

            if let (refVal, refLabel) = refLine {
                let ry = padB + plotH * CGFloat(refVal / maxVal)
                Design.GlassIconTone.emerald.color.withAlphaComponent(0.75).setStroke()
                let rp = NSBezierPath()
                rp.move(to: NSPoint(x: padL, y: ry))
                rp.line(to: NSPoint(x: padL + plotW, y: ry))
                rp.lineWidth = 1.0
                rp.setLineDash([4, 4], count: 2, phase: 0)
                rp.stroke()
                let s = refLabel as NSString
                let sz = s.size(withAttributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .medium), .foregroundColor: Design.GlassIconTone.emerald.color])
                s.draw(at: NSPoint(x: padL + plotW - sz.width, y: ry + 3), withAttributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .medium), .foregroundColor: Design.GlassIconTone.emerald.color])
            }

            let stepX = points.count == 1 ? 0 : plotW / CGFloat(points.count - 1)
            let path = NSBezierPath()
            let area = NSBezierPath()
            var coords: [NSPoint] = []
            for (idx, pt) in points.enumerated() {
                let px = points.count == 1 ? padL + plotW / 2 : padL + CGFloat(idx) * stepX
                let py = padB + plotH * CGFloat(max(0, pt.value) / maxVal)
                let p = NSPoint(x: px, y: py)
                coords.append(p)
                if idx == 0 {
                    path.move(to: p)
                    area.move(to: NSPoint(x: px, y: padB))
                    area.line(to: p)
                } else {
                    path.line(to: p)
                    area.line(to: p)
                }
                let hitW = max(16, stepX)
                hitRects.append((NSRect(x: px - hitW / 2, y: padB, width: hitW, height: plotH), pt.tooltip))
            }
            if points.count >= 2 {
                area.line(to: NSPoint(x: coords.last!.x, y: padB))
                area.close()
                NSGradient(starting: tint.withAlphaComponent(0.24), ending: tint.withAlphaComponent(0.01))?.draw(in: area, angle: 270)
                tint.setStroke()
                path.lineWidth = 2.2
                path.lineCapStyle = .round
                path.lineJoinStyle = .round
                path.stroke()
            }

            let labelStep = max(1, Int(ceil(Double(points.count) / 6.0)))
            for (idx, pt) in points.enumerated() {
                let c = coords[idx]
                let isHov = hoveredIndex == idx
                let r: CGFloat = isHov ? 5.5 : 3.8
                let dot = NSBezierPath(ovalIn: NSRect(x: c.x - r, y: c.y - r, width: r * 2, height: r * 2))
                if pt.rough {
                    Design.card.setFill()
                    dot.fill()
                    NSColor.systemOrange.setStroke()
                    dot.lineWidth = 1.8
                    dot.stroke()
                } else {
                    tint.setFill()
                    dot.fill()
                }
                if idx == 0 || idx == points.count - 1 || idx % labelStep == 0 {
                    let lbl = pt.label as NSString
                    let sz = lbl.size(withAttributes: axisAttrs)
                    lbl.draw(at: NSPoint(x: c.x - sz.width / 2, y: 6), withAttributes: axisAttrs)
                }
            }

        case .bars(let items, let primaryTint, let secondaryTint):
            guard !items.isEmpty else { return }
            let padL: CGFloat = 54
            let padR: CGFloat = 16
            let padT: CGFloat = 16
            let padB: CGFloat = 26
            let plotW = bounds.width - padL - padR
            let plotH = bounds.height - padT - padB
            let maxVal = max(0.01, (items.map { $0.primary + $0.secondary }.max() ?? 1) * 1.12)
            let gap: CGFloat = max(4, min(10, plotW / CGFloat(items.count) * 0.25))
            let bw = max(6, (plotW - gap * CGFloat(max(0, items.count - 1))) / CGFloat(items.count))
            let axisAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                .foregroundColor: Design.secondary
            ]
            let step = max(1, Int(ceil(Double(items.count) / 6.0)))
            for (idx, item) in items.enumerated() {
                let bx = padL + CGFloat(idx) * (bw + gap)
                let h1 = plotH * CGFloat(max(0, item.primary) / maxVal)
                let h2 = plotH * CGFloat(max(0, item.secondary) / maxVal)
                let alpha: CGFloat = (hoveredIndex == nil || hoveredIndex == idx) ? 1.0 : 0.45
                if h1 > 0.5 {
                    primaryTint.withAlphaComponent(alpha).setFill()
                    NSBezierPath(roundedRect: NSRect(x: bx, y: padB, width: bw, height: h1), xRadius: 3, yRadius: 3).fill()
                }
                if h2 > 0.5 {
                    secondaryTint.withAlphaComponent(alpha * 0.85).setFill()
                    NSBezierPath(roundedRect: NSRect(x: bx, y: padB + h1 + 1.5, width: bw, height: h2), xRadius: 3, yRadius: 3).fill()
                }
                hitRects.append((NSRect(x: bx - gap / 2, y: padB, width: bw + gap, height: plotH), item.tooltip))
                if idx == 0 || idx == items.count - 1 || idx % step == 0 {
                    let lbl = item.label as NSString
                    let sz = lbl.size(withAttributes: axisAttrs)
                    lbl.draw(at: NSPoint(x: bx + bw / 2 - sz.width / 2, y: 6), withAttributes: axisAttrs)
                }
            }

        case .horizontalBars(let items):
            let padX: CGFloat = 14
            let barW = bounds.width - padX * 2
            let rowH: CGFloat = min(40, (bounds.height - 16) / CGFloat(max(1, items.count)))
            let nameAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .medium), .foregroundColor: NSColor.labelColor]
            let rightAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium), .foregroundColor: Design.secondary]
            for (idx, item) in items.enumerated() {
                let topY = bounds.height - 12 - CGFloat(idx) * rowH
                (item.label as NSString).draw(at: NSPoint(x: padX, y: topY - 15), withAttributes: nameAttrs)
                let rStr = item.rightText as NSString
                let rSz = rStr.size(withAttributes: rightAttrs)
                rStr.draw(at: NSPoint(x: padX + barW - rSz.width, y: topY - 15), withAttributes: rightAttrs)
                let trackRect = NSRect(x: padX, y: topY - 29, width: barW, height: 7)
                Design.track.setFill()
                NSBezierPath(roundedRect: trackRect, xRadius: 3.5, yRadius: 3.5).fill()
                let fillW = max(4, barW * CGFloat(min(100, max(0, item.sharePct)) / 100.0))
                item.tint.setFill()
                NSBezierPath(roundedRect: NSRect(x: padX, y: topY - 29, width: fillW, height: 7), xRadius: 3.5, yRadius: 3.5).fill()
            }

        case .heatmap(let matrix, let tint):
            let days = L10n.shared.currentLocale == "en"
                ? ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
                : ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
            let padL: CGFloat = 38
            let padR: CGFloat = 10
            let padB: CGFloat = 22
            let padT: CGFloat = 10
            let gap: CGFloat = 3.5
            let cw = max(8, (bounds.width - padL - padR - gap * 23) / 24.0)
            let ch = min(24, max(10, (bounds.height - padT - padB - gap * 6) / 7.0))
            let maxVal = max(1, matrix.flatMap { $0 }.max() ?? 1)
            let lblAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular), .foregroundColor: Design.secondary]

            for dow in 0..<min(7, matrix.count) {
                let y = bounds.height - padT - CGFloat(dow + 1) * ch - CGFloat(dow) * gap
                (days[dow] as NSString).draw(at: NSPoint(x: 4, y: y + (ch - 12) / 2), withAttributes: lblAttrs)
                for hr in 0..<min(24, matrix[dow].count) {
                    let x = padL + CGFloat(hr) * (cw + gap)
                    let val = matrix[dow][hr]
                    let ratio = val > 0 ? min(1.0, Double(val) / Double(maxVal)) : 0
                    let color = ratio == 0 ? Design.track : tint.withAlphaComponent(CGFloat(0.22 + ratio * 0.78))
                    color.setFill()
                    let r = NSRect(x: x, y: y, width: cw, height: ch)
                    NSBezierPath(roundedRect: r, xRadius: 3.5, yRadius: 3.5).fill()
                    hitRects.append((r, "\(days[dow]) \(String(format: "%02d:00", hr)) · \(val)"))
                }
            }
            for hr in [0, 4, 8, 12, 16, 20, 23] {
                let x = padL + CGFloat(hr) * (cw + gap)
                (String(format: "%02d", hr) as NSString).draw(at: NSPoint(x: x, y: 4), withAttributes: lblAttrs)
            }

        case .highlights(let items, let traits):
            let pad: CGFloat = 10
            var tx = pad
            let traitY = bounds.height - 28
            for trait in traits.prefix(4) {
                let s = trait as NSString
                let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 11, weight: .medium), .foregroundColor: Design.blue]
                let sz = s.size(withAttributes: attrs)
                let pw = sz.width + 18
                if tx + pw > bounds.width - pad { break }
                Design.blue.withAlphaComponent(0.12).setFill()
                NSBezierPath(roundedRect: NSRect(x: tx, y: traitY, width: pw, height: 22), xRadius: 11, yRadius: 11).fill()
                s.draw(at: NSPoint(x: tx + 9, y: traitY + 4), withAttributes: attrs)
                tx += pw + 8
            }
            let cols = 3
            let gap: CGFloat = 10
            let tw = (bounds.width - pad * 2 - gap * CGFloat(cols - 1)) / CGFloat(cols)
            let th = (bounds.height - 46 - gap) / 2.0
            for (i, hl) in items.prefix(6).enumerated() {
                let col = i % cols
                let row = i / cols
                let x = pad + CGFloat(col) * (tw + gap)
                let y = bounds.height - 40 - CGFloat(row + 1) * th - CGFloat(row) * gap
                let rect = NSRect(x: x, y: y, width: tw, height: th)
                Design.track.withAlphaComponent(0.55).setFill()
                NSBezierPath(roundedRect: rect, xRadius: 10, yRadius: 10).fill()
                (hl.label as NSString).draw(at: NSPoint(x: x + 12, y: y + th - 22), withAttributes: [.font: NSFont.systemFont(ofSize: 11, weight: .medium), .foregroundColor: Design.secondary])
                (hl.value as NSString).draw(at: NSPoint(x: x + 12, y: y + th / 2 - 12), withAttributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 20, weight: .bold), .foregroundColor: NSColor.labelColor])
                (hl.detail as NSString).draw(at: NSPoint(x: x + 12, y: y + 10), withAttributes: [.font: NSFont.systemFont(ofSize: 10.5, weight: .regular), .foregroundColor: Design.secondary])
            }
        }
    }
}

// MARK: - Centered Modal Detail Sheet for Single Insight Card
final class InsightDetailSheetController: NSObject, NSWindowDelegate {
    unowned let app: Assistant
    let sheet: NSWindow
    let cardId: String
    let card: [String: Any]
    let range: String
    let accountId: String
    let environmentId: String
    var onDismiss: (() -> Void)?

    private let chartView = InsightDetailChartCanvasView()
    private let hoverLabel = text("", size: 11, color: Design.secondary)
    private let subModeSegment: DesignSegmentedControl?
    private let themeSegment: DesignSegmentedControl
    private let qrToggle = NSButton(checkboxWithTitle: L10n.t("insights.ui.export.qr_toggle", fallback: "附带二维码"), target: nil, action: nil)
    private let nicknameField = NSTextField()
    private var exportPngBtn: NSButton!
    private var exportPdfBtn: NSButton!
    private let exportStatusLabel = text("", size: 11, color: Design.secondary)
    private var subModeIndex = 0
    private var exporting = false
    private weak var hostWindow: NSWindow?

    init(
        app: Assistant,
        cardId: String,
        card: [String: Any],
        range: String,
        accountId: String,
        environmentId: String
    ) {
        self.app = app
        self.cardId = cardId
        self.card = card
        self.range = range
        self.accountId = accountId
        self.environmentId = environmentId

        self.sheet = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 760, height: 580),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        self.sheet.isReleasedWhenClosed = false
        self.sheet.title = card["title"] as? String ?? ""

        self.themeSegment = DesignSegmentedControl(
            labels: [
                L10n.t("insights.ui.export.theme_dark", fallback: "深色海报"),
                L10n.t("insights.ui.export.theme_light", fallback: "浅色海报")
            ],
            trackingMode: .selectOne,
            target: nil,
            action: nil,
            compact: true,
            equalWidthSegments: false,
            segmentHorizontalPadding: 10,
            minSegmentWidth: 56
        )

        let subLabels: [String]?
        switch cardId {
        case "coding_rhythm":
            subLabels = [L10n.t("insights.ui.sub.heatmap", fallback: "作息热力"), L10n.t("insights.ui.sub.daily_calls", fallback: "每日调用")]
        case "token_velocity":
            subLabels = ["tok/s", "TTFT (s)"]
        case "cache_hit":
            subLabels = [L10n.t("insights.ui.sub.trend", fallback: "趋势"), L10n.t("insights.ui.sub.by_model", fallback: "按模型")]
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
                segmentHorizontalPadding: 10,
                minSegmentWidth: 54
            )
        } else {
            self.subModeSegment = nil
        }

        super.init()
        self.sheet.delegate = self

        let isDarkApp = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        themeSegment.selectedSegment = isDarkApp ? 0 : 1
        qrToggle.state = .on
        qrToggle.font = .systemFont(ofSize: 11.5)

        nicknameField.placeholderString = L10n.t("insights.ui.export.nickname_placeholder", fallback: "可选署名（默认匿名）")
        nicknameField.font = .systemFont(ofSize: 11.5)
        nicknameField.translatesAutoresizingMaskIntoConstraints = false
        nicknameField.widthAnchor.constraint(equalToConstant: 148).isActive = true

        if let subModeSegment {
            subModeSegment.selectedSegment = 0
            subModeSegment.target = self
            subModeSegment.action = #selector(subModeChanged)
        }

        let titleLbl = text(card["title"] as? String ?? "", size: 18, weight: .bold)
        let subtitleLbl = text(card["subtitle"] as? String ?? "", size: 12, color: Design.secondary)
        let closeBtn = button(L10n.t("common.ok", fallback: "完成"), target: self, action: #selector(dismissSheet))
        let topRow = horizontal([vertical([titleLbl, subtitleLbl], spacing: 2), flexibleSpace(), closeBtn], spacing: 10)
        topRow.alignment = .centerY

        let kpiVal = text(card["headline_value"] as? String ?? "—", size: 26, weight: .bold)
        kpiVal.font = .monospacedDigitSystemFont(ofSize: 26, weight: .bold)
        let kpiUnit = text(card["headline_unit"] as? String ?? "", size: 12, weight: .semibold, color: Design.GlassIconTone.emerald.color)
        let kpiSummary = text(card["summary_line"] as? String ?? "", size: 12, color: Design.secondary)
        var kpiRowItems: [NSView] = [kpiVal, kpiUnit, flexibleSpace()]
        if let subModeSegment { kpiRowItems.append(subModeSegment) }
        let kpiHeader = horizontal(kpiRowItems, spacing: 8)
        kpiHeader.alignment = .centerY

        hoverLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        hoverLabel.alignment = .right
        let subInfoRow = horizontal([kpiSummary, flexibleSpace(), hoverLabel], spacing: 8)

        chartView.translatesAutoresizingMaskIntoConstraints = false
        chartView.heightAnchor.constraint(equalToConstant: 236).isActive = true
        chartView.onHoverTextChanged = { [weak self] txt in
            self?.hoverLabel.stringValue = txt ?? ""
        }

        let chartBox = group([kpiHeader, subInfoRow, chartView], inset: 14, spacing: 8)
        if let st = groupStack(chartBox) {
            for v in st.arrangedSubviews { fillWidth(v, in: st) }
        }

        // Narrative section
        let narrativeTitle = text(L10n.t("insights.ui.analysis_heading", fallback: "本地数据解析"), size: 11.5, weight: .semibold, color: Design.secondary)
        let lines = (card["narrative"] as? [String]) ?? []
        var narrativeViews: [NSView] = [narrativeTitle]
        for line in lines.prefix(3) {
            narrativeViews.append(text("•  \(line)", size: 12.5, color: .labelColor, wrap: true))
        }
        let narrativeBox = group(narrativeViews, inset: 12, spacing: 6)
        if let st = groupStack(narrativeBox) {
            for v in st.arrangedSubviews { fillWidth(v, in: st) }
        }

        // Export toolbar
        exportPngBtn = button(L10n.t("insights.ui.export.png", fallback: "导出 PNG"), target: self, action: #selector(exportPng))
        exportPngBtn.bezelColor = Design.blue
        exportPdfBtn = button(L10n.t("insights.ui.export.pdf", fallback: "导出 PDF"), target: self, action: #selector(exportPdf))

        let exportControls = horizontal([themeSegment, qrToggle, nicknameField, flexibleSpace(), exportPdfBtn, exportPngBtn], spacing: 8)
        exportControls.alignment = .centerY

        let root = vertical([topRow, chartBox, narrativeBox, exportControls, exportStatusLabel], spacing: 12)
        root.translatesAutoresizingMaskIntoConstraints = false
        for child in root.arrangedSubviews { fillWidth(child, in: root) }

        let container = NSView(frame: sheet.contentRect(forFrameRect: sheet.frame))
        container.addSubview(root)
        NSLayoutConstraint.activate([
            root.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 18),
            root.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -18),
            root.topAnchor.constraint(equalTo: container.topAnchor, constant: 16),
            root.bottomAnchor.constraint(lessThanOrEqualTo: container.bottomAnchor, constant: -14)
        ])
        sheet.contentView = container
        Design.applyControls(container)
        renderChart()
    }

    func present(on window: NSWindow) {
        hostWindow = window
        app.presentRetainedSheet(controller: self, sheet: sheet, in: window) { [weak self] _ in
            self?.onDismiss?()
        }
    }

    @objc func dismissSheet() {
        if let hostWindow {
            hostWindow.endSheet(sheet)
        } else {
            sheet.close()
        }
    }

    @objc private func subModeChanged() {
        subModeIndex = subModeSegment?.selectedSegment ?? 0
        hoverLabel.stringValue = ""
        renderChart()
    }

    private func renderChart() {
        let data = card["data"] as? [String: Any] ?? [:]
        switch cardId {
        case "quota_value":
            let series = data["series"] as? [[String: Any]] ?? []
            if let primary = series.first,
               let pts = primary["points"] as? [[String: Any]], !pts.isEmpty {
                let mapped = pts.map { pt -> (String, Double, Bool, String) in
                    let lbl = pt["date_label"] as? String ?? ""
                    let usd = doubleVal(pt, "implied_full_usd")
                    let rough = (pt["is_rough"] as? Bool) == true
                    let cache = pt["cache_rate_pct"] as? NSNumber
                    let cacheStr = cache.map { String(format: " · Cache %.0f%%", $0.doubleValue) } ?? ""
                    return (lbl, usd, rough, "\(lbl) · $\(String(format: "%.2f", usd))\(cacheStr)")
                }
                let avg = (primary["avg_implied_full_usd"] as? NSNumber)?.doubleValue
                chartView.mode = .line(
                    points: mapped,
                    tint: Design.blue,
                    refLine: avg.map { ($0, String(format: "Avg $%.2f", $0)) }
                )
            } else {
                chartView.mode = .empty(message: card["summary_line"] as? String ?? "")
            }

        case "compute_value":
            let buckets = data["buckets"] as? [[String: Any]] ?? []
            let items = buckets.suffix(18).map { b -> (String, Double, Double, String) in
                let lbl = b["label"] as? String ?? ""
                let usd = doubleVal(b, "usd")
                let saved = doubleVal(b, "cache_saved_usd")
                return (lbl, usd, saved, "\(lbl) · $\(String(format: "%.2f", usd)) (+\(String(format: "$%.2f", saved)))")
            }
            chartView.mode = items.isEmpty ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "暂无图表数据")) : .bars(items: items, primaryTint: Design.blue, secondaryTint: Design.GlassIconTone.emerald.color)

        case "model_mix":
            let models = data["top_models"] as? [[String: Any]] ?? []
            let palette: [NSColor] = [Design.blue, Design.GlassIconTone.emerald.color, .systemIndigo, .systemOrange, .systemTeal, .systemGray]
            let items = models.prefix(6).enumerated().map { idx, m -> (String, Double, String, NSColor) in
                let name = m["display_name"] as? String ?? (m["model"] as? String ?? "")
                let share = doubleVal(m, "share_pct")
                let reqs = intVal(m, "requests")
                return (name, share, String(format: "%.1f%% · %d", share, reqs), palette[idx % palette.count])
            }
            chartView.mode = items.isEmpty ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "暂无图表数据")) : .horizontalBars(items: items)

        case "cache_hit":
            if subModeIndex == 1 {
                let byModel = data["by_model"] as? [[String: Any]] ?? []
                let items = byModel.prefix(6).map { m -> (String, Double, String, NSColor) in
                    let name = m["display_name"] as? String ?? ""
                    let rate = doubleVal(m, "hit_rate_pct")
                    return (name, rate, String(format: "%.1f%%", rate), .systemTeal)
                }
                chartView.mode = items.isEmpty ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "暂无图表数据")) : .horizontalBars(items: items)
            } else {
                let buckets = data["buckets"] as? [[String: Any]] ?? []
                let pts = buckets.map { b -> (String, Double, Bool, String) in
                    let lbl = b["label"] as? String ?? ""
                    let rate = doubleVal(b, "hit_rate_pct")
                    return (lbl, rate, false, "\(lbl) · \(String(format: "%.1f%%", rate))")
                }
                chartView.mode = pts.isEmpty ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "暂无图表数据")) : .line(points: pts, tint: .systemTeal, refLine: (75, "75%"))
            }

        case "coding_rhythm":
            if subModeIndex == 1 {
                let daily = data["daily"] as? [[String: Any]] ?? []
                let items = daily.suffix(24).map { d -> (String, Double, Double, String) in
                    let date = d["date"] as? String ?? ""
                    let reqs = Double(intVal(d, "requests"))
                    return (String(date.suffix(5)), reqs, 0, "\(date) · \(Int(reqs))")
                }
                chartView.mode = items.isEmpty ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "暂无图表数据")) : .bars(items: items, primaryTint: Design.blue, secondaryTint: Design.GlassIconTone.emerald.color)
            } else {
                let rawMatrix = data["heatmap_requests"] as? [[NSNumber]] ?? []
                let matrix = rawMatrix.map { $0.map(\.intValue) }
                chartView.mode = matrix.isEmpty ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "暂无图表数据")) : .heatmap(matrix: matrix, tint: Design.blue)
            }

        case "token_velocity":
            let buckets = data["buckets"] as? [[String: Any]] ?? []
            let isTtft = subModeIndex == 1
            let pts = buckets.compactMap { b -> (String, Double, Bool, String)? in
                let lbl = b["label"] as? String ?? ""
                let key = isTtft ? "median_ttft_sec" : "avg_tps"
                guard let num = b[key] as? NSNumber else { return nil }
                let val = num.doubleValue
                let unit = isTtft ? "s" : " tok/s"
                return (lbl, val, false, "\(lbl) · \(String(format: "%.1f", val))\(unit)")
            }
            chartView.mode = pts.isEmpty ? .empty(message: card["summary_line"] as? String ?? "") : .line(points: pts, tint: isTtft ? .systemOrange : Design.blue, refLine: nil)

        case "session_depth":
            let dist = data["distribution"] as? [[String: Any]] ?? []
            let labelsMap: [String: String] = L10n.shared.currentLocale == "en"
                ? ["short": "Short (1–3 turns)", "medium": "Medium (4–12)", "long": "Long (13–30)", "deep": "Deep (31+)"]
                : ["short": "短对话（1–3 轮）", "medium": "中对话（4–12 轮）", "long": "长对话（13–30 轮）", "deep": "深度会话（31+ 轮）"]
            let colors: [NSColor] = [.systemIndigo, Design.blue, .systemTeal, Design.GlassIconTone.emerald.color]
            let items = dist.enumerated().map { idx, d -> (String, Double, String, NSColor) in
                let id = d["id"] as? String ?? ""
                let share = doubleVal(d, "share_pct")
                let count = intVal(d, "sessions")
                return (labelsMap[id] ?? id, share, "\(count) (\(String(format: "%.1f%%", share)))", colors[idx % colors.count])
            }
            chartView.mode = items.isEmpty ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "暂无图表数据")) : .horizontalBars(items: items)

        default:
            let rawHighlights = data["highlights"] as? [[String: Any]] ?? []
            let highlights = rawHighlights.map { ($0["label"] as? String ?? "", $0["value"] as? String ?? "—", $0["detail"] as? String ?? "") }
            let traits = data["traits"] as? [String] ?? []
            chartView.mode = .highlights(items: highlights, traits: traits)
        }
    }

    @objc private func exportPng() {
        runPosterExport(asPdf: false)
    }

    @objc private func exportPdf() {
        runPosterExport(asPdf: true)
    }

    private func runPosterExport(asPdf: Bool) {
        guard !exporting else { return }
        exporting = true
        exportPngBtn.isEnabled = false
        exportPdfBtn.isEnabled = false
        exportStatusLabel.stringValue = L10n.t("insights.ui.export.generating", fallback: "正在生成高清矢量海报…")

        let theme = themeSegment.selectedSegment == 1 ? "light" : "dark"
        let payload: [String: Any] = [
            "command": "insights_poster_svg",
            "kind": "card",
            "cardId": cardId,
            "range": range,
            "accountId": accountId,
            "environmentId": environmentId,
            "theme": theme,
            "showQrCode": qrToggle.state == .on,
            "nickname": nicknameField.stringValue
        ]
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                switch result {
                case .failure(let err):
                    self.finishExport(error: err.localizedDescription)
                case .success(let value):
                    guard let svg = value["svg"] as? String else {
                        self.finishExport(error: L10n.t("insights.ui.export.err_invalid", fallback: "海报内容为空"))
                        return
                    }
                    let w = CGFloat((value["width"] as? NSNumber)?.doubleValue ?? 1080)
                    let h = CGFloat((value["height"] as? NSNumber)?.doubleValue ?? 1350)
                    let baseName = (value["suggestedFilename"] as? String ?? "gravitybox-insight-\(self.cardId).png")
                        .replacingOccurrences(of: ".png", with: "")
                    let fileName = asPdf ? "\(baseName).pdf" : "\(baseName).png"
                    let renderBlock: (@escaping (Result<Data, Error>) -> Void) -> Void = { cb in
                        if asPdf {
                            PosterExportRenderer.renderSvgToPdfData(svg: svg, width: w, height: h, completion: cb)
                        } else {
                            PosterExportRenderer.renderSvgToPngData(svg: svg, width: w, height: h, scale: 2.0, completion: cb)
                        }
                    }
                    renderBlock { renderResult in
                        switch renderResult {
                        case .failure(let err):
                            self.finishExport(error: err.localizedDescription)
                        case .success(let data):
                            PosterExportRenderer.presentSavePanel(
                                window: self.sheet,
                                suggestedFilename: fileName,
                                contentType: asPdf ? .pdf : .png,
                                stateDir: self.app.state
                            ) { url in
                                guard let url else {
                                    self.finishExport(message: "")
                                    return
                                }
                                do {
                                    try data.write(to: url, options: .atomic)
                                    self.finishExport(message: L10n.t("insights.ui.export.saved", ["file": url.lastPathComponent], fallback: "已导出：\(url.lastPathComponent)"))
                                } catch {
                                    self.finishExport(error: error.localizedDescription)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func finishExport(message: String? = nil, error: String? = nil) {
        exporting = false
        exportPngBtn.isEnabled = true
        exportPdfBtn.isEnabled = true
        if let error {
            exportStatusLabel.textColor = accessibleWarningColor()
            exportStatusLabel.stringValue = error
        } else {
            exportStatusLabel.textColor = Design.GlassIconTone.emerald.color
            exportStatusLabel.stringValue = message ?? ""
        }
    }
}
