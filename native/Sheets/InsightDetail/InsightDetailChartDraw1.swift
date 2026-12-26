import Cocoa
import UniformTypeIdentifiers

extension InsightDetailChartCanvasView {
    func drawChartGroup1() -> Bool {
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
            guard !points.isEmpty else { return true }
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
                if safeMin <= 0, let area = path.copy() as? NSBezierPath, let first = coords.first, let last = coords.last {
                    area.line(to: NSPoint(x: last.x, y: padB))
                    area.line(to: NSPoint(x: first.x, y: padB))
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
            let lastLabelSize = points.last.map { ($0.label as NSString).size(withAttributes: axisAttrs) } ?? .zero
            let lastLabelLeftX = max(padL, padL + plotW - lastLabelSize.width)
            var prevLabelRightX: CGFloat = -CGFloat.greatestFiniteMagnitude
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
                let isFirst = idx == 0
                let isLast = idx == points.count - 1
                if isFirst || isLast || idx % labelStep == 0 {
                    let lbl = pt.label as NSString
                    let sz = lbl.size(withAttributes: axisAttrs)
                    let lx = max(padL, min(padL + plotW - sz.width, c.x - sz.width / 2))
                    if !isFirst && !isLast {
                        if lx < prevLabelRightX + 8 || lx + sz.width + 8 > lastLabelLeftX { continue }
                    } else if isLast && !isFirst && lx < prevLabelRightX + 6 {
                        continue
                    }
                    lbl.draw(at: NSPoint(x: lx, y: 5), withAttributes: axisAttrs)
                    prevLabelRightX = lx + sz.width
                }
            }

        case .stackedArea(let labels, let series, let hovers):
            guard !labels.isEmpty, !series.isEmpty else { return true }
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
            guard !items.isEmpty else { return true }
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
            guard !items.isEmpty else { return true }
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

        default:
            return false
        }
        return true
    }
}
