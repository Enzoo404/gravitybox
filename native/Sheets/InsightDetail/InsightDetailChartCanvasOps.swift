import Cocoa
import UniformTypeIdentifiers

extension InsightDetailChartCanvasView {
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

    enum HitShape {
        case rect(NSRect)
        case circle(center: NSPoint, radius: CGFloat)
        case donutArc(center: NSPoint, innerR: CGFloat, outerR: CGFloat, startDeg: CGFloat, endDeg: CGFloat)
    }

    struct HitTarget {
        let itemIndex: Int
        let shape: HitShape
        let highlightRect: NSRect?
        let crosshairX: CGFloat?
        let hover: InsightChartHoverPayload
    }

    func chartBaseAxisColor() -> NSColor {
        designHairline(lightAlpha: 0.14, darkAlpha: 0.18)
    }

    func chartGridLineColor() -> NSColor {
        designHairline(lightAlpha: 0.08, darkAlpha: 0.11)
    }

    func startMotionTimerIfNeeded() {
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

    func stopMotionTimer() {
        motionTimer?.invalidate()
        motionTimer = nil
    }

    func stepMotion() {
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

    func resolveHit(at pt: NSPoint) -> HitTarget? {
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

    static func niceAxisMax(_ rawMax: Double, steps: Int) -> Double {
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

    static func quantileThresholds(positiveValues: [Int]) -> [Double] {
        let sorted = positiveValues.filter { $0 > 0 }.sorted()
        guard !sorted.isEmpty else { return [1, 2, 3, 4] }
        func q(_ p: Double) -> Double {
            let idx = min(sorted.count - 1, max(0, Int(floor(Double(sorted.count - 1) * p))))
            return Double(sorted[idx])
        }
        return [q(0.25), q(0.50), q(0.75), q(0.90)]
    }

    static func quantileColor(value: Int, thresholds: [Double], tint: NSColor) -> NSColor {
        guard value > 0 else { return Design.track }
        let v = Double(value)
        if v <= thresholds[0] { return tint.withAlphaComponent(0.24) }
        if v <= thresholds[1] { return tint.withAlphaComponent(0.46) }
        if v <= thresholds[2] { return tint.withAlphaComponent(0.70) }
        return tint.withAlphaComponent(0.95)
    }

    func formatAxis(_ val: Double, _ fmt: AxisFormat) -> String {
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

    func addSmoothCurve(to path: NSBezierPath, points: [NSPoint], minY: CGFloat, maxY: CGFloat, moveToFirst: Bool = true) {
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

    func drawTruncatedText(_ str: String, in rect: NSRect, attributes: [NSAttributedString.Key: Any]) {
        guard rect.width > 4, rect.height > 4 else { return }
        let para = NSMutableParagraphStyle()
        para.lineBreakMode = .byTruncatingTail
        var merged = attributes
        merged[.paragraphStyle] = para
        (str as NSString).draw(in: rect, withAttributes: merged)
    }

    static func formatCompactTokensLocal(_ count: Double) -> String {
        if count >= 1_000_000_000 { return String(format: "%.2fB", count / 1_000_000_000.0) }
        if count >= 1_000_000 { return String(format: "%.1fM", count / 1_000_000.0) }
        if count >= 1_000 { return String(format: "%.1fK", count / 1_000.0) }
        return "\(Int(round(count)))"
    }

    func drawVerticalRefLine(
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
