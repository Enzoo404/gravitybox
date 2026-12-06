import Cocoa
import QuartzCore

// MARK: - Bespoke Apple-Grade Micro-Visual Canvas for 8 Insight Bento Cards
final class InsightCardVisualView: NSView {
    enum Mode {
        case empty
        case smoothCurve(values: [Double], tint: NSColor, roughIndices: Set<Int>)
        case compressionBar(grossUsd: Double, netUsd: Double, savedUsd: Double, savePct: Double, unpriced: Bool)
        case segmentedMix(segments: [(label: String, share: Double, color: NSColor)])
        case promptBulletBar(cachedPct: Double, writePct: Double, uncachedPct: Double, hitRatePct: Double, baselinePct: Double)
        case hourlyPulse(values: [Double], peakHour: Int?, tint: NSColor)
        case depthAndEnv(segments: [(Double, NSColor)], localPct: Double, sshPct: Double, hasSsh: Bool)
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

    private static func formatMicroUsd(_ val: Double) -> String {
        if val >= 1000 {
            let fmt = NumberFormatter()
            fmt.numberStyle = .decimal
            fmt.maximumFractionDigits = 0
            return "$\(fmt.string(from: NSNumber(value: round(val))) ?? String(format: "%.0f", val))"
        }
        return val >= 10 ? String(format: "$%.1f", val) : String(format: "$%.2f", val)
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

        case .compressionBar(let grossUsd, let netUsd, let savedUsd, let savePct, let unpriced):
            if unpriced || grossUsd <= 0.0001 {
                drawEmptyLine()
                return
            }
            let barH: CGFloat = 10
            let barY = bounds.height - barH - 4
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
                Design.GlassIconTone.emerald.color.withAlphaComponent(0.76).setFill()
                NSRect(x: netW + gap, y: barY, width: savedW, height: barH).fill()
            }
            NSGraphicsContext.restoreGraphicsState()

            let leftAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .medium),
                .foregroundColor: Design.secondary
            ]
            let rightAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold),
                .foregroundColor: Design.GlassIconTone.emerald.color
            ]
            let leftText = L10n.t(
                "insights.ui.micro.gross_to_net",
                ["gross": Self.formatMicroUsd(grossUsd), "net": Self.formatMicroUsd(netUsd)],
                fallback: "\(Self.formatMicroUsd(grossUsd)) → \(Self.formatMicroUsd(netUsd))"
            ) as NSString
            let rightText = (savePct > 0.05 ? String(format: "-%.1f%%", savePct) : "") as NSString
            let rightW = rightText.length > 0 ? rightText.size(withAttributes: rightAttrs).width : 0
            let maxLeftW = max(40, bounds.width - (rightW > 0 ? rightW + 8 : 0))
            let leftPara = NSMutableParagraphStyle()
            leftPara.lineBreakMode = .byTruncatingTail
            var clippedLeftAttrs = leftAttrs
            clippedLeftAttrs[.paragraphStyle] = leftPara
            leftText.draw(in: NSRect(x: 0, y: 2, width: maxLeftW, height: 15), withAttributes: clippedLeftAttrs)
            if rightW > 0 {
                rightText.draw(at: NSPoint(x: bounds.width - rightW, y: 2.5), withAttributes: rightAttrs)
            }

        case .segmentedMix(let segments):
            guard !segments.isEmpty else { drawEmptyLine(); return }
            let barH: CGFloat = 9
            let barY = bounds.height - barH - 5
            let trackPath = NSBezierPath(roundedRect: NSRect(x: 0, y: barY, width: bounds.width, height: barH), xRadius: 4.5, yRadius: 4.5)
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

            var lx: CGFloat = 0
            let ly: CGFloat = 3
            let nameAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 10.5, weight: .medium),
                .foregroundColor: Design.secondary
            ]
            let pctAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold),
                .foregroundColor: NSColor.labelColor
            ]
            for seg in segments.prefix(3) {
                let nameStr = seg.label as NSString
                let pctStr = String(format: "%.0f%%", seg.share) as NSString
                let nw = nameStr.size(withAttributes: nameAttrs).width
                let pw = pctStr.size(withAttributes: pctAttrs).width
                let itemW = 9 + nw + 4 + pw + 10
                if lx + itemW > bounds.width + 4 && lx > 0 { break }
                seg.color.setFill()
                NSBezierPath(ovalIn: NSRect(x: lx, y: ly + 3.5, width: 6, height: 6)).fill()
                let availNameW = max(24, bounds.width - lx - 9 - pw - 6)
                if nw <= availNameW {
                    nameStr.draw(at: NSPoint(x: lx + 9, y: ly), withAttributes: nameAttrs)
                    pctStr.draw(at: NSPoint(x: lx + 9 + nw + 4, y: ly), withAttributes: pctAttrs)
                } else {
                    let p = NSMutableParagraphStyle(); p.lineBreakMode = .byTruncatingTail
                    var clipped = nameAttrs; clipped[.paragraphStyle] = p
                    nameStr.draw(in: NSRect(x: lx + 9, y: ly, width: availNameW, height: 14), withAttributes: clipped)
                    pctStr.draw(at: NSPoint(x: lx + 9 + availNameW + 4, y: ly), withAttributes: pctAttrs)
                }
                lx += itemW
            }

        case .promptBulletBar(let cachedPct, let writePct, let uncachedPct, let hitRatePct, let baselinePct):
            let barH: CGFloat = 10
            let barY = bounds.height - barH - 4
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
                (uShare, Design.GlassIconTone.slate.color.withAlphaComponent(0.38))
            ]
            for (idx, seg) in segs.enumerated() where seg.0 > 0.1 {
                let sw = bounds.width * CGFloat(seg.0 / 100.0)
                let gap: CGFloat = (idx > 0 && cx > 0) ? 1.2 : 0
                seg.1.setFill()
                NSRect(x: cx + gap, y: barY, width: max(1.5, sw - gap), height: barH).fill()
                cx += sw
            }
            NSGraphicsContext.restoreGraphicsState()

            let baseFrac = CGFloat(max(0, min(100, baselinePct))) / 100.0
            let tickX = bounds.width * baseFrac
            NSColor.labelColor.withAlphaComponent(0.68).setFill()
            NSRect(x: tickX - 0.75, y: barY - 2, width: 1.5, height: barH + 4).fill()

            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .medium),
                .foregroundColor: Design.secondary
            ]
            let baseAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .semibold),
                .foregroundColor: Design.GlassIconTone.teal.color
            ]
            ("0%" as NSString).draw(at: NSPoint(x: 0, y: 3), withAttributes: attrs)
            let endText = "100%" as NSString
            let endW = endText.size(withAttributes: attrs).width
            endText.draw(at: NSPoint(x: bounds.width - endW, y: 3), withAttributes: attrs)

            let fullTarget = L10n.t("insights.ui.micro.cache_target_full", fallback: "75% 高复用基线 ▲")
            let shortTarget = L10n.t("insights.ui.micro.cache_target_short", fallback: "75% 基线 ▲")
            let fullW = (fullTarget as NSString).size(withAttributes: baseAttrs).width
            let chosenStr = (bounds.width >= 290 && fullW + endW + 46 < bounds.width) ? fullTarget : shortTarget
            let bText = chosenStr as NSString
            let bW = bText.size(withAttributes: baseAttrs).width
            let maxLabelX = max(24, bounds.width - endW - bW - 8)
            bText.draw(at: NSPoint(x: max(24, min(maxLabelX, tickX - bW / 2)), y: 3), withAttributes: baseAttrs)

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

        case .depthAndEnv(let segments, let localPct, let sshPct, let hasSsh):
            let barH: CGFloat = 9
            let barY = bounds.height - barH - 4
            let trackPath = NSBezierPath(roundedRect: NSRect(x: 0, y: barY, width: bounds.width, height: barH), xRadius: 4.5, yRadius: 4.5)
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
            let activeSsh = hasSsh && sshPct > 0.05
            if activeSsh {
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .medium),
                    .foregroundColor: Design.secondary
                ]
                let localLabel = L10n.t("insights.ui.micro.local", fallback: "本机")
                let sshLabel = L10n.t("insights.ui.micro.ssh_remote", fallback: "SSH 远端")
                let leftTxt = "\(localLabel) \(Int(round(localPct)))%" as NSString
                leftTxt.draw(at: NSPoint(x: 0, y: 3), withAttributes: attrs)
                let rightTxt = "\(sshLabel) \(Int(round(sshPct)))%" as NSString
                let rAttrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold),
                    .foregroundColor: Design.purple
                ]
                rightTxt.draw(at: NSPoint(x: bounds.width - rightTxt.size(withAttributes: rAttrs).width, y: 3), withAttributes: rAttrs)
            } else if !segments.isEmpty {
                let shortPct = segments.indices.contains(0) ? segments[0].0 : 0
                let medPct = segments.indices.contains(1) ? segments[1].0 : 0
                let deepPct = (segments.indices.contains(2) ? segments[2].0 : 0) + (segments.indices.contains(3) ? segments[3].0 : 0)
                let c0 = segments.indices.contains(0) ? segments[0].1 : Design.purple.withAlphaComponent(0.28)
                let c1 = segments.indices.contains(1) ? segments[1].1 : Design.purple.withAlphaComponent(0.54)
                let c2 = segments.indices.contains(3) ? segments[3].1 : Design.purple
                let legendItems: [(String, Double, NSColor)] = [
                    (L10n.t("insights.ui.micro.short_turns", fallback: "短问"), shortPct, c0),
                    (L10n.t("insights.ui.micro.medium_turns", fallback: "常规"), medPct, c1),
                    (L10n.t("insights.ui.micro.deep_turns", fallback: "深潜"), deepPct, c2)
                ]
                let nameAttrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.systemFont(ofSize: 10.5, weight: .medium),
                    .foregroundColor: Design.secondary
                ]
                let pctAttrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold),
                    .foregroundColor: NSColor.labelColor
                ]
                var lx: CGFloat = 0
                let ly: CGFloat = 3
                for item in legendItems {
                    let nStr = item.0 as NSString
                    let pStr = String(format: "%.0f%%", item.1) as NSString
                    let nw = nStr.size(withAttributes: nameAttrs).width
                    let pw = pStr.size(withAttributes: pctAttrs).width
                    let itemW = 9 + nw + 4 + pw + 10
                    if lx + itemW > bounds.width + 4 && lx > 0 { break }
                    item.2.setFill()
                    NSBezierPath(ovalIn: NSRect(x: lx, y: ly + 3.5, width: 6, height: 6)).fill()
                    nStr.draw(at: NSPoint(x: lx + 9, y: ly), withAttributes: nameAttrs)
                    pStr.draw(at: NSPoint(x: lx + 9 + nw + 4, y: ly), withAttributes: pctAttrs)
                    lx += itemW
                }
            }

        case .samplingProgress(let current, let target, let tint):
            let barH: CGFloat = 8
            let barY = bounds.height - barH - 6
            let segCount = max(2, target)
            let segGap: CGFloat = 6
            let segW = (bounds.width - segGap * CGFloat(segCount - 1)) / CGFloat(segCount)
            for idx in 0..<segCount {
                let x = CGFloat(idx) * (segW + segGap)
                let filled = idx < current
                (filled ? tint.withAlphaComponent(0.88) : Design.track).setFill()
                NSBezierPath(roundedRect: NSRect(x: x, y: barY, width: segW, height: barH), xRadius: 4, yRadius: 4).fill()
            }
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .medium),
                .foregroundColor: Design.secondary
            ]
            let leftFull = L10n.t("insights.ui.micro.quota_auto_sample", fallback: "单周期消耗 ≥10% 自动采样") as NSString
            let rightFull = L10n.t("insights.ui.micro.quota_unlock_at", ["count": "\(target)"], fallback: "满 \(target) 周期解锁曲线") as NSString
            let lfW = leftFull.size(withAttributes: attrs).width
            let rfW = rightFull.size(withAttributes: attrs).width
            let leftStr: NSString
            let rightStr: NSString
            if lfW + rfW + 10 <= bounds.width {
                leftStr = leftFull
                rightStr = rightFull
            } else {
                leftStr = L10n.t("insights.ui.micro.quota_auto_sample_short", fallback: "≥10% 自动采样") as NSString
                rightStr = L10n.t("insights.ui.micro.quota_unlock_short", ["count": "\(target)"], fallback: "满 \(target) 解锁") as NSString
            }
            leftStr.draw(at: NSPoint(x: 0, y: 3), withAttributes: attrs)
            let rw = rightStr.size(withAttributes: attrs).width
            rightStr.draw(at: NSPoint(x: max(0, bounds.width - rw), y: 3), withAttributes: attrs)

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
                let raw = effectiveScores.indices.contains(i) ? effectiveScores[i] : 20.0
                let r = radius * CGFloat(max(12.0, min(100.0, raw)) / 100.0)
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

// MARK: - Clickable Apple-Minimalist Insight Bento Tile Card (Appearance-Aware + Accessible + Spotlight)
final class InsightTileCardView: DesignCardBox {
    enum LayoutStyle {
        case spotlightProfile
        case spotlightWide
        case standard
    }

    let cardId: String
    let layoutStyle: LayoutStyle
    private let tint: NSColor
    private var activeBadgeTint: NSColor
    var onSelect: ((String) -> Void)?

    private let iconBadge = NSView()
    private let iconImageView = NSImageView()
    private let titleLabel = text("", size: 13.5, weight: .semibold)
    private let badgePill = NSView()
    private let badgeLabel = text("", size: 10.5, weight: .semibold)
    private let chevronView = NSImageView()
    private let headlineLabel = text("—", size: 23, weight: .bold)
    private let unitLabel = text("", size: 11.5, weight: .semibold)
    private let visualView = InsightCardVisualView()
    private let miniRadarView = InsightCardVisualView()
    private let summaryLabel = text("", size: 11.5, color: Design.secondary, wrap: false)
    private var trackingArea: NSTrackingArea?
    private var hovered = false {
        didSet {
            guard oldValue != hovered else { return }
            refreshDynamicAppearanceColors()
            needsDisplay = true
        }
    }

    override var acceptsFirstResponder: Bool { true }
    override var focusRingMaskBounds: NSRect { bounds }

    init(cardId: String, symbolName: String, tint: NSColor, layoutStyle: LayoutStyle = .standard) {
        self.cardId = cardId
        self.layoutStyle = layoutStyle
        self.tint = tint
        self.activeBadgeTint = tint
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
        iconBadge.layer?.cornerRadius = 7.5
        iconBadge.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            iconBadge.widthAnchor.constraint(equalToConstant: 25),
            iconBadge.heightAnchor.constraint(equalToConstant: 25)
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

        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        badgePill.wantsLayer = true
        badgePill.layer?.cornerRadius = 9.5
        badgePill.translatesAutoresizingMaskIntoConstraints = false
        badgePill.widthAnchor.constraint(lessThanOrEqualToConstant: 108).isActive = true
        badgeLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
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
        chevronView.contentTintColor = Design.secondary.withAlphaComponent(0.75)
        chevronView.translatesAutoresizingMaskIntoConstraints = false
        chevronView.setContentHuggingPriority(.required, for: .horizontal)
        chevronView.setContentCompressionResistancePriority(.required, for: .horizontal)

        headlineLabel.font = cardId == "dev_profile"
            ? .systemFont(ofSize: 20, weight: .bold)
            : .monospacedDigitSystemFont(ofSize: layoutStyle == .spotlightWide ? 24 : 22.5, weight: .bold)
        headlineLabel.lineBreakMode = .byTruncatingTail
        headlineLabel.maximumNumberOfLines = 1
        headlineLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        unitLabel.textColor = tint
        unitLabel.lineBreakMode = .byTruncatingTail
        unitLabel.maximumNumberOfLines = 1
        unitLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        summaryLabel.lineBreakMode = .byTruncatingTail
        summaryLabel.maximumNumberOfLines = 1
        summaryLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        summaryLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let topRow = horizontal([iconBadge, titleLabel, flexibleSpace(), badgePill, chevronView], spacing: 7)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        let kpiRow = horizontal([headlineLabel, unitLabel, flexibleSpace()], spacing: 6)
        kpiRow.alignment = .lastBaseline
        kpiRow.detachesHiddenViews = true

        let contentStack: NSStackView
        if layoutStyle == .spotlightProfile {
            miniRadarView.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                miniRadarView.widthAnchor.constraint(equalToConstant: 60),
                miniRadarView.heightAnchor.constraint(equalToConstant: 60)
            ])
            visualView.translatesAutoresizingMaskIntoConstraints = false
            visualView.heightAnchor.constraint(equalToConstant: 24).isActive = true

            let rightDetail = vertical([kpiRow, visualView], spacing: 7)
            for child in rightDetail.arrangedSubviews { fillWidth(child, in: rightDetail) }
            let heroBody = horizontal([miniRadarView, rightDetail], spacing: 12)
            heroBody.alignment = .centerY
            rightDetail.setContentHuggingPriority(.defaultLow, for: .horizontal)

            contentStack = vertical([topRow, heroBody, summaryLabel], spacing: 10)
            contentStack.setCustomSpacing(10, after: topRow)
            contentStack.setCustomSpacing(10, after: heroBody)
            heightAnchor.constraint(greaterThanOrEqualToConstant: 164).isActive = true
        } else {
            visualView.translatesAutoresizingMaskIntoConstraints = false
            visualView.heightAnchor.constraint(equalToConstant: layoutStyle == .spotlightWide ? 44 : 40).isActive = true

            contentStack = vertical([topRow, kpiRow, visualView, summaryLabel], spacing: 9)
            contentStack.setCustomSpacing(layoutStyle == .spotlightWide ? 12 : 9, after: kpiRow)
            contentStack.setCustomSpacing(layoutStyle == .spotlightWide ? 10 : 8, after: visualView)
            heightAnchor.constraint(greaterThanOrEqualToConstant: layoutStyle == .spotlightWide ? 164 : 150).isActive = true
        }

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

    private func refreshDynamicAppearanceColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            iconBadge.layer?.backgroundColor = tint.withAlphaComponent(0.13).cgColor
            badgePill.layer?.backgroundColor = activeBadgeTint.withAlphaComponent(0.13).cgColor
            badgeLabel.textColor = activeBadgeTint
            borderWidth = hovered ? 1.0 : 0.5
            borderColor = hovered ? tint.withAlphaComponent(0.45) : Design.border
            fillColor = Design.card
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshDynamicAppearanceColors()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        if layoutStyle == .spotlightProfile {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let washRect = NSRect(x: 0, y: bounds.height * 0.52, width: bounds.width, height: bounds.height * 0.48)
            let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: cornerRadius, yRadius: cornerRadius)
            NSGraphicsContext.saveGraphicsState()
            path.addClip()
            NSGradient(
                starting: tint.withAlphaComponent(isDark ? 0.085 : 0.045),
                ending: tint.withAlphaComponent(0.0)
            )?.draw(in: washRect, angle: 270)
            NSGraphicsContext.restoreGraphicsState()
        }
    }

    override func drawFocusRingMask() {
        NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius).fill()
    }

    override func accessibilityPerformPress() -> Bool {
        onSelect?(cardId)
        return true
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 36 || event.keyCode == 49 { // Return or Space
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
            }
        } else if cardId == "dev_profile" {
            let status = data["status"] as? String ?? "ready"
            if status == "calibrating" {
                badgeText = L10n.t("insights.ui.status.calibrating", fallback: "校准中")
                badgeTone = Design.GlassIconTone.amber.color
            }
        }

        activeBadgeTint = badgeTone
        badgeLabel.stringValue = badgeText
        badgePill.isHidden = badgeText.isEmpty
        refreshDynamicAppearanceColors()

        switch cardId {
        case "compute_value":
            let coverage = data["pricing_coverage"] as? String ?? ""
            let isUnpriced = (coverage == "unpriced" || coverage == "empty")
            var grossUsd = doubleVal(data, "total_gross_usd")
            var netUsd = doubleVal(data, "total_usd")
            var savedUsd = doubleVal(data, "total_cache_saved_usd")
            let savePct = doubleVal(data, "cache_save_pct")
            if grossUsd <= 0 && (netUsd > 0 || savedUsd > 0) {
                grossUsd = netUsd + max(0, savedUsd)
            }
            if grossUsd <= 0, let buckets = data["buckets"] as? [[String: Any]], !buckets.isEmpty {
                netUsd = buckets.reduce(0.0) { $0 + doubleVal($1, "usd") }
                savedUsd = buckets.reduce(0.0) { $0 + doubleVal($1, "cache_saved_usd") }
                grossUsd = netUsd + max(0, savedUsd)
            }
            let effectiveSavePct = savePct > 0 ? savePct : (grossUsd > 0 ? (savedUsd / grossUsd) * 100.0 : 0)
            visualView.mode = (isUnpriced || grossUsd <= 0)
                ? .empty
                : .compressionBar(grossUsd: grossUsd, netUsd: netUsd, savedUsd: savedUsd, savePct: effectiveSavePct, unpriced: isUnpriced)

        case "model_mix":
            let models = data["top_models"] as? [[String: Any]] ?? []
            let palette: [NSColor] = [
                Design.GlassIconTone.indigo.color,
                Design.GlassIconTone.emerald.color,
                Design.GlassIconTone.blue.color,
                Design.GlassIconTone.amber.color,
                Design.GlassIconTone.teal.color
            ]
            let segs = models.prefix(5).enumerated().map { idx, m -> (String, Double, NSColor) in
                let shortName = (m["short_name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let fallbackName = m["display_name"] as? String ?? (m["model"] as? String ?? "")
                let label = shortName.isEmpty ? fallbackName : shortName
                return (label, doubleVal(m, "share_pct"), palette[idx % palette.count])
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
                    hitRatePct: hitRate,
                    baselinePct: 75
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
                Design.purple.withAlphaComponent(0.75),
                Design.purple
            ]
            let segs = dist.enumerated().map { idx, d in (doubleVal(d, "share_pct"), colors[idx % colors.count]) }
            let env = data["environment_share"] as? [String: Any] ?? [:]
            let localPct = doubleVal(env, "local_share_pct")
            let sshPct = doubleVal(env, "ssh_share_pct")
            let hasSsh = (env["has_ssh"] as? Bool) == true && sshPct > 0.05
            visualView.mode = segs.isEmpty
                ? .empty
                : .depthAndEnv(
                    segments: segs,
                    localPct: (localPct == 0 && sshPct == 0) ? 100 : localPct,
                    sshPct: sshPct,
                    hasSsh: hasSsh
                )

        case "quota_value":
            let status = data["status"] as? String ?? "empty"
            if status == "ready",
               let series = data["series"] as? [[String: Any]],
               let primary = series.first,
               let pts = primary["points"] as? [[String: Any]], pts.count >= 2 {
                let vals = pts.map { doubleVal($0, "implied_full_usd") }
                var rough = Set<Int>()
                for (idx, pt) in pts.enumerated() where (pt["is_rough"] as? Bool) == true { rough.insert(idx) }
                visualView.mode = .smoothCurve(values: vals, tint: Design.GlassIconTone.blue.color, roughIndices: rough)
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

        var a11yParts = ["\(title): \(headline)"]
        if !unit.isEmpty { a11yParts[0] += " \(unit)" }
        if !summary.isEmpty { a11yParts.append(summary) }
        setAccessibilityLabel(a11yParts.joined(separator: " · "))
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

// MARK: - Insights Main Page (3-Tier Apple Bento + Year-End Invitation Card + Single-Line Sticky Header)
final class InsightsPage: NSObject {
    unowned let app: Assistant
    var view: NSView!

    private static let ranges = ["30d", "90d", "365d", "all"]
    private static let annualSeenDefaultsKey = "gravitybox.annualReportSeenYear"

    private struct CardGroupSpec: Equatable {
        let id: String
        let title: String
        let cardIds: [String]
    }

    private static let cardSymbols: [String: String] = [
        "dev_profile": "person.text.rectangle",
        "model_mix": "cpu",
        "compute_value": "dollarsign.circle",
        "cache_hit": "bolt.circle",
        "quota_value": "gauge.with.dots.needle.67percent",
        "coding_rhythm": "calendar.badge.clock",
        "session_depth": "bubble.left.and.text.bubble.right",
        "token_velocity": "speedometer"
    ]

    private let rangeSegment: DesignSegmentedControl
    /// 复用「用量」页同款「环境 · 账号」合并作用域胶囊：位于标题与时间分段之间。
    let scopeButton = UsageCustomTriggerButton()
    private let accountPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    private let envPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    private var annualButton: DesignButton!
    private var refreshButton: InlineRefreshButton!
    private let seasonalReportYear: Int
    private var hasRemoteEnvironment = false

    private let yearEndCardBox = DesignCardBox()
    private var yearEndDismissed = false

    private let errorBannerBox = DesignCardBox()
    private let errorBannerLabel = text("", size: 11.5, color: .labelColor)
    private var errorRetryButton: DesignButton!

    private let bentoContainer = vertical([], spacing: 12)
    private let statusLabel = text("", size: 11.5, color: Design.secondary)
    private var viewUsageButton: DesignButton!
    private var tileCards: [String: InsightTileCardView] = [:]
    private var currentGroups: [CardGroupSpec] = []

    var selectedRangeIndex: Int
    var selectedAccountId: String
    var selectedEnvironmentId: String
    private var availableAccounts: [[String: Any]] = []
    private var availableEnvironments: [[String: Any]] = []
    private var latestReport: [String: Any]?
    private var lastFetchedAt: Date = .distantPast
    private(set) var loading = false
    private var fetchGeneration = 0
    private var detailSheet: InsightDetailSheetController?
    private var annualSheet: AnnualReportSheetController?
    private var privacyObserver: NSObjectProtocol?

    init(app: Assistant) {
        self.app = app
        self.selectedRangeIndex = max(0, min(Self.ranges.count - 1, app.insightsSelectedRangeIndex))
        self.selectedAccountId = app.insightsSelectedAccount.isEmpty ? "all" : app.insightsSelectedAccount
        self.selectedEnvironmentId = app.insightsSelectedEnvironment.isEmpty ? "all" : app.insightsSelectedEnvironment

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

        envPopup.target = self
        envPopup.action = #selector(environmentChanged)
        envPopup.isHidden = true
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

        // 3-Tier Apple Bento Grid
        bentoContainer.detachesHiddenViews = true
        rebuildBentoLayout(groups: defaultCardGroups())

        // Footer Row: local coverage left + lightweight Usage details link right
        statusLabel.lineBreakMode = .byTruncatingTail
        statusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let usageBtn = DesignButton(
            title: L10n.t("insights.ui.view_usage_details", fallback: "查看用量明细 →"),
            target: self,
            action: #selector(openUsageDetails)
        )
        usageBtn.isQuietAccessory = true
        usageBtn.font = .systemFont(ofSize: 11.5, weight: .medium)
        usageBtn.contentTintColor = Design.blue
        usageBtn.setContentHuggingPriority(.required, for: .horizontal)
        usageBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
        usageBtn.identifier = NSUserInterfaceItemIdentifier("insights-view-usage-btn")
        usageBtn.isHidden = true
        self.viewUsageButton = usageBtn

        let footerRow = horizontal([statusLabel, flexibleSpace(), usageBtn], spacing: 10)
        footerRow.alignment = .centerY
        footerRow.detachesHiddenViews = true

        let root = vertical([headerRow, yearEndCardBox, errorBannerBox, bentoContainer, footerRow], spacing: 12)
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

    private func buildYearEndInvitationCard() {
        final class DynamicRoundedTintView: NSView {
            override var isOpaque: Bool { false }
            override func draw(_ dirtyRect: NSRect) {
                Design.dynamicAlpha(Design.blue, 0.14, 0.22).setFill()
                NSBezierPath(roundedRect: bounds, xRadius: 9, yRadius: 9).fill()
            }
            override func viewDidChangeEffectiveAppearance() {
                super.viewDidChangeEffectiveAppearance()
                needsDisplay = true
            }
        }

        yearEndCardBox.boxType = .custom
        yearEndCardBox.titlePosition = .noTitle
        yearEndCardBox.cornerRadius = Design.Radius.card
        yearEndCardBox.borderWidth = 0.75
        yearEndCardBox.borderColor = Design.dynamicAlpha(Design.blue, 0.24, 0.34)
        yearEndCardBox.fillColor = Design.dynamicAlpha(Design.blue, 0.055, 0.11)
        yearEndCardBox.contentViewMargins = .zero
        yearEndCardBox.enablesHoverHighlight = false
        yearEndCardBox.identifier = NSUserInterfaceItemIdentifier("insights-year-end-card")

        let emblem = DynamicRoundedTintView()
        emblem.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            emblem.widthAnchor.constraint(equalToConstant: 32),
            emblem.heightAnchor.constraint(equalToConstant: 32)
        ])
        let spark = symbol("sparkles", size: 15, color: Design.blue)
        emblem.addSubview(spark)
        NSLayoutConstraint.activate([
            spark.centerXAnchor.constraint(equalTo: emblem.centerXAnchor),
            spark.centerYAnchor.constraint(equalTo: emblem.centerYAnchor)
        ])

        let eyebrow = text(
            L10n.t("insights.ui.year_end_card.eyebrow", ["year": "\(seasonalReportYear)"], fallback: "\(seasonalReportYear) · 年度回顾已就绪"),
            size: 10.5,
            weight: .semibold,
            color: Design.blue
        )
        eyebrow.lineBreakMode = .byTruncatingTail
        eyebrow.maximumNumberOfLines = 1
        eyebrow.setContentHuggingPriority(.init(1), for: .horizontal)
        eyebrow.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let title = text(
            L10n.t("insights.ui.year_end_card.title", ["year": "\(seasonalReportYear)"], fallback: "启封你的 \(seasonalReportYear) Antigravity 年度回顾"),
            size: 13.5,
            weight: .bold
        )
        title.lineBreakMode = .byTruncatingTail
        title.maximumNumberOfLines = 1
        title.setContentHuggingPriority(.init(1), for: .horizontal)
        title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let subtitle = text(
            L10n.t("insights.ui.year_end_card.subtitle", fallback: "8 章纯本地工程记忆：年度算力与缓存炼金、12 月模型编年史、24h 编码星盘与极客开发护照。"),
            size: 11.5,
            color: Design.secondary
        )
        subtitle.lineBreakMode = .byTruncatingTail
        subtitle.maximumNumberOfLines = 1
        subtitle.setContentHuggingPriority(.init(1), for: .horizontal)
        subtitle.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let textCol = vertical([eyebrow, title, subtitle], spacing: 2)
        textCol.setContentHuggingPriority(.init(1), for: .horizontal)
        textCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        for child in textCol.arrangedSubviews { fillWidth(child, in: textCol) }

        let ctaBtn = button(
            L10n.t("insights.ui.year_end_card.cta", fallback: "开启年度回顾"),
            target: self,
            action: #selector(openAnnualReportFromBanner)
        )
        ctaBtn.bezelColor = Design.blue
        ctaBtn.setContentHuggingPriority(.required, for: .horizontal)
        ctaBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        let dismissBtn = DesignButton(
            title: L10n.t("insights.ui.year_end_card.dismiss", fallback: "暂不提示"),
            target: self,
            action: #selector(dismissYearEndCard)
        )
        dismissBtn.isQuietAccessory = true
        dismissBtn.font = .systemFont(ofSize: 11.5, weight: .medium)
        dismissBtn.contentTintColor = Design.secondary
        dismissBtn.setContentHuggingPriority(.required, for: .horizontal)
        dismissBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        let actions = horizontal([ctaBtn, dismissBtn], spacing: 6)
        actions.alignment = .centerY
        actions.translatesAutoresizingMaskIntoConstraints = false
        actions.setContentHuggingPriority(.required, for: .horizontal)
        actions.setContentCompressionResistancePriority(.required, for: .horizontal)

        textCol.translatesAutoresizingMaskIntoConstraints = false
        let container = NSView()
        container.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(emblem)
        container.addSubview(textCol)
        container.addSubview(actions)
        yearEndCardBox.addSubview(container)
        NSLayoutConstraint.activate([
            container.leadingAnchor.constraint(equalTo: yearEndCardBox.leadingAnchor, constant: 14),
            container.trailingAnchor.constraint(equalTo: yearEndCardBox.trailingAnchor, constant: -14),
            container.topAnchor.constraint(equalTo: yearEndCardBox.topAnchor, constant: 10),
            container.bottomAnchor.constraint(equalTo: yearEndCardBox.bottomAnchor, constant: -10),

            emblem.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            emblem.centerYAnchor.constraint(equalTo: container.centerYAnchor),

            actions.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            actions.centerYAnchor.constraint(equalTo: container.centerYAnchor),

            textCol.leadingAnchor.constraint(equalTo: emblem.trailingAnchor, constant: 11),
            textCol.trailingAnchor.constraint(equalTo: actions.leadingAnchor, constant: -12),
            textCol.topAnchor.constraint(equalTo: container.topAnchor),
            textCol.bottomAnchor.constraint(equalTo: container.bottomAnchor)
        ])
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
            symbolName: Self.cardSymbols[id] ?? "sparkles",
            tint: insightsCardTone(for: id),
            layoutStyle: style
        )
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

        // Row 1: Asymmetric 1.22:1 Spotlight row (dev_profile + model_mix); remaining 6 cards strictly paired in 2-column rows without section headings.
        var standardCardIds: [String] = []
        for group in groups {
            if group.id == "spotlight" && group.cardIds.count >= 2 {
                let leftId = group.cardIds[0]
                let rightId = group.cardIds[1]
                let leftCard = makeOrReuseCard(id: leftId, style: leftId == "dev_profile" ? .spotlightProfile : .spotlightWide)
                let rightCard = makeOrReuseCard(id: rightId, style: .spotlightWide)

                let row = NSStackView(views: [leftCard, rightCard])
                row.orientation = .horizontal
                row.alignment = .top
                row.distribution = .fill
                row.spacing = 12
                row.translatesAutoresizingMaskIntoConstraints = false
                NSLayoutConstraint.activate([
                    leftCard.widthAnchor.constraint(equalTo: rightCard.widthAnchor, multiplier: 1.22),
                    leftCard.heightAnchor.constraint(equalTo: rightCard.heightAnchor)
                ])
                bentoContainer.addArrangedSubview(row)
                fillWidth(row, in: bentoContainer)
                if group.cardIds.count > 2 {
                    standardCardIds.append(contentsOf: group.cardIds.dropFirst(2))
                }
            } else {
                standardCardIds.append(contentsOf: group.cardIds)
            }
        }

        var idx = 0
        while idx < standardCardIds.count {
            let leftId = standardCardIds[idx]
            let leftCard = makeOrReuseCard(id: leftId, style: .standard)
            if idx + 1 < standardCardIds.count {
                let rightId = standardCardIds[idx + 1]
                let rightCard = makeOrReuseCard(id: rightId, style: .standard)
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

    private func updateAnnualButtonAccent() {
        let seenYear = UserDefaults.standard.integer(forKey: Self.annualSeenDefaultsKey)
        let highlight = isSeasonalWindow() && seenYear != seasonalReportYear
        annualButton.softAccentTint = highlight ? Design.blue : nil
        annualButton.softAccentForeground = highlight ? Design.blue : nil
        annualButton.contentTintColor = highlight ? Design.blue : nil
        annualButton.bezelColor = nil
    }

    private func updateYearEndCardVisibility() {
        let seenYear = UserDefaults.standard.integer(forKey: Self.annualSeenDefaultsKey)
        let shouldShow = isSeasonalWindow() && seenYear != seasonalReportYear && !yearEndDismissed
        yearEndCardBox.isHidden = !shouldShow
    }

    private func markSeasonalReportSeen() {
        if isSeasonalWindow() {
            UserDefaults.standard.set(seasonalReportYear, forKey: Self.annualSeenDefaultsKey)
        }
        yearEndDismissed = true
        updateYearEndCardVisibility()
        updateAnnualButtonAccent()
    }

    func update() {
        let stale = Date().timeIntervalSince(lastFetchedAt) >= 30.0
        if (latestReport == nil || stale) && !loading {
            fetch(force: false)
        }
    }

    private var currentRangeKey: String {
        let idx = max(0, min(Self.ranges.count - 1, selectedRangeIndex))
        return Self.ranges[idx]
    }

    private var currentRangeLabel: String {
        switch currentRangeKey {
        case "30d": return L10n.t("insights.ui.range.30d", fallback: "30 天")
        case "365d": return L10n.t("insights.ui.range.365d", fallback: "1 年")
        case "all": return L10n.t("insights.ui.range.all", fallback: "全部")
        default: return L10n.t("insights.ui.range.90d", fallback: "90 天")
        }
    }

    func sanitizedFilterScopeLabel(includeRange: Bool) -> String? {
        var parts: [String] = []
        if includeRange {
            parts.append(currentRangeLabel)
        }
        if selectedAccountId != "all" {
            if let acc = availableAccounts.first(where: { ($0["id"] as? String) == selectedAccountId }) {
                let rawLabel = (acc["email"] as? String) ?? (acc["label"] as? String) ?? selectedAccountId
                let display = AccountIdentity.displayName(
                    name: acc["name"] as? String,
                    email: rawLabel,
                    masked: AccountIdentity.isPrivacyMaskEnabled
                )
                parts.append(display)
            } else if let selectedTitle = accountPopup.selectedItem?.title, !selectedTitle.isEmpty {
                parts.append(selectedTitle)
            }
        }
        if selectedEnvironmentId != "all" {
            if selectedEnvironmentId == "local" {
                parts.append(L10n.t("ssh.scope.local", fallback: "本机"))
            } else if selectedEnvironmentId == "ssh" {
                parts.append(L10n.t("insights.ui.env.ssh_only", fallback: "仅 SSH 远端"))
            } else if let selectedTitle = envPopup.selectedItem?.title, !selectedTitle.isEmpty {
                parts.append(selectedTitle)
            }
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    @objc private func rangeChanged() {
        selectedRangeIndex = max(0, min(Self.ranges.count - 1, rangeSegment.selectedSegment))
        app.insightsSelectedRangeIndex = selectedRangeIndex
        fetch(force: false)
    }

    @objc private func accountChanged() {
        selectedAccountId = (accountPopup.selectedItem?.representedObject as? String) ?? "all"
        app.insightsSelectedAccount = selectedAccountId
        syncScopeButton()
        fetch(force: false)
    }

    @objc private func environmentChanged() {
        selectedEnvironmentId = (envPopup.selectedItem?.representedObject as? String) ?? "all"
        app.insightsSelectedEnvironment = selectedEnvironmentId
        syncScopeButton()
        fetch(force: false)
    }

    @objc private func manualRefresh() {
        fetch(force: true)
    }

    @objc private func openUsageDetails() {
        app.openUsageFromInsights(
            rangeKey: currentRangeKey,
            accountId: selectedAccountId,
            environmentId: selectedEnvironmentId
        )
    }

    @objc private func dismissYearEndCard() {
        markSeasonalReportSeen()
    }

    @objc private func openAnnualReportFromBanner() {
        openAnnualReport()
    }

    @objc func openAnnualReport() {
        guard let parentWindow = app.window, parentWindow.activeSheetWindow == nil else { return }
        markSeasonalReportSeen()
        let meta = latestReport?["meta"] as? [String: Any]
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
        guard let report = latestReport,
              let cards = report["cards"] as? [String: Any],
              let card = cards[cardId] as? [String: Any] else { return }
        let sheet = InsightDetailSheetController(
            app: app,
            cardId: cardId,
            card: card,
            range: currentRangeKey,
            accountId: selectedAccountId,
            environmentId: selectedEnvironmentId,
            scopeLabel: sanitizedFilterScopeLabel(includeRange: true)
        )
        detailSheet = sheet
        sheet.onDismiss = { [weak self] in self?.detailSheet = nil }
        sheet.present(on: parentWindow)
    }

    func fetch(force: Bool) {
        guard app.reachable else {
            errorBannerBox.isHidden = true
            statusLabel.stringValue = L10n.t("insights.ui.waiting_service", fallback: "正在等待本机服务…")
            return
        }
        loading = true
        fetchGeneration += 1
        let gen = fetchGeneration
        refreshButton.setBusy(true, available: true)
        errorBannerBox.isHidden = true
        if latestReport == nil {
            statusLabel.stringValue = L10n.t("insights.ui.loading", fallback: "正在基于本地账本核算洞察…")
        }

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
                    self.lastFetchedAt = Date()
                    self.latestReport = report
                    self.errorBannerBox.isHidden = true
                    self.applyReport(report)
                case .failure(let error):
                    let errMsg = error.localizedDescription
                    self.errorBannerLabel.stringValue = L10n.t(
                        "insights.ui.error_banner",
                        ["error": errMsg],
                        fallback: "读取本地洞察失败：\(errMsg)"
                    )
                    self.errorBannerBox.isHidden = false
                    if self.latestReport == nil {
                        self.statusLabel.stringValue = errMsg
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

        // Merge report.available_accounts with cachedAccounts to avoid filter source drift
        var mergedAccounts: [[String: Any]] = []
        var seenAccIds = Set<String>()
        if let reportAccounts = report["available_accounts"] as? [[String: Any]] {
            for acc in reportAccounts {
                let id = (acc["id"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !id.isEmpty && id != "all" && seenAccIds.insert(id).inserted {
                    mergedAccounts.append(acc)
                }
            }
        }
        for acc in app.cachedAccounts {
            let id = (acc["id"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !id.isEmpty && id != "all" && seenAccIds.insert(id).inserted {
                mergedAccounts.append(acc)
            }
        }
        availableAccounts = mergedAccounts
        rebuildAccountPopup()

        // Merge report.available_environments with canonicalRemoteHosts
        let filters = report["filters"] as? [String: Any]
        let hasSshFlag = (filters?["has_ssh_data"] as? Bool) == true
        var mergedEnvs: [[String: Any]] = []
        var seenEnvIds = Set<String>()
        if let reportEnvs = report["available_environments"] as? [[String: Any]] {
            for env in reportEnvs {
                let id = (env["id"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !id.isEmpty && seenEnvIds.insert(id).inserted {
                    mergedEnvs.append(env)
                }
            }
        }
        for host in app.canonicalRemoteHosts() {
            let id = host.environmentId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !id.isEmpty && seenEnvIds.insert(id).inserted {
                mergedEnvs.append(["id": id, "kind": "ssh", "label": host.hostLabel])
            }
        }
        availableEnvironments = mergedEnvs
        let hasRemoteEnv = hasSshFlag || mergedEnvs.contains { ($0["kind"] as? String) == "ssh" }
        rebuildEnvironmentPopup(hasSsh: hasRemoteEnv)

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
                viewUsageButton.isHidden = false
            } else {
                statusLabel.stringValue = L10n.t("insights.ui.empty_footer", fallback: "当前筛选条件下暂无本地用量记录")
                viewUsageButton.isHidden = true
            }
        }
    }

    func refreshPrivacyMaskState() {
        rebuildAccountPopup()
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
        if selectedEnvironmentId == "all" {
            return L10n.t("ssh.scope.all", fallback: "全部")
        }
        if selectedEnvironmentId == "local" {
            return L10n.t("ssh.scope.local", fallback: "本机")
        }
        if selectedEnvironmentId == "ssh" {
            return L10n.t("insights.ui.env.ssh_only", fallback: "仅 SSH 远端")
        }
        if let item = envPopup.itemArray.first(where: { ($0.representedObject as? String) == selectedEnvironmentId }) {
            return UsagePage.scopeEnvironmentShortLabel(item.title)
        }
        return UsagePage.scopeEnvironmentShortLabel(selectedEnvironmentId)
    }

    private func syncScopeButton() {
        let envVisible = hasRemoteEnvironment
        let realAccountCount = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all"
        }.count
        let accountVisible = realAccountCount > 1 || selectedAccountId != "all"
        scopeButton.isHidden = !(envVisible || accountVisible)

        let titles = scopeAccountTitles()
        let accountShort: String? = (selectedAccountId == "all") ? nil
            : titles.selected.map { UsagePage.scopeAccountShortLabel($0, others: titles.others) }
        let envActive = envVisible && selectedEnvironmentId != "all"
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
        let envVisible = hasRemoteEnvironment
        let realAccountCount = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all"
        }.count
        let accountVisible = realAccountCount > 1 || selectedAccountId != "all"

        if envVisible {
            if accountVisible {
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.environment", fallback: "环境")))
            }
            for (idx, source) in (envPopup.menu?.items ?? []).enumerated() where !source.isSeparatorItem {
                let item = NSMenuItem(title: source.title, action: #selector(scopeEnvironmentItemSelected(_:)), keyEquivalent: "")
                item.target = self
                item.tag = idx
                item.representedObject = source.representedObject
                item.isEnabled = true
                item.state = ((source.representedObject as? String) == selectedEnvironmentId) ? .on : .off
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
                item.state = ((source.representedObject as? String) == selectedAccountId) ? .on : .off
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
        selectedEnvironmentId = id
        app.insightsSelectedEnvironment = id
        if let idx = envPopup.itemArray.firstIndex(where: { ($0.representedObject as? String) == id }) {
            envPopup.selectItem(at: idx)
        }
        syncScopeButton()
        fetch(force: false)
    }

    @objc private func scopeAccountItemSelected(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        selectedAccountId = id
        app.insightsSelectedAccount = id
        if let idx = accountPopup.itemArray.firstIndex(where: { ($0.representedObject as? String) == id }) {
            accountPopup.selectItem(at: idx)
        }
        syncScopeButton()
        fetch(force: false)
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
            app.insightsSelectedAccount = "all"
        }
        syncScopeButton()
    }

    private func rebuildEnvironmentPopup(hasSsh: Bool) {
        hasRemoteEnvironment = hasSsh
        envPopup.isHidden = !hasSsh
        guard hasSsh else {
            selectedEnvironmentId = "all"
            app.insightsSelectedEnvironment = "all"
            syncScopeButton()
            return
        }
        envPopup.removeAllItems()
        let opts: [(String, String)] = [
            ("all", L10n.t("ssh.scope.all", fallback: "全部")),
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
            app.insightsSelectedEnvironment = "all"
        }
        syncScopeButton()
    }
}
