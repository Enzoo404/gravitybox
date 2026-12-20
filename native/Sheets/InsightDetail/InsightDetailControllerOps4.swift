import Cocoa
import UniformTypeIdentifiers

extension InsightDetailSheetController {

    func renderSecondaryInsightChart(data: [String: Any], basePrimary: String, basePill: String, baseBadge: String, accent: NSColor) -> Bool {
        switch cardId {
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
                // Depth progression palette: light cyan-blue -> sky blue -> indigo -> deep violet
                let psPalette: [NSColor] = [
                    Design.color(0x38BDF8, 0x56CCF2),
                    Design.color(0x3B82F6, 0x60A5FA),
                    Design.color(0x6366F1, 0x818CF8),
                    Design.color(0x8B5CF6, 0xA78BFA)
                ]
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
                    let tokPart = toks > 0 ? " · \(InterfaceText.formatCompactTokens(toks)) Tokens" : ""
                    let hover = InsightChartHoverPayload(
                        primaryValue: topText,
                        secondaryPill: "\(callsText) · \(String(format: "%.1f%%", share))",
                        contextLine: "\(lbl)\(tokPart)"
                    )
                    let barColor = reqs > 0 ? psPalette[min(idx, psPalette.count - 1)] : Design.track
                    return (lbl, shareSub, hitRate, topText, barColor, hover)
                }
                setChartLegend([(
                    L10n.t("insights.ui.chart.prompt_size_hit_hint", fallback: "按单次上下文输入长度统计缓存命中率"),
                    Design.color(0x6366F1, 0x818CF8)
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
                let geminiPalette: [NSColor] = [
                    Design.color(0x2F7CF6, 0x5AA2FF),
                    Design.color(0x0EA5E9, 0x38BDF8),
                    Design.color(0x06B6D4, 0x22D3EE)
                ]
                let claudePalette: [NSColor] = [
                    Design.color(0xD97757, 0xEC9678),
                    Design.color(0x8B5CF6, 0xA78BFA),
                    Design.color(0xF59E0B, 0xFBBF24)
                ]
                let openaiPalette: [NSColor] = [
                    Design.color(0x10B981, 0x34D399),
                    Design.color(0x14B8A6, 0x2DD4BF)
                ]
                let otherPalette: [NSColor] = [
                    Design.color(0x6366F1, 0x818CF8),
                    Design.color(0xEC4899, 0xF472B6),
                    freshMintTeal
                ]
                var familySlot: [String: Int] = [:]
                var seenFamilies: [String] = []
                func modelFamilyColor(rawModel: String, displayName: String) -> NSColor {
                    let key = "\(rawModel) \(displayName)".lowercased()
                    let fam: String
                    let pal: [NSColor]
                    if key.contains("claude") || key.contains("opus") || key.contains("sonnet") || key.contains("haiku") {
                        fam = "claude"
                        pal = claudePalette
                    } else if key.contains("gemini") || key.contains("neon") || key.contains("hydrogen") || key.contains("carbon") {
                        fam = "gemini"
                        pal = geminiPalette
                    } else if key.contains("gpt") || key.contains("openai") || key.contains("o1") || key.contains("o3") || key.contains("o4") {
                        fam = "openai"
                        pal = openaiPalette
                    } else {
                        fam = "other"
                        pal = otherPalette
                    }
                    let slot = familySlot[fam] ?? 0
                    familySlot[fam] = slot + 1
                    if !seenFamilies.contains(fam) { seenFamilies.append(fam) }
                    return pal[slot % pal.count]
                }
                let items: [InsightDetailChartCanvasView.StackedHorizontalItem] = byModel.map { m in
                    let rawModel = m["model"] as? String ?? ""
                    let fullName = m["display_name"] as? String ?? rawModel
                    let rate = doubleVal(m, "hit_rate_pct")
                    let writePct = doubleVal(m, "write_share_pct")
                    let uncachedPct = doubleVal(m, "uncached_share_pct")
                    let reqs = intVal(m, "requests")
                    let lowSample = (m["low_sample"] as? Bool) == true
                    let famColor = modelFamilyColor(rawModel: rawModel, displayName: fullName)
                    var segs: [(pct: Double, color: NSColor)] = [(rate, famColor)]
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
                    return InsightDetailChartCanvasView.StackedHorizontalItem(
                        label: fullName,
                        segments: segs,
                        rightText: String(format: "%.1f%%", rate),
                        muted: lowSample,
                        hover: hover
                    )
                }
                var legendItems: [(String, NSColor)] = []
                for fam in seenFamilies {
                    switch fam {
                    case "gemini": legendItems.append(("Gemini", geminiPalette[0]))
                    case "claude": legendItems.append(("Claude", claudePalette[0]))
                    case "openai": legendItems.append(("OpenAI", openaiPalette[0]))
                    default: legendItems.append((cLbl, otherPalette[0]))
                    }
                }
                if legendItems.isEmpty { legendItems.append((cLbl, freshMintTeal)) }
                if hasAnyWrite {
                    legendItems.append((wLbl, softAmber))
                }
                legendItems.append((uLbl, Design.track))
                setChartLegend(legendItems)
                let overallHit = doubleVal(data, "overall_hit_rate_pct")
                let refLine: (Double, String)? = (overallHit > 5.0 && overallHit < 99.5)
                    ? (overallHit, L10n.shared.isEnglish
                        ? String(format: "Avg %.1f%%", overallHit)
                        : String(format: "均值 %.1f%%", overallHit))
                    : nil
                chartView.mode = items.isEmpty
                    ? .empty(message: L10n.t("insights.ui.empty_chart", fallback: "当前范围暂无图表数据"))
                    : .stackedHorizontalBars(items: items, verticalRefPct: refLine)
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
                        secondaryPill: cached > 0 ? "\(InterfaceText.formatCompactTokens(cached)) Tokens" : nil,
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
                        ctxParts.append(InterfaceText.formatCompactTokens(tokens))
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
            return false
        }
        return true
    }
}
