import Cocoa
import UniformTypeIdentifiers

extension InsightDetailChartCanvasView {
    func drawChartGroup3() -> Bool {
        switch mode {
        case .verticalStackedColumns(let items, let refPct):
            guard !items.isEmpty else { return true }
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
            guard !items.isEmpty else { return true }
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
            guard !points.isEmpty else { return true }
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
            guard !groups.isEmpty else { return true }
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

        default:
            return false
        }
        return true
    }
}
