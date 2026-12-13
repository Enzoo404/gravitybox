import Cocoa
import UniformTypeIdentifiers

// MARK: - Live Hero Scrubbing Payload
struct InsightChartHoverPayload {
    let primaryValue: String
    let secondaryPill: String?
    let contextLine: String
}

// MARK: - Apple Stocks / Health Precision Interactive Chart View
final class InsightDetailChartCanvasView: NSView {
    enum AxisFormat {
        case currency
        case percent
        case tps
        case seconds
        case millions
        case tokens
        case integer
    }

    struct RadarDimensionItem {
        let shortLabel: String
        let fullLabel: String
        let scorePct: Double
        let valueText: String
        let detail: String
        let tint: NSColor
        let isDriver: Bool
        let hover: InsightChartHoverPayload
    }

    struct StackedHorizontalItem {
        let label: String
        let segments: [(pct: Double, color: NSColor)]
        let rightText: String
        let muted: Bool
        let hover: InsightChartHoverPayload
    }

    struct DonutSliceItem {
        let label: String
        let sharePct: Double
        let rightText: String
        let detail: String
        let color: NSColor
        let hover: InsightChartHoverPayload
    }

    struct HandoffFlowItem {
        let fromName: String
        let toName: String
        let fromColor: NSColor
        let toColor: NSColor
        let count: Int
        let sharePct: Double
        let hover: InsightChartHoverPayload
    }

    struct VerticalStackedColumnItem {
        let label: String
        let topText: String
        let segments: [(pct: Double, color: NSColor)]
        let muted: Bool
        let hover: InsightChartHoverPayload
    }

    struct DumbbellRangeItem {
        let label: String
        let p50: Double
        let p90: Double
        let rightText: String
        let tint: NSColor
        let hover: InsightChartHoverPayload
    }

    struct VelocityScatterPoint {
        let shortLabel: String
        let fullLabel: String
        let ttftSec: Double
        let tps: Double
        let samples: Int
        let color: NSColor
        let hover: InsightChartHoverPayload
    }

    struct EffortComparisonGroup {
        let label: String
        let callsText: String
        let p50Sec: Double?
        let p90Sec: Double?
        let avgTps: Double?
        let tint: NSColor
        let hover: InsightChartHoverPayload
    }

    enum Mode {
        case line(
            points: [(label: String, value: Double, rough: Bool, hover: InsightChartHoverPayload)],
            tint: NSColor,
            refLine: (Double, String)?,
            targetZoneMin: Double?,
            axisFormat: AxisFormat,
            minValue: Double = 0
        )
        case stackedArea(
            labels: [String],
            series: [(name: String, color: NSColor, values: [Double])],
            hovers: [InsightChartHoverPayload]
        )
        case bars(
            items: [(label: String, value: Double, hover: InsightChartHoverPayload)],
            tint: NSColor,
            axisFormat: AxisFormat,
            highlightIndices: Set<Int> = []
        )
        case stackedBars(
            items: [(label: String, primary: Double, secondary: Double, unpriced: Bool, hover: InsightChartHoverPayload)],
            primaryTint: NSColor,
            secondaryTint: NSColor,
            axisFormat: AxisFormat
        )
        case distributionBars(
            items: [(label: String, subLabel: String?, valuePct: Double, topText: String, tint: NSColor, hover: InsightChartHoverPayload)],
            fixedMaxPct: Double? = nil,
            footerRail: (leftLabel: String, rightLabel: String, leftPct: Double, leftTint: NSColor, rightTint: NSColor)?
        )
        case horizontalBars(
            items: [(label: String, sharePct: Double, rightText: String, tint: NSColor, hover: InsightChartHoverPayload)],
            verticalRefPct: (Double, String)?,
            footerRail: (leftLabel: String, rightLabel: String, leftPct: Double, leftTint: NSColor, rightTint: NSColor)?
        )
        case stackedHorizontalBars(
            items: [StackedHorizontalItem],
            verticalRefPct: (Double, String)?
        )
        case donutBreakdown(
            centerValue: String,
            centerLabel: String,
            items: [DonutSliceItem],
            showOtherSlice: Bool
        )
        case handoffFlow(items: [HandoffFlowItem])
        case verticalStackedColumns(
            items: [VerticalStackedColumnItem],
            refPct: (Double, String)?
        )
        case dumbbellRange(
            items: [DumbbellRangeItem],
            maxAxisValue: Double,
            unitSuffix: String
        )
        case velocityScatter(
            points: [VelocityScatterPoint],
            fastZoneLabel: String
        )
        case effortComparison(
            groups: [EffortComparisonGroup],
            deltaBadge: String?
        )
        case heatmap(matrix: [[Int]], tint: NSColor)
        case activityCalendar(days: [(date: String, requests: Int, tokens: Double)], tint: NSColor)
        case radarProfile(dimensions: [RadarDimensionItem], fillTint: NSColor, calibrating: Bool)
        case calibrationProgress(current: Int, target: Int, title: String, subtitle: String, tint: NSColor, previewLine: String?)
        case empty(message: String)
    }

    var mode: Mode = .empty(message: "") {
        didSet {
            hoveredIndex = nil
            targetHighlightRect = nil
            animatedHighlightRect = nil
            targetCrosshairX = nil
            animatedCrosshairX = nil
            animatedHighlightAlpha = 0
            stopMotionTimer()
            onHoverChanged?(nil)
            needsDisplay = true
        }
    }
    var onHoverChanged: ((InsightChartHoverPayload?) -> Void)?

    private enum HitShape {
        case rect(NSRect)
        case circle(center: NSPoint, radius: CGFloat)
        case donutArc(center: NSPoint, innerR: CGFloat, outerR: CGFloat, startDeg: CGFloat, endDeg: CGFloat)
    }

    private struct HitTarget {
        let itemIndex: Int
        let shape: HitShape
        let highlightRect: NSRect?
        let crosshairX: CGFloat?
        let hover: InsightChartHoverPayload
    }

    private var hoveredIndex: Int? {
        didSet {
            if oldValue != hoveredIndex { needsDisplay = true }
        }
    }
    private var hitTargets: [HitTarget] = []
    private var lineSnapBounds: NSRect?
    private var trackingArea: NSTrackingArea?

    // Subtle 120Hz Apple-style damped hover motion state (strictly respects Reduce Motion)
    private var targetHighlightRect: NSRect?
    private var animatedHighlightRect: NSRect?
    private var targetCrosshairX: CGFloat?
    private var animatedCrosshairX: CGFloat?
    private var animatedHighlightAlpha: CGFloat = 0
    private var targetHighlightAlpha: CGFloat = 0
    private var motionTimer: Timer?
    private var lastMotionTick: CFTimeInterval = 0

    override var isOpaque: Bool { false }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    deinit {
        motionTimer?.invalidate()
    }

    private func chartBaseAxisColor() -> NSColor {
        designHairline(lightAlpha: 0.14, darkAlpha: 0.18)
    }

    private func chartGridLineColor() -> NSColor {
        designHairline(lightAlpha: 0.08, darkAlpha: 0.11)
    }

    private func startMotionTimerIfNeeded() {
        guard Design.shouldAnimate(in: self) else {
            animatedHighlightRect = targetHighlightRect
            animatedCrosshairX = targetCrosshairX
            animatedHighlightAlpha = targetHighlightAlpha
            needsDisplay = true
            return
        }
        guard motionTimer == nil else { return }
        lastMotionTick = CACurrentMediaTime()
        let timer = Timer(timeInterval: 1.0 / 120.0, repeats: true) { [weak self] _ in
            self?.stepMotion()
        }
        RunLoop.main.add(timer, forMode: .common)
        motionTimer = timer
    }

    private func stopMotionTimer() {
        motionTimer?.invalidate()
        motionTimer = nil
    }

    private func stepMotion() {
        let now = CACurrentMediaTime()
        let dt = min(0.05, max(0.001, now - lastMotionTick))
        lastMotionTick = now
        let factor = CGFloat(1.0 - exp(-28.0 * dt))
        var stillMoving = false

        if let target = targetHighlightRect {
            if let cur = animatedHighlightRect {
                let nx = cur.origin.x + (target.origin.x - cur.origin.x) * factor
                let ny = cur.origin.y + (target.origin.y - cur.origin.y) * factor
                let nw = cur.size.width + (target.size.width - cur.size.width) * factor
                let nh = cur.size.height + (target.size.height - cur.size.height) * factor
                let delta = abs(target.origin.x - nx) + abs(target.origin.y - ny) + abs(target.size.width - nw) + abs(target.size.height - nh)
                if delta < 0.35 {
                    animatedHighlightRect = target
                } else {
                    animatedHighlightRect = NSRect(x: nx, y: ny, width: nw, height: nh)
                    stillMoving = true
                }
            } else {
                animatedHighlightRect = target
            }
        }

        if let tx = targetCrosshairX {
            if let cx = animatedCrosshairX {
                let nx = cx + (tx - cx) * factor
                if abs(tx - nx) < 0.35 {
                    animatedCrosshairX = tx
                } else {
                    animatedCrosshairX = nx
                    stillMoving = true
                }
            } else {
                animatedCrosshairX = tx
            }
        }

        let na = animatedHighlightAlpha + (targetHighlightAlpha - animatedHighlightAlpha) * factor
        if abs(targetHighlightAlpha - na) < 0.015 {
            animatedHighlightAlpha = targetHighlightAlpha
            if targetHighlightAlpha <= 0.001 {
                animatedHighlightRect = nil
                animatedCrosshairX = nil
            }
        } else {
            animatedHighlightAlpha = na
            stillMoving = true
        }

        needsDisplay = true
        if !stillMoving {
            stopMotionTimer()
        }
    }

    private func resolveHit(at pt: NSPoint) -> HitTarget? {
        // 1. Circle targets (scatter bubbles, radar vertices): pick nearest Euclidean center
        var bestCircle: (target: HitTarget, dist: CGFloat)?
        for t in hitTargets {
            if case .circle(let center, let radius) = t.shape {
                let dx = pt.x - center.x
                let dy = pt.y - center.y
                let dist = hypot(dx, dy)
                if dist <= radius {
                    if bestCircle == nil || dist < bestCircle!.dist {
                        bestCircle = (t, dist)
                    }
                }
            }
        }
        if let bestCircle { return bestCircle.target }

        // 2. Polar donut arc hit test (exact angle & radius matching)
        for t in hitTargets {
            if case .donutArc(let center, let innerR, let outerR, let startDeg, let endDeg) = t.shape {
                let dx = pt.x - center.x
                let dy = pt.y - center.y
                let dist = hypot(dx, dy)
                guard dist >= innerR, dist <= outerR else { continue }
                // Convert atan2 angle (0=East, 90=North, CCW) into clockwise offset from startDeg
                let rawDeg = atan2(dy, dx) * 180.0 / .pi
                let span = max(0.01, startDeg - endDeg)
                var cwFromStart = (startDeg - rawDeg).truncatingRemainder(dividingBy: 360.0)
                if cwFromStart < 0 { cwFromStart += 360.0 }
                if cwFromStart <= span + 0.6 {
                    return t
                }
            }
        }

        // 3. Direct rect containment (seamless rows, bars, calendar/heatmap tiles)
        if let exact = hitTargets.first(where: {
            if case .rect(let r) = $0.shape { return r.contains(pt) }
            return false
        }) {
            return exact
        }

        // 4. Continuous X-axis snapping for line / stackedArea plots
        if let snapRect = lineSnapBounds, snapRect.contains(pt) {
            var nearest: (target: HitTarget, dx: CGFloat)?
            for t in hitTargets {
                guard let cx = t.crosshairX else { continue }
                let d = abs(pt.x - cx)
                if nearest == nil || d < nearest!.dx {
                    nearest = (t, d)
                }
            }
            if let nearest { return nearest.target }
        }
        return nil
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
        if let found = resolveHit(at: pt) {
            hoveredIndex = found.itemIndex
            if let hr = found.highlightRect {
                targetHighlightRect = hr
                if animatedHighlightRect == nil { animatedHighlightRect = hr }
            } else {
                targetHighlightRect = nil
            }
            if let cx = found.crosshairX {
                targetCrosshairX = cx
                if animatedCrosshairX == nil { animatedCrosshairX = cx }
            } else {
                targetCrosshairX = nil
            }
            targetHighlightAlpha = 1.0
            startMotionTimerIfNeeded()
            onHoverChanged?(found.hover)
        } else {
            hoveredIndex = nil
            targetHighlightAlpha = 0.0
            startMotionTimerIfNeeded()
            onHoverChanged?(nil)
        }
    }

    override func mouseExited(with event: NSEvent) {
        hoveredIndex = nil
        targetHighlightAlpha = 0.0
        startMotionTimerIfNeeded()
        onHoverChanged?(nil)
    }

    private static func niceAxisMax(_ rawMax: Double, steps: Int) -> Double {
        guard rawMax.isFinite, rawMax > 0 else { return Double(max(1, steps)) }
        let safeSteps = Double(max(1, steps))
        let padded = rawMax * 1.06
        let stepRough = padded / safeSteps
        let mag = pow(10.0, floor(log10(stepRough)))
        let norm = stepRough / mag
        let niceNorm: Double
        if norm <= 1.0 { niceNorm = 1.0 }
        else if norm <= 1.5 { niceNorm = 1.5 }
        else if norm <= 2.0 { niceNorm = 2.0 }
        else if norm <= 2.5 { niceNorm = 2.5 }
        else if norm <= 3.0 { niceNorm = 3.0 }
        else if norm <= 4.0 { niceNorm = 4.0 }
        else if norm <= 5.0 { niceNorm = 5.0 }
        else if norm <= 6.0 { niceNorm = 6.0 }
        else if norm <= 7.5 { niceNorm = 7.5 }
        else if norm <= 8.0 { niceNorm = 8.0 }
        else { niceNorm = 10.0 }
        return niceNorm * mag * safeSteps
    }

    private static func quantileThresholds(positiveValues: [Int]) -> [Double] {
        let sorted = positiveValues.filter { $0 > 0 }.sorted()
        guard !sorted.isEmpty else { return [1, 2, 3, 4] }
        func q(_ p: Double) -> Double {
            let idx = min(sorted.count - 1, max(0, Int(floor(Double(sorted.count - 1) * p))))
            return Double(sorted[idx])
        }
        return [q(0.25), q(0.50), q(0.75), q(0.90)]
    }

    private static func quantileColor(value: Int, thresholds: [Double], tint: NSColor) -> NSColor {
        guard value > 0 else { return Design.track }
        let v = Double(value)
        if v <= thresholds[0] { return tint.withAlphaComponent(0.24) }
        if v <= thresholds[1] { return tint.withAlphaComponent(0.46) }
        if v <= thresholds[2] { return tint.withAlphaComponent(0.70) }
        return tint.withAlphaComponent(0.95)
    }

    private func formatAxis(_ val: Double, _ fmt: AxisFormat) -> String {
        switch fmt {
        case .currency:
            if val >= 1000 {
                let k = val / 1000.0
                return abs(k - round(k)) < 0.05
                    ? String(format: "$%.0fk", round(k))
                    : String(format: "$%.1fk", k)
            }
            if val == 0 { return "$0" }
            return val >= 10 ? String(format: "$%.0f", val) : String(format: "$%.1f", val)
        case .percent:
            return String(format: "%.0f%%", val)
        case .tps:
            return String(format: "%.0f", val)
        case .seconds:
            return String(format: "%.1fs", val)
        case .millions:
            if val >= 1000 { return String(format: "%.1fB", val / 1000.0) }
            return val >= 10 ? String(format: "%.0fM", val) : String(format: "%.1fM", val)
        case .tokens:
            return Self.formatCompactTokensLocal(val)
        case .integer:
            if val >= 1000 {
                let k = val / 1000.0
                return abs(k - round(k)) < 0.05
                    ? String(format: "%.0fk", round(k))
                    : String(format: "%.1fk", k)
            }
            return String(format: "%.0f", val)
        }
    }

    private func addSmoothCurve(to path: NSBezierPath, points: [NSPoint], minY: CGFloat, maxY: CGFloat, moveToFirst: Bool = true) {
        guard let first = points.first else { return }
        if moveToFirst { path.move(to: first) } else { path.line(to: first) }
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

    private func drawTruncatedText(_ str: String, in rect: NSRect, attributes: [NSAttributedString.Key: Any]) {
        guard rect.width > 4, rect.height > 4 else { return }
        let para = NSMutableParagraphStyle()
        para.lineBreakMode = .byTruncatingTail
        var merged = attributes
        merged[.paragraphStyle] = para
        (str as NSString).draw(in: rect, withAttributes: merged)
    }

    private static func formatCompactTokensLocal(_ count: Double) -> String {
        if count >= 1_000_000_000 { return String(format: "%.2fB", count / 1_000_000_000.0) }
        if count >= 1_000_000 { return String(format: "%.1fM", count / 1_000_000.0) }
        if count >= 1_000 { return String(format: "%.1fK", count / 1_000.0) }
        return "\(Int(round(count)))"
    }

    override func draw(_ dirtyRect: NSRect) {
        hitTargets = []
        lineSnapBounds = nil
        guard bounds.width > 40, bounds.height > 40 else { return }

        switch mode {
        case .empty(let msg):
            let para = NSMutableParagraphStyle()
            para.alignment = .center
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12.5, weight: .regular),
                .foregroundColor: Design.secondary,
                .paragraphStyle: para
            ]
            let maxW = min(460, bounds.width - 36)
            let s = msg as NSString
            let rect = s.boundingRect(with: NSSize(width: maxW, height: bounds.height - 20), options: [.usesLineFragmentOrigin], attributes: attrs)
            s.draw(in: NSRect(x: (bounds.width - maxW) / 2, y: (bounds.height - rect.height) / 2, width: maxW, height: rect.height + 4), withAttributes: attrs)

        case .calibrationProgress(let current, let target, let title, let subtitle, let tint, let previewLine):
            let safeTarget = max(2, target)
            let cx = bounds.midX
            let titleAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 14, weight: .semibold),
                .foregroundColor: NSColor.labelColor
            ]
            let subPara = NSMutableParagraphStyle()
            subPara.alignment = .center
            subPara.lineSpacing = 2.5
            let subAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 11.5, weight: .regular),
                .foregroundColor: Design.secondary,
                .paragraphStyle: subPara
            ]
            let stepAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium),
                .foregroundColor: Design.secondary
            ]

            let tStr = title as NSString
            let tSz = tStr.size(withAttributes: titleAttrs)
            tStr.draw(at: NSPoint(x: cx - tSz.width / 2, y: bounds.height - 36), withAttributes: titleAttrs)

            let trackW = min(360, bounds.width - 80)
            let trackX = cx - trackW / 2
            let trackY = bounds.midY + (previewLine != nil ? 12 : 4)
            let gap: CGFloat = 10
            let segW = (trackW - gap * CGFloat(safeTarget - 1)) / CGFloat(safeTarget)
            for idx in 0..<safeTarget {
                let sx = trackX + CGFloat(idx) * (segW + gap)
                let filled = idx < current
                (filled ? tint.withAlphaComponent(0.90) : Design.track).setFill()
                NSBezierPath(roundedRect: NSRect(x: sx, y: trackY, width: segW, height: 10), xRadius: 5, yRadius: 5).fill()
                let stepLbl = L10n.t("insights.ui.quota.cycle_step", ["n": "\(idx + 1)"], fallback: "周期 \(idx + 1)") as NSString
                let sSz = stepLbl.size(withAttributes: stepAttrs)
                stepLbl.draw(at: NSPoint(x: sx + (segW - sSz.width) / 2, y: trackY - 18), withAttributes: stepAttrs)
            }

            if let previewLine, !previewLine.isEmpty {
                let pAttrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold),
                    .foregroundColor: tint
                ]
                let pStr = previewLine as NSString
                let pSz = pStr.size(withAttributes: pAttrs)
                let pillW = min(bounds.width - 40, pSz.width + 20)
                let pillRect = NSRect(x: cx - pillW / 2, y: trackY - 46, width: pillW, height: 22)
                tint.withAlphaComponent(0.11).setFill()
                NSBezierPath(roundedRect: pillRect, xRadius: 11, yRadius: 11).fill()
                drawTruncatedText(previewLine, in: pillRect.insetBy(dx: 10, dy: 3), attributes: pAttrs)
            }

            let subW = min(480, bounds.width - 40)
            let subRect = NSRect(x: cx - subW / 2, y: 8, width: subW, height: 38)
            (subtitle as NSString).draw(in: subRect, withAttributes: subAttrs)

        case .line(let points, let tint, let refLine, let targetZoneMin, let axisFmt, let minValue):
            guard !points.isEmpty else { return }
            let padL: CGFloat = 52
            let padR: CGFloat = 14
            let padT: CGFloat = 14
            let padB: CGFloat = 24
            let plotW = bounds.width - padL - padR
            let plotH = bounds.height - padT - padB
            let rawMax = max(points.map(\.value).max() ?? 1, refLine?.0 ?? 0)
            let maxVal: Double = axisFmt == .percent
                ? 100.0
                : Self.niceAxisMax(max(0.01, rawMax), steps: 2)
            let safeMin = min(minValue, maxVal - 0.01)
            let span = max(0.01, maxVal - safeMin)
            let axisAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                .foregroundColor: Design.secondary
            ]

            if let zoneMin = targetZoneMin, zoneMin < maxVal {
                let clampedZone = max(safeMin, zoneMin)
                let zy = padB + plotH * CGFloat((clampedZone - safeMin) / span)
                let zh = max(0, padB + plotH - zy)
                Design.GlassIconTone.emerald.color.withAlphaComponent(0.065).setFill()
                NSRect(x: padL, y: zy, width: plotW, height: zh).fill()
            }

            for i in 0...2 {
                let gridVal = safeMin + span * Double(i) / 2.0
                let y = padB + plotH * CGFloat(i) / 2.0
                // Avoid drawing gray gridline directly underneath green dashed refLine (e.g. 75% on 50..100 scale)
                let overlapsRef = refLine.map { abs(gridVal - $0.0) < span * 0.04 } ?? false
                if !overlapsRef || i == 0 {
                    (i == 0 ? chartBaseAxisColor() : chartGridLineColor()).setStroke()
                    let g = NSBezierPath()
                    g.move(to: NSPoint(x: padL, y: y))
                    g.line(to: NSPoint(x: padL + plotW, y: y))
                    g.lineWidth = i == 0 ? 0.85 : 0.65
                    if i > 0 { g.setLineDash([2.5, 3], count: 2, phase: 0) }
                    g.stroke()
                }
                let label = formatAxis(gridVal, axisFmt) as NSString
                let sz = label.size(withAttributes: axisAttrs)
                label.draw(at: NSPoint(x: padL - sz.width - 8, y: y - sz.height / 2), withAttributes: axisAttrs)
            }

            if let (refVal, refLabel) = refLine, refVal > 0 {
                let clampedRef = max(safeMin, min(maxVal, refVal))
                let ry = padB + plotH * CGFloat((clampedRef - safeMin) / span)
                Design.GlassIconTone.emerald.color.withAlphaComponent(0.78).setStroke()
                let rp = NSBezierPath()
                rp.move(to: NSPoint(x: padL, y: ry))
                rp.line(to: NSPoint(x: padL + plotW, y: ry))
                rp.lineWidth = 1.0
                rp.setLineDash([4, 4], count: 2, phase: 0)
                rp.stroke()
                let s = refLabel as NSString
                let refAttrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .semibold),
                    .foregroundColor: Design.GlassIconTone.emerald.color
                ]
                let sz = s.size(withAttributes: refAttrs)
                let aboveY = ry + 3
                let drawY = (aboveY + sz.height > bounds.height - 2) ? (ry - sz.height - 3) : aboveY
                s.draw(at: NSPoint(x: padL + plotW - sz.width, y: max(padB + 2, drawY)), withAttributes: refAttrs)
            }

            lineSnapBounds = NSRect(x: padL - 10, y: padB - 6, width: plotW + 20, height: plotH + 14)
            let stepX = points.count == 1 ? 0 : plotW / CGFloat(points.count - 1)
            var coords: [NSPoint] = []
            for (idx, pt) in points.enumerated() {
                let px = points.count == 1 ? padL + plotW / 2 : padL + CGFloat(idx) * stepX
                let py = padB + plotH * CGFloat(min(1.0, max(0, (pt.value - safeMin) / span)))
                let p = NSPoint(x: px, y: py)
                coords.append(p)
                let hitW = max(18, stepX)
                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(NSRect(x: px - hitW / 2, y: padB - 4, width: hitW, height: plotH + 8)),
                    highlightRect: nil,
                    crosshairX: px,
                    hover: pt.hover
                ))
            }

            if points.count >= 2 {
                let path = NSBezierPath()
                addSmoothCurve(to: path, points: coords, minY: padB, maxY: padB + plotH)
                if safeMin <= 0 {
                    let area = path.copy() as! NSBezierPath
                    area.line(to: NSPoint(x: coords.last!.x, y: padB))
                    area.line(to: NSPoint(x: coords.first!.x, y: padB))
                    area.close()
                    NSGradient(starting: tint.withAlphaComponent(0.18), ending: tint.withAlphaComponent(0.01))?.draw(in: area, angle: 270)
                }
                tint.setStroke()
                path.lineWidth = 2.2
                path.lineCapStyle = .round
                path.lineJoinStyle = .round
                path.stroke()
            }

            if animatedHighlightAlpha > 0.01, let cx = animatedCrosshairX ?? (hoveredIndex.flatMap { coords.indices.contains($0) ? coords[$0].x : nil }) {
                tint.withAlphaComponent(0.46 * animatedHighlightAlpha).setStroke()
                let ch = NSBezierPath()
                ch.move(to: NSPoint(x: cx, y: padB))
                ch.line(to: NSPoint(x: cx, y: padB + plotH))
                ch.lineWidth = 1.0
                ch.setLineDash([3, 3], count: 2, phase: 0)
                ch.stroke()

                if let hi = hoveredIndex, coords.indices.contains(hi) {
                    let c = coords[hi]
                    let halo = NSBezierPath(ovalIn: NSRect(x: c.x - 8, y: c.y - 8, width: 16, height: 16))
                    tint.withAlphaComponent(0.18 * animatedHighlightAlpha).setFill()
                    halo.fill()
                }
            }

            let labelStep = max(1, Int(ceil(Double(points.count) / 6.0)))
            for (idx, pt) in points.enumerated() {
                let c = coords[idx]
                let isHov = hoveredIndex == idx
                let isDip = targetZoneMin != nil && pt.value < targetZoneMin!
                let r: CGFloat = isHov ? 5.2 : (isDip ? 4.2 : 3.4)
                let dot = NSBezierPath(ovalIn: NSRect(x: c.x - r, y: c.y - r, width: r * 2, height: r * 2))
                if pt.rough || isDip {
                    Design.card.setFill(); dot.fill()
                    Design.GlassIconTone.amber.color.setStroke(); dot.lineWidth = 1.8; dot.stroke()
                } else {
                    tint.setFill(); dot.fill()
                    Design.card.setStroke(); dot.lineWidth = 1.3; dot.stroke()
                }
                if idx == 0 || idx == points.count - 1 || idx % labelStep == 0 {
                    let lbl = pt.label as NSString
                    let sz = lbl.size(withAttributes: axisAttrs)
                    let lx = max(padL, min(padL + plotW - sz.width, c.x - sz.width / 2))
                    lbl.draw(at: NSPoint(x: lx, y: 5), withAttributes: axisAttrs)
                }
            }

        case .stackedArea(let labels, let series, let hovers):
            guard !labels.isEmpty, !series.isEmpty else { return }
            let padL: CGFloat = 46
            let padR: CGFloat = 14
            let padT: CGFloat = 12
            let padB: CGFloat = 24
            let plotW = bounds.width - padL - padR
            let plotH = bounds.height - padT - padB
            let axisAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                .foregroundColor: Design.secondary
            ]

            for i in 0...2 {
                let y = padB + plotH * CGFloat(i) / 2.0
                (i == 0 ? chartBaseAxisColor() : chartGridLineColor()).setStroke()
                let g = NSBezierPath()
                g.move(to: NSPoint(x: padL, y: y))
                g.line(to: NSPoint(x: padL + plotW, y: y))
                g.lineWidth = i == 0 ? 0.85 : 0.65
                if i > 0 { g.setLineDash([2.5, 3], count: 2, phase: 0) }
                g.stroke()
                let lbl = "\(i * 50)%" as NSString
                let sz = lbl.size(withAttributes: axisAttrs)
                lbl.draw(at: NSPoint(x: padL - sz.width - 8, y: y - sz.height / 2), withAttributes: axisAttrs)
            }

            lineSnapBounds = NSRect(x: padL - 10, y: padB - 6, width: plotW + 20, height: plotH + 14)
            let stepX = labels.count == 1 ? 0 : plotW / CGFloat(labels.count - 1)
            let xCoords: [CGFloat] = labels.indices.map { idx in
                labels.count == 1 ? padL + plotW / 2 : padL + CGFloat(idx) * stepX
            }

            for idx in labels.indices {
                let px = xCoords[idx]
                let hitW = max(20, stepX)
                if hovers.indices.contains(idx) {
                    hitTargets.append(HitTarget(
                        itemIndex: idx,
                        shape: .rect(NSRect(x: px - hitW / 2, y: padB - 4, width: hitW, height: plotH + 8)),
                        highlightRect: nil,
                        crosshairX: px,
                        hover: hovers[idx]
                    ))
                }
            }

            // Build normalized cumulative stacks (0..100%)
            var cumulativeBottom = Array(repeating: 0.0, count: labels.count)
            var totalsPerBucket = Array(repeating: 0.0, count: labels.count)
            for s in series {
                for idx in labels.indices {
                    totalsPerBucket[idx] += max(0, s.values.indices.contains(idx) ? s.values[idx] : 0)
                }
            }

            for s in series {
                var lowerPts: [NSPoint] = []
                var upperPts: [NSPoint] = []
                for idx in labels.indices {
                    let raw = max(0, s.values.indices.contains(idx) ? s.values[idx] : 0)
                    let tot = totalsPerBucket[idx]
                    // E12: Cap normalization at max(100, tot) so hiding tiny <1.5% "Other" never inflates remaining shares to 100%
                    let denom = max(100.0, tot)
                    let normShare = tot > 0.01 ? (raw / denom) * 100.0 : 0.0
                    let lowPct = cumulativeBottom[idx]
                    let highPct = min(100.0, lowPct + normShare)
                    cumulativeBottom[idx] = highPct
                    lowerPts.append(NSPoint(x: xCoords[idx], y: padB + plotH * CGFloat(lowPct / 100.0)))
                    upperPts.append(NSPoint(x: xCoords[idx], y: padB + plotH * CGFloat(highPct / 100.0)))
                }

                if labels.count >= 2 {
                    let ribbon = NSBezierPath()
                    addSmoothCurve(to: ribbon, points: upperPts, minY: padB, maxY: padB + plotH, moveToFirst: true)
                    let revLower = Array(lowerPts.reversed())
                    ribbon.line(to: revLower[0])
                    if revLower.count >= 2 {
                        addSmoothCurve(to: ribbon, points: revLower, minY: padB, maxY: padB + plotH, moveToFirst: false)
                    }
                    ribbon.close()
                    s.color.withAlphaComponent(0.66).setFill()
                    ribbon.fill()

                    let topEdge = NSBezierPath()
                    addSmoothCurve(to: topEdge, points: upperPts, minY: padB, maxY: padB + plotH, moveToFirst: true)
                    s.color.withAlphaComponent(0.95).setStroke()
                    topEdge.lineWidth = 1.4
                    topEdge.stroke()
                } else if let lp = lowerPts.first, let up = upperPts.first {
                    let bw: CGFloat = min(56, plotW * 0.32)
                    let h = max(0, up.y - lp.y)
                    if h > 0.5 {
                        s.color.withAlphaComponent(0.78).setFill()
                        NSRect(x: lp.x - bw / 2, y: lp.y, width: bw, height: h).fill()
                    }
                }
            }

            if animatedHighlightAlpha > 0.01, let cx = animatedCrosshairX ?? (hoveredIndex.flatMap { xCoords.indices.contains($0) ? xCoords[$0] : nil }) {
                NSColor.labelColor.withAlphaComponent(0.45 * animatedHighlightAlpha).setStroke()
                let ch = NSBezierPath()
                ch.move(to: NSPoint(x: cx, y: padB))
                ch.line(to: NSPoint(x: cx, y: padB + plotH))
                ch.lineWidth = 1.1
                ch.setLineDash([3, 3], count: 2, phase: 0)
                ch.stroke()
            }

            let labelStep = max(1, Int(ceil(Double(labels.count) / 6.0)))
            for (idx, textLabel) in labels.enumerated() where idx == 0 || idx == labels.count - 1 || idx % labelStep == 0 {
                let lbl = textLabel as NSString
                let sz = lbl.size(withAttributes: axisAttrs)
                let lx = max(padL, min(padL + plotW - sz.width, xCoords[idx] - sz.width / 2))
                lbl.draw(at: NSPoint(x: lx, y: 5), withAttributes: axisAttrs)
            }

        case .bars(let items, let tint, let axisFmt, let highlightIndices):
            guard !items.isEmpty else { return }
            let padL: CGFloat = 52
            let padR: CGFloat = 14
            let padT: CGFloat = 12
            let padB: CGFloat = 24
            let plotW = bounds.width - padL - padR
            let plotH = bounds.height - padT - padB
            let maxVal = Self.niceAxisMax(max(0.01, items.map(\.value).max() ?? 1), steps: 2)
            let slotW = plotW / CGFloat(items.count)
            let bw = max(6, min(44, slotW * 0.58))
            let axisAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                .foregroundColor: Design.secondary
            ]

            for i in 0...2 {
                let y = padB + plotH * CGFloat(i) / 2.0
                (i == 0 ? chartBaseAxisColor() : chartGridLineColor()).setStroke()
                let g = NSBezierPath()
                g.move(to: NSPoint(x: padL, y: y))
                g.line(to: NSPoint(x: padL + plotW, y: y))
                g.lineWidth = i == 0 ? 0.85 : 0.65
                if i > 0 { g.setLineDash([2.5, 3], count: 2, phase: 0) }
                g.stroke()
                let lbl = formatAxis(maxVal * Double(i) / 2.0, axisFmt) as NSString
                let sz = lbl.size(withAttributes: axisAttrs)
                lbl.draw(at: NSPoint(x: padL - sz.width - 8, y: y - sz.height / 2), withAttributes: axisAttrs)
            }

            if animatedHighlightAlpha > 0.01, let hr = animatedHighlightRect {
                Design.subcard.withAlphaComponent(Design.subcard.alphaComponent * animatedHighlightAlpha).setFill()
                NSBezierPath(roundedRect: hr, xRadius: 7, yRadius: 7).fill()
            }

            let hasHighlights = !highlightIndices.isEmpty
            let step = max(1, Int(ceil(Double(items.count) / 6.0)))
            for (idx, item) in items.enumerated() {
                let slotX = padL + CGFloat(idx) * slotW
                let bx = slotX + (slotW - bw) / 2
                let h = item.value > 0 ? max(3.5, plotH * CGFloat(item.value / maxVal)) : 0
                let isHov = hoveredIndex == idx
                let baseAlpha: CGFloat = hasHighlights ? (highlightIndices.contains(idx) ? 0.96 : 0.32) : 0.92
                let alpha: CGFloat = hoveredIndex == nil ? baseAlpha : (isHov ? 0.98 : baseAlpha * 0.38)
                let cr = min(5.0, bw / 2)
                let hlRect = NSRect(x: bx - 5, y: padB, width: bw + 10, height: plotH)

                if h > 0 {
                    tint.withAlphaComponent(alpha).setFill()
                    NSBezierPath(roundedRect: NSRect(x: bx, y: padB, width: bw, height: h), xRadius: cr, yRadius: cr).fill()
                }
                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(NSRect(x: slotX, y: padB - 4, width: slotW, height: plotH + 8)),
                    highlightRect: hlRect,
                    crosshairX: nil,
                    hover: item.hover
                ))
                if idx == 0 || idx == items.count - 1 || idx % step == 0 {
                    let lbl = item.label as NSString
                    let sz = lbl.size(withAttributes: axisAttrs)
                    let lx = max(padL, min(padL + plotW - sz.width, bx + bw / 2 - sz.width / 2))
                    lbl.draw(at: NSPoint(x: lx, y: 5), withAttributes: axisAttrs)
                }
            }

        case .stackedBars(let items, let primaryTint, let secondaryTint, let axisFmt):
            guard !items.isEmpty else { return }
            let padL: CGFloat = 52
            let padR: CGFloat = 14
            let padT: CGFloat = 12
            let padB: CGFloat = 24
            let plotW = bounds.width - padL - padR
            let plotH = bounds.height - padT - padB
            let maxVal = Self.niceAxisMax(max(0.01, items.map { $0.unpriced ? 0.0 : max($0.primary, $0.primary + max(0, $0.secondary)) }.max() ?? 1), steps: 2)
            let slotW = plotW / CGFloat(items.count)
            let bw = max(5, min(46, slotW * 0.62))
            let axisAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                .foregroundColor: Design.secondary
            ]

            for i in 0...2 {
                let y = padB + plotH * CGFloat(i) / 2.0
                (i == 0 ? chartBaseAxisColor() : chartGridLineColor()).setStroke()
                let g = NSBezierPath()
                g.move(to: NSPoint(x: padL, y: y))
                g.line(to: NSPoint(x: padL + plotW, y: y))
                g.lineWidth = i == 0 ? 0.85 : 0.65
                if i > 0 { g.setLineDash([2.5, 3], count: 2, phase: 0) }
                g.stroke()
                let lbl = formatAxis(maxVal * Double(i) / 2.0, axisFmt) as NSString
                let sz = lbl.size(withAttributes: axisAttrs)
                lbl.draw(at: NSPoint(x: padL - sz.width - 8, y: y - sz.height / 2), withAttributes: axisAttrs)
            }

            if animatedHighlightAlpha > 0.01, let hr = animatedHighlightRect {
                Design.subcard.withAlphaComponent(Design.subcard.alphaComponent * animatedHighlightAlpha).setFill()
                NSBezierPath(roundedRect: hr, xRadius: 7, yRadius: 7).fill()
            }

            let step = max(1, Int(ceil(Double(items.count) / 6.0)))
            for (idx, item) in items.enumerated() {
                let slotX = padL + CGFloat(idx) * slotW
                let bx = slotX + (slotW - bw) / 2
                let isHov = hoveredIndex == idx
                let alpha: CGFloat = (hoveredIndex == nil || isHov) ? 1.0 : 0.30
                let cr = min(4.5, bw / 2)
                let hlRect = NSRect(x: bx - 4, y: padB, width: bw + 8, height: plotH)

                if item.unpriced {
                    let gapH = max(10, plotH * 0.14)
                    let gapPath = NSBezierPath(roundedRect: NSRect(x: bx, y: padB, width: bw, height: gapH), xRadius: cr, yRadius: cr)
                    Design.subcard.withAlphaComponent(alpha * 0.65).setFill()
                    gapPath.fill()
                    Design.secondary.withAlphaComponent(alpha * 0.55).setStroke()
                    gapPath.lineWidth = 1.0
                    gapPath.setLineDash([2.5, 2.5], count: 2, phase: 0)
                    gapPath.stroke()
                } else {
                    let h1 = item.primary > 0 ? max(3.5, plotH * CGFloat(item.primary / maxVal)) : 0
                    let h2 = item.secondary > 0 ? max(3.5, plotH * CGFloat(item.secondary / maxVal)) : 0
                    if h1 > 0 {
                        primaryTint.withAlphaComponent(alpha * 0.94).setFill()
                        NSBezierPath(roundedRect: NSRect(x: bx, y: padB, width: bw, height: h1), xRadius: cr, yRadius: cr).fill()
                    }
                    if h2 > 0 {
                        let y2 = padB + h1 + (h1 > 0 ? 1.8 : 0)
                        let clampedH2 = min(h2, max(0, padB + plotH - y2))
                        if clampedH2 > 0.5 {
                            secondaryTint.withAlphaComponent(alpha * 0.72).setFill()
                            NSBezierPath(roundedRect: NSRect(x: bx, y: y2, width: bw, height: clampedH2), xRadius: cr, yRadius: cr).fill()
                        }
                    }
                }
                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(NSRect(x: slotX, y: padB - 4, width: slotW, height: plotH + 8)),
                    highlightRect: hlRect,
                    crosshairX: nil,
                    hover: item.hover
                ))
                if idx == 0 || idx == items.count - 1 || idx % step == 0 {
                    let lbl = item.label as NSString
                    let sz = lbl.size(withAttributes: axisAttrs)
                    let lx = max(padL, min(padL + plotW - sz.width, bx + bw / 2 - sz.width / 2))
                    lbl.draw(at: NSPoint(x: lx, y: 5), withAttributes: axisAttrs)
                }
            }

        case .distributionBars(let items, let fixedMaxPct, let footerRail):
            guard !items.isEmpty else { return }
            let hasSubLabel = items.contains { !($0.subLabel ?? "").isEmpty }
            let padL: CGFloat = 46
            let padR: CGFloat = 14
            let padT: CGFloat = 24
            let footerReserve: CGFloat = footerRail != nil ? 36 : 0
            let padB: CGFloat = (hasSubLabel ? 34 : 24) + footerReserve
            let plotW = bounds.width - padL - padR
            let plotH = bounds.height - padT - padB
            let maxVal = fixedMaxPct ?? Self.niceAxisMax(max(10.0, items.map(\.valuePct).max() ?? 50.0), steps: 2)
            let slotW = plotW / CGFloat(items.count)
            let bw = min(64, max(24, slotW * 0.42))
            let axisAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                .foregroundColor: Design.secondary
            ]
            let valAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold),
                .foregroundColor: NSColor.labelColor
            ]
            let catAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 10.5, weight: .medium),
                .foregroundColor: NSColor.labelColor.withAlphaComponent(0.84)
            ]
            let subCatAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .regular),
                .foregroundColor: Design.secondary
            ]

            for i in 0...2 {
                let y = padB + plotH * CGFloat(i) / 2.0
                (i == 0 ? chartBaseAxisColor() : chartGridLineColor()).setStroke()
                let g = NSBezierPath()
                g.move(to: NSPoint(x: padL, y: y))
                g.line(to: NSPoint(x: padL + plotW, y: y))
                g.lineWidth = i == 0 ? 0.85 : 0.65
                if i > 0 { g.setLineDash([2.5, 3], count: 2, phase: 0) }
                g.stroke()
                let lbl = "\(Int(round(maxVal * Double(i) / 2.0)))%" as NSString
                let sz = lbl.size(withAttributes: axisAttrs)
                lbl.draw(at: NSPoint(x: padL - sz.width - 8, y: y - sz.height / 2), withAttributes: axisAttrs)
            }

            if animatedHighlightAlpha > 0.01, let hr = animatedHighlightRect {
                Design.subcard.withAlphaComponent(Design.subcard.alphaComponent * animatedHighlightAlpha).setFill()
                NSBezierPath(roundedRect: hr, xRadius: 8, yRadius: 8).fill()
            }

            for (idx, item) in items.enumerated() {
                let slotX = padL + CGFloat(idx) * slotW
                let bx = slotX + (slotW - bw) / 2
                let h = item.valuePct > 0 ? max(4.5, plotH * CGFloat(min(1.0, item.valuePct / maxVal))) : 0
                let isHov = hoveredIndex == idx
                let hlRect = NSRect(x: bx - 10, y: padB, width: bw + 20, height: plotH + 16)

                if fixedMaxPct != nil {
                    designHairline(lightAlpha: 0.05, darkAlpha: 0.08).setFill()
                    NSBezierPath(roundedRect: NSRect(x: bx, y: padB, width: bw, height: plotH), xRadius: 7, yRadius: 7).fill()
                }
                if h > 0 {
                    let effectiveColor = (hoveredIndex == nil || isHov)
                        ? item.tint
                        : item.tint.withAlphaComponent(item.tint.alphaComponent * 0.34)
                    effectiveColor.setFill()
                    NSBezierPath(roundedRect: NSRect(x: bx, y: padB, width: bw, height: h), xRadius: 7, yRadius: 7).fill()
                }
                let tStr = item.topText as NSString
                let tSz = tStr.size(withAttributes: valAttrs)
                let topLabelY = fixedMaxPct != nil ? (padB + plotH + 4) : (padB + h + 4)
                tStr.draw(at: NSPoint(x: bx + (bw - tSz.width) / 2, y: topLabelY), withAttributes: valAttrs)

                let cStr = item.label as NSString
                let cSz = cStr.size(withAttributes: catAttrs)
                let lx = max(padL, min(padL + plotW - cSz.width, bx + (bw - cSz.width) / 2))
                cStr.draw(at: NSPoint(x: lx, y: footerReserve + (hasSubLabel ? 16 : 5)), withAttributes: catAttrs)

                if let sub = item.subLabel, !sub.isEmpty {
                    let sStr = sub as NSString
                    let sSz = sStr.size(withAttributes: subCatAttrs)
                    let sx = max(padL, min(padL + plotW - sSz.width, bx + (bw - sSz.width) / 2))
                    sStr.draw(at: NSPoint(x: sx, y: footerReserve + 3), withAttributes: subCatAttrs)
                }

                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(NSRect(x: slotX, y: padB - 4, width: slotW, height: plotH + 20)),
                    highlightRect: hlRect,
                    crosshairX: nil,
                    hover: item.hover
                ))
            }

            if let rail = footerRail {
                let ry: CGFloat = 4
                let rightAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .medium), .foregroundColor: Design.secondary]
                let rColorAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold), .foregroundColor: rail.rightTint]
                (rail.leftLabel as NSString).draw(at: NSPoint(x: padL, y: ry + 12), withAttributes: rightAttrs)
                let rStr = rail.rightLabel as NSString
                rStr.draw(at: NSPoint(x: padL + plotW - rStr.size(withAttributes: rColorAttrs).width, y: ry + 12), withAttributes: rColorAttrs)
                rail.rightTint.withAlphaComponent(0.28).setFill()
                NSBezierPath(roundedRect: NSRect(x: padL, y: ry, width: plotW, height: 7), xRadius: 3.5, yRadius: 3.5).fill()
                let lw = plotW * CGFloat(max(0, min(100, rail.leftPct)) / 100.0)
                if lw > 0 {
                    rail.leftTint.setFill()
                    NSBezierPath(roundedRect: NSRect(x: padL, y: ry, width: lw, height: 7), xRadius: 3.5, yRadius: 3.5).fill()
                }
            }

        case .horizontalBars(let items, let verticalRefPct, let footerRail):
            let padX: CGFloat = 6
            let barW = bounds.width - padX * 2
            let topReserve: CGFloat = verticalRefPct != nil ? 16 : 4
            let footerReserve: CGFloat = footerRail != nil ? 42 : 4
            let rowH: CGFloat = min(38, (bounds.height - topReserve - footerReserve) / CGFloat(max(1, items.count)))
            let nameAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .medium), .foregroundColor: NSColor.labelColor]
            let rightAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .medium), .foregroundColor: Design.secondary]

            if animatedHighlightAlpha > 0.01, let hr = animatedHighlightRect {
                Design.subcard.withAlphaComponent(Design.subcard.alphaComponent * animatedHighlightAlpha).setFill()
                NSBezierPath(roundedRect: hr, xRadius: 8, yRadius: 8).fill()
            }

            for (idx, item) in items.enumerated() {
                let topY = bounds.height - topReserve - CGFloat(idx) * rowH
                let rowRect = NSRect(x: 0, y: topY - rowH + 2, width: bounds.width, height: rowH - 2)
                let seamlessHit = NSRect(x: 0, y: topY - rowH, width: bounds.width, height: rowH)
                let isHov = hoveredIndex == idx
                let effectiveBarColor = (hoveredIndex == nil || isHov)
                    ? item.tint
                    : item.tint.withAlphaComponent(item.tint.alphaComponent * 0.42)
                effectiveBarColor.setFill()
                NSBezierPath(ovalIn: NSRect(x: padX, y: topY - 13, width: 7, height: 7)).fill()

                let rStr = item.rightText as NSString
                let rSz = rStr.size(withAttributes: rightAttrs)
                let maxLabelW = max(50, barW - 12 - rSz.width - 10)
                drawTruncatedText(item.label, in: NSRect(x: padX + 12, y: topY - 17, width: maxLabelW, height: 16), attributes: nameAttrs)
                rStr.draw(at: NSPoint(x: padX + barW - rSz.width, y: topY - 17), withAttributes: rightAttrs)

                let trackRect = NSRect(x: padX, y: topY - 29, width: barW, height: 7)
                Design.track.setFill()
                NSBezierPath(roundedRect: trackRect, xRadius: 3.5, yRadius: 3.5).fill()
                let fillW = max(4, barW * CGFloat(min(100, max(0, item.sharePct)) / 100.0))
                effectiveBarColor.setFill()
                NSBezierPath(roundedRect: NSRect(x: padX, y: topY - 29, width: fillW, height: 7), xRadius: 3.5, yRadius: 3.5).fill()
                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(seamlessHit),
                    highlightRect: rowRect,
                    crosshairX: nil,
                    hover: item.hover
                ))
            }

            if let (refPct, refLabel) = verticalRefPct, refPct > 0, refPct < 100 {
                drawVerticalRefLine(padX: padX, barW: barW, topReserve: topReserve, footerReserve: footerReserve, rowCount: items.count, rowH: rowH, refPct: refPct, refLabel: refLabel)
            }

            if let rail = footerRail {
                let ry: CGFloat = 6
                let rStr = rail.rightLabel as NSString
                let rAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium), .foregroundColor: rail.rightTint]
                let rW = rStr.size(withAttributes: rAttrs).width
                drawTruncatedText(rail.leftLabel, in: NSRect(x: padX, y: ry + 14, width: max(40, barW - rW - 8), height: 15), attributes: rightAttrs)
                rStr.draw(at: NSPoint(x: padX + barW - rW, y: ry + 14), withAttributes: rAttrs)
                let railRect = NSRect(x: padX, y: ry, width: barW, height: 8)
                rail.rightTint.withAlphaComponent(0.28).setFill()
                NSBezierPath(roundedRect: railRect, xRadius: 4, yRadius: 4).fill()
                let lw = barW * CGFloat(max(0, min(100, rail.leftPct)) / 100.0)
                if lw > 0 {
                    rail.leftTint.setFill()
                    NSBezierPath(roundedRect: NSRect(x: padX, y: ry, width: lw, height: 8), xRadius: 4, yRadius: 4).fill()
                }
            }

        case .stackedHorizontalBars(let items, let verticalRefPct):
            let padX: CGFloat = 6
            let barW = bounds.width - padX * 2
            let topReserve: CGFloat = verticalRefPct != nil ? 16 : 4
            let footerReserve: CGFloat = 4
            let rowH: CGFloat = min(38, (bounds.height - topReserve - footerReserve) / CGFloat(max(1, items.count)))
            let nameAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .medium), .foregroundColor: NSColor.labelColor]
            let mutedNameAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .regular), .foregroundColor: Design.secondary]
            let rightAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .medium), .foregroundColor: Design.secondary]

            if animatedHighlightAlpha > 0.01, let hr = animatedHighlightRect {
                Design.subcard.withAlphaComponent(Design.subcard.alphaComponent * animatedHighlightAlpha).setFill()
                NSBezierPath(roundedRect: hr, xRadius: 8, yRadius: 8).fill()
            }

            for (idx, item) in items.enumerated() {
                let topY = bounds.height - topReserve - CGFloat(idx) * rowH
                let rowRect = NSRect(x: 0, y: topY - rowH + 2, width: bounds.width, height: rowH - 2)
                let seamlessHit = NSRect(x: 0, y: topY - rowH, width: bounds.width, height: rowH)
                let isHov = hoveredIndex == idx
                let alphaMult: CGFloat = (hoveredIndex == nil || isHov) ? (item.muted ? 0.58 : 1.0) : 0.35
                let leadColor = item.segments.first?.color ?? Design.GlassIconTone.teal.color
                leadColor.withAlphaComponent(alphaMult).setFill()
                NSBezierPath(ovalIn: NSRect(x: padX, y: topY - 13, width: 7, height: 7)).fill()

                let rStr = item.rightText as NSString
                let rSz = rStr.size(withAttributes: rightAttrs)
                let maxLabelW = max(50, barW - 12 - rSz.width - 10)
                drawTruncatedText(item.label, in: NSRect(x: padX + 12, y: topY - 17, width: maxLabelW, height: 16), attributes: item.muted ? mutedNameAttrs : nameAttrs)
                rStr.draw(at: NSPoint(x: padX + barW - rSz.width, y: topY - 17), withAttributes: rightAttrs)

                let trackRect = NSRect(x: padX, y: topY - 29, width: barW, height: 7.5)
                let trackPath = NSBezierPath(roundedRect: trackRect, xRadius: 3.75, yRadius: 3.75)
                Design.track.setFill()
                trackPath.fill()

                NSGraphicsContext.saveGraphicsState()
                trackPath.addClip()
                var cx = padX
                for (sIdx, seg) in item.segments.enumerated() where seg.pct > 0.1 {
                    let sw = barW * CGFloat(max(0, min(100, seg.pct)) / 100.0)
                    let gap: CGFloat = (sIdx > 0 && cx > padX) ? 1.2 : 0
                    seg.color.withAlphaComponent(seg.color.alphaComponent * alphaMult).setFill()
                    NSRect(x: cx + gap, y: trackRect.minY, width: max(1.5, sw - gap), height: trackRect.height).fill()
                    cx += sw
                }
                NSGraphicsContext.restoreGraphicsState()
                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(seamlessHit),
                    highlightRect: rowRect,
                    crosshairX: nil,
                    hover: item.hover
                ))
            }

            if let (refPct, refLabel) = verticalRefPct, refPct > 0, refPct < 100 {
                drawVerticalRefLine(padX: padX, barW: barW, topReserve: topReserve, footerReserve: footerReserve, rowCount: items.count, rowH: rowH, refPct: refPct, refLabel: refLabel)
            }

        case .donutBreakdown(let centerValue, let centerLabel, let items, let showOtherSlice):
            guard !items.isEmpty else { return }
            let leftW = min(236, bounds.width * 0.37)
            let cx = leftW * 0.48
            let cy = bounds.height * 0.50
            let outerR = max(36, min(leftW * 0.41, bounds.height * 0.43))
            let ringWidth = max(13, min(19, outerR * 0.29))
            let midR = outerR - ringWidth / 2
            let activeItemIdx: Int? = hoveredIndex

            // Background track ring
            let bgRing = NSBezierPath()
            bgRing.appendArc(withCenter: NSPoint(x: cx, y: cy), radius: midR, startAngle: 0, endAngle: 360, clockwise: false)
            Design.track.setStroke()
            bgRing.lineWidth = ringWidth
            bgRing.stroke()

            let sumPct = items.reduce(0.0) { $0 + max(0, $1.sharePct) }
            let normDenom: Double = showOtherSlice ? max(100.0, sumPct) : max(0.001, sumPct)
            let visibleCount = items.filter { $0.sharePct > 0.2 }.count + ((showOtherSlice && sumPct < 99.4) ? 1 : 0)
            let gapDeg: CGFloat = visibleCount > 1 ? 1.8 : 0.0
            var cursorDeg: CGFloat = 90.0

            // Precompute right-aligned ledger geometry so ring hover also slides the right row pill
            let rightX = leftW + 14
            let rightW = max(80, bounds.width - rightX - 4)
            let hasDetails = items.contains { !$0.detail.isEmpty }
            let rowH = min(hasDetails ? 40.0 : 36.0, (bounds.height - 6) / CGFloat(items.count))
            let startTop = bounds.height - max(3, (bounds.height - rowH * CGFloat(items.count)) / 2)

            for (idx, item) in items.enumerated() {
                let rawDeg = CGFloat((max(0, item.sharePct) / normDenom) * 360.0)
                if rawDeg <= 0.4 { continue }
                let drawSpan = max(0.8, rawDeg - gapDeg)
                let startDeg = cursorDeg - gapDeg / 2
                let endDeg = startDeg - drawSpan
                cursorDeg -= rawDeg

                let isHov = activeItemIdx == idx
                let alpha: CGFloat = (activeItemIdx == nil || isHov) ? 1.0 : 0.30
                let arc = NSBezierPath()
                arc.appendArc(withCenter: NSPoint(x: cx, y: cy), radius: midR, startAngle: startDeg, endAngle: endDeg, clockwise: true)
                item.color.withAlphaComponent(item.color.alphaComponent * alpha).setStroke()
                arc.lineWidth = isHov ? ringWidth + 2.8 : ringWidth
                arc.lineCapStyle = .butt
                arc.stroke()

                let topY = startTop - CGFloat(idx) * rowH
                let rowRect = NSRect(x: rightX - 6, y: topY - rowH + 2, width: rightW + 10, height: rowH - 2)
                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .donutArc(
                        center: NSPoint(x: cx, y: cy),
                        innerR: max(10, midR - ringWidth / 2 - 6),
                        outerR: midR + ringWidth / 2 + 8,
                        startDeg: startDeg + gapDeg / 2,
                        endDeg: endDeg - gapDeg / 2
                    ),
                    highlightRect: rowRect,
                    crosshairX: nil,
                    hover: item.hover
                ))
            }

            if showOtherSlice && sumPct < 99.4 {
                let remDeg = CGFloat(((100.0 - sumPct) / normDenom) * 360.0)
                if remDeg > 1.2 {
                    let startDeg = cursorDeg - gapDeg / 2
                    let endDeg = startDeg - max(0.8, remDeg - gapDeg)
                    let arc = NSBezierPath()
                    arc.appendArc(withCenter: NSPoint(x: cx, y: cy), radius: midR, startAngle: startDeg, endAngle: endDeg, clockwise: true)
                    let otherAlpha: CGFloat = activeItemIdx == nil ? 0.34 : 0.16
                    Design.GlassIconTone.slate.color.withAlphaComponent(otherAlpha).setStroke()
                    arc.lineWidth = ringWidth
                    arc.lineCapStyle = .butt
                    arc.stroke()
                }
            }

            // Center focal readout
            let innerMaxW = max(44, (midR - ringWidth / 2) * 1.72)
            let centerValPara = NSMutableParagraphStyle()
            centerValPara.alignment = .center
            centerValPara.lineBreakMode = .byTruncatingTail
            let centerValFontSize: CGFloat = centerValue.count > 7 ? 13.5 : 16.5
            let centerValAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: centerValFontSize, weight: .bold),
                .foregroundColor: NSColor.labelColor,
                .paragraphStyle: centerValPara
            ]
            let centerLblAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 10, weight: .medium),
                .foregroundColor: Design.secondary,
                .paragraphStyle: centerValPara
            ]
            let valH: CGFloat = 20
            let lblH: CGFloat = 14
            (centerValue as NSString).draw(in: NSRect(x: cx - innerMaxW / 2, y: cy - 2, width: innerMaxW, height: valH), withAttributes: centerValAttrs)
            (centerLabel as NSString).draw(in: NSRect(x: cx - innerMaxW / 2, y: cy - 17, width: innerMaxW, height: lblH), withAttributes: centerLblAttrs)

            // Right aligned ledger with smooth damped hover capsule
            let nameAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .medium), .foregroundColor: NSColor.labelColor]
            let rightAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold), .foregroundColor: NSColor.labelColor]
            let detAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 10.5, weight: .regular), .foregroundColor: Design.secondary]

            if animatedHighlightAlpha > 0.01, let hr = animatedHighlightRect {
                Design.subcard.withAlphaComponent(Design.subcard.alphaComponent * animatedHighlightAlpha).setFill()
                NSBezierPath(roundedRect: hr, xRadius: 8, yRadius: 8).fill()
            }

            for (idx, item) in items.enumerated() {
                let topY = startTop - CGFloat(idx) * rowH
                let rowRect = NSRect(x: rightX - 6, y: topY - rowH + 2, width: rightW + 10, height: rowH - 2)
                let seamlessHit = NSRect(x: rightX - 6, y: topY - rowH, width: rightW + 10, height: rowH)
                let isHov = activeItemIdx == idx
                let dim: CGFloat = (activeItemIdx == nil || isHov) ? 1.0 : 0.42
                if !isHov && idx > 0 {
                    designHairline(lightAlpha: 0.055, darkAlpha: 0.07).setFill()
                    NSRect(x: rightX, y: topY, width: rightW, height: 0.75).fill()
                }

                let lineCenterY = hasDetails && !item.detail.isEmpty ? (topY - 14) : (topY - rowH / 2 + 1)
                item.color.withAlphaComponent(item.color.alphaComponent * dim).setFill()
                NSBezierPath(ovalIn: NSRect(x: rightX, y: lineCenterY - 3.5, width: 7.5, height: 7.5)).fill()

                let rStr = item.rightText as NSString
                let rW = rStr.size(withAttributes: rightAttrs).width
                let maxNameW = max(50, rightW - 14 - rW - 10)
                var rowNameAttrs = nameAttrs
                rowNameAttrs[.foregroundColor] = NSColor.labelColor.withAlphaComponent(dim)
                var rowRightAttrs = rightAttrs
                rowRightAttrs[.foregroundColor] = NSColor.labelColor.withAlphaComponent(dim * 0.88)
                drawTruncatedText(item.label, in: NSRect(x: rightX + 13, y: lineCenterY - 8, width: maxNameW, height: 16), attributes: rowNameAttrs)
                rStr.draw(at: NSPoint(x: rightX + rightW - rW, y: lineCenterY - 8), withAttributes: rowRightAttrs)

                if !item.detail.isEmpty {
                    drawTruncatedText(item.detail, in: NSRect(x: rightX + 13, y: topY - 33, width: max(40, rightW - 14), height: 14), attributes: detAttrs)
                }
                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(seamlessHit),
                    highlightRect: rowRect,
                    crosshairX: nil,
                    hover: item.hover
                ))
            }

        case .handoffFlow(let items):
            guard !items.isEmpty else { return }
            let padX: CGFloat = 6
            let usableW = bounds.width - padX * 2
            let maxCount = max(1, items.map(\.count).max() ?? 1)
            let rowH = min(44.0, (bounds.height - 8) / CGFloat(items.count))
            let startTop = bounds.height - max(4, (bounds.height - rowH * CGFloat(items.count)) / 2)
            let statW: CGFloat = 86
            let nodeW = max(98, min(190, (usableW - statW - 28) * 0.36))
            let flowW = max(56, usableW - nodeW * 2 - statW - 24)
            let nameAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 11.5, weight: .medium), .foregroundColor: NSColor.labelColor]
            let countAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.labelColor]
            let shareAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .regular), .foregroundColor: Design.secondary]

            if animatedHighlightAlpha > 0.01, let hr = animatedHighlightRect {
                Design.subcard.withAlphaComponent(Design.subcard.alphaComponent * animatedHighlightAlpha).setFill()
                NSBezierPath(roundedRect: hr, xRadius: 9, yRadius: 9).fill()
            }

            for (idx, item) in items.enumerated() {
                let topY = startTop - CGFloat(idx) * rowH
                let rowRect = NSRect(x: 0, y: topY - rowH + 2, width: bounds.width, height: rowH - 2)
                let seamlessHit = NSRect(x: 0, y: topY - rowH, width: bounds.width, height: rowH)
                let midY = rowRect.midY
                let isHov = hoveredIndex == idx
                let alpha: CGFloat = (hoveredIndex == nil || isHov) ? 1.0 : 0.38

                // Left source node capsule
                let pillH: CGFloat = 26
                let leftRect = NSRect(x: padX, y: midY - pillH / 2, width: nodeW, height: pillH)
                let leftPath = NSBezierPath(roundedRect: leftRect, xRadius: 8, yRadius: 8)
                Design.subcard.setFill()
                leftPath.fill()
                designHairline(lightAlpha: isHov ? 0.16 : 0.10, darkAlpha: isHov ? 0.22 : 0.15).setStroke()
                leftPath.lineWidth = 0.75
                leftPath.stroke()
                item.fromColor.withAlphaComponent(alpha).setFill()
                NSBezierPath(ovalIn: NSRect(x: leftRect.minX + 8, y: midY - 3.5, width: 7, height: 7)).fill()
                drawTruncatedText(item.fromName, in: NSRect(x: leftRect.minX + 20, y: midY - 8, width: nodeW - 26, height: 16), attributes: nameAttrs)

                // Center proportional directional flow bar
                let flowX = leftRect.maxX + 8
                let flowEndX = flowX + flowW
                let trackRect = NSRect(x: flowX, y: midY - 2.5, width: flowW - 7, height: 5)
                Design.track.setFill()
                NSBezierPath(roundedRect: trackRect, xRadius: 2.5, yRadius: 2.5).fill()

                let ratio = CGFloat(max(0.16, min(1.0, Double(item.count) / Double(maxCount))))
                let fillW = max(14, (flowW - 7) * ratio)
                let fillRect = NSRect(x: flowX, y: midY - 3.0, width: fillW, height: 6)
                let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: 3, yRadius: 3)
                let grad = NSGradient(
                    starting: item.fromColor.withAlphaComponent(0.75 * alpha),
                    ending: item.toColor.withAlphaComponent(0.92 * alpha)
                )
                grad?.draw(in: fillPath, angle: 0)

                // Crisp arrowhead pointing right
                let arrowX = flowEndX - 1
                let arrow = NSBezierPath()
                arrow.move(to: NSPoint(x: arrowX, y: midY))
                arrow.line(to: NSPoint(x: arrowX - 6.5, y: midY + 4.2))
                arrow.line(to: NSPoint(x: arrowX - 6.5, y: midY - 4.2))
                arrow.close()
                item.toColor.withAlphaComponent(0.88 * alpha).setFill()
                arrow.fill()

                // Right destination node capsule
                let rightRect = NSRect(x: flowEndX + 8, y: midY - pillH / 2, width: nodeW, height: pillH)
                let rightPath = NSBezierPath(roundedRect: rightRect, xRadius: 8, yRadius: 8)
                Design.subcard.setFill()
                rightPath.fill()
                designHairline(lightAlpha: isHov ? 0.16 : 0.10, darkAlpha: isHov ? 0.22 : 0.15).setStroke()
                rightPath.lineWidth = 0.75
                rightPath.stroke()
                item.toColor.withAlphaComponent(alpha).setFill()
                NSBezierPath(ovalIn: NSRect(x: rightRect.minX + 8, y: midY - 3.5, width: 7, height: 7)).fill()
                drawTruncatedText(item.toName, in: NSRect(x: rightRect.minX + 20, y: midY - 8, width: nodeW - 26, height: 16), attributes: nameAttrs)

                // Right-aligned tabular count & share
                let countStr = "\(item.count)×" as NSString
                let cSz = countStr.size(withAttributes: countAttrs)
                let shareStr = String(format: "%.0f%%", item.sharePct) as NSString
                let sSz = shareStr.size(withAttributes: shareAttrs)
                let rightEdge = bounds.width - padX
                if item.sharePct > 0.5 {
                    countStr.draw(at: NSPoint(x: rightEdge - cSz.width, y: midY - 1), withAttributes: countAttrs)
                    shareStr.draw(at: NSPoint(x: rightEdge - sSz.width, y: midY - 14), withAttributes: shareAttrs)
                } else {
                    countStr.draw(at: NSPoint(x: rightEdge - cSz.width, y: midY - cSz.height / 2), withAttributes: countAttrs)
                }

                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(seamlessHit),
                    highlightRect: rowRect,
                    crosshairX: nil,
                    hover: item.hover
                ))
            }

        case .verticalStackedColumns(let items, let refPct):
            guard !items.isEmpty else { return }
            let padL: CGFloat = 44
            let padR: CGFloat = 14
            let padT: CGFloat = 22
            let padB: CGFloat = 24
            let plotW = bounds.width - padL - padR
            let plotH = bounds.height - padT - padB
            let slotW = plotW / CGFloat(items.count)
            let bw = min(44, max(24, slotW * 0.38))
            let axisAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                .foregroundColor: Design.secondary
            ]
            let topValAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold),
                .foregroundColor: NSColor.labelColor
            ]
            let catAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 10.5, weight: .medium),
                .foregroundColor: Design.secondary
            ]

            for i in 0...2 {
                let y = padB + plotH * CGFloat(i) / 2.0
                (i == 0 ? chartBaseAxisColor() : chartGridLineColor()).setStroke()
                let g = NSBezierPath()
                g.move(to: NSPoint(x: padL, y: y))
                g.line(to: NSPoint(x: padL + plotW, y: y))
                g.lineWidth = i == 0 ? 0.85 : 0.65
                if i > 0 { g.setLineDash([2.5, 3], count: 2, phase: 0) }
                g.stroke()
                let lbl = "\(i * 50)%" as NSString
                let sz = lbl.size(withAttributes: axisAttrs)
                lbl.draw(at: NSPoint(x: padL - sz.width - 8, y: y - sz.height / 2), withAttributes: axisAttrs)
            }

            if let (rv, rLbl) = refPct, rv > 0, rv < 100 {
                let ry = padB + plotH * CGFloat(rv / 100.0)
                Design.GlassIconTone.emerald.color.withAlphaComponent(0.65).setStroke()
                let rp = NSBezierPath()
                rp.move(to: NSPoint(x: padL, y: ry))
                rp.line(to: NSPoint(x: padL + plotW, y: ry))
                rp.lineWidth = 1.0
                rp.setLineDash([4, 4], count: 2, phase: 0)
                rp.stroke()
                let s = rLbl as NSString
                let rAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .semibold), .foregroundColor: Design.GlassIconTone.emerald.color]
                let sz = s.size(withAttributes: rAttrs)
                s.draw(at: NSPoint(x: padL + plotW - sz.width, y: ry + 3), withAttributes: rAttrs)
            }

            if animatedHighlightAlpha > 0.01, let hr = animatedHighlightRect {
                Design.subcard.withAlphaComponent(Design.subcard.alphaComponent * animatedHighlightAlpha).setFill()
                NSBezierPath(roundedRect: hr, xRadius: 8, yRadius: 8).fill()
            }

            for (idx, item) in items.enumerated() {
                let slotX = padL + CGFloat(idx) * slotW
                let bx = slotX + (slotW - bw) / 2
                let isHov = hoveredIndex == idx
                let alphaMult: CGFloat = (hoveredIndex == nil || isHov) ? (item.muted ? 0.60 : 1.0) : 0.34
                let hlRect = NSRect(x: bx - 10, y: padB, width: bw + 20, height: plotH + 16)

                // Airy neutral rounded capsule track (uncached input naturally reveals this clean track instead of a muddy dark lid)
                let colRect = NSRect(x: bx, y: padB, width: bw, height: plotH)
                let colPath = NSBezierPath(roundedRect: colRect, xRadius: 7.5, yRadius: 7.5)
                designHairline(lightAlpha: 0.06, darkAlpha: 0.095).setFill()
                colPath.fill()

                NSGraphicsContext.saveGraphicsState()
                colPath.addClip()
                var curY = padB
                for (sIdx, seg) in item.segments.enumerated() where seg.pct > 0.1 {
                    let sh = plotH * CGFloat(max(0, min(100, seg.pct)) / 100.0)
                    let gap: CGFloat = (sIdx > 0 && curY > padB) ? 1.8 : 0
                    let segRect = NSRect(x: bx, y: curY + gap, width: bw, height: max(1.5, sh - gap))
                    if sIdx == 0 {
                        let topCol = seg.color.withAlphaComponent(0.90 * alphaMult)
                        let botCol = seg.color.withAlphaComponent(0.66 * alphaMult)
                        NSGradient(starting: topCol, ending: botCol)?.draw(in: segRect, angle: 270)
                    } else {
                        seg.color.withAlphaComponent(seg.color.alphaComponent * alphaMult).setFill()
                        segRect.fill()
                    }
                    curY += sh
                }
                NSGraphicsContext.restoreGraphicsState()

                designHairline(lightAlpha: 0.08, darkAlpha: 0.12).setStroke()
                colPath.lineWidth = 0.6
                colPath.stroke()

                let tStr = item.topText as NSString
                let tSz = tStr.size(withAttributes: topValAttrs)
                tStr.draw(at: NSPoint(x: bx + (bw - tSz.width) / 2, y: padB + plotH + 4), withAttributes: topValAttrs)

                let maxLblW = max(36, slotW - 8)
                let lblPara = NSMutableParagraphStyle()
                lblPara.alignment = .center
                lblPara.lineBreakMode = .byTruncatingTail
                var drawCatAttrs = catAttrs
                drawCatAttrs[.paragraphStyle] = lblPara
                (item.label as NSString).draw(in: NSRect(x: slotX + 4, y: 4, width: maxLblW, height: 15), withAttributes: drawCatAttrs)

                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(NSRect(x: slotX, y: padB - 4, width: slotW, height: plotH + 22)),
                    highlightRect: hlRect,
                    crosshairX: nil,
                    hover: item.hover
                ))
            }

        case .dumbbellRange(let items, let maxAxisValue, let unitSuffix):
            guard !items.isEmpty else { return }
            let padL: CGFloat = min(156, max(108, bounds.width * 0.24))
            let padR: CGFloat = 98
            let padT: CGFloat = 8
            let padB: CGFloat = 22
            let plotX = padL
            let plotW = max(80, bounds.width - padL - padR)
            let plotH = bounds.height - padT - padB
            let safeMax = Self.niceAxisMax(max(1.0, maxAxisValue), steps: 2)
            let axisAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                .foregroundColor: Design.secondary
            ]
            let nameAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12, weight: .medium),
                .foregroundColor: NSColor.labelColor
            ]
            let rightAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium),
                .foregroundColor: Design.secondary
            ]

            for i in 0...2 {
                let gx = plotX + plotW * CGFloat(i) / 2.0
                (i == 0 ? chartBaseAxisColor() : chartGridLineColor()).setStroke()
                let g = NSBezierPath()
                g.move(to: NSPoint(x: gx, y: padB))
                g.line(to: NSPoint(x: gx, y: padB + plotH))
                g.lineWidth = i == 0 ? 0.85 : 0.65
                if i > 0 { g.setLineDash([2.5, 3], count: 2, phase: 0) }
                g.stroke()

                let tickVal = Int(round(safeMax * Double(i) / 2.0))
                let lbl = (i == 2 && !unitSuffix.isEmpty ? "\(tickVal)\(unitSuffix)" : "\(tickVal)") as NSString
                let sz = lbl.size(withAttributes: axisAttrs)
                let lx = max(plotX, min(plotX + plotW - sz.width, gx - sz.width / 2))
                lbl.draw(at: NSPoint(x: lx, y: 5), withAttributes: axisAttrs)
            }

            let rowH = min(35.0, plotH / CGFloat(items.count))
            let startTop = padB + plotH - max(0, (plotH - rowH * CGFloat(items.count)) / 2)

            if animatedHighlightAlpha > 0.01, let hr = animatedHighlightRect {
                Design.subcard.withAlphaComponent(Design.subcard.alphaComponent * animatedHighlightAlpha).setFill()
                NSBezierPath(roundedRect: hr, xRadius: 8, yRadius: 8).fill()
            }

            for (idx, item) in items.enumerated() {
                let topY = startTop - CGFloat(idx) * rowH
                let rowRect = NSRect(x: 0, y: topY - rowH + 2, width: bounds.width, height: rowH - 2)
                let seamlessHit = NSRect(x: 0, y: topY - rowH, width: bounds.width, height: rowH)
                let midY = rowRect.midY
                let isHov = hoveredIndex == idx
                let alpha: CGFloat = (hoveredIndex == nil || isHov) ? 1.0 : 0.35

                drawTruncatedText(item.label, in: NSRect(x: 6, y: midY - 8, width: padL - 16, height: 16), attributes: nameAttrs)

                // Faint horizontal baseline guide (soft hairline, never competes with range capsule)
                designHairline(lightAlpha: 0.08, darkAlpha: 0.11).setFill()
                NSBezierPath(roundedRect: NSRect(x: plotX, y: midY - 0.75, width: plotW, height: 1.5), xRadius: 0.75, yRadius: 0.75).fill()

                let x50 = plotX + plotW * CGFloat(max(0, min(1.0, item.p50 / safeMax)))
                let hi = max(item.p50, item.p90)
                let x90 = plotX + plotW * CGFloat(max(0, min(1.0, hi / safeMax)))

                if x90 - x50 > 2.0 {
                    Design.card.setFill()
                    NSBezierPath(roundedRect: NSRect(x: x50, y: midY - 3.2, width: x90 - x50, height: 6.4), xRadius: 3.2, yRadius: 3.2).fill()
                    item.tint.withAlphaComponent(0.36 * alpha).setFill()
                    NSBezierPath(roundedRect: NSRect(x: x50, y: midY - 3.2, width: x90 - x50, height: 6.4), xRadius: 3.2, yRadius: 3.2).fill()

                    // P90 hollow ring endpoint
                    let r90: CGFloat = isHov ? 5.2 : 4.4
                    let p90Dot = NSBezierPath(ovalIn: NSRect(x: x90 - r90, y: midY - r90, width: r90 * 2, height: r90 * 2))
                    Design.card.setFill()
                    p90Dot.fill()
                    item.tint.withAlphaComponent(0.92 * alpha).setStroke()
                    p90Dot.lineWidth = 1.9
                    p90Dot.stroke()
                }

                // P50 solid anchor dot
                let r50: CGFloat = isHov ? 5.6 : 4.6
                let p50Dot = NSBezierPath(ovalIn: NSRect(x: x50 - r50, y: midY - r50, width: r50 * 2, height: r50 * 2))
                item.tint.withAlphaComponent(alpha).setFill()
                p50Dot.fill()
                Design.card.setStroke()
                p50Dot.lineWidth = 1.4
                p50Dot.stroke()

                let rStr = item.rightText as NSString
                let rW = rStr.size(withAttributes: rightAttrs).width
                rStr.draw(at: NSPoint(x: bounds.width - rW - 6, y: midY - 7.5), withAttributes: rightAttrs)

                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(seamlessHit),
                    highlightRect: rowRect,
                    crosshairX: nil,
                    hover: item.hover
                ))
            }

        case .velocityScatter(let points, let fastZoneLabel):
            guard !points.isEmpty else { return }
            let padL: CGFloat = 46
            let padR: CGFloat = 18
            let padT: CGFloat = 16
            let padB: CGFloat = 24
            let plotW = bounds.width - padL - padR
            let plotH = bounds.height - padT - padB
            let maxTtft = Self.niceAxisMax(max(0.6, (points.map(\.ttftSec).max() ?? 2.0) * 1.12), steps: 2)
            let maxTps = Self.niceAxisMax(max(10.0, (points.map(\.tps).max() ?? 50.0) * 1.10), steps: 2)
            let maxSamples = max(1, points.map(\.samples).max() ?? 1)
            let axisAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                .foregroundColor: Design.secondary
            ]

            // Subtle top-left ideal zone ("Fast & Snappy": lower TTFT, higher TPS)
            let idealRect = NSRect(x: padL, y: padB + plotH / 2, width: plotW / 2, height: plotH / 2)
            Design.GlassIconTone.emerald.color.withAlphaComponent(0.055).setFill()
            NSBezierPath(roundedRect: idealRect, xRadius: 8, yRadius: 8).fill()
            if !fastZoneLabel.isEmpty {
                let zAttrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.systemFont(ofSize: 9.5, weight: .semibold),
                    .foregroundColor: Design.GlassIconTone.emerald.color.withAlphaComponent(0.80)
                ]
                (fastZoneLabel as NSString).draw(at: NSPoint(x: padL + 8, y: padB + plotH - 17), withAttributes: zAttrs)
            }

            // Horizontal (Y: tok/s) & Vertical (X: TTFT s) gridlines with soft hairline axes
            for i in 0...2 {
                let y = padB + plotH * CGFloat(i) / 2.0
                (i == 0 ? chartBaseAxisColor() : chartGridLineColor()).setStroke()
                let gh = NSBezierPath()
                gh.move(to: NSPoint(x: padL, y: y))
                gh.line(to: NSPoint(x: padL + plotW, y: y))
                gh.lineWidth = i == 0 ? 0.85 : 0.65
                if i > 0 { gh.setLineDash([2.5, 3], count: 2, phase: 0) }
                gh.stroke()
                let yLbl = formatAxis(maxTps * Double(i) / 2.0, .tps) as NSString
                let ySz = yLbl.size(withAttributes: axisAttrs)
                yLbl.draw(at: NSPoint(x: padL - ySz.width - 8, y: y - ySz.height / 2), withAttributes: axisAttrs)

                let x = padL + plotW * CGFloat(i) / 2.0
                if i > 0 {
                    chartGridLineColor().setStroke()
                    let gv = NSBezierPath()
                    gv.move(to: NSPoint(x: x, y: padB))
                    gv.line(to: NSPoint(x: x, y: padB + plotH))
                    gv.lineWidth = 0.65
                    gv.setLineDash([2.5, 3], count: 2, phase: 0)
                    gv.stroke()
                }
                let xVal = maxTtft * Double(i) / 2.0
                let xLbl = (i == 0 ? "0s" : String(format: "%.1fs", xVal)) as NSString
                let xSz = xLbl.size(withAttributes: axisAttrs)
                let lx = max(padL, min(padL + plotW - xSz.width, x - xSz.width / 2))
                xLbl.draw(at: NSPoint(x: lx, y: 5), withAttributes: axisAttrs)
            }

            // Precompute all bubble geometries (log-scaled radii for balanced hierarchy)
            struct PlacedBubble {
                let idx: Int
                let pt: VelocityScatterPoint
                let center: NSPoint
                let radius: CGFloat
            }
            let logMax = log10(Double(maxSamples) + 9.0)
            let bubbles: [PlacedBubble] = points.enumerated().map { idx, pt in
                let px = padL + plotW * CGFloat(max(0.04, min(0.96, pt.ttftSec / maxTtft)))
                let py = padB + plotH * CGFloat(max(0.10, min(0.91, pt.tps / maxTps)))
                let norm = logMax > 1.0 ? max(0, min(1, (log10(Double(max(1, pt.samples)) + 9.0) - 1.0) / (logMax - 1.0))) : 0.5
                let r = CGFloat(7.5 + 10.5 * norm)
                return PlacedBubble(idx: idx, pt: pt, center: NSPoint(x: px, y: py), radius: r)
            }

            // Draw larger bubbles behind smaller ones so small models remain visible and crisp
            let drawOrder = bubbles.sorted { a, b in
                if hoveredIndex == a.idx { return false }
                if hoveredIndex == b.idx { return true }
                return a.radius > b.radius
            }

            for b in drawOrder {
                let isHov = hoveredIndex == b.idx
                let alpha: CGFloat = (hoveredIndex == nil || isHov) ? 1.0 : 0.24
                let r = isHov ? b.radius + 1.8 : b.radius
                let bubbleRect = NSRect(x: b.center.x - r, y: b.center.y - r, width: r * 2, height: r * 2)

                if isHov {
                    b.pt.color.withAlphaComponent(0.14).setFill()
                    NSBezierPath(ovalIn: bubbleRect.insetBy(dx: -6, dy: -6)).fill()
                }

                // Translucent Apple glass bubble (soft gradient fill + crisp specular stroke, no bullseye dot)
                let bubblePath = NSBezierPath(ovalIn: bubbleRect)
                NSGraphicsContext.saveGraphicsState()
                bubblePath.addClip()
                let topFill = b.pt.color.withAlphaComponent((isHov ? 0.34 : 0.24) * alpha)
                let botFill = b.pt.color.withAlphaComponent((isHov ? 0.18 : 0.11) * alpha)
                NSGradient(starting: topFill, ending: botFill)?.draw(in: bubbleRect, angle: 270)
                NSGraphicsContext.restoreGraphicsState()

                b.pt.color.withAlphaComponent((isHov ? 0.96 : 0.82) * alpha).setStroke()
                bubblePath.lineWidth = isHov ? 2.0 : 1.4
                bubblePath.stroke()

                hitTargets.append(HitTarget(
                    itemIndex: b.idx,
                    shape: .circle(center: b.center, radius: max(18, b.radius + 7)),
                    highlightRect: nil,
                    crosshairX: nil,
                    hover: b.pt.hover
                ))
            }

            // Smart frosted pill labels with 8-direction + 2-ring collision avoidance & delicate leader lines
            let lblAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 10.0, weight: .medium),
                .foregroundColor: NSColor.labelColor
            ]
            var placedPills: [NSRect] = []
            let plotRect = NSRect(x: padL + 2, y: padB + 2, width: plotW - 4, height: plotH - 4)

            // Prioritize hovered bubble first, then larger-sample bubbles
            let labelOrder = bubbles.sorted { a, b in
                if hoveredIndex == a.idx { return true }
                if hoveredIndex == b.idx { return false }
                return a.pt.samples > b.pt.samples
            }

            for b in labelOrder {
                let isHov = hoveredIndex == b.idx
                let alpha: CGFloat = (hoveredIndex == nil || isHov) ? 1.0 : 0.26
                let s = b.pt.shortLabel as NSString
                let tSz = s.size(withAttributes: lblAttrs)
                let pillW = ceil(tSz.width) + 17
                let pillH: CGFloat = 17.5

                let dirs: [(CGFloat, CGFloat)] = [
                    (1, 0), (-1, 0), (0, 1), (0, -1),
                    (0.85, 0.85), (-0.85, 0.85), (0.85, -0.85), (-0.85, -0.85)
                ]
                var bestRect: NSRect?
                var bestScore = CGFloat.greatestFiniteMagnitude
                let offsets: [CGFloat] = [b.radius + 6, b.radius + 17, b.radius + 29]

                for (ringIdx, dist) in offsets.enumerated() {
                    for (dx, dy) in dirs {
                        let anchorX = b.center.x + dx * dist
                        let anchorY = b.center.y + dy * dist
                        let rx: CGFloat = dx > 0.2 ? anchorX : (dx < -0.2 ? anchorX - pillW : anchorX - pillW / 2)
                        let ry: CGFloat = dy > 0.2 ? anchorY : (dy < -0.2 ? anchorY - pillH : anchorY - pillH / 2)
                        let clampedX = max(plotRect.minX, min(plotRect.maxX - pillW, rx))
                        let clampedY = max(plotRect.minY, min(plotRect.maxY - pillH, ry))
                        let cand = NSRect(x: clampedX, y: clampedY, width: pillW, height: pillH)

                        var penalty: CGFloat = CGFloat(ringIdx) * 14.0
                        for prev in placedPills {
                            let inter = prev.insetBy(dx: -2.5, dy: -2.0).intersection(cand)
                            if !inter.isNull {
                                penalty += 2000.0 + inter.width * inter.height
                            }
                        }
                        for ob in bubbles {
                            let obRect = NSRect(x: ob.center.x - ob.radius - 2, y: ob.center.y - ob.radius - 2, width: (ob.radius + 2) * 2, height: (ob.radius + 2) * 2)
                            let inter = obRect.intersection(cand)
                            if !inter.isNull {
                                penalty += (ob.idx == b.idx ? 900.0 : 480.0) + inter.width * inter.height
                            }
                        }
                        if penalty < bestScore {
                            bestScore = penalty
                            bestRect = cand
                            if penalty == 0 { break }
                        }
                    }
                    if bestScore == 0 { break }
                }

                guard let pillRect = bestRect else { continue }
                placedPills.append(pillRect)

                // Draw delicate leader line when pill is separated from bubble rim
                let nearestX = max(pillRect.minX, min(pillRect.maxX, b.center.x))
                let nearestY = max(pillRect.minY, min(pillRect.maxY, b.center.y))
                let distToRim = hypot(nearestX - b.center.x, nearestY - b.center.y) - b.radius
                if distToRim > 4.5 {
                    let ux = (nearestX - b.center.x) / max(0.01, hypot(nearestX - b.center.x, nearestY - b.center.y))
                    let uy = (nearestY - b.center.y) / max(0.01, hypot(nearestX - b.center.x, nearestY - b.center.y))
                    let startPt = NSPoint(x: b.center.x + ux * (b.radius + 1.5), y: b.center.y + uy * (b.radius + 1.5))
                    let endPt = NSPoint(x: nearestX, y: nearestY)
                    b.pt.color.withAlphaComponent(0.42 * alpha).setStroke()
                    let leader = NSBezierPath()
                    leader.move(to: startPt)
                    leader.line(to: endPt)
                    leader.lineWidth = 0.85
                    leader.stroke()
                }

                // Frosted mini pill badge
                let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: pillH / 2, yRadius: pillH / 2)
                Design.card.withAlphaComponent(isHov ? 0.96 : 0.86 * alpha).setFill()
                pillPath.fill()
                (isHov ? b.pt.color.withAlphaComponent(0.55) : designHairline(lightAlpha: 0.11 * alpha, darkAlpha: 0.16 * alpha)).setStroke()
                pillPath.lineWidth = isHov ? 1.0 : 0.65
                pillPath.stroke()

                b.pt.color.withAlphaComponent(alpha).setFill()
                NSBezierPath(ovalIn: NSRect(x: pillRect.minX + 5.5, y: pillRect.midY - 2.25, width: 4.5, height: 4.5)).fill()

                var drawLblAttrs = lblAttrs
                drawLblAttrs[.foregroundColor] = NSColor.labelColor.withAlphaComponent(alpha)
                s.draw(at: NSPoint(x: pillRect.minX + 12.5, y: pillRect.midY - tSz.height / 2), withAttributes: drawLblAttrs)
            }

        case .effortComparison(let groups, let deltaBadge):
            guard !groups.isEmpty else { return }
            let padX: CGFloat = 4
            let hasDelta = (deltaBadge != nil && !(deltaBadge!.isEmpty))
            let badgeBandH: CGFloat = hasDelta ? 28 : 0
            let gap: CGFloat = 12
            let cardCount = min(2, groups.count)
            let cardW = (bounds.width - padX * 2 - gap * CGFloat(max(0, cardCount - 1))) / CGFloat(cardCount)
            let cardH = min(136, max(106, bounds.height - badgeBandH - 12))
            let totalH = cardH + badgeBandH
            let cardY = max(4, floor((bounds.height - totalH) / 2))

            if let badge = deltaBadge, !badge.isEmpty {
                let bAttrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold),
                    .foregroundColor: Design.GlassIconTone.indigo.color
                ]
                let bStr = badge as NSString
                let bSz = bStr.size(withAttributes: bAttrs)
                let pw = min(bounds.width - 16, bSz.width + 20)
                let pRect = NSRect(x: bounds.midX - pw / 2, y: cardY + cardH + 8, width: pw, height: 20)
                Design.GlassIconTone.indigo.color.withAlphaComponent(0.11).setFill()
                NSBezierPath(roundedRect: pRect, xRadius: 10, yRadius: 10).fill()
                drawTruncatedText(badge, in: NSRect(x: pRect.minX + 10, y: pRect.minY + 3, width: pw - 20, height: 15), attributes: bAttrs)
            }

            let maxLatency = max(0.5, groups.prefix(2).map { max($0.p50Sec ?? 0, $0.p90Sec ?? 0) }.max() ?? 1.0)
            let titleAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.labelColor]
            let subAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .medium), .foregroundColor: Design.secondary]
            let heroAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 22, weight: .bold), .foregroundColor: NSColor.labelColor]

            for (idx, g) in groups.prefix(2).enumerated() {
                let cx = padX + CGFloat(idx) * (cardW + gap)
                let rect = NSRect(x: cx, y: cardY, width: cardW, height: cardH)
                let isHov = hoveredIndex == idx
                let alpha: CGFloat = (hoveredIndex == nil || isHov) ? 1.0 : 0.45

                let boxPath = NSBezierPath(roundedRect: rect, xRadius: 11, yRadius: 11)
                Design.subcard.setFill()
                boxPath.fill()
                (isHov ? g.tint.withAlphaComponent(0.55) : designHairline(lightAlpha: 0.10, darkAlpha: 0.14)).setStroke()
                boxPath.lineWidth = isHov ? 1.1 : 0.75
                boxPath.stroke()

                let ix = cx + 14
                let iw = max(60, cardW - 28)

                // Header: dot + group name + calls
                g.tint.withAlphaComponent(alpha).setFill()
                NSBezierPath(ovalIn: NSRect(x: ix, y: rect.maxY - 22, width: 7.5, height: 7.5)).fill()
                let callsStr = g.callsText as NSString
                let cW = callsStr.size(withAttributes: subAttrs).width
                drawTruncatedText(g.label, in: NSRect(x: ix + 12, y: rect.maxY - 26, width: max(40, iw - 12 - cW - 6), height: 16), attributes: titleAttrs)
                callsStr.draw(at: NSPoint(x: ix + iw - cW, y: rect.maxY - 25), withAttributes: subAttrs)

                // Big focal P50 value
                let primaryStr = g.p50Sec.map { String(format: "%.2fs", $0) }
                    ?? g.avgTps.map { String(format: "%.1f", $0) }
                    ?? "—"
                let unitStr = g.p50Sec != nil ? "P50" : "tok/s"
                let pSz = (primaryStr as NSString).size(withAttributes: heroAttrs)
                (primaryStr as NSString).draw(at: NSPoint(x: ix, y: rect.maxY - 62), withAttributes: heroAttrs)
                (unitStr as NSString).draw(at: NSPoint(x: ix + pSz.width + 6, y: rect.maxY - 56), withAttributes: subAttrs)

                // Shared-scale P50 -> P90 latency range bar
                let trackY = rect.minY + 34
                let trackRect = NSRect(x: ix, y: trackY, width: iw, height: 8)
                let trackPath = NSBezierPath(roundedRect: trackRect, xRadius: 4, yRadius: 4)
                Design.track.setFill()
                trackPath.fill()
                if let p50 = g.p50Sec {
                    let p50W = max(5, iw * CGFloat(min(1.0, p50 / maxLatency)))
                    let p90W = g.p90Sec.map { max(p50W, iw * CGFloat(min(1.0, $0 / maxLatency))) } ?? p50W
                    NSGraphicsContext.saveGraphicsState()
                    trackPath.addClip()
                    if p90W > p50W {
                        g.tint.withAlphaComponent(0.32 * alpha).setFill()
                        NSRect(x: ix, y: trackY, width: p90W, height: 8).fill()
                    }
                    g.tint.withAlphaComponent(0.90 * alpha).setFill()
                    NSRect(x: ix, y: trackY, width: p50W, height: 8).fill()
                    NSGraphicsContext.restoreGraphicsState()
                }

                // Footer metadata: P90 on left, tok/s on right
                let leftMeta = g.p90Sec.map { "P90 \(String(format: "%.2fs", $0))" } ?? ""
                let rightMeta = g.avgTps.map { String(format: "%.1f tok/s", $0) } ?? ""
                if !leftMeta.isEmpty {
                    (leftMeta as NSString).draw(at: NSPoint(x: ix, y: rect.minY + 12), withAttributes: subAttrs)
                }
                if !rightMeta.isEmpty {
                    let rW = (rightMeta as NSString).size(withAttributes: subAttrs).width
                    (rightMeta as NSString).draw(at: NSPoint(x: ix + iw - rW, y: rect.minY + 12), withAttributes: subAttrs)
                }

                hitTargets.append(HitTarget(
                    itemIndex: idx,
                    shape: .rect(rect),
                    highlightRect: nil,
                    crosshairX: nil,
                    hover: g.hover
                ))
            }

        case .heatmap(let matrix, let tint):
            // Monday -> Sunday ordering (source matrix rows: 0=Sun, 1=Mon..6=Sat)
            let rowOrder = [1, 2, 3, 4, 5, 6, 0]
            let dayLabels = [
                L10n.t("insights.ui.chart.weekday_mon", fallback: "周一"),
                L10n.t("insights.ui.chart.weekday_tue", fallback: "周二"),
                L10n.t("insights.ui.chart.weekday_wed", fallback: "周三"),
                L10n.t("insights.ui.chart.weekday_thu", fallback: "周四"),
                L10n.t("insights.ui.chart.weekday_fri", fallback: "周五"),
                L10n.t("insights.ui.chart.weekday_sat", fallback: "周六"),
                L10n.t("insights.ui.chart.weekday_sun", fallback: "周日")
            ]
            let padL: CGFloat = 36
            let padR: CGFloat = 6
            let padB: CGFloat = 20
            let padT: CGFloat = 6
            let gap: CGFloat = 3.5
            let cw = max(8, (bounds.width - padL - padR - gap * 23) / 24.0)
            let availH = max(70, bounds.height - padT - padB)
            let ch = min(26, max(10, (availH - gap * 6) / 7.0))
            let gridH = ch * 7 + gap * 6
            let topOffset = padT + max(0, (availH - gridH) / 2.0)
            let thresholds = Self.quantileThresholds(positiveValues: matrix.flatMap { $0 })
            let lblAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular), .foregroundColor: Design.secondary]

            for displayRow in 0..<7 {
                let srcDow = rowOrder[displayRow]
                guard matrix.indices.contains(srcDow) else { continue }
                let y = bounds.height - topOffset - CGFloat(displayRow + 1) * ch - CGFloat(displayRow) * gap
                (dayLabels[displayRow] as NSString).draw(at: NSPoint(x: 2, y: y + (ch - 12) / 2), withAttributes: lblAttrs)
                for hr in 0..<min(24, matrix[srcDow].count) {
                    let x = padL + CGFloat(hr) * (cw + gap)
                    let val = matrix[srcDow][hr]
                    let color = Self.quantileColor(value: val, thresholds: thresholds, tint: tint)
                    color.setFill()
                    let r = NSRect(x: x, y: y, width: cw, height: ch)
                    NSBezierPath(roundedRect: r, xRadius: 3.5, yRadius: 3.5).fill()
                    let hitIdx = displayRow * 24 + hr
                    if hoveredIndex == hitIdx {
                        NSColor.labelColor.withAlphaComponent(0.70).setStroke()
                        let outline = NSBezierPath(roundedRect: r.insetBy(dx: 0.5, dy: 0.5), xRadius: 3.5, yRadius: 3.5)
                        outline.lineWidth = 1.25
                        outline.stroke()
                    }
                    let hover = InsightChartHoverPayload(
                        primaryValue: "\(val)",
                        secondaryPill: L10n.t("insights.ui.chart.calls_unit", ["count": "\(val)"], fallback: "\(val) 次调用"),
                        contextLine: "\(dayLabels[displayRow]) \(String(format: "%02d:00–%02d:00", hr, (hr + 1) % 24))"
                    )
                    hitTargets.append(HitTarget(
                        itemIndex: hitIdx,
                        shape: .rect(r.insetBy(dx: -gap / 2.0, dy: -gap / 2.0)),
                        highlightRect: nil,
                        crosshairX: nil,
                        hover: hover
                    ))
                }
            }
            let xAxisY = max(2, bounds.height - topOffset - gridH - 16)
            for hr in [0, 4, 8, 12, 16, 20, 23] {
                let x = padL + CGFloat(hr) * (cw + gap)
                (String(format: "%02d", hr) as NSString).draw(at: NSPoint(x: x, y: xAxisY), withAttributes: lblAttrs)
            }

        case .activityCalendar(let days, let tint):
            guard !days.isEmpty else { return }
            let fmt = DateFormatter()
            fmt.calendar = Calendar(identifier: .gregorian)
            fmt.locale = Locale(identifier: "en_US_POSIX")
            fmt.dateFormat = "yyyy-MM-dd"
            var dayMap: [String: (requests: Int, tokens: Double)] = [:]
            var parsedDates: [Date] = []
            for d in days {
                dayMap[d.date] = (d.requests, d.tokens)
                if let dt = fmt.date(from: d.date) { parsedDates.append(dt) }
            }
            guard let maxDate = parsedDates.max(), let minDate = parsedDates.min() else { return }
            var cal = Calendar(identifier: .gregorian)
            cal.firstWeekday = 2 // Monday
            let rawSpanDays = max(1, cal.dateComponents([.day], from: minDate, to: maxDate).day ?? 1)
            let thresholds = Self.quantileThresholds(positiveValues: days.map(\.requests))

            if rawSpanDays <= 35 {
                // Short-range Apple Calendar spacious 7-column grid (Mon..Sun) filling full canvas
                let weekdayHeaders = [
                    L10n.t("insights.ui.chart.weekday_mon", fallback: "周一"),
                    L10n.t("insights.ui.chart.weekday_tue", fallback: "周二"),
                    L10n.t("insights.ui.chart.weekday_wed", fallback: "周三"),
                    L10n.t("insights.ui.chart.weekday_thu", fallback: "周四"),
                    L10n.t("insights.ui.chart.weekday_fri", fallback: "周五"),
                    L10n.t("insights.ui.chart.weekday_sat", fallback: "周六"),
                    L10n.t("insights.ui.chart.weekday_sun", fallback: "周日")
                ]
                let minWeekday = cal.component(.weekday, from: minDate)
                let minOffsetToMon = (minWeekday + 5) % 7
                let maxWeekday = cal.component(.weekday, from: maxDate)
                let maxOffsetToSun = (8 - maxWeekday) % 7
                guard let gridStartMon = cal.date(byAdding: .day, value: -minOffsetToMon, to: minDate),
                      let gridEndSun = cal.date(byAdding: .day, value: maxOffsetToSun, to: maxDate) else { return }
                let totalGridDays = max(7, (cal.dateComponents([.day], from: gridStartMon, to: gridEndSun).day ?? 6) + 1)
                let weekRows = max(1, min(6, Int(ceil(Double(totalGridDays) / 7.0))))

                let padX: CGFloat = 4
                let headerH: CGFloat = 18
                let padB: CGFloat = 4
                let gap: CGFloat = 5.0
                let availW = bounds.width - padX * 2
                let availH = max(70, bounds.height - headerH - padB)
                let cellW = (availW - gap * 6) / 7.0
                let cellH = min(38, max(18, (availH - gap * CGFloat(weekRows - 1)) / CGFloat(weekRows)))
                let gridH = CGFloat(weekRows) * cellH + CGFloat(weekRows - 1) * gap
                let topY = bounds.height - headerH - max(0, (availH - gridH) / 2.0)

                let headerPara = NSMutableParagraphStyle()
                headerPara.alignment = .center
                let hdrAttrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.systemFont(ofSize: 10.5, weight: .medium),
                    .foregroundColor: Design.secondary,
                    .paragraphStyle: headerPara
                ]
                for col in 0..<7 {
                    let cx = padX + CGFloat(col) * (cellW + gap)
                    (weekdayHeaders[col] as NSString).draw(in: NSRect(x: cx, y: bounds.height - headerH + 2, width: cellW, height: 14), withAttributes: hdrAttrs)
                }

                var tileIdx = 0
                var seenFirstValid = false
                for row in 0..<weekRows {
                    let y = topY - CGFloat(row + 1) * cellH - CGFloat(row) * gap
                    for col in 0..<7 {
                        guard let date = cal.date(byAdding: .day, value: row * 7 + col, to: gridStartMon) else { continue }
                        if date < minDate || date > maxDate { continue }
                        let x = padX + CGFloat(col) * (cellW + gap)
                        let rect = NSRect(x: x, y: y, width: cellW, height: cellH)
                        let iso = fmt.string(from: date)
                        let rec = dayMap[iso]
                        let reqs = rec?.requests ?? 0
                        let toks = rec?.tokens ?? 0

                        let fillCol = Self.quantileColor(value: reqs, thresholds: thresholds, tint: tint)
                        fillCol.setFill()
                        let path = NSBezierPath(roundedRect: rect, xRadius: 6.5, yRadius: 6.5)
                        path.fill()

                        let isHov = hoveredIndex == tileIdx
                        if isHov {
                            NSColor.labelColor.withAlphaComponent(0.75).setStroke()
                            let outline = NSBezierPath(roundedRect: rect.insetBy(dx: 0.75, dy: 0.75), xRadius: 6.0, yRadius: 6.0)
                            outline.lineWidth = 1.5
                            outline.stroke()
                        } else if reqs == 0 {
                            designHairline(lightAlpha: 0.06, darkAlpha: 0.09).setStroke()
                            path.lineWidth = 0.6
                            path.stroke()
                        }

                        // Crisp date numeral inside each calendar tile
                        let dayNum = cal.component(.day, from: date)
                        let monthNum = cal.component(.month, from: date)
                        let dateStr = (!seenFirstValid || dayNum == 1) ? "\(monthNum)/\(dayNum)" : "\(dayNum)"
                        seenFirstValid = true
                        let isDeep = reqs > 0 && Double(reqs) > thresholds[1]
                        let textCol: NSColor = isDeep
                            ? NSColor.white.withAlphaComponent(0.96)
                            : (reqs > 0 ? NSColor.labelColor.withAlphaComponent(0.88) : Design.secondary.withAlphaComponent(0.72))
                        let dPara = NSMutableParagraphStyle()
                        dPara.alignment = .center
                        let dAttrs: [NSAttributedString.Key: Any] = [
                            .font: NSFont.monospacedDigitSystemFont(ofSize: cellH >= 28 ? 11.5 : 10.0, weight: reqs > 0 ? .semibold : .regular),
                            .foregroundColor: textCol,
                            .paragraphStyle: dPara
                        ]
                        let dSz = (dateStr as NSString).size(withAttributes: dAttrs)
                        (dateStr as NSString).draw(in: NSRect(x: x + 2, y: y + (cellH - dSz.height) / 2, width: cellW - 4, height: dSz.height + 1), withAttributes: dAttrs)

                        let tokStr = toks > 0 ? " · \(Self.formatCompactTokensLocal(toks)) Tokens" : ""
                        let hover = InsightChartHoverPayload(
                            primaryValue: "\(reqs)",
                            secondaryPill: L10n.t("insights.ui.chart.calls_unit", ["count": "\(reqs)"], fallback: "\(reqs) 次调用"),
                            contextLine: "\(iso)\(tokStr)"
                        )
                        hitTargets.append(HitTarget(
                            itemIndex: tileIdx,
                            shape: .rect(rect.insetBy(dx: -gap / 2.0, dy: -gap / 2.0)),
                            highlightRect: nil,
                            crosshairX: nil,
                            hover: hover
                        ))
                        tileIdx += 1
                    }
                }
            } else {
                // Long-range (>35 days) full-bleed GitHub contribution wall without dead gray padding weeks
                let padL: CGFloat = 34
                let padR: CGFloat = 6
                let padT: CGFloat = 8
                let padB: CGFloat = 20
                let gap: CGFloat = 3.0
                let endWeekday = cal.component(.weekday, from: maxDate)
                let offsetToMon = (endWeekday + 5) % 7
                let minWeekday = cal.component(.weekday, from: minDate)
                let minOffsetToMon = (minWeekday + 5) % 7
                guard let endWeekMonday = cal.date(byAdding: .day, value: -offsetToMon, to: maxDate),
                      let minWeekMonday = cal.date(byAdding: .day, value: -minOffsetToMon, to: minDate) else { return }

                let actualWeeks = max(1, ((cal.dateComponents([.day], from: minWeekMonday, to: endWeekMonday).day ?? 0) / 7) + 1)
                let maxWeeksFit = max(6, Int(floor((bounds.width - padL - padR + gap) / (10.0 + gap))))
                let neededWeeks = min(maxWeeksFit, actualWeeks)
                guard let startMonday = cal.date(byAdding: .day, value: -(neededWeeks - 1) * 7, to: endWeekMonday) else { return }

                let availW = bounds.width - padL - padR
                let availH = max(70, bounds.height - padT - padB)
                let cellW = max(8, (availW - gap * CGFloat(neededWeeks - 1)) / CGFloat(neededWeeks))
                let cellH = min(26, max(10, (availH - gap * 6) / 7.0))
                let gridH = cellH * 7 + gap * 6
                let topOffset = padT + max(0, (availH - gridH) / 2.0)
                let lblAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .regular), .foregroundColor: Design.secondary]

                let monLbl = L10n.t("insights.ui.chart.weekday_mon", fallback: "周一")
                let wedLbl = L10n.t("insights.ui.chart.weekday_wed", fallback: "周三")
                let friLbl = L10n.t("insights.ui.chart.weekday_fri", fallback: "周五")
                let sunLbl = L10n.t("insights.ui.chart.weekday_sun", fallback: "周日")
                for (rowIdx, lbl) in [(0, monLbl), (2, wedLbl), (4, friLbl), (6, sunLbl)] {
                    let y = bounds.height - topOffset - CGFloat(rowIdx + 1) * cellH - CGFloat(rowIdx) * gap
                    (lbl as NSString).draw(at: NSPoint(x: 2, y: y + (cellH - 11) / 2), withAttributes: lblAttrs)
                }

                var lastDrawnMonth = -1
                var tileIdx = 0
                for week in 0..<neededWeeks {
                    let x = padL + CGFloat(week) * (cellW + gap)
                    for rowIdx in 0..<7 {
                        guard let date = cal.date(byAdding: .day, value: week * 7 + rowIdx, to: startMonday) else { continue }
                        if date > maxDate { continue }
                        let iso = fmt.string(from: date)
                        let rec = dayMap[iso]
                        let reqs = rec?.requests ?? 0
                        let toks = rec?.tokens ?? 0
                        let y = bounds.height - topOffset - CGFloat(rowIdx + 1) * cellH - CGFloat(rowIdx) * gap
                        let rect = NSRect(x: x, y: y, width: cellW, height: cellH)
                        Self.quantileColor(value: reqs, thresholds: thresholds, tint: tint).setFill()
                        NSBezierPath(roundedRect: rect, xRadius: 3.5, yRadius: 3.5).fill()

                        if hoveredIndex == tileIdx {
                            NSColor.labelColor.withAlphaComponent(0.75).setStroke()
                            let outline = NSBezierPath(roundedRect: rect.insetBy(dx: 0.5, dy: 0.5), xRadius: 3.5, yRadius: 3.5)
                            outline.lineWidth = 1.25
                            outline.stroke()
                        }
                        let tokStr = toks > 0 ? " · \(Self.formatCompactTokensLocal(toks)) Tokens" : ""
                        let hover = InsightChartHoverPayload(
                            primaryValue: "\(reqs)",
                            secondaryPill: L10n.t("insights.ui.chart.calls_unit", ["count": "\(reqs)"], fallback: "\(reqs) 次调用"),
                            contextLine: "\(iso)\(tokStr)"
                        )
                        hitTargets.append(HitTarget(
                            itemIndex: tileIdx,
                            shape: .rect(rect.insetBy(dx: -gap / 2.0, dy: -gap / 2.0)),
                            highlightRect: nil,
                            crosshairX: nil,
                            hover: hover
                        ))
                        tileIdx += 1

                        if rowIdx == 0 {
                            let m = cal.component(.month, from: date)
                            if m != lastDrawnMonth {
                                lastDrawnMonth = m
                                let mLbl = String(format: "%02d", m) as NSString
                                mLbl.draw(at: NSPoint(x: x, y: max(2, bounds.height - topOffset - gridH - 15)), withAttributes: lblAttrs)
                            }
                        }
                    }
                }
            }

        case .radarProfile(let dims, let fillTint, let calibrating):
            guard dims.count >= 3 else { return }
            let leftW = bounds.width * 0.44
            let cx = leftW * 0.50
            let cy = bounds.height * 0.50
            let radius = min(leftW * 0.31, bounds.height * 0.34)
            let n = dims.count
            func angle(for i: Int) -> CGFloat {
                .pi / 2.0 - CGFloat(i) * (2.0 * .pi / CGFloat(n))
            }

            for frac in [0.33, 0.66, 1.0] as [CGFloat] {
                let poly = NSBezierPath()
                for i in 0..<n {
                    let a = angle(for: i)
                    let pt = NSPoint(x: cx + cos(a) * radius * frac, y: cy + sin(a) * radius * frac)
                    if i == 0 { poly.move(to: pt) } else { poly.line(to: pt) }
                }
                poly.close()
                designHairline(lightAlpha: frac == 1 ? 0.12 : 0.06, darkAlpha: frac == 1 ? 0.15 : 0.08).setStroke()
                poly.lineWidth = frac == 1 ? 0.9 : 0.7
                poly.stroke()
            }

            let axisLabelAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 10, weight: .medium),
                .foregroundColor: Design.secondary
            ]
            for i in 0..<n {
                let a = angle(for: i)
                let spoke = NSBezierPath()
                spoke.move(to: NSPoint(x: cx, y: cy))
                spoke.line(to: NSPoint(x: cx + cos(a) * radius, y: cy + sin(a) * radius))
                designHairline(lightAlpha: 0.07, darkAlpha: 0.09).setStroke()
                spoke.lineWidth = 0.7
                spoke.stroke()

                let lbl = dims[i].shortLabel as NSString
                let sz = lbl.size(withAttributes: axisLabelAttrs)
                let lx = cx + cos(a) * (radius + 14)
                let ly = cy + sin(a) * (radius + 13)
                let drawX: CGFloat = abs(cos(a)) < 0.2 ? (lx - sz.width / 2) : (cos(a) > 0 ? lx : lx - sz.width)
                let drawY: CGFloat = ly - sz.height / 2
                lbl.draw(at: NSPoint(x: max(2, min(leftW - sz.width - 2, drawX)), y: max(2, min(bounds.height - sz.height - 2, drawY))), withAttributes: axisLabelAttrs)
            }

            var vertexPts: [NSPoint] = []
            let dataPoly = NSBezierPath()
            for (i, d) in dims.enumerated() {
                let a = angle(for: i)
                let r = radius * CGFloat(max(8.0, min(100.0, d.scorePct)) / 100.0)
                let pt = NSPoint(x: cx + cos(a) * r, y: cy + sin(a) * r)
                vertexPts.append(pt)
                if i == 0 { dataPoly.move(to: pt) } else { dataPoly.line(to: pt) }
            }
            dataPoly.close()
            let polyTint = calibrating ? Design.GlassIconTone.amber.color : fillTint
            polyTint.withAlphaComponent(calibrating ? 0.12 : 0.17).setFill()
            dataPoly.fill()
            polyTint.withAlphaComponent(calibrating ? 0.75 : 0.90).setStroke()
            dataPoly.lineWidth = 2.0
            dataPoly.lineJoinStyle = .round
            if calibrating { dataPoly.setLineDash([4, 3], count: 2, phase: 0) }
            dataPoly.stroke()

            let rightX = leftW + 16
            let rightW = bounds.width - rightX - 4
            let rowH = min(40.0, (bounds.height - 8) / CGFloat(n))
            let startTop = bounds.height - max(4, (bounds.height - rowH * CGFloat(n)) / 2)
            let nameAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.labelColor]
            let valAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.labelColor]
            let detAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 10.5, weight: .regular), .foregroundColor: Design.secondary]
            let activeDim = hoveredIndex

            if animatedHighlightAlpha > 0.01, let hr = animatedHighlightRect {
                Design.subcard.withAlphaComponent(Design.subcard.alphaComponent * animatedHighlightAlpha).setFill()
                NSBezierPath(roundedRect: hr, xRadius: 8, yRadius: 8).fill()
            }

            for (i, d) in dims.enumerated() {
                let topY = startTop - CGFloat(i) * rowH
                let rowRect = NSRect(x: rightX - 6, y: topY - rowH + 2, width: rightW + 10, height: rowH - 2)
                let seamlessHit = NSRect(x: rightX - 6, y: topY - rowH, width: rightW + 10, height: rowH)
                let isHov = activeDim == i
                if !isHov && i > 0 {
                    designHairline(lightAlpha: 0.05, darkAlpha: 0.06).setFill()
                    NSRect(x: rightX, y: topY, width: rightW, height: 0.75).fill()
                }
                d.tint.setFill()
                NSBezierPath(ovalIn: NSRect(x: rightX, y: topY - 14, width: 7, height: 7)).fill()

                let vStr = d.valueText as NSString
                let vW = vStr.size(withAttributes: valAttrs).width
                let maxNameW = max(50, rightW - 14 - vW - 8)
                drawTruncatedText(d.fullLabel, in: NSRect(x: rightX + 12, y: topY - 18, width: maxNameW, height: 16), attributes: nameAttrs)
                vStr.draw(at: NSPoint(x: rightX + rightW - vW, y: topY - 18), withAttributes: valAttrs)
                drawTruncatedText(d.detail, in: NSRect(x: rightX + 12, y: topY - 34, width: max(40, rightW - 14), height: 14), attributes: detAttrs)
                hitTargets.append(HitTarget(
                    itemIndex: i,
                    shape: .rect(seamlessHit),
                    highlightRect: rowRect,
                    crosshairX: nil,
                    hover: d.hover
                ))
            }

            for (i, pt) in vertexPts.enumerated() {
                let d = dims[i]
                let isHov = activeDim == i
                if isHov {
                    d.tint.withAlphaComponent(0.22).setFill()
                    NSBezierPath(ovalIn: NSRect(x: pt.x - 9, y: pt.y - 9, width: 18, height: 18)).fill()
                }
                let r: CGFloat = isHov ? 5.0 : 3.8
                let dot = NSBezierPath(ovalIn: NSRect(x: pt.x - r, y: pt.y - r, width: r * 2, height: r * 2))
                d.tint.setFill(); dot.fill()
                Design.card.setStroke(); dot.lineWidth = 1.4; dot.stroke()
                let topY = startTop - CGFloat(i) * rowH
                let rowRect = NSRect(x: rightX - 6, y: topY - rowH + 2, width: rightW + 10, height: rowH - 2)
                hitTargets.append(HitTarget(
                    itemIndex: i,
                    shape: .circle(center: pt, radius: 18),
                    highlightRect: rowRect,
                    crosshairX: nil,
                    hover: d.hover
                ))
            }
        }
    }

    private func drawVerticalRefLine(
        padX: CGFloat,
        barW: CGFloat,
        topReserve: CGFloat,
        footerReserve: CGFloat,
        rowCount: Int,
        rowH: CGFloat,
        refPct: Double,
        refLabel: String
    ) {
        let rx = padX + barW * CGFloat(refPct / 100.0)
        let bottomY = max(footerReserve, bounds.height - topReserve - CGFloat(rowCount) * rowH + 4)
        Design.GlassIconTone.emerald.color.withAlphaComponent(0.75).setStroke()
        let line = NSBezierPath()
        line.move(to: NSPoint(x: rx, y: bottomY))
        line.line(to: NSPoint(x: rx, y: bounds.height - 14))
        line.lineWidth = 1.1
        line.setLineDash([3, 3], count: 2, phase: 0)
        line.stroke()

        let rAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .semibold),
            .foregroundColor: Design.GlassIconTone.emerald.color
        ]
        let rs = refLabel as NSString
        let rsz = rs.size(withAttributes: rAttrs)
        rs.draw(at: NSPoint(x: min(padX + barW - rsz.width, max(padX, rx - rsz.width / 2)), y: bounds.height - 14), withAttributes: rAttrs)
    }
}

// MARK: - Appearance-Aware Dynamic Legend Dot, Swatch, Soft Pill & Takeaway Strip
private final class InsightLegendDotView: NSView {
    let color: NSColor
    let hollow: Bool
    override var isOpaque: Bool { false }
    init(color: NSColor, hollow: Bool = false) {
        self.color = color
        self.hollow = hollow
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 7),
            heightAnchor.constraint(equalToConstant: 7)
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        if hollow {
            let inset = bounds.insetBy(dx: 0.9, dy: 0.9)
            let path = NSBezierPath(ovalIn: inset)
            Design.card.setFill()
            path.fill()
            color.setStroke()
            path.lineWidth = 1.6
            path.stroke()
        } else {
            color.setFill()
            NSBezierPath(ovalIn: bounds).fill()
        }
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

private final class InsightHeatmapSwatchView: NSView {
    let tint: NSColor
    let opacity: CGFloat
    override var isOpaque: Bool { false }
    init(tint: NSColor, opacity: CGFloat) {
        self.tint = tint
        self.opacity = opacity
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 9),
            heightAnchor.constraint(equalToConstant: 9)
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        let color = opacity <= 0.01 ? Design.track : tint.withAlphaComponent(opacity)
        color.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 2.2, yRadius: 2.2).fill()
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

private final class InsightDynamicPillView: NSView {
    var tintColor: NSColor = Design.blue {
        didSet { needsDisplay = true }
    }
    var fillAlpha: CGFloat = 0.12 {
        didSet { needsDisplay = true }
    }
    var cornerRadiusValue: CGFloat = 10 {
        didSet { needsDisplay = true }
    }
    override var isOpaque: Bool { false }
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        tintColor.withAlphaComponent(fillAlpha).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: cornerRadiusValue, yRadius: cornerRadiusValue).fill()
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

private final class InsightTakeawayDotView: NSView {
    private let accent: NSColor
    override var isOpaque: Bool { false }
    init(accent: NSColor) {
        self.accent = accent
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 5),
            heightAnchor.constraint(equalToConstant: 5)
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        accent.withAlphaComponent(isDark ? 0.74 : 0.68).setFill()
        NSBezierPath(ovalIn: bounds).fill()
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

private final class InsightKeyTakeawayStripView: NSView {
    private let accent: NSColor
    private let dotView: InsightTakeawayDotView
    private let textLabel = NSTextField(wrappingLabelWithString: "")

    override var isOpaque: Bool { false }

    init(accent: NSColor) {
        self.accent = accent
        self.dotView = InsightTakeawayDotView(accent: accent)
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        identifier = NSUserInterfaceItemIdentifier("insight-detail-takeaway-strip")

        dotView.setContentHuggingPriority(.required, for: .horizontal)
        dotView.setContentCompressionResistancePriority(.required, for: .horizontal)

        textLabel.maximumNumberOfLines = 2
        textLabel.lineBreakMode = .byTruncatingTail
        textLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        textLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let row = horizontal([dotView, textLabel], spacing: 7)
        row.alignment = .centerY
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 2),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -2),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    func configure(title: String, detail: String) {
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let d = detail.trimmingCharacters(in: .whitespacesAndNewlines)
        let line = !d.isEmpty ? d : t
        guard !line.isEmpty else {
            isHidden = true
            return
        }
        textLabel.attributedStringValue = NSAttributedString(string: line, attributes: [
            .font: NSFont.systemFont(ofSize: 12, weight: .regular),
            .foregroundColor: Design.secondary
        ])
        isHidden = false
    }

    override func draw(_ dirtyRect: NSRect) {
        // Frameless Apple Health/Stocks inline storyline: no inner capsule border or fill inside card
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

// MARK: - Scrollable Zero-Clip Apple Insight Detail Sheet (880×580 Safe + Key Takeaway Strip + 8 Upgraded Charts)
final class InsightDetailSheetController: NSObject, NSWindowDelegate {
    unowned let app: Assistant
    let sheet: SheetWindow
    let cardId: String
    var card: [String: Any]
    let range: String
    let accountId: String
    let environmentId: String
    private(set) var scopeLabel: String?
    private var scopePillView: InsightDynamicPillView?
    private var scopePillLabel: NSTextField?
    var snapshotId: String?
    var onSnapshotExpired: (() -> Void)?
    var onRequireSnapshotRefresh: (() -> Void)?
    var onDismiss: (() -> Void)?

    private let chartView = InsightDetailChartCanvasView()
    private let subModeSegment: DesignSegmentedControl?
    private let kpiValueLabel = text("—", size: 28, weight: .bold)
    private let kpiPillView = InsightDynamicPillView()
    private let kpiPillLabel = text("", size: 11.5, weight: .semibold)
    private let chartLegendRow = NSStackView()
    private let hoverContextLabel = text("", size: 11.5, weight: .medium, color: Design.secondary)
    private var defaultLegendView: NSView?
    private var hasColorLegend = false

    private let contextNoteLabel = text("", size: 11, weight: .medium, color: Design.secondary, wrap: true)
    private let takeawayStrip: InsightKeyTakeawayStripView
    private let metricsDivider = divider()
    private let metricsHost = vertical([], spacing: 6)

    private let infoButton = DesignButton(title: "", target: nil, action: nil)
    private var infoPopover: NSPopover?
    private var copyButton: DesignButton!
    private var exportButton: NSButton!
    private var doneBtn: NSButton!
    private let exportStatusLabel = text("", size: 11.5, color: Design.secondary)

    private var restingHero = (primary: "—", pill: "", tint: Design.blue)
    private var subModeIndex = 0
    private var exporting = false
    private var isDismissed = false
    private var awaitingSnapshotRefresh = false
    private weak var hostWindow: NSWindow?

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

    private func defaultFooterNote() -> String {
        L10n.t("insights.ui.detail.footer_note", fallback: "基于本地账本核算")
    }

    private func applyHeroDisplay(primary: String, pill: String?, tint: NSColor) {
        kpiValueLabel.stringValue = primary
        let cleanPill = (pill ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        kpiPillLabel.stringValue = cleanPill
        kpiPillLabel.textColor = tint
        kpiPillView.tintColor = tint
        kpiPillView.isHidden = cleanPill.isEmpty
    }

    private func handleHover(_ payload: InsightChartHoverPayload?) {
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

    @objc private func toggleInfoPopover() {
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

    private func rebuildMetricsStrip(items: [[String: Any]], heading: String?) {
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

    private func setContextNote(_ textValue: String?) {
        let trimmed = (textValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        contextNoteLabel.stringValue = trimmed
        contextNoteLabel.isHidden = trimmed.isEmpty
    }

    private func setStyledChartLegend(_ items: [(String, NSColor, Bool)]?, fallbackText: String? = nil) {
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

    private func setChartLegend(_ items: [(String, NSColor)]?, fallbackText: String? = nil) {
        setStyledChartLegend(items?.map { ($0.0, $0.1, false) }, fallbackText: fallbackText)
    }

    private func setHeatmapLegend(tint: NSColor, lowLabel: String, highLabel: String) {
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

    private static func formatCompactUsd(_ val: Double) -> String {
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

    private static func formatCompactTokens(_ count: Double) -> String {
        if count >= 1_000_000_000 { return String(format: "%.2fB", count / 1_000_000_000.0) }
        if count >= 1_000_000 { return String(format: "%.1fM", count / 1_000_000.0) }
        if count >= 1_000 { return String(format: "%.1fK", count / 1_000.0) }
        return "\(Int(round(count)))"
    }

    func updateScopeLabel(_ label: String?) {
        scopeLabel = label
        let clean = label ?? ""
        scopePillLabel?.stringValue = clean
        scopePillView?.isHidden = clean.isEmpty
    }

    func present(on window: NSWindow) {
        isDismissed = false
        hostWindow = window
        // Adapt dynamically to host window (guarantees zero clipping even at 880×580 minimum window)
        let targetW = min(760, max(640, window.frame.width - 60))
        let targetH = min(540, max(440, window.frame.height - 40))
        sheet.setContentSize(NSSize(width: targetW, height: targetH))

        PosterExportRenderer.warmUp()
        app.presentRetainedSheet(controller: self, sheet: sheet, in: window) { [weak self] _ in
            self?.isDismissed = true
            self?.infoPopover?.performClose(nil)
            self?.onDismiss?()
        }
    }

    @objc func dismissSheet() {
        isDismissed = true
        infoPopover?.performClose(nil)
        if let hostWindow {
            hostWindow.endSheet(sheet)
        } else {
            sheet.close()
        }
    }

    @objc private func subModeChanged() {
        subModeIndex = subModeSegment?.selectedSegment ?? 0
        if Design.shouldAnimate(in: chartView) {
            let transition = CATransition()
            transition.type = .fade
            transition.duration = 0.16
            transition.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            chartView.layer?.add(transition, forKey: "subModeFade")
            takeawayStrip.layer?.add(transition, forKey: "takeawayFade")
        }
        renderChart()
    }

    private func currentSubTakeawayKey() -> String? {
        switch cardId {
        case "compute_value":
            return subModeIndex == 2 ? "cost_breakdown" : (subModeIndex == 1 ? "save_rate" : "bill_compare")
        case "model_mix":
            return subModeIndex == 2 ? "model_handoff" : (subModeIndex == 1 ? "model_share" : "evolution")
        case "cache_hit":
            return subModeIndex == 2 ? "prompt_size" : (subModeIndex == 1 ? "model_compare" : "stability_trend")
        case "coding_rhythm":
            return subModeIndex == 2 ? "activity_calendar" : (subModeIndex == 1 ? "hourly" : "heatmap")
        case "session_depth":
            let data = card["data"] as? [String: Any] ?? [:]
            let byModel = data["by_model"] as? [[String: Any]] ?? []
            let topTasks = data["top_tasks"] as? [[String: Any]] ?? []
            var keys = ["depth_distribution"]
            if !byModel.isEmpty { keys.append("depth_by_model") }
            if !topTasks.isEmpty { keys.append("longest_tasks") }
            return subModeIndex < keys.count ? keys[subModeIndex] : "depth_distribution"
        case "token_velocity":
            return subModeIndex == 2 ? "ttft_trend" : (subModeIndex == 1 ? "speed_trend" : "model_speed")
        default:
            return nil
        }
    }

    private func updateTakeaway(customDetail: String? = nil) {
        if let customDetail, !customDetail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            takeawayStrip.configure(title: "", detail: customDetail)
            return
        }
        if let key = currentSubTakeawayKey(),
           let subMap = card["sub_takeaways"] as? [String: String],
           let line = subMap[key],
           !line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            takeawayStrip.configure(title: "", detail: line)
            return
        }
        if let insights = card["insights"] as? [[String: Any]], let first = insights.first {
            let t = first["title"] as? String ?? ""
            let d = first["detail"] as? String ?? ""
            takeawayStrip.configure(title: t, detail: d)
        } else {
            takeawayStrip.isHidden = true
        }
    }

    @objc private func showExportMenu() {
        guard !exporting else { return }
        let menu = NSMenu()
        let pngItem = NSMenuItem(
            title: L10n.t("insights.ui.export.png_card", fallback: "导出卡片图片 (PNG)"),
            action: #selector(exportPng),
            keyEquivalent: ""
        )
        pngItem.target = self
        if let img = NSImage(systemSymbolName: "photo", accessibilityDescription: nil) {
            img.isTemplate = true
            pngItem.image = img
        }
        menu.addItem(pngItem)

        let pdfItem = NSMenuItem(
            title: L10n.t("insights.ui.export.pdf_card", fallback: "导出分析文档 (PDF)"),
            action: #selector(exportPdf),
            keyEquivalent: ""
        )
        pdfItem.target = self
        if let img = NSImage(systemSymbolName: "doc.richtext", accessibilityDescription: nil) {
            img.isTemplate = true
            pdfItem.image = img
        }
        menu.addItem(pdfItem)

        Design.popUpMenu(menu, below: exportButton, spacing: 4)
    }

    private func activeAppTheme() -> String {
        NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? "dark" : "light"
    }

    private func renderChart() {
        let data = card["data"] as? [String: Any] ?? [:]
        let basePrimary = card["headline_value"] as? String ?? "—"
        let basePill = (card["headline_unit"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let baseBadge = (card["badge"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let accent = insightsCardTone(for: cardId)
        setContextNote(nil)

        switch cardId {
        case "quota_value":
            if (data["scope_ignores_env_filter"] as? Bool) == true {
                setContextNote(L10n.t("insights.quota_value.scope_all_env_badge", fallback: "账号全环境"))
            }
            let status = data["status"] as? String ?? "empty"
            let series = data["series"] as? [[String: Any]] ?? []
            let summaries = data["series_summaries"] as? [[String: Any]] ?? []
            let targetIdx = min(max(0, subModeIndex), max(0, series.count - 1))

            if status == "ready", series.indices.contains(targetIdx),
               let pts = series[targetIdx]["points"] as? [[String: Any]], !pts.isEmpty {
                let summaryObj: [String: Any] = summaries.indices.contains(targetIdx) ? summaries[targetIdx] : series[targetIdx]
                let poolHeadline = (summaryObj["headline_value"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? basePrimary
                let poolBadge = (summaryObj["badge"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let poolUnit = (summaryObj["headline_unit"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let deltaPill = !poolBadge.isEmpty ? poolBadge : (!poolUnit.isEmpty ? poolUnit : (!baseBadge.isEmpty ? baseBadge : basePill))

                restingHero = (poolHeadline, deltaPill, accent)
                applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)

                // Sync bottom 3-column metrics & storyline dynamically with active sub-pool
                if let poolMetrics = summaryObj["metrics"] as? [[String: Any]], !poolMetrics.isEmpty {
                    rebuildMetricsStrip(items: Array(poolMetrics.prefix(3)), heading: nil)
                }
                let poolTakeaway = (summaryObj["takeaway"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                updateTakeaway(customDetail: poolTakeaway)

                let roughLabel = L10n.t("insights.ui.chart.rough_estimate", fallback: "早期粗估点 (<20% 消耗)")
                let highCacheLabel = L10n.t("insights.ui.chart.high_cache_cycle", fallback: "高缓存省钱周期")
                let hitLabel = L10n.t("insights.ui.chart.hit_rate", fallback: "命中率")
                let ongoingTag = L10n.t("insights.ui.chart.cycle_ongoing_tag", fallback: "进行中")
                // E08: Filter severely partial (<50% priced) USD points; fall back to implied_full_tokens when unpriced
                let mappedUsd = pts.compactMap { pt -> (String, Double, Bool, InsightChartHoverPayload)? in
                    guard let usdNum = pt["implied_full_usd"] as? NSNumber else { return nil }
                    let partialPricing = (pt["is_partial_pricing"] as? Bool) == true
                    let pricedPct = intVal(pt, "priced_token_pct", fallback: 100)
                    if partialPricing && pricedPct < 50 { return nil }
                    let usd = usdNum.doubleValue
                    let lbl = pt["date_label"] as? String ?? ""
                    let rough = (pt["is_rough"] as? Bool) == true
                    let isOngoing = (pt["is_ongoing"] as? Bool) == true
                    let usedPct = intVal(pt, "max_used_pct")
                    let cache = pt["cache_rate_pct"] as? NSNumber
                    let pill = cache.map { "\(hitLabel) \(String(format: "%.0f%%", $0.doubleValue))" }
                    let highCache = (cache?.doubleValue ?? 0) >= 80
                    var ctxParts = [lbl]
                    if usedPct > 0 {
                        let usedStr = L10n.t("insights.ui.chart.cycle_used_pct", ["pct": "\(usedPct)"], fallback: "已用 \(usedPct)%")
                        ctxParts.append(isOngoing ? "\(usedStr) (\(ongoingTag))" : usedStr)
                    }
                    if partialPricing {
                        ctxParts.append(L10n.t("insights.ui.chart.partial_pricing_note", ["pct": "\(pricedPct)"], fallback: "含未定价模型（已计价覆盖 \(pricedPct)% Token）"))
                    } else if highCache {
                        ctxParts.append(highCacheLabel)
                    } else if rough {
                        ctxParts.append(roughLabel)
                    }
                    return (lbl, usd, rough || partialPricing, InsightChartHoverPayload(
                        primaryValue: Self.formatCompactUsd(usd),
                        secondaryPill: pill,
                        contextLine: ctxParts.joined(separator: " · ")
                    ))
                }
                let useTokenFallback = mappedUsd.isEmpty
                let mapped = useTokenFallback
                    ? pts.compactMap { pt -> (String, Double, Bool, InsightChartHoverPayload)? in
                        let tok = doubleVal(pt, "implied_full_tokens")
                        guard tok > 0 else { return nil }
                        let lbl = pt["date_label"] as? String ?? ""
                        let rough = (pt["is_rough"] as? Bool) == true
                        let isOngoing = (pt["is_ongoing"] as? Bool) == true
                        let usedPct = intVal(pt, "max_used_pct")
                        let cache = pt["cache_rate_pct"] as? NSNumber
                        let pill = cache.map { "\(hitLabel) \(String(format: "%.0f%%", $0.doubleValue))" }
                        var ctxParts = [lbl]
                        if usedPct > 0 {
                            let usedStr = L10n.t("insights.ui.chart.cycle_used_pct", ["pct": "\(usedPct)"], fallback: "已用 \(usedPct)%")
                            ctxParts.append(isOngoing ? "\(usedStr) (\(ongoingTag))" : usedStr)
                        }
                        if rough { ctxParts.append(roughLabel) }
                        return (lbl, tok, rough, InsightChartHoverPayload(
                            primaryValue: Self.formatCompactTokens(tok),
                            secondaryPill: pill,
                            contextLine: ctxParts.joined(separator: " · ")
                        ))
                    }
                    : mappedUsd
                let hasRough = mapped.contains(where: { $0.2 })
                let baseLegendTitle = useTokenFallback
                    ? "\(card["title"] as? String ?? "") (Tokens)"
                    : (card["title"] as? String ?? "")
                var qLegend: [(String, NSColor, Bool)] = [
                    (baseLegendTitle, accent, false)
                ]
                if hasRough {
                    qLegend.append((roughLabel, Design.GlassIconTone.amber.color, true))
                }
                setStyledChartLegend(qLegend)
                chartView.mode = mapped.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .line(points: mapped, tint: accent, refLine: nil, targetZoneMin: nil, axisFormat: useTokenFallback ? .tokens : .currency)
            } else {
                let valid = intVal(data, "valid_cycle_count")
                restingHero = ("\(valid) / 2", L10n.t("insights.quota_value.cycles_unit", fallback: "个周期"), Design.GlassIconTone.amber.color)
                applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
                setChartLegend(nil, fallbackText: L10n.t("insights.ui.detail.footer_note", fallback: "基于本地账本核算"))

                var previewLine: String? = nil
                if let preview = data["preview_point"] as? [String: Any] {
                    let pool = preview["pool_display_name"] as? String ?? ""
                    let dt = preview["date_label"] as? String ?? ""
                    let usd = (preview["implied_full_usd"] as? NSNumber)?.doubleValue
                    let usdStr = usd.map { Self.formatCompactUsd($0) } ?? ""
                    let usedPct = intVal(preview, "max_used_pct")
                    let pieces = [dt, pool, usdStr, usedPct > 0 ? "\(usedPct)%" : ""].filter { !$0.isEmpty }
                    if !pieces.isEmpty { previewLine = pieces.joined(separator: " · ") }
                }
                chartView.mode = .calibrationProgress(
                    current: valid,
                    target: 2,
                    title: L10n.t("insights.ui.quota.calibration_title", fallback: "自动校准周期价值中"),
                    subtitle: L10n.t("insights.ui.quota.calibration_subtitle", fallback: "单周期配额消耗满 10% 时自动静默记录快照；满 2 个有效周期后解锁满额价值曲线，零额外请求。"),
                    tint: Design.GlassIconTone.amber.color,
                    previewLine: previewLine
                )
            }

        case "compute_value":
            let buckets = data["buckets"] as? [[String: Any]] ?? []
            let savePct = doubleVal(data, "cache_save_pct")
            let coverage = data["pricing_coverage"] as? String ?? ""
            if coverage == "partial" {
                let pct = intVal(data, "priced_token_pct")
                setContextNote(L10n.t("insights.ui.chart.partial_pricing_note", ["pct": "\(pct)"], fallback: "含未定价模型（已计价覆盖 \(pct)% Token）"))
            }

            if coverage == "unpriced" || coverage == "empty" {
                restingHero = (basePrimary, basePill, accent)
                applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
                setChartLegend(nil, fallbackText: card["summary_line"] as? String ?? "")
                chartView.mode = .empty(message: card["summary_line"] as? String ?? L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
            } else if subModeIndex == 2, let cb = data["cost_breakdown"] as? [String: Any], (cb["has_breakdown"] as? Bool) == true {
                restingHero = (basePrimary, basePill, accent)
                applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
                let outUsd = max(0, doubleVal(cb, "output_usd"))
                let inUsd = max(0, doubleVal(cb, "input_usd"))
                let cwUsd = max(0, doubleVal(cb, "cache_write_usd"))
                let crUsd = max(0, doubleVal(cb, "cache_read_usd"))
                let totalUsd = max(0.0001, outUsd + inUsd + cwUsd + crUsd)
                let rows: [(String, Double, NSColor)] = [
                    (L10n.t("insights.ui.micro.output_tokens", fallback: "模型输出"), outUsd, Design.GlassIconTone.indigo.color),
                    (L10n.t("insights.ui.micro.uncached_input", fallback: "新增输入"), inUsd, Design.GlassIconTone.blue.color),
                    (L10n.t("insights.ui.micro.cache_write", fallback: "缓存写入"), cwUsd, Design.GlassIconTone.amber.color),
                    (L10n.t("insights.ui.micro.cached_read", fallback: "缓存命中"), crUsd, Design.GlassIconTone.teal.color)
                ]
                let slices = rows.map { name, usd, color -> InsightDetailChartCanvasView.DonutSliceItem in
                    let pct = (usd / totalUsd) * 100.0
                    let right = "\(Self.formatCompactUsd(usd)) · \(String(format: "%.1f%%", pct))"
                    let hover = InsightChartHoverPayload(
                        primaryValue: Self.formatCompactUsd(usd),
                        secondaryPill: String(format: "%.1f%%", pct),
                        contextLine: "\(name) · \(L10n.t("insights.ui.chart.net_spend", fallback: "净等效花费"))"
                    )
                    return InsightDetailChartCanvasView.DonutSliceItem(
                        label: name,
                        sharePct: pct,
                        rightText: right,
                        detail: "",
                        color: color,
                        hover: hover
                    )
                }
                setChartLegend(nil, fallbackText: L10n.t("insights.ui.chart.cost_anatomy_hint", fallback: "按净等效花费构成拆解 · 悬浮查看单项占比"))
                chartView.mode = .donutBreakdown(
                    centerValue: Self.formatCompactUsd(totalUsd),
                    centerLabel: L10n.t("insights.ui.chart.donut_total_spend", fallback: "净花费"),
                    items: slices,
                    showOtherSlice: false
                )
            } else if subModeIndex == 1 {
                let pricingCoverage = data["pricing_coverage"] as? String ?? ""
                let hasValidSaveBucket = buckets.contains { b in
                    let ps = b["pricing_status"] as? String ?? ""
                    return ps != "unpriced" && ps != "empty" && !(b["save_pct"] is NSNull)
                }
                let hasSavePct = pricingCoverage != "unpriced" && pricingCoverage != "empty" && hasValidSaveBucket
                restingHero = (hasSavePct ? String(format: "%.1f%%", savePct) : "—", basePill, accent)
                applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
                let netLbl = L10n.t("insights.ui.chart.net_spend", fallback: "净等效花费")
                let grossLbl = L10n.t("insights.ui.chart.gross_value", fallback: "缓存前原价")
                let savedLbl = L10n.t("insights.ui.chart.cache_saved", fallback: "缓存省下")
                let pts = buckets.compactMap { b -> (String, Double, Bool, InsightChartHoverPayload)? in
                    let pStatus = b["pricing_status"] as? String ?? ""
                    if pStatus == "unpriced" || pStatus == "empty" { return nil }
                    if b["save_pct"] is NSNull { return nil }
                    let lbl = b["label"] as? String ?? ""
                    let usd = doubleVal(b, "usd")
                    let saved = doubleVal(b, "cache_saved_usd")
                    let gross = (b["gross_usd"] as? NSNumber)?.doubleValue ?? max(0, usd + saved)
                    let pct = (b["save_pct"] as? NSNumber)?.doubleValue ?? (gross > 0 ? (saved / gross) * 100.0 : 0)
                    let hover = InsightChartHoverPayload(
                        primaryValue: String(format: "%.1f%%", pct),
                        secondaryPill: "\(savedLbl) \(Self.formatCompactUsd(saved))",
                        contextLine: "\(lbl) · \(netLbl) \(Self.formatCompactUsd(usd)) / \(grossLbl) \(Self.formatCompactUsd(gross))"
                    )
                    return (lbl, pct, false, hover)
                }
                let minPct = pts.map(\.1).min() ?? 0
                let minAxis = minPct < 0 ? floor(minPct / 20.0) * 20.0 : 0
                setChartLegend([(L10n.t("insights.ui.chart.save_rate", fallback: "降本率"), accent)])
                chartView.mode = pts.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .line(
                        points: pts,
                        tint: accent,
                        refLine: nil,
                        targetZoneMin: nil,
                        axisFormat: .percent,
                        minValue: minAxis
                    )
            } else {
                let heroPill = savePct > 0 && !basePill.isEmpty
                    ? "\(basePill) · -\(String(format: "%.1f", savePct))%"
                    : basePill
                restingHero = (basePrimary, heroPill, accent)
                applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
                let netLbl = L10n.t("insights.ui.chart.net_spend", fallback: "净等效花费")
                let savedLbl = L10n.t("insights.ui.chart.cache_saved", fallback: "缓存省下")
                let grossLbl = L10n.t("insights.ui.chart.gross_value", fallback: "缓存前原价")
                let unpricedLbl = L10n.t("insights.compute_value.unpriced", fallback: "未计价")
                let unpricedGapLbl = L10n.t("insights.ui.chart.unpriced_gap", fallback: "未计价缺口")
                let items = buckets.map { b -> (String, Double, Double, Bool, InsightChartHoverPayload) in
                    let lbl = b["label"] as? String ?? ""
                    let isUnpriced = (b["pricing_status"] as? String) == "unpriced"
                    if isUnpriced {
                        let hover = InsightChartHoverPayload(
                            primaryValue: unpricedLbl,
                            secondaryPill: nil,
                            contextLine: "\(lbl) · \(unpricedGapLbl)"
                        )
                        return (lbl, 0, 0, true, hover)
                    }
                    let usd = doubleVal(b, "usd")
                    let saved = doubleVal(b, "cache_saved_usd")
                    let gross = (b["gross_usd"] as? NSNumber)?.doubleValue ?? max(0, usd + saved)
                    let pct = gross > 0 ? (saved / gross) * 100.0 : 0
                    let pillStr = saved > 0 ? "\(savedLbl) \(Self.formatCompactUsd(saved)) (-\(String(format: "%.0f", pct))%)" : nil
                    let hover = InsightChartHoverPayload(
                        primaryValue: Self.formatCompactUsd(usd),
                        secondaryPill: pillStr,
                        contextLine: "\(lbl) · \(grossLbl) \(Self.formatCompactUsd(gross))"
                    )
                    return (lbl, usd, saved, false, hover)
                }
                let hasUnpriced = items.contains(where: { $0.3 })
                var computeLegend: [(String, NSColor, Bool)] = [
                    (netLbl, Design.GlassIconTone.blue.color, false),
                    (savedLbl, Design.dynamicAlpha(Design.GlassIconTone.emerald.color, 0.72, 0.72), false)
                ]
                if hasUnpriced {
                    computeLegend.append((unpricedGapLbl, Design.secondary, true))
                }
                setStyledChartLegend(computeLegend)
                chartView.mode = items.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .stackedBars(
                        items: items,
                        primaryTint: Design.GlassIconTone.blue.color,
                        secondaryTint: Design.GlassIconTone.emerald.color,
                        axisFormat: .currency
                    )
            }

        case "model_mix":
            restingHero = (basePrimary, basePill, accent)
            applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
            let palette: [NSColor] = [
                Design.GlassIconTone.indigo.color,
                Design.GlassIconTone.emerald.color,
                Design.GlassIconTone.blue.color,
                Design.GlassIconTone.amber.color,
                Design.GlassIconTone.teal.color,
                Design.GlassIconTone.slate.color
            ]
            if subModeIndex == 0 {
                let rawBuckets = data["trend_buckets"] as? [[String: Any]] ?? []
                // E12: Match Windows detail view with suffix(16) and respect backend has_other_trend_series flag
                let trendBuckets = Array(rawBuckets.filter { ($0["is_empty"] as? Bool) != true }.suffix(16))
                let trendModels = Array((data["trend_models"] as? [String] ?? []).prefix(4))
                let labelMap = data["trend_model_labels"] as? [String: String] ?? [:]
                let shortMap = data["trend_model_short_labels"] as? [String: String] ?? [:]
                let displayNames: [String] = trendModels.map { key in
                    if let s = shortMap[key], !s.isEmpty { return s }
                    if let mapped = labelMap[key], !mapped.isEmpty { return mapped }
                    return key
                }
                let labels = trendBuckets.map { $0["label"] as? String ?? "" }
                var seriesList: [(name: String, color: NSColor, values: [Double])] = trendModels.enumerated().map { idx, key in
                    let vals = trendBuckets.map { b -> Double in
                        let shares = b["shares"] as? [String: Any] ?? [:]
                        return max(0, min(100, doubleVal(shares, key)))
                    }
                    return (displayNames[idx], palette[idx % palette.count], vals)
                }
                let otherVals = trendBuckets.map { b -> Double in
                    let shares = b["shares"] as? [String: Any] ?? [:]
                    if let explicit = shares["__other__"] as? NSNumber { return max(0, explicit.doubleValue) }
                    let sum = trendModels.reduce(0.0) { $0 + max(0, doubleVal(shares, $1)) }
                    return max(0, 100.0 - sum)
                }
                let hasOtherFlag = (data["has_other_trend_series"] as? Bool) == true
                if hasOtherFlag || (otherVals.max() ?? 0) > 1.5 {
                    seriesList.append((
                        L10n.t("insights.ui.chart.other_models", fallback: "其他"),
                        Design.dynamicAlpha(Design.GlassIconTone.slate.color, 0.58, 0.58),
                        otherVals
                    ))
                }
                let hovers: [InsightChartHoverPayload] = trendBuckets.enumerated().map { bIdx, b in
                    let lbl = b["label"] as? String ?? ""
                    let ranked = seriesList.map { s in
                        (s.name, s.values.indices.contains(bIdx) ? s.values[bIdx] : 0)
                    }.filter { $0.1 > 0.4 }.sorted { $0.1 > $1.1 }
                    let topName = ranked.first?.0 ?? basePrimary
                    let topShare = ranked.first?.1 ?? 0
                    let breakdown = ranked.prefix(3).map { "\($0.0) \(String(format: "%.0f%%", $0.1))" }
                    return InsightChartHoverPayload(
                        primaryValue: topName,
                        secondaryPill: String(format: "%.1f%%", topShare),
                        contextLine: "\(lbl) · \(breakdown.joined(separator: " · "))"
                    )
                }
                setChartLegend(seriesList.map { ($0.name, $0.color) })
                chartView.mode = labels.isEmpty || seriesList.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .stackedArea(labels: labels, series: seriesList, hovers: hovers)
            } else if subModeIndex == 2 {
                let models = data["top_models"] as? [[String: Any]] ?? []
                var colorByModel: [String: NSColor] = [:]
                for (idx, m) in models.prefix(5).enumerated() {
                    let c = palette[idx % palette.count]
                    if let key = m["model"] as? String { colorByModel[key] = c }
                    if let dn = m["display_name"] as? String { colorByModel[dn] = c }
                }
                let handoffs = data["handoff_pairs"] as? [[String: Any]] ?? []
                let flowItems: [InsightDetailChartCanvasView.HandoffFlowItem] = handoffs.prefix(4).compactMap { h in
                    let fromKey = h["from_model"] as? String ?? ""
                    let toKey = h["to_model"] as? String ?? ""
                    let fromName = (h["from_display_name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fromKey
                    let toName = (h["to_display_name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? toKey
                    let count = intVal(h, "count")
                    let sharePct = doubleVal(h, "share_pct")
                    guard !fromName.isEmpty, !toName.isEmpty, count > 0 else { return nil }
                    let fCol = colorByModel[fromKey] ?? colorByModel[fromName] ?? Design.GlassIconTone.indigo.color
                    let tCol = colorByModel[toKey] ?? colorByModel[toName] ?? Design.GlassIconTone.emerald.color
                    let countLbl = L10n.t("insights.ui.chart.handoff_count", ["count": "\(count)"], fallback: "\(count) 次切换")
                    let shareLbl = sharePct > 0.5
                        ? L10n.t("insights.ui.chart.handoff_share", ["pct": "\(Int(round(sharePct)))"], fallback: "占接力 \(Int(round(sharePct)))%")
                        : nil
                    let hover = InsightChartHoverPayload(
                        primaryValue: "\(count)×",
                        secondaryPill: shareLbl,
                        contextLine: "\(fromName) → \(toName) · \(countLbl)"
                    )
                    return InsightDetailChartCanvasView.HandoffFlowItem(
                        fromName: fromName,
                        toName: toName,
                        fromColor: fCol,
                        toColor: tCol,
                        count: count,
                        sharePct: sharePct,
                        hover: hover
                    )
                }
                setChartLegend(nil, fallbackText: L10n.t("insights.ui.chart.handoff_heading", fallback: "常见会话内模型接力"))
                chartView.mode = flowItems.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .handoffFlow(items: flowItems)
            } else {
                let models = data["top_models"] as? [[String: Any]] ?? []
                let slices = models.prefix(5).enumerated().map { idx, m -> InsightDetailChartCanvasView.DonutSliceItem in
                    let name = m["display_name"] as? String ?? (m["model"] as? String ?? "")
                    let share = doubleVal(m, "share_pct")
                    let reqs = intVal(m, "requests")
                    let usd = doubleVal(m, "usd")
                    let callsText = L10n.t("insights.ui.chart.calls_unit", ["count": "\(reqs)"], fallback: "\(reqs) 次调用")
                    let role = (m["role_label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let deepPct = (m["deep_thinking_share_pct"] as? NSNumber)?.doubleValue
                    var ctxParts = [callsText]
                    if let deepPct {
                        ctxParts.append("\(L10n.t("insights.ui.chart.deep_effort", fallback: "深度思考 (H/XH/MAX)")) \(Int(round(deepPct)))%")
                    }
                    if !role.isEmpty { ctxParts.append(role) }
                    if usd > 0 { ctxParts.append(Self.formatCompactUsd(usd)) }
                    let hover = InsightChartHoverPayload(
                        primaryValue: String(format: "%.1f%%", share),
                        secondaryPill: name,
                        contextLine: ctxParts.joined(separator: " · ")
                    )
                    let rightStr = "\(String(format: "%.1f%%", share)) · \(callsText)"
                    return InsightDetailChartCanvasView.DonutSliceItem(
                        label: name,
                        sharePct: share,
                        rightText: rightStr,
                        detail: "",
                        color: palette[idx % palette.count],
                        hover: hover
                    )
                }
                let topShareVal = slices.first.map { String(format: "%.0f%%", $0.sharePct) } ?? "—"
                setChartLegend(nil, fallbackText: L10n.t("insights.ui.chart.model_mix_hint", fallback: "按模型消耗占比排序 · 悬浮查看单模型思考档与调用明细"))
                chartView.mode = slices.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .donutBreakdown(
                        centerValue: topShareVal,
                        centerLabel: L10n.t("insights.ui.chart.donut_top_share", fallback: "主力占比"),
                        items: slices,
                        showOtherSlice: true
                    )
            }

        case "cache_hit":
            restingHero = (basePrimary, basePill, accent)
            applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
            let freshMintTeal = Design.color(0x12A594, 0x36D3BA)
            if subModeIndex == 2 {
                let psBuckets = data["prompt_size_buckets"] as? [[String: Any]] ?? []
                let psLabels: [String: String] = [
                    "le_32k": "≤32K",
                    "32k_100k": "32–100K",
                    "100k_200k": "100–200K",
                    "gt_200k": ">200K"
                ]
                let psAlphas: [CGFloat] = [0.60, 0.74, 0.87, 0.98]
                let items: [(String, String?, Double, String, NSColor, InsightChartHoverPayload)] = psBuckets.enumerated().map { idx, b in
                    let id = b["id"] as? String ?? ""
                    let lbl = psLabels[id] ?? id
                    let share = doubleVal(b, "share_pct")
                    let reqs = intVal(b, "requests")
                    let toks = doubleVal(b, "tokens")
                    let hitRateOpt = (b["hit_rate_pct"] as? NSNumber)?.doubleValue
                    let hitRate = hitRateOpt ?? 0.0
                    let topText = hitRateOpt.map { String(format: "%.1f%%", $0) } ?? "—"
                    let shareSub = reqs > 0
                        ? (L10n.shared.isEnglish ? String(format: "%.0f%% calls", share) : String(format: "占 %.0f%%", share))
                        : "0%"
                    let callsText = L10n.t("insights.ui.chart.calls_unit", ["count": "\(reqs)"], fallback: "\(reqs) 次调用")
                    let tokPart = toks > 0 ? " · \(Self.formatCompactTokens(toks)) Tokens" : ""
                    let hover = InsightChartHoverPayload(
                        primaryValue: topText,
                        secondaryPill: "\(callsText) · \(String(format: "%.1f%%", share))",
                        contextLine: "\(lbl)\(tokPart)"
                    )
                    let a = psAlphas[min(idx, psAlphas.count - 1)]
                    let barColor = reqs > 0 ? Design.dynamicAlpha(freshMintTeal, a, min(1.0, a + 0.04)) : Design.track
                    return (lbl, shareSub, hitRate, topText, barColor, hover)
                }
                setChartLegend([(
                    L10n.t("insights.ui.chart.prompt_size_hit_hint", fallback: "按单次上下文输入长度统计缓存命中率"),
                    freshMintTeal
                )])
                chartView.mode = items.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .distributionBars(items: items, fixedMaxPct: 100.0, footerRail: nil)
            } else if subModeIndex == 1 {
                let byModel = Array((data["by_model"] as? [[String: Any]] ?? []).prefix(5))
                let cLbl = L10n.t("insights.ui.micro.cached_read", fallback: "缓存命中")
                let wLbl = L10n.t("insights.ui.micro.cache_write", fallback: "缓存写入")
                let uLbl = L10n.t("insights.ui.chart.uncached_track", fallback: "未命中输入")
                let hasAnyWrite = byModel.contains { doubleVal($0, "write_share_pct") >= 0.5 }
                let softAmber = Design.color(0xE59A3B, 0xF5B95B)
                let items: [InsightDetailChartCanvasView.VerticalStackedColumnItem] = byModel.map { m in
                    let fullName = m["display_name"] as? String ?? ""
                    let shortName = (m["short_name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fullName
                    let rate = doubleVal(m, "hit_rate_pct")
                    let writePct = doubleVal(m, "write_share_pct")
                    let uncachedPct = doubleVal(m, "uncached_share_pct")
                    let reqs = intVal(m, "requests")
                    let lowSample = (m["low_sample"] as? Bool) == true
                    var segs: [(Double, NSColor)] = [(rate, freshMintTeal)]
                    if writePct >= 0.5 {
                        segs.append((writePct, softAmber.withAlphaComponent(0.86)))
                    }
                    let reqStr = reqs > 0 ? " · \(L10n.t("insights.ui.chart.calls_unit", ["count": "\(reqs)"], fallback: "\(reqs) 次调用"))" : ""
                    let ctx: String
                    if writePct >= 0.5 {
                        ctx = "\(cLbl) \(String(format: "%.1f%%", rate)) · \(wLbl) \(String(format: "%.1f%%", writePct)) · \(uLbl) \(String(format: "%.1f%%", uncachedPct))\(reqStr)"
                    } else {
                        ctx = "\(cLbl) \(String(format: "%.1f%%", rate)) · \(uLbl) \(String(format: "%.1f%%", uncachedPct))\(reqStr)"
                    }
                    let hover = InsightChartHoverPayload(
                        primaryValue: String(format: "%.1f%%", rate),
                        secondaryPill: fullName,
                        contextLine: ctx
                    )
                    return InsightDetailChartCanvasView.VerticalStackedColumnItem(
                        label: shortName,
                        topText: String(format: "%.1f%%", rate),
                        segments: segs,
                        muted: lowSample,
                        hover: hover
                    )
                }
                var legendItems: [(String, NSColor)] = [(cLbl, freshMintTeal)]
                if hasAnyWrite {
                    legendItems.append((wLbl, softAmber))
                }
                legendItems.append((uLbl, Design.track))
                setChartLegend(legendItems)
                chartView.mode = items.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .verticalStackedColumns(items: items, refPct: nil)
            } else {
                let buckets = data["buckets"] as? [[String: Any]] ?? []
                let hitLbl = L10n.t("insights.ui.chart.hit_rate", fallback: "命中率")
                let pts = buckets.map { b -> (String, Double, Bool, InsightChartHoverPayload) in
                    let lbl = b["label"] as? String ?? ""
                    let rate = doubleVal(b, "hit_rate_pct")
                    let cached = doubleVal(b, "cached_tokens")
                    let reqs = intVal(b, "requests")
                    let lowSample = (b["low_sample"] as? Bool) == true
                    let reqText = reqs > 0 ? L10n.t("insights.ui.chart.calls_unit", ["count": "\(reqs)"], fallback: "\(reqs) 次调用") : ""
                    let ctx = reqText.isEmpty ? lbl : "\(lbl) · \(reqText)"
                    let hover = InsightChartHoverPayload(
                        primaryValue: String(format: "%.1f%%", rate),
                        secondaryPill: cached > 0 ? "\(Self.formatCompactTokens(cached)) Tokens" : nil,
                        contextLine: ctx
                    )
                    return (lbl, rate, lowSample, hover)
                }
                let minRate = pts.map(\.1).min() ?? 0
                let adaptiveMin: Double = minRate >= 50.0 ? 50.0 : 0.0
                setChartLegend([
                    (hitLbl, accent)
                ])
                chartView.mode = pts.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .line(
                        points: pts,
                        tint: accent,
                        refLine: nil,
                        targetZoneMin: nil,
                        axisFormat: .percent,
                        minValue: adaptiveMin
                    )
            }

        case "coding_rhythm":
            restingHero = (basePrimary, baseBadge.isEmpty ? basePill : baseBadge, accent)
            applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)

            if subModeIndex == 2 {
                let rawDaily = data["daily"] as? [[String: Any]] ?? []
                let days = rawDaily.compactMap { d -> (String, Int, Double)? in
                    guard let iso = d["date"] as? String, !iso.isEmpty else { return nil }
                    return (iso, intVal(d, "requests"), doubleVal(d, "tokens"))
                }
                setHeatmapLegend(
                    tint: accent,
                    lowLabel: L10n.t("insights.ui.chart.low_activity", fallback: "低"),
                    highLabel: L10n.t("insights.ui.chart.high_activity", fallback: "高")
                )
                chartView.mode = days.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .activityCalendar(days: days, tint: accent)
            } else if subModeIndex == 1 {
                let hourly = (data["hourly_requests"] as? [NSNumber])?.map(\.doubleValue) ?? []
                let peakHr = (data["peak_hour"] as? NSNumber)?.intValue
                var peakSet = Set<Int>()
                if let peakHr {
                    for hr in 0..<hourly.count where hourly[hr] > 0 {
                        let dist = min(abs(hr - peakHr), 24 - abs(hr - peakHr))
                        if dist <= 1 { peakSet.insert(hr) }
                    }
                }
                let items = hourly.enumerated().map { hr, val -> (String, Double, InsightChartHoverPayload) in
                    let count = Int(val)
                    let hover = InsightChartHoverPayload(
                        primaryValue: "\(count)",
                        secondaryPill: L10n.t("insights.ui.chart.calls_unit", ["count": "\(count)"], fallback: "\(count) 次调用"),
                        contextLine: String(format: "%02d:00–%02d:00", hr, (hr + 1) % 24)
                    )
                    return (String(format: "%02d", hr), val, hover)
                }
                setChartLegend([
                    (L10n.t("insights.ui.sub.hourly", fallback: "24h 节律"), accent)
                ])
                chartView.mode = items.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .bars(items: items, tint: accent, axisFormat: .integer, highlightIndices: peakSet)
            } else {
                let rawMatrix = data["heatmap_requests"] as? [[NSNumber]] ?? []
                let matrix = rawMatrix.map { $0.map(\.intValue) }
                setHeatmapLegend(
                    tint: accent,
                    lowLabel: L10n.t("insights.ui.chart.low_activity", fallback: "低"),
                    highLabel: L10n.t("insights.ui.chart.high_activity", fallback: "高")
                )
                chartView.mode = matrix.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .heatmap(matrix: matrix, tint: accent)
            }

        case "token_velocity":
            let isTtft = (subModeIndex == 2)
            let ttftVal = (data["median_ttft_sec"] as? NSNumber)?.doubleValue
            let p90TtftVal = (data["p90_ttft_sec"] as? NSNumber)?.doubleValue
            if isTtft, let ttftVal {
                let pill = p90TtftVal.map { "\(L10n.t("insights.ui.chart.ttft_p90", fallback: "P90 首字")) \(String(format: "%.2fs", $0))" }
                    ?? L10n.t("insights.ui.chart.ttft_median", fallback: "中位首字 (P50)")
                restingHero = (String(format: "%.2fs", ttftVal), pill, accent)
            } else {
                restingHero = (basePrimary, basePill, accent)
            }
            applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)

            if subModeIndex == 0 {
                let byModel = data["by_model"] as? [[String: Any]] ?? []
                let scatterPalette: [NSColor] = [
                    Design.GlassIconTone.blue.color,
                    Design.GlassIconTone.indigo.color,
                    Design.GlassIconTone.emerald.color,
                    Design.color(0x12A594, 0x36D3BA),
                    Design.GlassIconTone.amber.color,
                    Design.purple,
                    Design.color(0xD95B7A, 0xF47B97),
                    Design.GlassIconTone.slate.color
                ]
                let scatterPts: [InsightDetailChartCanvasView.VelocityScatterPoint] = byModel.prefix(8).enumerated().compactMap { idx, m in
                    guard let tps = (m["avg_tps"] as? NSNumber)?.doubleValue,
                          let ttft = (m["median_ttft_sec"] as? NSNumber)?.doubleValue,
                          tps > 0, ttft > 0 else { return nil }
                    let fullName = m["display_name"] as? String ?? ""
                    let shortName = (m["short_name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fullName
                    let p90 = (m["p90_ttft_sec"] as? NSNumber)?.doubleValue
                    let samples = max(1, intVal(m, "sample_count", fallback: 1))
                    var ctxParts = [fullName, "\(L10n.t("insights.ui.chart.ttft_median", fallback: "中位首字 (P50)")) \(String(format: "%.2fs", ttft))"]
                    if let p90 { ctxParts.append("\(L10n.t("insights.ui.chart.ttft_p90", fallback: "P90 首字")) \(String(format: "%.2fs", p90))") }
                    ctxParts.append(L10n.t("insights.ui.chart.calls_unit", ["count": "\(samples)"], fallback: "\(samples) 次调用"))
                    let hover = InsightChartHoverPayload(
                        primaryValue: String(format: "%.1f", tps),
                        secondaryPill: "tok/s",
                        contextLine: ctxParts.joined(separator: " · ")
                    )
                    return InsightDetailChartCanvasView.VelocityScatterPoint(
                        shortLabel: shortName,
                        fullLabel: fullName,
                        ttftSec: ttft,
                        tps: tps,
                        samples: samples,
                        color: scatterPalette[idx % scatterPalette.count],
                        hover: hover
                    )
                }
                if scatterPts.count >= 2 {
                    setChartLegend(nil, fallbackText: L10n.t("insights.ui.chart.velocity_scatter_hint", fallback: "横轴：首字延迟（越左越快） · 纵轴：输出速率（越高越快） · 气泡大小：样本量"))
                    chartView.mode = .velocityScatter(
                        points: scatterPts,
                        fastZoneLabel: L10n.t("insights.ui.chart.fast_zone", fallback: "快响高速")
                    )
                } else {
                    // Graceful vertical column fallback when < 2 models have both TPS & TTFT
                    let barItems: [(String, Double, InsightChartHoverPayload)] = byModel.prefix(5).compactMap { m in
                        guard let tps = (m["avg_tps"] as? NSNumber)?.doubleValue, tps > 0 else { return nil }
                        let fullName = m["display_name"] as? String ?? ""
                        let shortName = (m["short_name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fullName
                        let ttft = (m["median_ttft_sec"] as? NSNumber)?.doubleValue
                        var ctxParts = [fullName]
                        if let ttft { ctxParts.append("\(L10n.t("insights.ui.chart.ttft_median", fallback: "中位首字 (P50)")) \(String(format: "%.2fs", ttft))") }
                        let hover = InsightChartHoverPayload(
                            primaryValue: String(format: "%.1f", tps),
                            secondaryPill: "tok/s",
                            contextLine: ctxParts.joined(separator: " · ")
                        )
                        return (shortName, tps, hover)
                    }
                    setChartLegend([(L10n.t("insights.ui.chart.throughput_tps", fallback: "输出速率 (tok/s)"), accent)])
                    chartView.mode = barItems.isEmpty
                        ? .empty(message: card["summary_line"] as? String ?? "")
                        : .bars(items: barItems, tint: accent, axisFormat: .tps)
                }
            } else {
                let buckets = data["buckets"] as? [[String: Any]] ?? []
                let pts = buckets.compactMap { b -> (String, Double, Bool, InsightChartHoverPayload)? in
                    let lbl = b["label"] as? String ?? ""
                    let key = isTtft ? "median_ttft_sec" : "avg_tps"
                    guard let num = b[key] as? NSNumber, num.doubleValue > 0 else { return nil }
                    let val = num.doubleValue
                    let p90 = (b["p90_ttft_sec"] as? NSNumber)?.doubleValue
                    let ctx: String
                    if isTtft, let p90 {
                        ctx = "\(lbl) · \(L10n.t("insights.ui.chart.ttft_p90", fallback: "P90 首字")) \(String(format: "%.2fs", p90))"
                    } else {
                        ctx = "\(lbl) · \(isTtft ? L10n.t("insights.ui.chart.ttft_median", fallback: "中位首字 (P50)") : L10n.t("insights.ui.chart.throughput_tps", fallback: "输出速率 (tok/s)"))"
                    }
                    let hover = InsightChartHoverPayload(
                        primaryValue: isTtft ? String(format: "%.2fs", val) : String(format: "%.1f", val),
                        secondaryPill: isTtft ? "P50 TTFT" : "tok/s",
                        contextLine: ctx
                    )
                    return (lbl, val, false, hover)
                }
                setChartLegend([(
                    isTtft
                        ? L10n.t("insights.ui.chart.ttft_median", fallback: "中位首字 (P50)")
                        : L10n.t("insights.ui.chart.throughput_tps", fallback: "输出速率 (tok/s)"),
                    isTtft ? accent : Design.GlassIconTone.blue.color
                )])
                chartView.mode = pts.isEmpty
                    ? .empty(message: card["summary_line"] as? String ?? "")
                    : .line(
                        points: pts,
                        tint: isTtft ? accent : Design.GlassIconTone.blue.color,
                        refLine: nil,
                        targetZoneMin: nil,
                        axisFormat: isTtft ? .seconds : .tps
                    )
            }

        case "session_depth":
            let byModel = data["by_model"] as? [[String: Any]] ?? []
            let topTasks = data["top_tasks"] as? [[String: Any]] ?? []
            var subKeys = ["depth_distribution"]
            if !byModel.isEmpty { subKeys.append("depth_by_model") }
            if !topTasks.isEmpty { subKeys.append("longest_tasks") }
            let activeKey = subModeIndex < subKeys.count ? subKeys[subModeIndex] : "depth_distribution"

            func formatTaskDur(_ sec: Double) -> String {
                guard sec.isFinite && sec > 0 else { return "—" }
                if sec < 1 { return "<1s" }
                let rounded = Int(round(sec))
                if rounded < 60 { return "\(rounded)s" }
                let h = rounded / 3600
                let m = (rounded % 3600) / 60
                let s = rounded % 60
                if h > 0 { return m > 0 ? "\(h)h \(m)m" : "\(h)h" }
                return s > 0 ? "\(m)m \(s)s" : "\(m)m"
            }

            if activeKey == "longest_tasks" {
                let topDur = topTasks.first.map { doubleVal($0, "duration_sec") } ?? 0
                let topDurStr = formatTaskDur(topDur)
                restingHero = (topDurStr, L10n.t("insights.ui.sub.longest_tasks", fallback: "最长任务"), accent)
                applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
                let maxDur = max(1.0, topTasks.prefix(5).map { doubleVal($0, "duration_sec") }.max() ?? 1.0)
                let items: [(String, Double, String, NSColor, InsightChartHoverPayload)] = topTasks.prefix(5).enumerated().map { idx, t in
                    let dur = doubleVal(t, "duration_sec")
                    let durStr = formatTaskDur(dur)
                    let steps = intVal(t, "llm_steps")
                    let tools = intVal(t, "tool_calls")
                    let tokens = doubleVal(t, "tokens")
                    let dateRaw = t["date"] as? String ?? ""
                    let shortDate = dateRaw.count >= 10 ? String(dateRaw.dropFirst(5)) : dateRaw
                    let model = t["top_model"] as? String ?? ""
                    let label = shortDate.isEmpty ? model : (model.isEmpty ? shortDate : "\(shortDate) · \(model)")
                    let stepsText = L10n.t("insights.ui.chart.steps_unit", ["count": "\(steps)"], fallback: "\(steps) 步")
                    let rightText = "\(durStr) · \(stepsText)"
                    var ctxParts: [String] = []
                    if !dateRaw.isEmpty { ctxParts.append(dateRaw) }
                    if !model.isEmpty { ctxParts.append(model) }
                    ctxParts.append(stepsText)
                    if tools > 0 {
                        ctxParts.append(L10n.t("insights.ui.chart.tools_unit", ["count": "\(tools)"], fallback: "\(tools) 次工具"))
                    }
                    if tokens > 0 {
                        ctxParts.append(Self.formatCompactTokens(tokens))
                    }
                    let sharePct = (dur / maxDur) * 100.0
                    let alpha: CGFloat = idx == 0 ? 0.96 : (idx == 1 ? 0.78 : 0.60)
                    let hover = InsightChartHoverPayload(
                        primaryValue: durStr,
                        secondaryPill: stepsText,
                        contextLine: ctxParts.joined(separator: " · ")
                    )
                    return (label, sharePct, rightText, Design.dynamicAlpha(accent, alpha, min(1.0, alpha + 0.04)), hover)
                }
                setChartLegend([(L10n.t("insights.ui.chart.task_active_legend", fallback: "单轮有效执行时长"), accent)])
                chartView.mode = items.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .horizontalBars(items: items, verticalRefPct: nil, footerRail: nil)
            } else if activeKey == "depth_by_model" {
                restingHero = (basePrimary, basePill, accent)
                applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
                let maxP90 = max(1.0, byModel.map { max(doubleVal($0, "p90_turns"), max(doubleVal($0, "median_turns"), doubleVal($0, "avg_turns"))) }.max() ?? 1.0)
                let items: [InsightDetailChartCanvasView.DumbbellRangeItem] = byModel.prefix(5).map { m in
                    let name = m["display_name"] as? String ?? (m["model"] as? String ?? "")
                    let med = doubleVal(m, "median_turns")
                    let avg = doubleVal(m, "avg_turns")
                    let p50 = med > 0 ? med : avg
                    let p90 = max(p50, doubleVal(m, "p90_turns"))
                    let sess = intVal(m, "sessions")
                    let stepsText = L10n.t("insights.ui.chart.steps_unit", ["count": String(format: "%.1f", p50)], fallback: "\(String(format: "%.1f", p50)) 步")
                    let sessText = L10n.t("insights.ui.chart.sessions_unit", ["count": "\(sess)"], fallback: "\(sess) 场会话")
                    let rightText = p90 > p50 + 0.4
                        ? "P50 \(Int(round(p50))) · P90 \(Int(round(p90)))"
                        : "\(stepsText)"
                    let hover = InsightChartHoverPayload(
                        primaryValue: stepsText,
                        secondaryPill: sessText,
                        contextLine: "\(name) · P50 \(Int(round(p50))) · P90 \(L10n.t("insights.ui.chart.steps_unit", ["count": "\(Int(round(p90)))"], fallback: "\(Int(round(p90))) 步"))"
                    )
                    return InsightDetailChartCanvasView.DumbbellRangeItem(
                        label: name,
                        p50: p50,
                        p90: p90,
                        rightText: rightText,
                        tint: accent,
                        hover: hover
                    )
                }
                setStyledChartLegend([
                    (L10n.t("insights.ui.chart.deep_range_p50", fallback: "中位步数 (P50)"), accent, false),
                    (L10n.t("insights.ui.chart.deep_range_p90", fallback: "深潜上限 (P90)"), accent, true)
                ])
                let unitSuffix = L10n.shared.isEnglish ? "" : "步"
                chartView.mode = items.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .dumbbellRange(items: items, maxAxisValue: maxP90, unitSuffix: unitSuffix)
            } else {
                restingHero = (basePrimary, basePill, accent)
                applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
                let dist = data["distribution"] as? [[String: Any]] ?? []
                let totalSessions = dist.reduce(0) { $0 + intVal($1, "sessions") }
                let purpleAlphas: [CGFloat] = [0.30, 0.52, 0.76, 0.96]
                let items: [(String, String?, Double, String, NSColor, InsightChartHoverPayload)] = totalSessions > 0
                    ? dist.enumerated().map { idx, d in
                        let id = d["id"] as? String ?? ""
                        let rangeLbl = (d["range_label"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                            ?? L10n.t("insights.session_depth.bucket.\(id).range", fallback: id)
                        let bucketLbl = (d["label"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                            ?? L10n.t("insights.session_depth.bucket.\(id).label", fallback: id)
                        let share = doubleVal(d, "share_pct")
                        let count = intVal(d, "sessions")
                        let hover = InsightChartHoverPayload(
                            primaryValue: String(format: "%.1f%%", share),
                            secondaryPill: L10n.t("insights.ui.chart.sessions_unit", ["count": "\(count)"], fallback: "\(count) 场会话"),
                            contextLine: "\(bucketLbl) · \(rangeLbl)"
                        )
                        let alpha = purpleAlphas[min(idx, purpleAlphas.count - 1)]
                        return (rangeLbl, nil, share, String(format: "%.1f%%", share), Design.dynamicAlpha(accent, alpha, min(1.0, alpha + 0.06)), hover)
                    }
                    : []
                let env = data["environment_share"] as? [String: Any] ?? [:]
                let localPct = doubleVal(env, "local_share_pct")
                let sshPct = doubleVal(env, "ssh_share_pct")
                let activeSsh = (env["has_ssh"] as? Bool) == true && sshPct > 0.05
                let rail: (String, String, Double, NSColor, NSColor)? = activeSsh ? (
                    "\(L10n.t("insights.ui.micro.local", fallback: "本机")) \(Int(round(localPct)))%",
                    "\(L10n.t("insights.ui.micro.ssh_remote", fallback: "SSH 远端")) \(Int(round(sshPct)))%",
                    (localPct == 0 && sshPct == 0) ? 100 : localPct,
                    Design.GlassIconTone.blue.color,
                    accent
                ) : nil
                setChartLegend([(L10n.t("insights.ui.sub.depth_distribution", fallback: "步数分布"), accent)])
                chartView.mode = items.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .distributionBars(items: items, fixedMaxPct: nil, footerRail: rail)
            }

        case "dev_profile":
            let status = data["status"] as? String ?? "ready"
            let calibrating = (status == "calibrating")
            let pillText = calibrating
                ? L10n.t("insights.ui.status.calibrating", fallback: "校准中")
                : baseBadge
            let heroTint = calibrating ? Design.GlassIconTone.amber.color : accent
            restingHero = (basePrimary, pillText, heroTint)
            applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
            let tagline = (data["archetype_tagline"] as? String) ?? (card["summary_line"] as? String ?? "")
            setChartLegend(nil, fallbackText: tagline)

            let dims = data["dimensions"] as? [[String: Any]] ?? []
            let colors: [NSColor] = [
                Design.GlassIconTone.teal.color,
                Design.GlassIconTone.indigo.color,
                Design.purple,
                Design.GlassIconTone.blue.color,
                Design.GlassIconTone.emerald.color
            ]
            let items: [InsightDetailChartCanvasView.RadarDimensionItem] = dims.prefix(5).enumerated().map { idx, d in
                let fullLbl = d["label"] as? String ?? ""
                let shortLbl = (d["axis_short_label"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fullLbl
                let score = doubleVal(d, "score_pct")
                let valLbl = d["value_label"] as? String ?? ""
                let detail = d["detail"] as? String ?? ""
                let isDriver = (d["is_archetype_driver"] as? Bool) == true
                let hover = InsightChartHoverPayload(
                    primaryValue: valLbl.isEmpty ? String(format: "%.0f%%", score) : valLbl,
                    secondaryPill: fullLbl,
                    contextLine: detail
                )
                return InsightDetailChartCanvasView.RadarDimensionItem(
                    shortLabel: shortLbl,
                    fullLabel: fullLbl,
                    scorePct: score,
                    valueText: valLbl,
                    detail: detail,
                    tint: colors[idx % colors.count],
                    isDriver: isDriver,
                    hover: hover
                )
            }
            chartView.mode = items.isEmpty
                ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                : .radarProfile(dimensions: items, fillTint: accent, calibrating: calibrating)

        default:
            restingHero = (basePrimary, basePill, accent)
            applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
            setChartLegend(nil)
            chartView.mode = .empty(message: "")
        }

        if cardId != "quota_value" {
            updateTakeaway()
        }
    }

    @objc private func copyCardImage() {
        runCardExport(asPdf: false, toClipboard: true)
    }

    @objc private func exportPng() { runCardExport(asPdf: false, toClipboard: false) }
    @objc private func exportPdf() { runCardExport(asPdf: true, toClipboard: false) }

    func syncFromCommittedReport(card updatedCard: [String: Any], snapshotId nextSnapshotId: String?) {
        let wasAwaitingRefresh = awaitingSnapshotRefresh
        let previousSnapshotId = snapshotId
        self.card = updatedCard
        if let cleanId = nextSnapshotId, !cleanId.isEmpty {
            self.snapshotId = cleanId
        }
        if let title = updatedCard["title"] as? String, !title.isEmpty {
            sheet.title = title
        }
        let data = updatedCard["data"] as? [String: Any] ?? [:]
        if let insights = updatedCard["insights"] as? [[String: Any]], let first = insights.first {
            let t = first["title"] as? String ?? ""
            let d = first["detail"] as? String ?? ""
            takeawayStrip.configure(title: t, detail: d)
        } else {
            takeawayStrip.isHidden = true
        }
        if cardId == "dev_profile" {
            let highlights = data["highlights"] as? [[String: Any]] ?? []
            rebuildMetricsStrip(items: Array(highlights.prefix(3)), heading: nil)
        } else {
            let metricsArr = (updatedCard["metrics"] as? [[String: Any]]) ?? []
            rebuildMetricsStrip(items: Array(metricsArr.prefix(3)), heading: nil)
        }
        if let subModeSegment {
            let maxIdx = max(0, subModeSegment.segmentCount - 1)
            subModeIndex = min(max(0, subModeIndex), maxIdx)
            subModeSegment.selectedSegment = subModeIndex
        }
        renderChart()

        let hasValidSnapshot = !(self.snapshotId ?? "").isEmpty
        if wasAwaitingRefresh {
            awaitingSnapshotRefresh = false
            if !exporting {
                exportButton.isEnabled = true
                copyButton.isEnabled = true
            }
            if hasValidSnapshot {
                exportStatusLabel.textColor = Design.GlassIconTone.emerald.color
                exportStatusLabel.stringValue = L10n.t(
                    "insights.ui.export.snapshot_expired_refreshing",
                    fallback: "当前预览快照已失效，已自动刷新最新数据，请确认后再次导出"
                )
            }
        } else if previousSnapshotId == nil && hasValidSnapshot && !exporting {
            exportStatusLabel.textColor = Design.secondary
            exportStatusLabel.stringValue = defaultFooterNote()
        }
    }

    func notifySnapshotRefreshFailed(errorMessage: String) {
        guard awaitingSnapshotRefresh else { return }
        awaitingSnapshotRefresh = false
        if !exporting {
            exportButton.isEnabled = true
            copyButton.isEnabled = true
        }
        exportStatusLabel.textColor = accessibleWarningColor()
        exportStatusLabel.stringValue = errorMessage
    }

    private func runCardExport(asPdf: Bool, toClipboard: Bool) {
        guard !exporting, !awaitingSnapshotRefresh else { return }
        // A4: Preview, Copy Image, PNG, and PDF must bind to the exact same committed snapshot.
        // Never fall back to an unbound live query when opened from bootstrap cache or after expiration.
        guard let boundSnapshotId = snapshotId, !boundSnapshotId.isEmpty else {
            awaitingSnapshotRefresh = true
            exportButton.isEnabled = false
            copyButton.isEnabled = false
            exportStatusLabel.textColor = accessibleWarningColor()
            exportStatusLabel.stringValue = L10n.t(
                "insights.ui.export.snapshot_expired_refreshing",
                fallback: "当前预览快照已失效，已自动刷新最新数据，请确认后再次导出"
            )
            onRequireSnapshotRefresh?()
            return
        }
        exporting = true
        exportButton.isEnabled = false
        copyButton.isEnabled = false
        exportStatusLabel.textColor = Design.secondary
        exportStatusLabel.stringValue = L10n.t("insights.ui.export.generating", fallback: "正在生成高清矢量海报…")

        var effectiveSubMode = subModeIndex
        if cardId == "session_depth" {
            let key = currentSubTakeawayKey()
            effectiveSubMode = key == "longest_tasks" ? 2 : (key == "depth_by_model" ? 1 : 0)
        }
        var payload: [String: Any] = [
            "command": "insights_poster_svg",
            "kind": "card",
            "cardId": cardId,
            "range": range,
            "accountId": accountId,
            "environmentId": environmentId,
            "theme": activeAppTheme(),
            "showQrCode": false,
            "nickname": "",
            "subMode": effectiveSubMode,
            "snapshotId": boundSnapshotId
        ]
        if cardId == "quota_value",
           let data = card["data"] as? [String: Any],
           let series = data["series"] as? [[String: Any]],
           !series.isEmpty {
            let idx = min(max(0, subModeIndex), series.count - 1)
            if let sid = series[idx]["series_id"] as? String, !sid.isEmpty {
                payload["seriesId"] = sid
            }
        }
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, !self.isDismissed, self.sheet.isVisible else { return }
                switch result {
                case .failure(let err):
                    if (err as? BackendFailure)?.errorCode == "snapshot_expired" {
                        self.snapshotId = nil
                        self.awaitingSnapshotRefresh = true
                        self.finishExport(error: L10n.t(
                            "insights.ui.export.snapshot_expired_refreshing",
                            fallback: "当前预览快照已失效，已自动刷新最新数据，请确认后再次导出"
                        ))
                        self.onSnapshotExpired?()
                    } else {
                        self.finishExport(error: err.localizedDescription)
                    }
                case .success(let value):
                    guard let svg = value["svg"] as? String else {
                        self.finishExport(error: L10n.t("insights.ui.export.err_invalid", fallback: "海报内容为空或格式无效"))
                        return
                    }
                    let w = CGFloat((value["width"] as? NSNumber)?.doubleValue ?? 1200)
                    let h = CGFloat((value["height"] as? NSNumber)?.doubleValue ?? 760)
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
                    renderBlock { [weak self] renderResult in
                        guard let self, !self.isDismissed, self.sheet.isVisible else { return }
                        switch renderResult {
                        case .failure(let err):
                            self.finishExport(error: err.localizedDescription)
                        case .success(let data):
                            if toClipboard {
                                if PosterExportRenderer.copyPngDataToPasteboard(data) {
                                    self.finishExport(message: L10n.t("insights.ui.export.copied", fallback: "已复制到剪贴板"))
                                } else {
                                    self.finishExport(error: L10n.t("insights.ui.export.copy_failed", fallback: "复制图片失败"))
                                }
                                return
                            }
                            PosterExportRenderer.presentSavePanel(
                                window: self.sheet,
                                suggestedFilename: fileName,
                                contentType: asPdf ? .pdf : .png,
                                stateDir: self.app.state
                            ) { [weak self] saveResult in
                                guard let self, !self.isDismissed else { return }
                                switch saveResult {
                                case .failure(let err):
                                    self.finishExport(error: err.localizedDescription)
                                case .success(let url):
                                    guard let url else {
                                        self.finishExport(message: nil)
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
    }

    private func finishExport(message: String? = nil, error: String? = nil) {
        exporting = false
        let allowActions = !awaitingSnapshotRefresh
        exportButton.isEnabled = allowActions
        copyButton.isEnabled = allowActions
        if let error {
            exportStatusLabel.textColor = accessibleWarningColor()
            exportStatusLabel.stringValue = app.maskSensitiveText(error)
        } else if let message, !message.isEmpty {
            exportStatusLabel.textColor = Design.GlassIconTone.emerald.color
            exportStatusLabel.stringValue = message
        } else {
            exportStatusLabel.textColor = Design.secondary
            exportStatusLabel.stringValue = defaultFooterNote()
        }
    }
}
