import Cocoa
import UniformTypeIdentifiers

extension InsightDetailChartCanvasView {
    func drawChartGroup4() -> Bool {
        switch mode {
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

            let hasHover = hoveredIndex != nil
            var focusedTile: (rect: NSRect, color: NSColor)? = nil
            for displayRow in 0..<7 {
                let srcDow = rowOrder[displayRow]
                guard matrix.indices.contains(srcDow) else { continue }
                let y = bounds.height - topOffset - CGFloat(displayRow + 1) * ch - CGFloat(displayRow) * gap
                (dayLabels[displayRow] as NSString).draw(at: NSPoint(x: 2, y: y + (ch - 12) / 2), withAttributes: lblAttrs)
                for hr in 0..<min(24, matrix[srcDow].count) {
                    let x = padL + CGFloat(hr) * (cw + gap)
                    let val = matrix[srcDow][hr]
                    let baseColor = Self.quantileColor(value: val, thresholds: thresholds, tint: tint)
                    let r = NSRect(x: x, y: y, width: cw, height: ch)
                    let hitIdx = displayRow * 24 + hr
                    if hoveredIndex == hitIdx {
                        focusedTile = (r, baseColor)
                    } else {
                        let fill = hasHover ? baseColor.withAlphaComponent(baseColor.alphaComponent * 0.56) : baseColor
                        fill.setFill()
                        NSBezierPath(roundedRect: r, xRadius: 3.5, yRadius: 3.5).fill()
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
            if let f = focusedTile {
                drawSpotlightHoverTile(rect: f.rect, radius: 3.5, fillColor: f.color, tint: tint, expand: 1.0, label: nil, labelAttrs: nil)
            }
            let xAxisY = max(2, bounds.height - topOffset - gridH - 16)
            for hr in [0, 4, 8, 12, 16, 20, 23] {
                let x = padL + CGFloat(hr) * (cw + gap)
                (String(format: "%02d", hr) as NSString).draw(at: NSPoint(x: x, y: xAxisY), withAttributes: lblAttrs)
            }

        case .activityCalendar(let days, let tint):
            guard !days.isEmpty else { return true }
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
            guard let maxDate = parsedDates.max(), let minDate = parsedDates.min() else { return true }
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
                      let gridEndSun = cal.date(byAdding: .day, value: maxOffsetToSun, to: maxDate) else { return true }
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
                let hasHover = hoveredIndex != nil
                var focusedCalTile: (rect: NSRect, fill: NSColor, text: String, attrs: [NSAttributedString.Key: Any])? = nil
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
                        let isHov = hoveredIndex == tileIdx

                        // Crisp date numeral inside each calendar tile
                        let dayNum = cal.component(.day, from: date)
                        let monthNum = cal.component(.month, from: date)
                        let dateStr = (!seenFirstValid || dayNum == 1) ? "\(monthNum)/\(dayNum)" : "\(dayNum)"
                        seenFirstValid = true
                        let isDeep = reqs > 0 && Double(reqs) > thresholds[1]
                        let baseTextCol: NSColor = isDeep
                            ? NSColor.white.withAlphaComponent(0.96)
                            : (reqs > 0 ? NSColor.labelColor.withAlphaComponent(0.88) : Design.secondary.withAlphaComponent(0.72))
                        let dPara = NSMutableParagraphStyle()
                        dPara.alignment = .center
                        let fontSize: CGFloat = cellH >= 28 ? 11.5 : 10.0

                        if isHov {
                            let hovAttrs: [NSAttributedString.Key: Any] = [
                                .font: NSFont.monospacedDigitSystemFont(ofSize: fontSize, weight: .bold),
                                .foregroundColor: isDeep ? NSColor.white : NSColor.labelColor,
                                .paragraphStyle: dPara
                            ]
                            focusedCalTile = (rect, fillCol, dateStr, hovAttrs)
                        } else {
                            let dimFactor: CGFloat = hasHover ? 0.56 : 1.0
                            fillCol.withAlphaComponent(fillCol.alphaComponent * dimFactor).setFill()
                            let path = NSBezierPath(roundedRect: rect, xRadius: 6.5, yRadius: 6.5)
                            path.fill()
                            if reqs == 0 {
                                designHairline(lightAlpha: 0.06 * dimFactor, darkAlpha: 0.09 * dimFactor).setStroke()
                                path.lineWidth = 0.6
                                path.stroke()
                            }
                            let dAttrs: [NSAttributedString.Key: Any] = [
                                .font: NSFont.monospacedDigitSystemFont(ofSize: fontSize, weight: reqs > 0 ? .semibold : .regular),
                                .foregroundColor: baseTextCol.withAlphaComponent(baseTextCol.alphaComponent * (hasHover ? 0.68 : 1.0)),
                                .paragraphStyle: dPara
                            ]
                            let dSz = (dateStr as NSString).size(withAttributes: dAttrs)
                            (dateStr as NSString).draw(in: NSRect(x: x + 2, y: y + (cellH - dSz.height) / 2, width: cellW - 4, height: dSz.height + 1), withAttributes: dAttrs)
                        }

                        let tokStr = toks > 0 ? " · \(InterfaceText.formatCompactTokens(toks)) Tokens" : ""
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
                if let f = focusedCalTile {
                    drawSpotlightHoverTile(rect: f.rect, radius: 6.5, fillColor: f.fill, tint: tint, expand: 1.5, label: f.text, labelAttrs: f.attrs)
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
                      let minWeekMonday = cal.date(byAdding: .day, value: -minOffsetToMon, to: minDate) else { return true }

                let actualWeeks = max(1, ((cal.dateComponents([.day], from: minWeekMonday, to: endWeekMonday).day ?? 0) / 7) + 1)
                let maxWeeksFit = max(6, Int(floor((bounds.width - padL - padR + gap) / (10.0 + gap))))
                let neededWeeks = min(maxWeeksFit, actualWeeks)
                guard let startMonday = cal.date(byAdding: .day, value: -(neededWeeks - 1) * 7, to: endWeekMonday) else { return true }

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
                let hasHover = hoveredIndex != nil
                var focusedWallTile: (rect: NSRect, fill: NSColor)? = nil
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
                        let baseColor = Self.quantileColor(value: reqs, thresholds: thresholds, tint: tint)

                        if hoveredIndex == tileIdx {
                            focusedWallTile = (rect, baseColor)
                        } else {
                            let fill = hasHover ? baseColor.withAlphaComponent(baseColor.alphaComponent * 0.56) : baseColor
                            fill.setFill()
                            NSBezierPath(roundedRect: rect, xRadius: 3.5, yRadius: 3.5).fill()
                        }
                        let tokStr = toks > 0 ? " · \(InterfaceText.formatCompactTokens(toks)) Tokens" : ""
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
                if let f = focusedWallTile {
                    drawSpotlightHoverTile(rect: f.rect, radius: 3.5, fillColor: f.fill, tint: tint, expand: 1.0, label: nil, labelAttrs: nil)
                }
            }

        case .radarProfile(let dims, let fillTint, let calibrating):
            guard dims.count >= 3 else { return true }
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
        default:
            return false
        }
        return true
    }

    /// Elevated Apple Calendar spotlight hover tile: soft tinted shadow, crisp inner light bevel, and tinted halo ring (zero harsh black outline).
    func drawSpotlightHoverTile(
        rect: NSRect,
        radius: CGFloat,
        fillColor: NSColor,
        tint: NSColor,
        expand: CGFloat,
        label: String?,
        labelAttrs: [NSAttributedString.Key: Any]?
    ) {
        let lifted = rect.insetBy(dx: -expand, dy: -expand)
        let liftedRadius = radius + min(1.0, expand * 0.6)
        let fillPath = NSBezierPath(roundedRect: lifted, xRadius: liftedRadius, yRadius: liftedRadius)

        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = tint.withAlphaComponent(0.32)
        shadow.shadowOffset = NSSize(width: 0, height: -2)
        shadow.shadowBlurRadius = 7
        shadow.set()
        fillColor.setFill()
        fillPath.fill()
        NSGraphicsContext.restoreGraphicsState()

        let outerRing = NSBezierPath(roundedRect: lifted.insetBy(dx: -1.0, dy: -1.0), xRadius: liftedRadius + 1.0, yRadius: liftedRadius + 1.0)
        tint.withAlphaComponent(0.80).setStroke()
        outerRing.lineWidth = 2.0
        outerRing.stroke()

        let innerBevel = NSBezierPath(roundedRect: lifted.insetBy(dx: 0.6, dy: 0.6), xRadius: max(2.0, liftedRadius - 0.5), yRadius: max(2.0, liftedRadius - 0.5))
        Design.card.withAlphaComponent(0.92).setStroke()
        innerBevel.lineWidth = 1.1
        innerBevel.stroke()

        if let label, let labelAttrs {
            let sz = (label as NSString).size(withAttributes: labelAttrs)
            (label as NSString).draw(
                in: NSRect(
                    x: lifted.minX + 2,
                    y: lifted.minY + (lifted.height - sz.height) / 2,
                    width: lifted.width - 4,
                    height: sz.height + 1
                ),
                withAttributes: labelAttrs
            )
        }
    }
}
