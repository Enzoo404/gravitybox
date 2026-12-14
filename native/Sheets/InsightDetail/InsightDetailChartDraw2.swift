import Cocoa
import UniformTypeIdentifiers

extension InsightDetailChartCanvasView {
    func drawChartGroup2() -> Bool {
        switch mode {
        case .distributionBars(let items, let fixedMaxPct, let footerRail):
            guard !items.isEmpty else { return true }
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
            guard !items.isEmpty else { return true }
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
            guard !items.isEmpty else { return true }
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

        default:
            return false
        }
        return true
    }
}
