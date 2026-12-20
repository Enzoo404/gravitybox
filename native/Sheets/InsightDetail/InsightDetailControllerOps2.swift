import Cocoa
import UniformTypeIdentifiers

extension InsightDetailSheetController {

    func renderChart() {
        let data = card["data"] as? [String: Any] ?? [:]
        let basePrimary = card["headline_value"] as? String ?? "—"
        let basePill = (card["headline_unit"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let baseBadge = (card["badge"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let accent = insightsCardTone(for: cardId)
        setContextNote(nil)

        if !renderPrimaryInsightChart(data: data, basePrimary: basePrimary, basePill: basePill, baseBadge: baseBadge, accent: accent) {
            if !renderSecondaryInsightChart(data: data, basePrimary: basePrimary, basePill: basePill, baseBadge: baseBadge, accent: accent) {
                restingHero = (basePrimary, basePill, accent)
                applyHeroDisplay(primary: restingHero.primary, pill: restingHero.pill, tint: restingHero.tint)
                setChartLegend(nil)
                chartView.mode = .empty(message: "")
            }
        }

        if cardId != "quota_value" {
            updateTakeaway()
        }
    }

    func renderPrimaryInsightChart(data: [String: Any], basePrimary: String, basePill: String, baseBadge: String, accent: NSColor) -> Bool {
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
                        primaryValue: InterfaceText.formatCompactUsd(usd, allowNegative: true),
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
                            primaryValue: InterfaceText.formatCompactTokens(tok),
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
                    let usdStr = usd.map { InterfaceText.formatCompactUsd($0, allowNegative: true) } ?? ""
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
                    let right = "\(InterfaceText.formatCompactUsd(usd, allowNegative: true)) · \(String(format: "%.1f%%", pct))"
                    let hover = InsightChartHoverPayload(
                        primaryValue: InterfaceText.formatCompactUsd(usd, allowNegative: true),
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
                    centerValue: InterfaceText.formatCompactUsd(totalUsd, allowNegative: true),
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
                        secondaryPill: "\(savedLbl) \(InterfaceText.formatCompactUsd(saved, allowNegative: true))",
                        contextLine: "\(lbl) · \(netLbl) \(InterfaceText.formatCompactUsd(usd, allowNegative: true)) / \(grossLbl) \(InterfaceText.formatCompactUsd(gross, allowNegative: true))"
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
                    let pillStr = saved > 0 ? "\(savedLbl) \(InterfaceText.formatCompactUsd(saved, allowNegative: true)) (-\(String(format: "%.0f", pct))%)" : nil
                    let hover = InsightChartHoverPayload(
                        primaryValue: InterfaceText.formatCompactUsd(usd, allowNegative: true),
                        secondaryPill: pillStr,
                        contextLine: "\(lbl) · \(grossLbl) \(InterfaceText.formatCompactUsd(gross, allowNegative: true))"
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
                    if usd > 0 { ctxParts.append(InterfaceText.formatCompactUsd(usd, allowNegative: true)) }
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

        default:
            return false
        }
        return true
    }
}
