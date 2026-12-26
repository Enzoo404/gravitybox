import Cocoa
import QuartzCore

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
            if let areaPath = linePath.copy() as? NSBezierPath, let first = pts.first, let last = pts.last {
                areaPath.line(to: NSPoint(x: last.x, y: 1))
                areaPath.line(to: NSPoint(x: first.x, y: 1))
                areaPath.close()
                NSGradient(starting: tint.withAlphaComponent(0.20), ending: tint.withAlphaComponent(0.01))?.draw(in: areaPath, angle: 270)
            }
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
