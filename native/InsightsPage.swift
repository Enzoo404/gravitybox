import Cocoa
import QuartzCore

// MARK: - Bespoke Apple-Grade Micro-Visual Canvas for 8 Insight Bento Cards (Pure Graphics, Single-Line Footer Rhythm)
final class InsightCardVisualView: NSView {
    enum Mode {
        case empty
        case smoothCurve(values: [Double], tint: NSColor, roughIndices: Set<Int>)
        case compressionBar(grossUsd: Double, netUsd: Double, savedUsd: Double, unpriced: Bool)
        case segmentedMix(segments: [(share: Double, color: NSColor)])
        case promptBulletBar(cachedPct: Double, writePct: Double, uncachedPct: Double, hitRatePct: Double)
        case hourlyPulse(values: [Double], peakHour: Int?, tint: NSColor)
        case depthAndEnv(segments: [(Double, NSColor)])
        case samplingProgress(current: Int, target: Int, tint: NSColor)
        case traitPills(traits: [String], tint: NSColor)
        case miniRadar(scores: [Double], tint: NSColor, calibrating: Bool)
    }

    var mode: Mode = .empty {
        didSet { needsDisplay = true }
    }

    override var isOpaque: Bool { false }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    private func addSmoothCurve(to path: NSBezierPath, points: [NSPoint], minY: CGFloat, maxY: CGFloat) {
        guard let first = points.first else { return }
        path.move(to: first)
        if points.count == 1 { return }
        for i in 0..<(points.count - 1) {
            let p0 = points[max(0, i - 1)]
            let p1 = points[i]
            let p2 = points[i + 1]
            let p3 = points[min(points.count - 1, i + 2)]
            let cp1 = NSPoint(
                x: p1.x + (p2.x - p0.x) / 6.0,
                y: min(maxY, max(minY, p1.y + (p2.y - p0.y) / 6.0))
            )
            let cp2 = NSPoint(
                x: p2.x - (p3.x - p1.x) / 6.0,
                y: min(maxY, max(minY, p2.y - (p3.y - p1.y) / 6.0))
            )
            path.curve(to: p2, controlPoint1: cp1, controlPoint2: cp2)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 16, bounds.height > 12 else { return }

        switch mode {
        case .empty:
            drawEmptyLine()

        case .smoothCurve(let values, let tint, let roughIndices):
            guard values.count >= 2 else {
                drawEmptyLine()
                return
            }
            let rawMin = values.min() ?? 0
            let rawMax = values.max() ?? 1
            let spread = max(rawMax - rawMin, max(1.0, rawMax * 0.15))
            let minVal = max(0, rawMin - spread * 0.25)
            let maxVal = rawMax + spread * 0.22
            let span = max(0.01, maxVal - minVal)
            let padX: CGFloat = 4
            let padY: CGFloat = 6
            let plotW = bounds.width - padX * 2
            let plotH = bounds.height - padY * 2
            let stepX = plotW / CGFloat(values.count - 1)
            let pts = values.enumerated().map { idx, val -> NSPoint in
                let norm = CGFloat(max(0.0, min(1.0, (val - minVal) / span)))
                return NSPoint(x: padX + CGFloat(idx) * stepX, y: padY + norm * plotH)
            }

            let linePath = NSBezierPath()
            addSmoothCurve(to: linePath, points: pts, minY: padY, maxY: padY + plotH)
            let areaPath = linePath.copy() as! NSBezierPath
            areaPath.line(to: NSPoint(x: pts.last!.x, y: 1))
            areaPath.line(to: NSPoint(x: pts.first!.x, y: 1))
            areaPath.close()

            NSGradient(starting: tint.withAlphaComponent(0.20), ending: tint.withAlphaComponent(0.01))?.draw(in: areaPath, angle: 270)
            tint.setStroke()
            linePath.lineWidth = 2.0
            linePath.lineCapStyle = .round
            linePath.lineJoinStyle = .round
            linePath.stroke()

            for (idx, pt) in pts.enumerated() {
                if roughIndices.contains(idx) {
                    let dot = NSBezierPath(ovalIn: NSRect(x: pt.x - 3, y: pt.y - 3, width: 6, height: 6))
                    Design.card.setFill(); dot.fill()
                    Design.GlassIconTone.amber.color.setStroke(); dot.lineWidth = 1.5; dot.stroke()
                } else if idx == pts.count - 1 {
                    let halo = NSBezierPath(ovalIn: NSRect(x: pt.x - 5, y: pt.y - 5, width: 10, height: 10))
                    tint.withAlphaComponent(0.20).setFill(); halo.fill()
                    let dot = NSBezierPath(ovalIn: NSRect(x: pt.x - 2.8, y: pt.y - 2.8, width: 5.6, height: 5.6))
                    tint.setFill(); dot.fill()
                }
            }

        case .compressionBar(let grossUsd, let netUsd, let savedUsd, let unpriced):
            if unpriced || grossUsd <= 0.0001 {
                drawEmptyLine()
                return
            }
            let barH: CGFloat = 10
            let barY = round((bounds.height - barH) / 2.0)
            let trackRect = NSRect(x: 0, y: barY, width: bounds.width, height: barH)
            let trackPath = NSBezierPath(roundedRect: trackRect, xRadius: 5, yRadius: 5)
            Design.track.setFill()
            trackPath.fill()

            let netFrac = CGFloat(max(0, min(1.0, netUsd / grossUsd)))
            let savedFrac = CGFloat(max(0, min(1.0 - Double(netFrac), max(0, savedUsd) / grossUsd)))

            NSGraphicsContext.saveGraphicsState()
            trackPath.addClip()
            let netW = max(netUsd > 0 ? 4 : 0, bounds.width * netFrac)
            if netW > 0 {
                Design.GlassIconTone.blue.color.withAlphaComponent(0.92).setFill()
                NSRect(x: 0, y: barY, width: netW, height: barH).fill()
            }
            let gap: CGFloat = (netW > 0 && savedFrac > 0.005) ? 1.5 : 0
            let savedW = max(0, bounds.width * savedFrac - gap)
            if savedW > 0.5 {
                Design.GlassIconTone.emerald.color.withAlphaComponent(0.78).setFill()
                NSRect(x: netW + gap, y: barY, width: savedW, height: barH).fill()
            }
            NSGraphicsContext.restoreGraphicsState()

        case .segmentedMix(let segments):
            guard !segments.isEmpty else { drawEmptyLine(); return }
            let barH: CGFloat = 10
            let barY = round((bounds.height - barH) / 2.0)
            let trackPath = NSBezierPath(roundedRect: NSRect(x: 0, y: barY, width: bounds.width, height: barH), xRadius: 5, yRadius: 5)
            Design.track.setFill()
            trackPath.fill()

            NSGraphicsContext.saveGraphicsState()
            trackPath.addClip()
            var curX: CGFloat = 0
            for (idx, seg) in segments.enumerated() {
                let sw = max(4, bounds.width * CGFloat(max(0, min(100, seg.share)) / 100.0))
                let gap: CGFloat = idx > 0 ? 1.5 : 0
                seg.color.setFill()
                NSRect(x: curX + gap, y: barY, width: max(2, sw - gap), height: barH).fill()
                curX += sw
            }
            NSGraphicsContext.restoreGraphicsState()

        case .promptBulletBar(let cachedPct, let writePct, let uncachedPct, let hitRatePct):
            let barH: CGFloat = 10
            let barY = round((bounds.height - barH) / 2.0)
            let trackPath = NSBezierPath(roundedRect: NSRect(x: 0, y: barY, width: bounds.width, height: barH), xRadius: 5, yRadius: 5)
            Design.track.setFill()
            trackPath.fill()

            let hasAnatomy = (writePct > 0.05 || uncachedPct > 0.05)
            let cShare = hasAnatomy ? max(0, min(100, cachedPct)) : max(0, min(100, hitRatePct))
            let wShare = hasAnatomy ? max(0, min(100 - cShare, writePct)) : 0
            let uShare = hasAnatomy ? max(0, min(100 - cShare - wShare, uncachedPct)) : 0

            NSGraphicsContext.saveGraphicsState()
            trackPath.addClip()
            var cx: CGFloat = 0
            let segs: [(Double, NSColor)] = [
                (cShare, Design.GlassIconTone.teal.color),
                (wShare, Design.GlassIconTone.amber.color.withAlphaComponent(0.85)),
                (uShare, Design.GlassIconTone.slate.color.withAlphaComponent(0.36))
            ]
            for (idx, seg) in segs.enumerated() where seg.0 > 0.1 {
                let sw = bounds.width * CGFloat(seg.0 / 100.0)
                let gap: CGFloat = (idx > 0 && cx > 0) ? 1.2 : 0
                seg.1.setFill()
                NSRect(x: cx + gap, y: barY, width: max(1.5, sw - gap), height: barH).fill()
                cx += sw
            }
            NSGraphicsContext.restoreGraphicsState()

        case .hourlyPulse(let values, let peakHour, let tint):
            guard !values.isEmpty else { drawEmptyLine(); return }
            let count = values.count
            let maxVal = max(1, values.max() ?? 1)
            let gap: CGFloat = 2.0
            let bw = max(2.5, (bounds.width - gap * CGFloat(max(0, count - 1))) / CGFloat(count))
            let maxH = bounds.height - 4
            for (hr, val) in values.enumerated() {
                let norm = CGFloat(max(0, val) / maxVal)
                let bh = max(3, norm * maxH)
                let x = CGFloat(hr) * (bw + gap)
                let isPeak: Bool = {
                    guard val > 0, let peakHour else { return false }
                    let diff = abs(hr - peakHour)
                    return min(diff, 24 - diff) <= 1
                }()
                (isPeak ? tint : Design.secondary.withAlphaComponent(val > 0 ? 0.32 : 0.13)).setFill()
                NSBezierPath(roundedRect: NSRect(x: x, y: 1, width: bw, height: bh), xRadius: bw / 2, yRadius: bw / 2).fill()
            }

        case .depthAndEnv(let segments):
            let barH: CGFloat = 10
            let barY = round((bounds.height - barH) / 2.0)
            let trackPath = NSBezierPath(roundedRect: NSRect(x: 0, y: barY, width: bounds.width, height: barH), xRadius: 5, yRadius: 5)
            Design.track.setFill()
            trackPath.fill()
            if !segments.isEmpty {
                NSGraphicsContext.saveGraphicsState()
                trackPath.addClip()
                var cx: CGFloat = 0
                for (idx, seg) in segments.enumerated() {
                    let sw = bounds.width * CGFloat(max(0, min(100, seg.0)) / 100.0)
                    let gap: CGFloat = idx > 0 && sw > 2 ? 1.5 : 0
                    seg.1.setFill()
                    NSRect(x: cx + gap, y: barY, width: max(0, sw - gap), height: barH).fill()
                    cx += sw
                }
                NSGraphicsContext.restoreGraphicsState()
            }

        case .samplingProgress(let current, let target, let tint):
            let barH: CGFloat = 8
            let barY = round((bounds.height - barH) / 2.0)
            let segCount = max(2, target)
            let segGap: CGFloat = 6
            let segW = (bounds.width - segGap * CGFloat(segCount - 1)) / CGFloat(segCount)
            for idx in 0..<segCount {
                let x = CGFloat(idx) * (segW + segGap)
                let filled = idx < current
                (filled ? tint.withAlphaComponent(0.88) : Design.track).setFill()
                NSBezierPath(roundedRect: NSRect(x: x, y: barY, width: segW, height: barH), xRadius: 4, yRadius: 4).fill()
            }

        case .traitPills(let traits, _):
            guard !traits.isEmpty else { drawEmptyLine(); return }
            var tx: CGFloat = 0
            let pillH: CGFloat = min(21, bounds.height)
            let ty: CGFloat = (bounds.height - pillH) / 2
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 10.5, weight: .medium),
                .foregroundColor: NSColor.labelColor.withAlphaComponent(0.86)
            ]
            for tr in traits.prefix(3) {
                let s = tr as NSString
                let sz = s.size(withAttributes: attrs)
                let pw = sz.width + 14
                if tx + pw > bounds.width && tx > 0 { break }
                let clampedW = min(pw, bounds.width - tx)
                let pill = NSBezierPath(roundedRect: NSRect(x: tx, y: ty, width: clampedW, height: pillH), xRadius: pillH / 2, yRadius: pillH / 2)
                Design.subcard.setFill()
                pill.fill()
                Design.border.setStroke()
                pill.lineWidth = 0.75
                pill.stroke()
                let p = NSMutableParagraphStyle(); p.lineBreakMode = .byTruncatingTail
                var drawAttrs = attrs; drawAttrs[.paragraphStyle] = p
                s.draw(in: NSRect(x: tx + 7, y: ty + (pillH - 14) / 2, width: max(0, clampedW - 14), height: 14), withAttributes: drawAttrs)
                tx += clampedW + 5
            }

        case .miniRadar(let scores, let tint, let calibrating):
            let n = max(5, scores.count)
            let cx = bounds.midX
            let cy = bounds.midY
            let radius = max(12, min(bounds.width, bounds.height) * 0.43)
            func angle(for i: Int) -> CGFloat {
                .pi / 2.0 - CGFloat(i) * (2.0 * .pi / CGFloat(n))
            }
            for frac in [0.45, 1.0] as [CGFloat] {
                let poly = NSBezierPath()
                for i in 0..<n {
                    let a = angle(for: i)
                    let pt = NSPoint(x: cx + cos(a) * radius * frac, y: cy + sin(a) * radius * frac)
                    if i == 0 { poly.move(to: pt) } else { poly.line(to: pt) }
                }
                poly.close()
                designHairline(lightAlpha: frac == 1 ? 0.14 : 0.08, darkAlpha: frac == 1 ? 0.18 : 0.10).setStroke()
                poly.lineWidth = frac == 1 ? 0.85 : 0.65
                poly.stroke()
            }
            for i in 0..<n {
                let a = angle(for: i)
                let spoke = NSBezierPath()
                spoke.move(to: NSPoint(x: cx, y: cy))
                spoke.line(to: NSPoint(x: cx + cos(a) * radius, y: cy + sin(a) * radius))
                designHairline(lightAlpha: 0.08, darkAlpha: 0.10).setStroke()
                spoke.lineWidth = 0.6
                spoke.stroke()
            }

            let effectiveScores = scores.isEmpty ? [28, 28, 28, 28, 28] : scores
            var pts: [NSPoint] = []
            let dataPoly = NSBezierPath()
            for i in 0..<n {
                let raw = effectiveScores.indices.contains(i) ? effectiveScores[i] : 0.0
                let clamped = raw <= 0.0 ? 0.0 : max(4.0, min(100.0, raw))
                let r = radius * CGFloat(clamped / 100.0)
                let a = angle(for: i)
                let pt = NSPoint(x: cx + cos(a) * r, y: cy + sin(a) * r)
                pts.append(pt)
                if i == 0 { dataPoly.move(to: pt) } else { dataPoly.line(to: pt) }
            }
            dataPoly.close()
            let strokeTint = calibrating ? Design.GlassIconTone.amber.color : tint
            strokeTint.withAlphaComponent(calibrating ? 0.12 : 0.22).setFill()
            dataPoly.fill()
            strokeTint.withAlphaComponent(calibrating ? 0.72 : 0.92).setStroke()
            dataPoly.lineWidth = 1.6
            dataPoly.lineJoinStyle = .round
            if calibrating { dataPoly.setLineDash([3, 2], count: 2, phase: 0) }
            dataPoly.stroke()

            for pt in pts {
                let dot = NSBezierPath(ovalIn: NSRect(x: pt.x - 2.1, y: pt.y - 2.1, width: 4.2, height: 4.2))
                strokeTint.setFill()
                dot.fill()
            }
        }
    }

    private func drawEmptyLine() {
        let lineY = bounds.midY
        Design.border.setStroke()
        let p = NSBezierPath()
        p.move(to: NSPoint(x: 0, y: lineY))
        p.line(to: NSPoint(x: bounds.width, y: lineY))
        p.lineWidth = 1
        p.setLineDash([3, 3], count: 2, phase: 0)
        p.stroke()
    }
}

// MARK: - Clickable Apple-Minimalist Insight Bento Tile Card (Appearance-Aware + Accessible + 120Hz Micro-Elevation + Skeleton)
final class InsightTileCardView: DesignCardBox {
    enum LayoutStyle {
        case spotlightProfile
        case standard
    }

    private enum BadgeAppearance {
        case neutral
        case subtleTint
        case warning
    }

    let cardId: String
    let layoutStyle: LayoutStyle
    private let tint: NSColor
    private var activeBadgeTint: NSColor
    private var badgeAppearance: BadgeAppearance = .neutral
    var onSelect: ((String) -> Void)?

    private let titleLabel = text("", size: 13.5, weight: .semibold)
    private let badgePill = NSView()
    private let badgeLabel = text("", size: 10.5, weight: .medium)
    private let chevronView = NSImageView()
    private let headlineLabel = text("—", size: 22.5, weight: .bold)
    private let unitLabel = text("", size: 11.5, weight: .medium)
    private let visualView = InsightCardVisualView()
    private let miniRadarView = InsightCardVisualView()
    private let summaryLabel = text("", size: 11.5, color: Design.secondary, wrap: false)
    private let contentStack: NSStackView

    private var trackingArea: NSTrackingArea?
    private let hoverMotion = DesignMotion()
    private let pressMotion = DesignMotion()
    private var hoverProgress: CGFloat = 0
    private var pressProgress: CGFloat = 0
    private var hovered = false
    private var pressed = false
    private(set) var isSkeleton = false

    override var acceptsFirstResponder: Bool { !isSkeleton }
    override var focusRingMaskBounds: NSRect { bounds }

    private static let semanticUnitCardIds: Set<String> = ["compute_value", "cache_hit"]

    init(cardId: String, tint: NSColor, layoutStyle: LayoutStyle = .standard) {
        self.cardId = cardId
        self.layoutStyle = layoutStyle
        self.tint = tint
        self.activeBadgeTint = tint

        let topRow = horizontal([titleLabel, flexibleSpace(), badgePill, chevronView], spacing: 6)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        let kpiRow = horizontal([headlineLabel, unitLabel, flexibleSpace()], spacing: 6)
        kpiRow.alignment = .lastBaseline
        kpiRow.detachesHiddenViews = true

        let bottomSpacer = NSView()
        bottomSpacer.translatesAutoresizingMaskIntoConstraints = false
        bottomSpacer.setContentHuggingPriority(.init(1), for: .vertical)
        bottomSpacer.setContentCompressionResistancePriority(.init(1), for: .vertical)

        if layoutStyle == .spotlightProfile {
            miniRadarView.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                miniRadarView.widthAnchor.constraint(equalToConstant: 56),
                miniRadarView.heightAnchor.constraint(equalToConstant: 56)
            ])
            visualView.translatesAutoresizingMaskIntoConstraints = false
            visualView.heightAnchor.constraint(equalToConstant: 22).isActive = true

            let rightDetail = vertical([kpiRow, visualView], spacing: 7)
            for child in rightDetail.arrangedSubviews { fillWidth(child, in: rightDetail) }
            let heroBody = horizontal([miniRadarView, rightDetail], spacing: 12)
            heroBody.alignment = .centerY
            rightDetail.setContentHuggingPriority(.defaultLow, for: .horizontal)

            self.contentStack = vertical([topRow, heroBody, bottomSpacer, summaryLabel], spacing: 10)
            self.contentStack.setCustomSpacing(10, after: topRow)
            self.contentStack.setCustomSpacing(0, after: heroBody)
            self.contentStack.setCustomSpacing(10, after: bottomSpacer)
        } else {
            visualView.translatesAutoresizingMaskIntoConstraints = false
            visualView.heightAnchor.constraint(equalToConstant: 32).isActive = true

            self.contentStack = vertical([topRow, kpiRow, visualView, bottomSpacer, summaryLabel], spacing: 10)
            self.contentStack.setCustomSpacing(10, after: topRow)
            self.contentStack.setCustomSpacing(10, after: kpiRow)
            self.contentStack.setCustomSpacing(0, after: visualView)
            self.contentStack.setCustomSpacing(10, after: bottomSpacer)
        }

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

        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        badgePill.wantsLayer = true
        badgePill.layer?.cornerRadius = 9.5
        badgePill.layer?.borderWidth = 0.5
        badgePill.translatesAutoresizingMaskIntoConstraints = false
        badgePill.widthAnchor.constraint(lessThanOrEqualToConstant: 136).isActive = true
        badgeLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .medium)
        badgeLabel.lineBreakMode = .byTruncatingTail
        badgeLabel.maximumNumberOfLines = 1
        badgeLabel.setContentHuggingPriority(.required, for: .horizontal)
        badgeLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        badgeLabel.translatesAutoresizingMaskIntoConstraints = false
        badgePill.addSubview(badgeLabel)
        NSLayoutConstraint.activate([
            badgeLabel.leadingAnchor.constraint(equalTo: badgePill.leadingAnchor, constant: 8),
            badgeLabel.trailingAnchor.constraint(equalTo: badgePill.trailingAnchor, constant: -8),
            badgeLabel.topAnchor.constraint(equalTo: badgePill.topAnchor, constant: 2.5),
            badgeLabel.bottomAnchor.constraint(equalTo: badgePill.bottomAnchor, constant: -2.5)
        ])
        badgePill.isHidden = true

        if let chev = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10, weight: .semibold)) {
            chev.isTemplate = true
            chevronView.image = chev
        }
        chevronView.wantsLayer = true
        chevronView.contentTintColor = Design.secondary.withAlphaComponent(0.55)
        chevronView.translatesAutoresizingMaskIntoConstraints = false
        chevronView.setContentHuggingPriority(.required, for: .horizontal)
        chevronView.setContentCompressionResistancePriority(.required, for: .horizontal)

        headlineLabel.font = cardId == "dev_profile"
            ? .systemFont(ofSize: 19.5, weight: .bold)
            : .monospacedDigitSystemFont(ofSize: 22.5, weight: .bold)
        headlineLabel.lineBreakMode = .byTruncatingTail
        headlineLabel.maximumNumberOfLines = 1
        headlineLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        unitLabel.font = Self.semanticUnitCardIds.contains(cardId)
            ? .monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
            : .monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        unitLabel.lineBreakMode = .byTruncatingTail
        unitLabel.maximumNumberOfLines = 1
        unitLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        summaryLabel.lineBreakMode = .byTruncatingTail
        summaryLabel.maximumNumberOfLines = 1
        summaryLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        summaryLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)

        heightAnchor.constraint(greaterThanOrEqualToConstant: 148).isActive = true

        contentStack.wantsLayer = true
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        for child in contentStack.arrangedSubviews { fillWidth(child, in: contentStack) }

        contentView?.addSubview(contentStack)
        if let cv = contentView {
            NSLayoutConstraint.activate([
                contentStack.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 16),
                contentStack.trailingAnchor.constraint(equalTo: cv.trailingAnchor, constant: -16),
                contentStack.topAnchor.constraint(equalTo: cv.topAnchor, constant: 14),
                contentStack.bottomAnchor.constraint(equalTo: cv.bottomAnchor, constant: -14)
            ])
        }
        refreshDynamicAppearanceColors()
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        hoverMotion.cancel()
        pressMotion.cancel()
    }

    func setSkeleton(_ skeleton: Bool, animated: Bool = true) {
        guard isSkeleton != skeleton else { return }
        isSkeleton = skeleton
        contentStack.isHidden = skeleton
        if skeleton {
            hovered = false
            pressed = false
            hoverMotion.cancel()
            pressMotion.cancel()
            hoverProgress = 0
            pressProgress = 0
            applyInteractiveVisualState()
        } else if animated && DesignMotion.defaultShouldAnimate(in: self) {
            let fade = CATransition()
            fade.type = .fade
            fade.duration = 0.16
            fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
            contentStack.layer?.add(fade, forKey: "gb-insight-reveal")
        }
        window?.invalidateCursorRects(for: self)
        needsDisplay = true
    }

    private func centerTransform(scale: CGFloat, translateY: CGFloat) -> CATransform3D {
        guard bounds.width > 1, bounds.height > 1 else { return CATransform3DIdentity }
        let cx = bounds.midX
        let cy = bounds.midY
        var t = CATransform3DIdentity
        t = CATransform3DTranslate(t, cx, cy + translateY, 0)
        t = CATransform3DScale(t, scale, scale, 1.0)
        t = CATransform3DTranslate(t, -cx, -cy, 0)
        return t
    }

    private func applyInteractiveVisualState() {
        let hp = max(0, min(1, hoverProgress))
        let pp = max(0, min(1, pressProgress))
        let shouldScale = DesignMotion.defaultShouldAnimate(in: self) && !isSkeleton
        let scale: CGFloat = shouldScale ? (1.0 + 0.006 * hp - 0.014 * pp) : 1.0
        let liftY: CGFloat = shouldScale ? (0.75 * hp - 0.5 * pp) : 0.0
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if abs(scale - 1.0) < 0.0001 && abs(liftY) < 0.01 {
            layer?.transform = CATransform3DIdentity
        } else {
            layer?.transform = centerTransform(scale: scale, translateY: liftY)
        }
        if let layer {
            let baseOpacity: Float = isDark ? 0.24 : 0.075
            let hoverOpacityBoost: Float = isDark ? 0.14 : 0.065
            layer.shadowOpacity = baseOpacity + hoverOpacityBoost * Float(hp * (1.0 - 0.45 * pp))
            layer.shadowRadius = 7.0 + 5.0 * hp * (1.0 - 0.4 * pp)
            layer.shadowOffset = CGSize(width: 0, height: -(2.0 + 1.5 * hp * (1.0 - 0.4 * pp)))
        }
        let chevShift: CGFloat = shouldScale ? (2.0 * hp) : 0.0
        chevronView.layer?.transform = chevShift > 0.01
            ? CATransform3DMakeTranslation(chevShift, 0, 0)
            : CATransform3DIdentity
        CATransaction.commit()

        effectiveAppearance.performAsCurrentDrawingAppearance {
            borderWidth = 0.5
            if hp > 0.02 && !isSkeleton {
                let borderAlpha: CGFloat = (isDark ? 0.34 : 0.26) * hp
                borderColor = tint.withAlphaComponent(borderAlpha)
            } else {
                borderColor = Design.border
            }
            chevronView.contentTintColor = Design.secondary.withAlphaComponent(0.52 + 0.38 * hp)
        }
        needsDisplay = true
    }

    private func refreshDynamicAppearanceColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            switch badgeAppearance {
            case .warning:
                badgePill.layer?.backgroundColor = activeBadgeTint.withAlphaComponent(isDark ? 0.16 : 0.11).cgColor
                badgePill.layer?.borderColor = activeBadgeTint.withAlphaComponent(isDark ? 0.32 : 0.24).cgColor
                badgeLabel.textColor = activeBadgeTint
            case .subtleTint:
                badgePill.layer?.backgroundColor = activeBadgeTint.withAlphaComponent(isDark ? 0.13 : 0.09).cgColor
                badgePill.layer?.borderColor = activeBadgeTint.withAlphaComponent(isDark ? 0.24 : 0.18).cgColor
                badgeLabel.textColor = activeBadgeTint.withAlphaComponent(isDark ? 0.95 : 0.88)
            case .neutral:
                badgePill.layer?.backgroundColor = Design.subcard.cgColor
                badgePill.layer?.borderColor = Design.border.cgColor
                badgeLabel.textColor = Design.secondary
            }

            if Self.semanticUnitCardIds.contains(cardId) {
                unitLabel.textColor = tint.withAlphaComponent(isDark ? 0.92 : 0.86)
            } else {
                unitLabel.textColor = Design.secondary
            }
            fillColor = Design.card
        }
        applyInteractiveVisualState()
    }

    override func layout() {
        super.layout()
        if hoverProgress > 0.001 || pressProgress > 0.001 {
            applyInteractiveVisualState()
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hoverMotion.cancel()
            pressMotion.cancel()
            hovered = false
            pressed = false
            hoverProgress = 0
            pressProgress = 0
            applyInteractiveVisualState()
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshDynamicAppearanceColors()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua

        if isSkeleton {
            let skelColor = isDark
                ? NSColor.white.withAlphaComponent(0.07)
                : NSColor.black.withAlphaComponent(0.055)
            skelColor.setFill()
            let insetX: CGFloat = 16
            let contentW = max(60, bounds.width - insetX * 2)
            // Top title + pill
            NSBezierPath(roundedRect: NSRect(x: insetX, y: bounds.height - 28, width: min(76, contentW * 0.34), height: 12), xRadius: 6, yRadius: 6).fill()
            NSBezierPath(roundedRect: NSRect(x: bounds.width - insetX - 50, y: bounds.height - 29, width: 42, height: 14), xRadius: 7, yRadius: 7).fill()
            // KPI / radar body
            if layoutStyle == .spotlightProfile {
                NSBezierPath(ovalIn: NSRect(x: insetX, y: bounds.height - 96, width: 52, height: 52)).fill()
                NSBezierPath(roundedRect: NSRect(x: insetX + 64, y: bounds.height - 64, width: min(124, contentW - 70), height: 18), xRadius: 6, yRadius: 6).fill()
                NSBezierPath(roundedRect: NSRect(x: insetX + 64, y: bounds.height - 90, width: min(96, contentW - 70), height: 16), xRadius: 8, yRadius: 8).fill()
            } else {
                NSBezierPath(roundedRect: NSRect(x: insetX, y: bounds.height - 64, width: min(108, contentW * 0.45), height: 20), xRadius: 6, yRadius: 6).fill()
                NSBezierPath(roundedRect: NSRect(x: insetX, y: 44, width: contentW, height: 10), xRadius: 5, yRadius: 5).fill()
            }
            // Single-line summary
            NSBezierPath(roundedRect: NSRect(x: insetX, y: 16, width: contentW * 0.68, height: 10), xRadius: 5, yRadius: 5).fill()
            return
        }

        if hoverProgress > 0.005 {
            let hoverRect = bounds.insetBy(dx: 0.5, dy: 0.5)
            let hoverPath = NSBezierPath(roundedRect: hoverRect, xRadius: cornerRadius, yRadius: cornerRadius)
            (isDark
                ? NSColor.white.withAlphaComponent(0.026 * hoverProgress)
                : NSColor.white.withAlphaComponent(0.22 * hoverProgress)).setFill()
            hoverPath.fill()
        }
    }

    override func drawFocusRingMask() {
        NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius).fill()
    }

    override func accessibilityPerformPress() -> Bool {
        guard !isSkeleton else { return false }
        onSelect?(cardId)
        return true
    }

    override func keyDown(with event: NSEvent) {
        if !isSkeleton && (event.keyCode == 36 || event.keyCode == 49) { // Return or Space
            onSelect?(cardId)
            return
        }
        super.keyDown(with: event)
    }

    func apply(card: [String: Any]) {
        let title = card["title"] as? String ?? cardId
        titleLabel.stringValue = title
        let data = card["data"] as? [String: Any] ?? [:]
        var headline = card["headline_value"] as? String ?? "—"
        if cardId == "model_mix",
           let topModels = data["top_models"] as? [[String: Any]],
           let firstShort = (topModels.first?["short_name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !firstShort.isEmpty {
            headline = firstShort
        }
        headlineLabel.stringValue = headline
        let unit = (card["headline_unit"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        unitLabel.stringValue = unit
        unitLabel.isHidden = unit.isEmpty
        let summary = card["summary_line"] as? String ?? ""
        summaryLabel.stringValue = summary

        var badgeText = (card["badge"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var badgeTone = tint
        var appearance: BadgeAppearance = .subtleTint

        if cardId == "session_depth" {
            let env = data["environment_share"] as? [String: Any] ?? [:]
            let sshPct = doubleVal(env, "ssh_share_pct")
            let hasSsh = (env["has_ssh"] as? Bool) == true && sshPct > 0.05
            if !hasSsh && badgeText.uppercased().contains("SSH") {
                badgeText = ""
            }
        } else if cardId == "quota_value" {
            let status = data["status"] as? String ?? "empty"
            if status != "ready" {
                badgeText = L10n.t("insights.ui.status.collecting", fallback: "积攒样本中")
                badgeTone = Design.GlassIconTone.amber.color
                appearance = .warning
            }
            if (data["scope_ignores_env_filter"] as? Bool) == true {
                let allEnvBadge = L10n.t("insights.quota_value.scope_all_env_badge", fallback: "账号全环境")
                badgeText = badgeText.isEmpty ? allEnvBadge : "\(badgeText) · \(allEnvBadge)"
            }
        } else if cardId == "dev_profile" {
            let status = data["status"] as? String ?? "ready"
            if status == "calibrating" {
                badgeText = L10n.t("insights.ui.status.calibrating", fallback: "校准中")
                badgeTone = Design.GlassIconTone.amber.color
                appearance = .warning
            }
        }

        activeBadgeTint = badgeTone
        badgeAppearance = appearance
        badgeLabel.stringValue = badgeText
        badgePill.isHidden = badgeText.isEmpty
        refreshDynamicAppearanceColors()

        switch cardId {
        case "compute_value":
            let coverage = data["pricing_coverage"] as? String ?? ""
            let isUnpriced = (coverage == "unpriced" || coverage == "empty")
            if isUnpriced {
                visualView.mode = .empty
            } else {
                let hasExplicitGross = data["total_gross_usd"] != nil
                var grossUsd = doubleVal(data, "total_gross_usd")
                var netUsd = doubleVal(data, "total_usd")
                var savedUsd = doubleVal(data, "total_cache_saved_usd")
                // D12: Only fall back when legacy snapshot omits total_gross_usd; preserve explicit 0 and signed net+saved
                if !hasExplicitGross {
                    grossUsd = max(0.0, netUsd + savedUsd)
                    if grossUsd <= 0, let buckets = data["buckets"] as? [[String: Any]], !buckets.isEmpty {
                        let pricedBuckets = buckets.filter {
                            let status = $0["pricing_status"] as? String ?? ""
                            return status != "unpriced" && status != "empty"
                        }
                        netUsd = pricedBuckets.reduce(0.0) { $0 + doubleVal($1, "usd") }
                        savedUsd = pricedBuckets.reduce(0.0) { $0 + doubleVal($1, "cache_saved_usd") }
                        grossUsd = max(0.0, netUsd + savedUsd)
                    }
                }
                visualView.mode = grossUsd <= 0
                    ? .empty
                    : .compressionBar(grossUsd: grossUsd, netUsd: netUsd, savedUsd: savedUsd, unpriced: false)
            }

        case "model_mix":
            let models = data["top_models"] as? [[String: Any]] ?? []
            // Unified 5-color sequence synced with Windows (indigo, emerald, purple, blue, teal)
            let palette: [NSColor] = [
                Design.GlassIconTone.indigo.color,
                Design.GlassIconTone.emerald.color,
                Design.purple,
                Design.GlassIconTone.blue.color,
                Design.GlassIconTone.teal.color
            ]
            let segs = models.prefix(5).enumerated().map { idx, m -> (Double, NSColor) in
                return (doubleVal(m, "share_pct"), palette[idx % palette.count])
            }
            visualView.mode = segs.isEmpty ? .empty : .segmentedMix(segments: segs)

        case "cache_hit":
            var hitRate = doubleVal(data, "overall_hit_rate_pct")
            if hitRate <= 0 {
                if let hl = card["headline_value"] as? String {
                    let cleaned = hl.replacingOccurrences(of: "%", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if let parsed = Double(cleaned), parsed > 0 { hitRate = parsed }
                }
                if hitRate <= 0, let pts = (card["sparkline"] as? [NSNumber])?.map(\.doubleValue), let last = pts.last, last > 0 {
                    hitRate = last
                }
            }
            let cachedShare = doubleVal(data, "cached_share_pct")
            let writeShare = doubleVal(data, "write_share_pct")
            let uncachedShare = doubleVal(data, "uncached_share_pct")
            let hasData = (card["has_data"] as? Bool) == true
            visualView.mode = hasData
                ? .promptBulletBar(
                    cachedPct: cachedShare > 0 ? cachedShare : hitRate,
                    writePct: writeShare,
                    uncachedPct: uncachedShare,
                    hitRatePct: hitRate
                )
                : .empty

        case "coding_rhythm":
            let hourly = (data["hourly_requests"] as? [NSNumber])?.map(\.doubleValue) ?? []
            var peakHr = (data["peak_hour"] as? NSNumber)?.intValue
            if peakHr == nil, let maxPair = hourly.enumerated().max(by: { $0.element < $1.element }), maxPair.element > 0 {
                peakHr = maxPair.offset
            }
            visualView.mode = hourly.isEmpty ? .empty : .hourlyPulse(values: hourly, peakHour: peakHr, tint: Design.GlassIconTone.blue.color)

        case "token_velocity":
            let rawPts = (card["sparkline"] as? [NSNumber])?.map(\.doubleValue) ?? []
            let pts = rawPts.filter { $0.isFinite && $0 > 0 }
            visualView.mode = pts.count >= 2 ? .smoothCurve(values: pts, tint: Design.GlassIconTone.amber.color, roughIndices: []) : .empty

        case "session_depth":
            let dist = data["distribution"] as? [[String: Any]] ?? []
            let colors: [NSColor] = [
                Design.purple.withAlphaComponent(0.28),
                Design.purple.withAlphaComponent(0.52),
                Design.purple.withAlphaComponent(0.76),
                Design.purple
            ]
            let segs = dist.enumerated().map { idx, d in (doubleVal(d, "share_pct"), colors[idx % colors.count]) }
            visualView.mode = segs.isEmpty ? .empty : .depthAndEnv(segments: segs)

        case "quota_value":
            let status = data["status"] as? String ?? "empty"
            if status == "ready",
               let series = data["series"] as? [[String: Any]],
               let primary = series.first,
               let pts = primary["points"] as? [[String: Any]], !pts.isEmpty {
                // E08: Filter null and severely partial (<50% priced) USD points; fall back to implied_full_tokens when unpriced
                let validUsdPts: [(Double, Bool)] = pts.compactMap { pt in
                    guard let n = pt["implied_full_usd"] as? NSNumber else { return nil }
                    let isPartial = (pt["is_partial_pricing"] as? Bool) == true
                    let pricedPct = doubleVal(pt, "priced_token_pct")
                    if isPartial && pricedPct < 50.0 { return nil }
                    let isRough = (pt["is_rough"] as? Bool) == true || isPartial
                    return (n.doubleValue, isRough)
                }
                if validUsdPts.count >= 2 {
                    let vals = validUsdPts.map(\.0)
                    var rough = Set<Int>()
                    for (idx, item) in validUsdPts.enumerated() where item.1 { rough.insert(idx) }
                    visualView.mode = .smoothCurve(values: vals, tint: Design.GlassIconTone.blue.color, roughIndices: rough)
                } else {
                    let validTokPts: [(Double, Bool)] = pts.compactMap { pt in
                        let tok = doubleVal(pt, "implied_full_tokens")
                        guard tok > 0 else { return nil }
                        return (tok, (pt["is_rough"] as? Bool) == true)
                    }
                    if validTokPts.count >= 2 {
                        let vals = validTokPts.map(\.0)
                        var rough = Set<Int>()
                        for (idx, item) in validTokPts.enumerated() where item.1 { rough.insert(idx) }
                        visualView.mode = .smoothCurve(values: vals, tint: Design.GlassIconTone.blue.color, roughIndices: rough)
                    } else {
                        let spark = ((card["sparkline"] as? [NSNumber]) ?? []).map(\.doubleValue).filter { $0 > 0 }
                        visualView.mode = spark.count >= 2
                            ? .smoothCurve(values: spark, tint: Design.GlassIconTone.blue.color, roughIndices: [])
                            : .empty
                    }
                }
            } else {
                let valid = intVal(data, "valid_cycle_count")
                visualView.mode = .samplingProgress(current: valid, target: 2, tint: Design.GlassIconTone.amber.color)
            }

        case "dev_profile":
            let status = data["status"] as? String ?? "ready"
            let calibrating = (status == "calibrating")
            let dims = data["dimensions"] as? [[String: Any]] ?? []
            let scores = dims.prefix(5).map { doubleVal($0, "score_pct") }
            miniRadarView.mode = .miniRadar(scores: scores, tint: Design.GlassIconTone.emerald.color, calibrating: calibrating)

            let modifiers = (data["modifiers"] as? [[String: Any]] ?? []).compactMap { $0["label"] as? String }
            let traits = data["traits"] as? [String] ?? []
            let pillItems = !modifiers.isEmpty ? modifiers : traits
            visualView.mode = pillItems.isEmpty
                ? .empty
                : .traitPills(traits: pillItems, tint: Design.GlassIconTone.emerald.color)

        default:
            let pts = (card["sparkline"] as? [NSNumber])?.map(\.doubleValue) ?? []
            visualView.mode = pts.count >= 2 ? .smoothCurve(values: pts, tint: tint, roughIndices: []) : .empty
        }

        if isSkeleton {
            setSkeleton(false, animated: true)
        }

        var a11yParts = ["\(title): \(headline)"]
        if !unit.isEmpty { a11yParts[0] += " \(unit)" }
        if !summary.isEmpty { a11yParts.append(summary) }
        setAccessibilityLabel(a11yParts.joined(separator: " · "))
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        if !isSkeleton {
            addCursorRect(bounds, cursor: .pointingHand)
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self
        )
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) {
        guard !isSkeleton else { return }
        hovered = true
        hoverMotion.animate(in: self, from: hoverProgress, to: 1.0, curve: .hover) { [weak self] val in
            guard let self else { return }
            self.hoverProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        if pressed {
            pressed = false
            pressMotion.animate(in: self, from: pressProgress, to: 0.0, curve: .press) { [weak self] val in
                guard let self else { return }
                self.pressProgress = val
                self.applyInteractiveVisualState()
            }
        }
        hoverMotion.animate(in: self, from: hoverProgress, to: 0.0, curve: .hover) { [weak self] val in
            guard let self else { return }
            self.hoverProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func mouseDown(with event: NSEvent) {
        guard !isSkeleton else { return }
        pressed = true
        pressMotion.animate(in: self, from: pressProgress, to: 1.0, curve: .press) { [weak self] val in
            guard let self else { return }
            self.pressProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func mouseUp(with event: NSEvent) {
        guard !isSkeleton else { return }
        let wasPressed = pressed
        pressed = false
        pressMotion.animate(in: self, from: pressProgress, to: 0.0, curve: .press) { [weak self] val in
            guard let self else { return }
            self.pressProgress = val
            self.applyInteractiveVisualState()
        }
        let pt = convert(event.locationInWindow, from: nil)
        if wasPressed && bounds.contains(pt) {
            onSelect?(cardId)
        }
    }
}

// MARK: - Apple-Minimalist Year-End Replay Invitation Card (Aurora Frosted Glass Gradient + Soft Pill CTA + 120Hz Elevation)
final class InsightYearEndCardView: DesignCardBox {
    var onOpen: (() -> Void)?
    var onDismiss: (() -> Void)?

    private let sparkleView = NSImageView()
    private let titleLabel = text("", size: 14, weight: .semibold)
    private let readyPill = NSView()
    private let readyLabel = text("", size: 10, weight: .semibold)
    private let subtitleLabel = text("", size: 11.5, color: Design.secondary, wrap: false)
    private let ctaPill = NSView()
    private let ctaLabel = text("", size: 11.5, weight: .semibold, color: Design.blue)
    private let ctaChevron = NSImageView()
    private let dismissButton = YearEndDismissButton()

    private var trackingArea: NSTrackingArea?
    private let hoverMotion = DesignMotion()
    private let pressMotion = DesignMotion()
    private var hoverProgress: CGFloat = 0
    private var pressProgress: CGFloat = 0
    private var hovered = false
    private var pressed = false

    override var acceptsFirstResponder: Bool { true }
    override var focusRingMaskBounds: NSRect { bounds }

    private final class YearEndDismissButton: NSButton {
        private var btnTrackingArea: NSTrackingArea?
        private var btnHovered = false {
            didSet {
                guard oldValue != btnHovered else { return }
                updateVisuals()
            }
        }

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            isBordered = false
            title = ""
            imagePosition = .imageOnly
            wantsLayer = true
            layer?.cornerRadius = 11
            if let sym = NSImage(systemSymbolName: "xmark", accessibilityDescription: nil)?
                .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold)) {
                sym.isTemplate = true
                image = sym
            }
            translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                widthAnchor.constraint(equalToConstant: 22),
                heightAnchor.constraint(equalToConstant: 22)
            ])
            updateVisuals()
        }

        required init?(coder: NSCoder) { fatalError() }

        func updateVisuals() {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                layer?.backgroundColor = btnHovered
                    ? (isDark ? NSColor.white.withAlphaComponent(0.12) : NSColor.black.withAlphaComponent(0.06)).cgColor
                    : NSColor.clear.cgColor
                contentTintColor = btnHovered
                    ? NSColor.labelColor.withAlphaComponent(0.84)
                    : Design.secondary.withAlphaComponent(0.62)
            }
        }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            updateVisuals()
        }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            if let btnTrackingArea { removeTrackingArea(btnTrackingArea) }
            let area = NSTrackingArea(
                rect: .zero,
                options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                owner: self
            )
            btnTrackingArea = area
            addTrackingArea(area)
        }

        override func mouseEntered(with event: NSEvent) { btnHovered = true }
        override func mouseExited(with event: NSEvent) { btnHovered = false }
    }

    init(year: Int) {
        super.init(frame: .zero)
        boxType = .custom
        titlePosition = .noTitle
        cornerRadius = Design.Radius.card
        borderWidth = 0.75
        borderColor = Design.border
        fillColor = Design.card
        contentViewMargins = .zero
        shadow = Design.cardShadow()
        enablesHoverHighlight = false
        translatesAutoresizingMaskIntoConstraints = false
        wantsLayer = true
        identifier = NSUserInterfaceItemIdentifier("insights-year-end-card")
        setAccessibilityElement(true)
        setAccessibilityRole(.button)

        let titleStr = L10n.t("insights.ui.year_end_card.title", ["year": "\(year)"], fallback: "\(year) 年度回顾")
        let badgeStr = L10n.t("insights.ui.year_end_card.badge", fallback: "已就绪")
        let subStr = L10n.t(
            "insights.ui.year_end_card.subtitle",
            fallback: "6 章本地编码记忆与年度长卷：年度算力、模型演进、编码节律与开发护照"
        )
        let ctaStr = L10n.t("insights.ui.year_end_card.cta", fallback: "开启回顾")
        let dismissStr = L10n.t("insights.ui.year_end_card.dismiss", fallback: "暂不提示")

        if let sparkImg = NSImage(systemSymbolName: "sparkles", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 13.5, weight: .semibold)) {
            sparkImg.isTemplate = true
            sparkleView.image = sparkImg
        }
        sparkleView.translatesAutoresizingMaskIntoConstraints = false
        sparkleView.setContentHuggingPriority(.required, for: .horizontal)
        sparkleView.setContentCompressionResistancePriority(.required, for: .horizontal)

        titleLabel.stringValue = titleStr
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        titleLabel.setContentHuggingPriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        readyPill.wantsLayer = true
        readyPill.layer?.cornerRadius = 8.5
        readyPill.layer?.borderWidth = 0.5
        readyPill.translatesAutoresizingMaskIntoConstraints = false
        readyLabel.stringValue = badgeStr
        readyLabel.maximumNumberOfLines = 1
        readyLabel.setContentHuggingPriority(.required, for: .horizontal)
        readyLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        readyLabel.translatesAutoresizingMaskIntoConstraints = false
        readyPill.addSubview(readyLabel)
        NSLayoutConstraint.activate([
            readyLabel.leadingAnchor.constraint(equalTo: readyPill.leadingAnchor, constant: 7),
            readyLabel.trailingAnchor.constraint(equalTo: readyPill.trailingAnchor, constant: -7),
            readyLabel.topAnchor.constraint(equalTo: readyPill.topAnchor, constant: 2),
            readyLabel.bottomAnchor.constraint(equalTo: readyPill.bottomAnchor, constant: -2)
        ])

        let titleRow = horizontal([sparkleView, titleLabel, readyPill, flexibleSpace()], spacing: 6)
        titleRow.alignment = .centerY

        subtitleLabel.stringValue = subStr
        subtitleLabel.lineBreakMode = .byTruncatingTail
        subtitleLabel.maximumNumberOfLines = 1
        subtitleLabel.setContentHuggingPriority(.init(1), for: .horizontal)
        subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let textCol = vertical([titleRow, subtitleLabel], spacing: 4)
        textCol.setContentHuggingPriority(.init(1), for: .horizontal)
        textCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        for child in textCol.arrangedSubviews { fillWidth(child, in: textCol) }

        ctaLabel.stringValue = ctaStr
        ctaLabel.setContentHuggingPriority(.required, for: .horizontal)
        ctaLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        if let chev = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold)) {
            chev.isTemplate = true
            ctaChevron.image = chev
        }
        ctaChevron.wantsLayer = true
        ctaChevron.translatesAutoresizingMaskIntoConstraints = false
        ctaChevron.setContentHuggingPriority(.required, for: .horizontal)
        ctaChevron.setContentCompressionResistancePriority(.required, for: .horizontal)

        let ctaGroup = horizontal([ctaLabel, ctaChevron], spacing: 4)
        ctaGroup.alignment = .centerY
        ctaGroup.translatesAutoresizingMaskIntoConstraints = false

        ctaPill.wantsLayer = true
        ctaPill.layer?.cornerRadius = 13
        ctaPill.layer?.borderWidth = 0.6
        ctaPill.translatesAutoresizingMaskIntoConstraints = false
        ctaPill.addSubview(ctaGroup)
        NSLayoutConstraint.activate([
            ctaGroup.leadingAnchor.constraint(equalTo: ctaPill.leadingAnchor, constant: 11),
            ctaGroup.trailingAnchor.constraint(equalTo: ctaPill.trailingAnchor, constant: -9),
            ctaGroup.topAnchor.constraint(equalTo: ctaPill.topAnchor, constant: 5),
            ctaGroup.bottomAnchor.constraint(equalTo: ctaPill.bottomAnchor, constant: -5)
        ])
        ctaPill.setContentHuggingPriority(.required, for: .horizontal)
        ctaPill.setContentCompressionResistancePriority(.required, for: .horizontal)

        dismissButton.target = self
        dismissButton.action = #selector(handleDismissClick)
        dismissButton.setAccessibilityLabel(dismissStr)

        let rightActions = horizontal([ctaPill, dismissButton], spacing: 8)
        rightActions.alignment = .centerY
        rightActions.translatesAutoresizingMaskIntoConstraints = false
        rightActions.setContentHuggingPriority(.required, for: .horizontal)
        rightActions.setContentCompressionResistancePriority(.required, for: .horizontal)

        textCol.translatesAutoresizingMaskIntoConstraints = false
        let container = NSView()
        container.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(textCol)
        container.addSubview(rightActions)
        contentView?.addSubview(container)
        if let cv = contentView {
            NSLayoutConstraint.activate([
                container.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 16),
                container.trailingAnchor.constraint(equalTo: cv.trailingAnchor, constant: -14),
                container.topAnchor.constraint(equalTo: cv.topAnchor, constant: 12),
                container.bottomAnchor.constraint(equalTo: cv.bottomAnchor, constant: -12),

                rightActions.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                rightActions.centerYAnchor.constraint(equalTo: container.centerYAnchor),

                textCol.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                textCol.trailingAnchor.constraint(equalTo: rightActions.leadingAnchor, constant: -14),
                textCol.topAnchor.constraint(equalTo: container.topAnchor),
                textCol.bottomAnchor.constraint(equalTo: container.bottomAnchor)
            ])
        }

        setAccessibilityLabel("\(titleStr) · \(subStr)")
        refreshDynamicAppearanceColors()
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        hoverMotion.cancel()
        pressMotion.cancel()
    }

    @objc private func handleDismissClick() {
        onDismiss?()
    }

    private func centerTransform(scale: CGFloat, translateY: CGFloat) -> CATransform3D {
        guard bounds.width > 1, bounds.height > 1 else { return CATransform3DIdentity }
        let cx = bounds.midX
        let cy = bounds.midY
        var t = CATransform3DIdentity
        t = CATransform3DTranslate(t, cx, cy + translateY, 0)
        t = CATransform3DScale(t, scale, scale, 1.0)
        t = CATransform3DTranslate(t, -cx, -cy, 0)
        return t
    }

    private func applyInteractiveVisualState() {
        let hp = max(0, min(1, hoverProgress))
        let pp = max(0, min(1, pressProgress))
        let shouldScale = DesignMotion.defaultShouldAnimate(in: self)
        let scale: CGFloat = shouldScale ? (1.0 + 0.005 * hp - 0.012 * pp) : 1.0
        let liftY: CGFloat = shouldScale ? (0.75 * hp - 0.5 * pp) : 0.0
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if abs(scale - 1.0) < 0.0001 && abs(liftY) < 0.01 {
            layer?.transform = CATransform3DIdentity
        } else {
            layer?.transform = centerTransform(scale: scale, translateY: liftY)
        }
        if let layer {
            let baseOpacity: Float = isDark ? 0.28 : 0.09
            let hoverOpacityBoost: Float = isDark ? 0.16 : 0.075
            layer.shadowOpacity = baseOpacity + hoverOpacityBoost * Float(hp * (1.0 - 0.45 * pp))
            layer.shadowRadius = 8.0 + 5.0 * hp * (1.0 - 0.4 * pp)
            layer.shadowOffset = CGSize(width: 0, height: -(2.0 + 1.5 * hp * (1.0 - 0.4 * pp)))
        }
        let chevShift: CGFloat = shouldScale ? (2.0 * hp) : 0.0
        ctaChevron.layer?.transform = chevShift > 0.01
            ? CATransform3DMakeTranslation(chevShift, 0, 0)
            : CATransform3DIdentity
        CATransaction.commit()

        effectiveAppearance.performAsCurrentDrawingAppearance {
            borderWidth = 0.75
            let baseBorderAlpha: CGFloat = isDark ? 0.36 : 0.24
            let hoverBorderBoost: CGFloat = isDark ? 0.22 : 0.18
            borderColor = Design.GlassIconTone.indigo.color.withAlphaComponent(baseBorderAlpha + hoverBorderBoost * hp)

            let pillBgAlpha: CGFloat = (isDark ? 0.20 : 0.12) + (isDark ? 0.08 : 0.06) * hp
            let pillBorderAlpha: CGFloat = (isDark ? 0.36 : 0.24) + (isDark ? 0.14 : 0.12) * hp
            ctaPill.layer?.backgroundColor = Design.blue.withAlphaComponent(pillBgAlpha).cgColor
            ctaPill.layer?.borderColor = Design.blue.withAlphaComponent(pillBorderAlpha).cgColor
            ctaLabel.textColor = Design.blue.withAlphaComponent(isDark ? 0.96 : 0.92)
            ctaChevron.contentTintColor = Design.blue.withAlphaComponent(0.78 + 0.22 * hp)
        }
        needsDisplay = true
    }

    private func refreshDynamicAppearanceColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            sparkleView.contentTintColor = Design.GlassIconTone.indigo.color.withAlphaComponent(isDark ? 0.96 : 0.90)
            readyPill.layer?.backgroundColor = Design.GlassIconTone.indigo.color.withAlphaComponent(isDark ? 0.20 : 0.11).cgColor
            readyPill.layer?.borderColor = Design.GlassIconTone.indigo.color.withAlphaComponent(isDark ? 0.36 : 0.22).cgColor
            readyLabel.textColor = Design.GlassIconTone.indigo.color.withAlphaComponent(isDark ? 0.98 : 0.90)
            fillColor = Design.card
        }
        dismissButton.updateVisuals()
        applyInteractiveVisualState()
    }

    override func layout() {
        super.layout()
        if hoverProgress > 0.001 || pressProgress > 0.001 {
            applyInteractiveVisualState()
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hoverMotion.cancel()
            pressMotion.cancel()
            hovered = false
            pressed = false
            hoverProgress = 0
            pressProgress = 0
            applyInteractiveVisualState()
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshDynamicAppearanceColors()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let clipPath = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: cornerRadius, yRadius: cornerRadius)

        NSGraphicsContext.saveGraphicsState()
        clipPath.addClip()

        // Aurora frosted glass tri-tone gradient: unmistakable focal presence in both light & dark mode while staying native
        let leftBlue = Design.blue.withAlphaComponent(isDark ? 0.15 : 0.075)
        let midIndigo = Design.GlassIconTone.indigo.color.withAlphaComponent(isDark ? 0.21 : 0.11)
        let rightSky = Design.GlassIconTone.teal.color.withAlphaComponent(isDark ? 0.16 : 0.085)
        if let aurora = NSGradient(colorsAndLocations:
            (leftBlue, 0.0),
            (midIndigo, 0.56),
            (rightSky, 1.0)
        ) {
            aurora.draw(in: bounds, angle: -12)
        }

        // Subtle luminous top sheen for Apple glass depth
        let sheenRect = NSRect(x: 0, y: bounds.height * 0.52, width: bounds.width, height: bounds.height * 0.48)
        if let topSheen = NSGradient(
            starting: NSColor.white.withAlphaComponent(isDark ? 0.055 : 0.24),
            ending: NSColor.white.withAlphaComponent(0.0)
        ) {
            topSheen.draw(in: sheenRect, angle: 270)
        }

        if hoverProgress > 0.005 {
            (isDark
                ? NSColor.white.withAlphaComponent(0.035 * hoverProgress)
                : NSColor.white.withAlphaComponent(0.18 * hoverProgress)).setFill()
            clipPath.fill()
        }
        NSGraphicsContext.restoreGraphicsState()
    }

    override func drawFocusRingMask() {
        NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius).fill()
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self
        )
        trackingArea = area
        addTrackingArea(area)
    }

    private func isPointInDismissButton(_ windowPoint: NSPoint) -> Bool {
        let localPt = dismissButton.convert(windowPoint, from: nil)
        return dismissButton.bounds.insetBy(dx: -3, dy: -3).contains(localPt)
    }

    override func mouseEntered(with event: NSEvent) {
        hovered = true
        hoverMotion.animate(in: self, from: hoverProgress, to: 1.0, curve: .hover) { [weak self] val in
            guard let self else { return }
            self.hoverProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        if pressed {
            pressed = false
            pressMotion.animate(in: self, from: pressProgress, to: 0.0, curve: .press) { [weak self] val in
                guard let self else { return }
                self.pressProgress = val
                self.applyInteractiveVisualState()
            }
        }
        hoverMotion.animate(in: self, from: hoverProgress, to: 0.0, curve: .hover) { [weak self] val in
            guard let self else { return }
            self.hoverProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func mouseDown(with event: NSEvent) {
        if isPointInDismissButton(event.locationInWindow) {
            super.mouseDown(with: event)
            return
        }
        pressed = true
        pressMotion.animate(in: self, from: pressProgress, to: 1.0, curve: .press) { [weak self] val in
            guard let self else { return }
            self.pressProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func mouseUp(with event: NSEvent) {
        let wasPressed = pressed
        if pressed {
            pressed = false
            pressMotion.animate(in: self, from: pressProgress, to: 0.0, curve: .press) { [weak self] val in
                guard let self else { return }
                self.pressProgress = val
                self.applyInteractiveVisualState()
            }
        }
        if isPointInDismissButton(event.locationInWindow) { return }
        let pt = convert(event.locationInWindow, from: nil)
        if wasPressed && bounds.contains(pt) {
            onOpen?()
        }
    }

    override func accessibilityPerformPress() -> Bool {
        onOpen?()
        return true
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 36 || event.keyCode == 49 {
            onOpen?()
            return
        }
        super.keyDown(with: event)
    }
}

// MARK: - Insights Main Page (2x4 Apple Bento + Year-End Invitation Card + Single-Line Sticky Header)
final class InsightsPage: NSObject {
    unowned let app: Assistant
    var view: NSView!

    private static let ranges = ["30d", "90d", "365d", "all"]
    /// 开启全部年度总结用户入口（洞察页顶栏按钮、季节性邀请横幅与菜单栏提示圆点）。
    static let annualReportEntryEnabled = true
    private static let annualSeenDefaultsKey = "gravitybox.annualReportSeenYear"
    private static let annualDismissedDefaultsKey = "gravitybox.annualReportDismissedYear"

    private struct CardGroupSpec: Equatable {
        let id: String
        let title: String
        let cardIds: [String]
    }

    private let rangeSegment: DesignSegmentedControl
    /// 复用「用量」页同款「环境 · 账号」合并作用域胶囊：位于标题与时间分段之间。
    let scopeButton = UsageCustomTriggerButton()
    private let accountPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    private let environmentPill = EnvironmentContextPill(style: .headerPill, compact: false, minWidth: 68, maxWidth: 180, height: 26)
    private var annualButton: DesignButton!
    private var refreshButton: InlineRefreshButton!
    private let seasonalReportYear: Int
    private var hasRemoteEnvironment = false
    private var environmentPillItems: [EnvironmentContextPill.Item] = []

    private var yearEndCardView: InsightYearEndCardView!
    private var yearEndDismissed = false

    private let errorBannerBox = DesignCardBox()
    private let errorBannerLabel = text("", size: 11.5, color: .labelColor)
    private var errorRetryButton: DesignButton!

    private let bentoContainer = vertical([], spacing: 12)
    private var tileCards: [String: InsightTileCardView] = [:]
    private var currentGroups: [CardGroupSpec] = []

    private struct CommittedInsightsScope: Equatable {
        let range: String
        let accountId: String
        let environmentId: String
        let snapshotId: String?
    }

    var selectedRangeIndex: Int
    var selectedAccountId: String
    var selectedEnvironmentId: String
    private var availableAccounts: [[String: Any]] = []
    private var availableEnvironments: [[String: Any]] = []
    private var latestReport: [String: Any]?
    private var committedScope: CommittedInsightsScope?
    private var lastFetchedAt: Date = .distantPast
    private var lastFailedAt: Date = .distantPast
    private var wasReachableAtLastUpdate = false
    private(set) var loading = false
    private var fetchGeneration = 0
    var needsInitialLiveFetch: Bool {
        lastFetchedAt == .distantPast && !loading
    }
    private var detailSheet: InsightDetailSheetController?
    private(set) var annualSheet: AnnualReportSheetController?
    private var privacyObserver: NSObjectProtocol?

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
            compact: true,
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

        scopeButton.identifier = NSUserInterfaceItemIdentifier("insights-scope-trigger")
        scopeButton.iconName = "person.crop.circle"
        scopeButton.title = L10n.t("usage.scope.all_accounts_short", fallback: "全部账号")
        scopeButton.toolTip = nil
        scopeButton.setAccessibilityLabel(L10n.t("insights.ui.filter_scope_a11y", fallback: "按环境与账号筛选洞察"))
        scopeButton.maxDisplayWidth = 152
        scopeButton.target = self
        scopeButton.action = #selector(showScopeMenu)
        scopeButton.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        scopeButton.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        scopeButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 72).isActive = true
        scopeButton.widthAnchor.constraint(lessThanOrEqualToConstant: 152).isActive = true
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
        annualBtn.identifier = NSUserInterfaceItemIdentifier("insights-annual-report-btn")
        annualBtn.isHidden = !Self.annualReportEntryEnabled
        self.annualButton = annualBtn
        updateAnnualButtonAccent()

        refreshButton = InlineRefreshButton(
            L10n.t("common.refresh", fallback: "刷新"),
            width: 66,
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

        let headerRow = horizontal([titleLabel, filterCluster, headerSpacer, actionsCluster], spacing: 8)
        headerRow.alignment = .centerY
        headerRow.detachesHiddenViews = true
        headerRow.setCustomSpacing(10, after: titleLabel)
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

    private func buildYearEndInvitationCard() {
        let card = InsightYearEndCardView(year: seasonalReportYear)
        card.onOpen = { [weak self] in self?.openAnnualReportFromBanner() }
        card.onDismiss = { [weak self] in self?.dismissYearEndCard() }
        self.yearEndCardView = card
    }

    private func buildErrorBanner() {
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
            action: #selector(manualRefresh)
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

    private func defaultCardGroups() -> [CardGroupSpec] {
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

    private func parseCardGroups(from report: [String: Any]) -> [CardGroupSpec] {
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

    private func makeOrReuseCard(id: String, style: InsightTileCardView.LayoutStyle) -> InsightTileCardView {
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

    private func rebuildBentoLayout(groups: [CardGroupSpec]) {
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

    private func isSeasonalWindow(now: Date = Date()) -> Bool {
        let cal = Calendar.current
        let month = cal.component(.month, from: now)
        let day = cal.component(.day, from: now)
        return month == 12 || (month == 1 && day <= 20)
    }

    private var isYearEndCardVisible: Bool {
        guard Self.annualReportEntryEnabled else { return false }
        let dismissedYear = UserDefaults.standard.integer(forKey: Self.annualDismissedDefaultsKey)
        return isSeasonalWindow() && dismissedYear != seasonalReportYear && !yearEndDismissed
    }

    private func updateAnnualButtonAccent() {
        let seenYear = UserDefaults.standard.integer(forKey: Self.annualSeenDefaultsKey)
        // Avoid double-blue visual competition while the pure-white invitation card is visible
        let highlight = Self.annualReportEntryEnabled && isSeasonalWindow() && seenYear != seasonalReportYear && !isYearEndCardVisible
        annualButton.softAccentTint = highlight ? Design.blue : nil
        annualButton.softAccentForeground = highlight ? Design.blue : nil
        annualButton.contentTintColor = highlight ? Design.blue : nil
        annualButton.bezelColor = nil
    }

    private func updateYearEndCardVisibility() {
        yearEndCardView.isHidden = !isYearEndCardVisible
        updateAnnualButtonAccent()
    }

    private func markSeasonalReportSeen() {
        if isSeasonalWindow() {
            UserDefaults.standard.set(seasonalReportYear, forKey: Self.annualSeenDefaultsKey)
        }
        updateAnnualButtonAccent()
    }

    private func markSeasonalCardDismissed() {
        if isSeasonalWindow() {
            UserDefaults.standard.set(seasonalReportYear, forKey: Self.annualDismissedDefaultsKey)
        }
        yearEndDismissed = true
        updateYearEndCardVisibility()
    }

    func update() {
        let becameReachable = app.reachable && !wasReachableAtLastUpdate
        wasReachableAtLastUpdate = app.reachable
        if becameReachable {
            lastFailedAt = .distantPast
        }
        let stale = Date().timeIntervalSince(lastFetchedAt) >= 30.0
        let inFailureCooldown = !becameReachable && Date().timeIntervalSince(lastFailedAt) < 15.0
        if (latestReport == nil || stale) && !loading && !inFailureCooldown {
            fetch(force: false)
        }
    }

    private var currentRangeKey: String {
        let idx = max(0, min(Self.ranges.count - 1, selectedRangeIndex))
        return Self.ranges[idx]
    }

    private func rangeLabel(for rangeKey: String) -> String {
        switch rangeKey {
        case "30d": return L10n.t("insights.ui.range.30d", fallback: "30 天")
        case "365d": return L10n.t("insights.ui.range.365d", fallback: "1 年")
        case "all": return L10n.t("insights.ui.range.all", fallback: "全部")
        default: return L10n.t("insights.ui.range.90d", fallback: "90 天")
        }
    }

    private var currentRangeLabel: String {
        rangeLabel(for: currentRangeKey)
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
                parts.append(UsagePage.scopeEnvironmentShortLabel(environmentPill.displayTitle))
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

    @objc private func rangeChanged() {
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

    @objc private func accountChanged() {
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

    @objc private func manualRefresh() {
        fetch(force: true)
    }

    @objc func dismissYearEndCard() {
        markSeasonalCardDismissed()
    }

    @objc private func openAnnualReportFromBanner() {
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

    func fetch(force: Bool) {
        let canAttempt = app.reachable || app.bridge.isOwnedProcessRunning
        guard canAttempt else {
            errorBannerBox.isHidden = true
            if latestReport == nil {
                for tile in tileCards.values where !tile.isSkeleton {
                    tile.setSkeleton(true, animated: false)
                }
            }
            return
        }
        loading = true
        if latestReport == nil {
            for tile in tileCards.values {
                tile.setSkeleton(true, animated: false)
            }
        }
        fetchGeneration += 1
        let gen = fetchGeneration
        refreshButton.setBusy(true, available: true)
        errorBannerBox.isHidden = true

        let reqRange = currentRangeKey
        let reqAccountId = selectedAccountId
        let reqEnvironmentId = selectedEnvironmentId
        let reqLocale = L10n.shared.currentLocale
        let payload: [String: Any] = [
            "command": "insights_summary",
            "range": reqRange,
            "accountId": reqAccountId,
            "environmentId": reqEnvironmentId,
            "force": force
        ]
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, gen == self.fetchGeneration else { return }
                self.loading = false
                switch result {
                case .success(let value):
                    self.refreshButton.setBusy(false, available: true)
                    guard let report = value["report"] as? [String: Any] else {
                        for tile in self.tileCards.values where tile.isSkeleton {
                            tile.setSkeleton(false, animated: false)
                        }
                        return
                    }
                    self.lastFailedAt = .distantPast
                    self.lastFetchedAt = Date()
                    self.latestReport = report
                    self.committedScope = CommittedInsightsScope(
                        range: reqRange,
                        accountId: reqAccountId,
                        environmentId: reqEnvironmentId,
                        snapshotId: report["snapshot_id"] as? String
                    )
                    self.app.cacheInsightsBootstrapReport(
                        report,
                        range: reqRange,
                        accountId: reqAccountId,
                        environmentId: reqEnvironmentId,
                        locale: reqLocale
                    )
                    self.errorBannerBox.isHidden = true
                    self.applyReport(report)
                    if let sheet = self.detailSheet,
                       sheet.range == reqRange,
                       sheet.accountId == reqAccountId,
                       sheet.environmentId == reqEnvironmentId,
                       let cards = report["cards"] as? [String: Any],
                       let updatedCard = cards[sheet.cardId] as? [String: Any] {
                        sheet.syncFromCommittedReport(
                            card: updatedCard,
                            snapshotId: report["snapshot_id"] as? String
                        )
                    }
                case .failure(let error):
                    self.refreshButton.setBusy(false, available: self.app.reachable)
                    self.lastFailedAt = Date()
                    if self.latestReport == nil && !self.app.reachable && self.app.bridge.isOwnedProcessRunning {
                        // 后端冷启动尚未完成监听：保持骨架等待服务就绪后由 update() 立即补拉，不闪现无意义错误
                        for tile in self.tileCards.values where !tile.isSkeleton {
                            tile.setSkeleton(true, animated: false)
                        }
                        self.errorBannerBox.isHidden = true
                        return
                    }
                    for tile in self.tileCards.values where tile.isSkeleton {
                        tile.setSkeleton(false, animated: false)
                    }
                    let errMsg = self.app.maskSensitiveText(error.localizedDescription)
                    self.errorBannerLabel.stringValue = L10n.t(
                        "insights.ui.error_banner",
                        ["error": errMsg],
                        fallback: "读取本地洞察失败：\(errMsg)"
                    )
                    self.errorBannerBox.isHidden = false
                    if let sheet = self.detailSheet,
                       sheet.range == reqRange,
                       sheet.accountId == reqAccountId,
                       sheet.environmentId == reqEnvironmentId {
                        sheet.notifySnapshotRefreshFailed(errorMessage: errMsg)
                    }
                }
            }
        }
    }

    private func applyReport(_ report: [String: Any]) {
        let groups = parseCardGroups(from: report)
        rebuildBentoLayout(groups: groups)

        if let cards = report["cards"] as? [String: Any] {
            for (id, tile) in tileCards {
                if let card = cards[id] as? [String: Any] {
                    tile.apply(card: card)
                }
            }
        }

        app.syncUsageEnvironmentsFromReport(report)
        availableAccounts = UsageFilterSupport.extractAvailableAccounts(from: report)
        rebuildAccountPopup()

        let filters = report["filters"] as? [String: Any]
        let hasSshFlag = (filters?["has_ssh_data"] as? Bool) == true
        availableEnvironments = UsageFilterSupport.extractAvailableEnvironments(from: report)
        let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: report)
        rebuildEnvironmentPill(breakdown: breakdown, hasSshFlag: hasSshFlag)

        let availability = report["data_availability"] as? String ?? "complete"
        if availability == "historical_only" {
            errorBannerLabel.stringValue = L10n.t(
                "insights.ui.historical_only_notice",
                fallback: "实时扫描暂不可用，当前仅展示已持久化历史账本。"
            )
            errorBannerBox.isHidden = false
        } else {
            errorBannerBox.isHidden = true
        }
    }

    func refreshPrivacyMaskState() {
        rebuildAccountPopup()
        let breakdown = latestReport.flatMap { UsageFilterSupport.extractEnvironmentBreakdown(from: $0) }
        let filters = latestReport?["filters"] as? [String: Any]
        let hasSshFlag = (filters?["has_ssh_data"] as? Bool) == true
        rebuildEnvironmentPill(breakdown: breakdown, hasSshFlag: hasSshFlag)
        if let annualSheet {
            annualSheet.updateScopeLabel(
                sanitizedFilterScopeLabel(
                    includeRange: false,
                    accountId: annualSheet.accountId,
                    environmentId: annualSheet.environmentId
                )
            )
        }
        if let detailSheet {
            detailSheet.updateScopeLabel(
                sanitizedFilterScopeLabel(
                    includeRange: true,
                    rangeKey: detailSheet.range,
                    accountId: detailSheet.accountId,
                    environmentId: detailSheet.environmentId
                )
            )
        }
    }

    private func scopeAccountTitles() -> (selected: String?, others: [String]) {
        let items = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all" && id != "unattributed"
        }
        let selected = items.first { ($0.representedObject as? String) == selectedAccountId }?.title
        let others = items.filter { ($0.representedObject as? String) != selectedAccountId }.map(\.title)
        return (selected, others)
    }

    private func currentEnvironmentShortLabel() -> String {
        UsagePage.scopeEnvironmentShortLabel(environmentPill.displayTitle)
    }

    private func syncScopeButton() {
        let envVisible = hasRemoteEnvironment && !environmentPill.isHidden
        let realAccountCount = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all" && id != "unattributed"
        }.count
        let accountVisible = realAccountCount > 1 || selectedAccountId != "all"
        scopeButton.isHidden = !(envVisible || accountVisible)

        let titles = scopeAccountTitles()
        let accountShort: String? = (selectedAccountId == "all") ? nil
            : titles.selected.map { UsagePage.scopeAccountShortLabel($0, others: titles.others) }
        let envActive = envVisible && !EnvironmentScope(rawEnvironmentId: selectedEnvironmentId).isAll
        let nextTitle: String
        if envVisible {
            scopeButton.iconName = "square.3.layers.3d"
            let envTitle = currentEnvironmentShortLabel()
            nextTitle = accountShort.map { "\(envTitle) · \($0)" } ?? envTitle
        } else {
            scopeButton.iconName = "person.crop.circle"
            nextTitle = accountShort ?? L10n.t("usage.scope.all_accounts_short", fallback: "全部账号")
        }
        if scopeButton.title != nextTitle { scopeButton.title = nextTitle }
        scopeButton.isActiveState = envActive || selectedAccountId != "all"
        scopeButton.setAccessibilityLabel(L10n.t("insights.ui.filter_scope_a11y", fallback: "按环境与账号筛选洞察"))
        scopeButton.setAccessibilityValue(nextTitle)
    }

    func buildScopeMenu() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let envVisible = hasRemoteEnvironment && !environmentPill.isHidden
        let realAccountCount = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all" && id != "unattributed"
        }.count
        let accountVisible = realAccountCount > 1 || selectedAccountId != "all"

        if envVisible {
            if accountVisible {
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.environment", fallback: "环境")))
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
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.account", fallback: "账号")))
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

    @objc private func showScopeMenu() {
        let menu = buildScopeMenu()
        guard !menu.items.isEmpty else { return }
        Design.popUpMenu(menu, below: scopeButton)
    }

    @objc private func scopeEnvironmentItemSelected(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        environmentPill.selectItem(id: id, notify: true)
        syncScopeButton()
    }

    @objc private func scopeAccountItemSelected(_ sender: NSMenuItem) {
        guard sender.tag >= 0, sender.tag < accountPopup.numberOfItems else { return }
        accountPopup.selectItem(at: sender.tag)
        accountChanged()
    }

    private func rebuildAccountPopup() {
        let normalizedAcc = UsageFilterSupport.syncAccountPopup(
            accountPopup,
            accounts: availableAccounts,
            cachedAccounts: app.cachedAccounts,
            selectedId: selectedAccountId,
            allTitle: L10n.t("usage.account.all", fallback: "全部账号"),
            maxWidth: 210,
            fitsSelectedTitleOnly: true
        )
        if selectedAccountId == "unattributed"
            || (!(availableAccounts.isEmpty && app.cachedAccounts.isEmpty) && normalizedAcc != selectedAccountId) {
            selectedAccountId = normalizedAcc
            app.insightsSelectedAccount = normalizedAcc
        }
        syncScopeButton()
    }

    private func rebuildEnvironmentPill(breakdown: [String: Any]?, hasSshFlag: Bool) {
        let hasSsh = hasSshFlag
            || UsageFilterSupport.hasSshEnvironment(environments: availableEnvironments, breakdown: breakdown)
            || !app.canonicalAllEnvironments(includeLocal: false, includeHistorical: true).isEmpty
        hasRemoteEnvironment = hasSsh
        if selectedEnvironmentId == "ssh" || (!hasSsh && selectedEnvironmentId != "all") {
            selectedEnvironmentId = "all"
            app.insightsSelectedEnvironment = "all"
        }
        let items = UsageFilterSupport.resolvedEnvironmentPillItems(
            app: app,
            environments: availableEnvironments,
            breakdown: breakdown,
            selectedEnvironmentId: selectedEnvironmentId
        )
        environmentPillItems = items
        let selectedScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        environmentPill.update(items: items, selectedScope: selectedScope)
        if !items.contains(where: { $0.id == selectedEnvironmentId }) && selectedEnvironmentId != "all" {
            selectedEnvironmentId = "all"
            app.insightsSelectedEnvironment = "all"
            environmentPill.update(items: items, selectedScope: .all)
        }
        syncScopeButton()
    }
}
