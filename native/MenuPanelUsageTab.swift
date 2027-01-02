import Cocoa

extension MenuPanelController {
    // MARK: - Tab 0 Rendering (Usage)

    func cacheUsageEnvironmentMetadata(from report: [String: Any]?) {
        if let report {
            let envs = UsageFilterSupport.extractAvailableEnvironments(from: report)
            if !envs.isEmpty || selectedEnvironmentId == "all" {
                lastKnownUsageEnvironments = envs
            }
            if selectedEnvironmentId == "all" {
                lastKnownUsageBreakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: report)
            } else if let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: report) {
                lastKnownUsageBreakdown = breakdown
            }
            if selectedEnvironmentId == "all" || app.usageAvailableEnvironments.isEmpty {
                app.syncUsageEnvironmentsFromReport(report)
            }
        }
    }

    func syncUsageTabFromCache() {
        let periodKey = Self.periods[selectedPeriod]
        let cacheKey = currentUsageCacheKey
        let periodLabel = Self.periodLabels[selectedPeriod]
        if selectedPeriod == 0 {
            trendTitleLabel.stringValue = L10n.t("menu_panel.trend.today", fallback: "今日趋势")
        } else if selectedPeriod == 3 {
            trendTitleLabel.stringValue = L10n.t("menu_panel.trend.all", fallback: "全部趋势")
        } else {
            trendTitleLabel.stringValue = L10n.t("menu_panel.trend.period", ["period": periodLabel], fallback: "\(periodLabel)趋势")
        }

        guard let report = app.cachedUsageReportsByPeriod[cacheKey] else {
            cacheUsageEnvironmentMetadata(from: app.cachedUsageReportsByPeriod[periodKey])
            syncTopContextPill(animate: false)
            clearMenuUsageChartsAndModels()
            if !app.reachable {
                let isConnecting = app.bridge.isOwnedProcessRunning
                usageScopeLabel.stringValue = isConnecting
                    ? L10n.t("menu_panel.usage.waiting_service", fallback: "正在等待本机服务…")
                    : L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线")
                usageScopeLabel.textColor = isConnecting ? Design.secondary : accessibleWarningColor()
                usageScopeLabel.isHidden = false
                for tile in [tokensTile, requestsTile, costTile, cacheTile] { tile.setValueText("—") }
                usageFooterLabel.stringValue = isConnecting
                    ? L10n.t("menu_panel.usage.waiting_service", fallback: "正在等待本机服务…")
                    : L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线")
                usageFooterLabel.textColor = isConnecting ? Design.secondary : accessibleWarningColor()
            } else if let err = app.usageFetchErrorsByPeriod[cacheKey], !err.isEmpty {
                let safeErr = app.maskSensitiveText(err)
                usageScopeLabel.stringValue = L10n.t("menu_panel.usage.read_failed", ["error": safeErr], fallback: "读取失败：\(safeErr)")
                usageScopeLabel.textColor = accessibleWarningColor()
                usageScopeLabel.isHidden = false
                for tile in [tokensTile, requestsTile, costTile, cacheTile] { tile.setValueText("—") }
                usageFooterLabel.stringValue = L10n.t("menu_panel.usage.retry_footer", fallback: "无法读取统计 · 点击右上角「刷新」重试")
                usageFooterLabel.textColor = accessibleWarningColor()
            } else {
                for tile in [tokensTile, requestsTile, costTile, cacheTile] { tile.setValueText("—") }
                usageScopeLabel.stringValue = L10n.t("menu_panel.usage.loading", fallback: "正在读取统计…")
                usageScopeLabel.textColor = Design.secondary
                usageScopeLabel.isHidden = false
                usageFooterLabel.stringValue = L10n.t("menu_panel.usage.loading_footer", fallback: "正在同步最新用量数据…")
                usageFooterLabel.textColor = Design.secondary
            }
            return
        }

        let summary = report["summary"] as? [String: Any] ?? [:]
        let availability = summary["availability"] as? String ?? "complete"
        let envs = UsageFilterSupport.extractAvailableEnvironments(from: report)
        let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: report)
        let hasSsh = UsageFilterSupport.hasSshEnvironment(environments: envs, breakdown: breakdown)
        if availability != "unavailable",
           !envs.isEmpty,
           !hasSsh,
           selectedEnvironmentId != "all",
           !envs.contains(where: { ($0["id"] as? String) == selectedEnvironmentId }) {
            let hostDisplay = SshEnvironmentResolver.displayHostLabel(
                selectedEnvironmentId,
                environmentId: selectedEnvironmentId,
                masked: AccountIdentity.isPrivacyMaskEnabled
            )
            let allLabel = L10n.t("usage.env.all", fallback: "全部环境")
            usageEnvFallbackNotice = L10n.shared.isEnglish
                ? "Environment \(hostDisplay) unavailable; switched back to \(allLabel)."
                : "环境 \(hostDisplay) 已不可用，已自动切回\(allLabel)。"
            selectedEnvironmentId = "all"
            app.setUsageFilterScope(.all, persist: true, syncOverview: false, syncUsagePage: false, syncMenuPanel: false)
            app.syncUsageEnvironmentsFromReport(report)
            lastKnownUsageEnvironments = envs
            lastKnownUsageBreakdown = breakdown
            renderedUsageSnapshotKey = ""
            renderedUsageModelKey = ""
            if let oldAll = app.cachedUsageReportsByPeriod[periodKey],
               UsageFilterSupport.hasSshEnvironment(
                   environments: UsageFilterSupport.extractAvailableEnvironments(from: oldAll),
                   breakdown: UsageFilterSupport.extractEnvironmentBreakdown(from: oldAll)
               ) {
                app.cachedUsageReportsByPeriod.removeValue(forKey: periodKey)
            }
            syncUsageTabFromCache()
            if app.reachable {
                app.fetchUsageSummary(period: periodKey, environmentId: "all", force: false, allowCached: false)
            }
            return
        }
        cacheUsageEnvironmentMetadata(from: report)
        syncTopContextPill(animate: false)
        if availability == "unavailable" {
            usageScopeLabel.stringValue = L10n.t("menu_panel.usage.db_unavailable", fallback: "所选会话数据库均读取失败")
            usageScopeLabel.textColor = accessibleWarningColor()
            usageScopeLabel.isHidden = false
            for tile in [tokensTile, requestsTile, costTile, cacheTile] { tile.setValueText("—", warning: true) }
            clearMenuUsageChartsAndModels()
            usageFooterLabel.stringValue = L10n.t("menu_panel.usage.stats_unavailable", fallback: "统计暂不可用 · 可打开主界面查看诊断详情")
            usageFooterLabel.textColor = accessibleWarningColor()
            return
        }

        let total = intVal(summary, "totalTokens")
        let requests = intVal(summary, "requestCount")
        let usd = doubleVal(summary, "estimatedUsd")
        let prompt = intVal(summary, "promptTokens")
        let cached = intVal(summary, "cachedTokens")
        let cacheWrite = intVal(summary, "cacheWriteTokens", fallback: intVal(summary, "cache_write_tokens"))
        let denom = prompt + cached + cacheWrite
        let cacheHit = doubleVal(summary, "cacheHitRate", fallback: denom > 0 ? (Double(cached) / Double(denom)) * 100.0 : 0.0)
        let pricedCount = intVal(summary, "pricedModels", fallback: intVal(summary, "priced_models", fallback: intVal(report, "pricedModels")))
        let unpricedCount = intVal(summary, "unpricedModels", fallback: intVal(summary, "unpriced_models", fallback: intVal(report, "unpricedModels")))
        let models = ModelUsageFold.sortByUsage(ModelUsageFold.foldThinkingVariants((report["byModel"] as? [[String: Any]]) ?? (report["models"] as? [[String: Any]]) ?? []))
        let costSummary = UsageMetricsPresentation.evaluateCost(
            foldedModels: models,
            pricedCount: pricedCount,
            unpricedCount: unpricedCount,
            usd: usd
        )
        let displayUnpricedCount = costSummary.displayUnpricedCount

        let effectiveEnvs = envs.isEmpty ? lastKnownUsageEnvironments : envs
        let effectiveBreakdown = breakdown ?? lastKnownUsageBreakdown

        let scanned = intVal(summary, "databasesScanned")
        let discovered = intVal(summary, "databasesDiscovered", fallback: scanned)
        let failed = intVal(summary, "failedDatabasesCount")
        let skipped = intVal(summary, "skippedLargeRecords")
        let unknown = intVal(summary, "unknownTimeRecords")
        if failed > 0 || skipped > 0 || unknown > 0 || (discovered > 0 && scanned < discovered) {
            let warnText = InterfaceText.usageScope(scanned: scanned, discovered: discovered, failed: failed, skipped: skipped, unknown: unknown)
            usageScopeLabel.stringValue = warnText
            usageScopeLabel.textColor = accessibleWarningColor()
            usageScopeLabel.isHidden = false
        } else if let fallbackNotice = usageEnvFallbackNotice, !fallbackNotice.isEmpty {
            usageScopeLabel.stringValue = fallbackNotice
            usageScopeLabel.textColor = Design.secondary
            usageScopeLabel.isHidden = false
        } else {
            usageScopeLabel.stringValue = ""
            usageScopeLabel.isHidden = true
        }

        tokensTile.setValueText(InterfaceText.formatCompactTokens(total, formatSmallWithLocale: true))
        tokensTile.toolTip = nil
        requestsTile.setValueText(InterfaceText.formatInteger(requests))
        costTile.setValueText(
            costSummary.isAllUnpriced ? L10n.t("menu_panel.usage.unpriced", fallback: "未计价") : InterfaceText.formatUsd(usd),
            badgeText: costSummary.isPartialCost ? L10n.t("menu_panel.cost.partial_badge", fallback: "部分") : nil,
            badgeTint: accessibleWarningColor()
        )
        cacheTile.setValueText(UsageMetricsPresentation.formatCacheHitRate(denom: denom, cacheHitRate: cacheHit))

        let hourSuffix = selectedPeriod == 0 ? ":\(Calendar.current.component(.hour, from: Date()))" : ""
        let snapKey = "\(selectedEnvironmentId):\(report["snapshotId"] ?? ""):\(periodKey)\(hourSuffix):\(selectedChartDimension.rawValue):\(total):\(requests):\(failed):\(unknown)"
        if snapKey != renderedUsageSnapshotKey {
            renderedUsageSnapshotKey = snapKey
            updateMenuTrendBuckets(report: report, summary: summary)
        }

        let modelKey = "\(L10n.shared.currentLocale):\(selectedEnvironmentId):\(report["snapshotId"] ?? ""):\(periodKey):\(models.count):\(pricedCount):\(displayUnpricedCount):\(showAllModels):\(total)"
        if modelKey != renderedUsageModelKey {
            renderedUsageModelKey = modelKey
            rebuildMenuModelList(models: models, totalTokens: total)
        }

        let lastScan = doubleVal(summary, "lastScannedAt", fallback: doubleVal(summary, "generated_at"))
        let timeStr = lastScan > 0 ? Self.timeFormatter.string(from: Date(timeIntervalSince1970: lastScan)) : L10n.t("common.just_now", fallback: "刚刚")
        let usageOffline = !app.reachable
        let usageConnecting = usageOffline && app.bridge.isOwnedProcessRunning
        var footerParts: [String] = []
        if usageOffline {
            footerParts.append(usageConnecting
                ? L10n.t("menu_panel.usage.waiting_service", fallback: "正在等待本机服务…")
                : L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线"))
        }
        footerParts.append(L10n.t("common.updated_at", ["time": timeStr], fallback: "更新于 \(timeStr)"))
        if !usageOffline, let fetchErr = app.usageFetchErrorsByPeriod[cacheKey], !fetchErr.isEmpty {
            footerParts.append(L10n.t("menu_panel.usage.refresh_failed_cached", fallback: "刷新失败 · 沿用上次记录"))
        } else if availability == "cached" {
            footerParts.append(L10n.t("menu_panel.usage.cached_snapshot", fallback: "沿用缓存快照"))
        } else if failed > 0 {
            footerParts.append(L10n.t("menu_panel.usage.failed_dbs", ["count": failed], fallback: "\(failed) 个会话库异常"))
        }
        if displayUnpricedCount > 0 {
            footerParts.append(L10n.t("menu_panel.usage.unpriced_footer", ["count": displayUnpricedCount], fallback: "\(displayUnpricedCount) 款模型待定价"))
        }
        let expiredCount = models.filter { ($0["pricingStatus"] as? String ?? "") == "expired" }.count
        if expiredCount > 0 {
            footerParts.append(L10n.t("usage.cost.outdated_models", ["count": expiredCount], fallback: "\(expiredCount) 款模型定价已过期"))
        }
        if selectedEnvironmentId == "all",
           let shareNote = UsageFilterSupport.environmentShareNote(breakdown: effectiveBreakdown, selectedEnvironmentId: "all") {
            footerParts.append(shareNote)
        } else if selectedEnvironmentId != "all" && selectedEnvironmentId != "local" {
            let selectedEnvObj = effectiveEnvs.first { ($0["id"] as? String) == selectedEnvironmentId }
            let remoteHost = app.usageRemoteEnvironments().first { $0.environmentId == selectedEnvironmentId }
            if (selectedEnvObj?["online"] as? Bool) == false || remoteHost?.state.isOfflineLike == true {
                footerParts.append(L10n.t("menu_panel.env.offline_hint", fallback: "离线快照"))
            }
        }
        usageFooterLabel.stringValue = footerParts.joined(separator: " · ")
        usageFooterLabel.textColor = ((usageOffline && !usageConnecting) || app.usageFetchErrorsByPeriod[cacheKey] != nil || failed > 0 || availability == "cached")
            ? accessibleWarningColor()
            : Design.secondary
    }

    func clearMenuUsageChartsAndModels() {
        renderedUsageSnapshotKey = ""
        renderedUsageModelKey = ""
        trendChart.buckets = []
        trendCoverageLabel.stringValue = ""
        trendCoverageLabel.alphaValue = 0.0
        trendCoverageLabel.isHidden = true
        modelsListStack.arrangedSubviews.forEach {
            modelsListStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        modelRowViewsByName.removeAll()
        modelDividerViewsByName.removeAll()
        renderedModelNames.removeAll()
        modelsHeaderCountLabel.stringValue = ""
        toggleModelsButton.isHidden = true
    }

    func updateMenuTrendBuckets(report: [String: Any], summary: [String: Any]) {
        let isTokens = (selectedChartDimension == .tokens)
        if selectedPeriod == 0 {
            let hourly = (report["todayHourly"] as? [[String: Any]]) ?? (summary["today_hourly"] as? [[String: Any]]) ?? []
            var hourValMap: [String: Int] = [:]
            for h in hourly {
                if let hourStr = h["hour"] as? String, let suffix = hourStr.split(separator: " ").last {
                    let v = isTokens
                        ? (intVal(h, "total_tokens", fallback: intVal(h, "totalTokens")))
                        : (intVal(h, "request_count", fallback: intVal(h, "requestCount")))
                    hourValMap[String(suffix), default: 0] += v
                }
            }
            let currentHour = Calendar.current.component(.hour, from: Date())
            var pts: [MenuTrendChartView.Bucket] = []
            for hr in 0..<24 {
                let key = String(format: "%02d:00", locale: Locale(identifier: "en_US_POSIX"), hr)
                let rawVal = hourValMap[key] ?? 0
                let isFuture = (rawVal == 0 && hr > currentHour)
                let hourLbl = L10n.t("menu_panel.trend.hour_label", ["hour": String(format: "%02d", locale: Locale(identifier: "en_US_POSIX"), hr)], fallback: String(format: "%02d时", locale: Locale(identifier: "en_US_POSIX"), hr))
                let tipLbl = L10n.t("menu_panel.trend.today_key", ["time": key], fallback: "今日 \(key)")
                pts.append(.init(label: hourLbl, tooltipLabel: tipLbl, value: rawVal, isFuture: isFuture))
            }
            trendChart.buckets = pts
            trendCoverageLabel.stringValue = ""
            trendCoverageLabel.alphaValue = 0.0
            trendCoverageLabel.isHidden = true
            return
        }

        let daily = (report["dailyTrends"] as? [[String: Any]]) ?? (summary["daily_trends"] as? [[String: Any]]) ?? []
        let targetSlice: ArraySlice<[String: Any]>
        if selectedPeriod == 1 {
            targetSlice = daily.suffix(7)
        } else if selectedPeriod == 2 {
            targetSlice = daily.suffix(30)
        } else {
            targetSlice = daily[...]
        }

        if selectedPeriod == 3 && targetSlice.count > 90 {
            // 按自然月 (yyyy-MM) 聚合
            var monthOrder: [String] = []
            var monthTotals: [String: Int] = [:]
            for d in targetSlice {
                let dateStr = (d["date"] as? String) ?? ""
                let monthKey = dateStr.count >= 7 ? String(dateStr.prefix(7)) : dateStr
                guard !monthKey.isEmpty else { continue }
                if monthTotals[monthKey] == nil { monthOrder.append(monthKey) }
                let v = isTokens
                    ? intVal(d, "total_tokens", fallback: intVal(d, "totalTokens"))
                    : intVal(d, "request_count", fallback: intVal(d, "requestCount"))
                monthTotals[monthKey, default: 0] += v
            }
            trendChart.buckets = monthOrder.map { m in
                let shortLbl = m.count >= 7 ? String(m.suffix(5)) : m
                return .init(label: shortLbl, tooltipLabel: L10n.t("menu_panel.trend.month_summary", ["month": m], fallback: "\(m) 月汇总"), value: monthTotals[m] ?? 0, isFuture: false)
            }
        } else if selectedPeriod == 3 && targetSlice.count > 31 {
            // 按 7 天周桶聚合
            let items = Array(targetSlice)
            var buckets: [MenuTrendChartView.Bucket] = []
            var idx = 0
            while idx < items.count {
                let endIdx = min(items.count, idx + 7)
                let chunk = items[idx..<endIdx]
                let startD = (chunk.first?["date"] as? String) ?? ""
                let endD = (chunk.last?["date"] as? String) ?? ""
                let shortStart = startD.count >= 10 ? String(startD.suffix(5)) : startD
                let sumVal = chunk.reduce(0) { acc, item in
                    let v = isTokens
                        ? intVal(item, "total_tokens", fallback: intVal(item, "totalTokens"))
                        : intVal(item, "request_count", fallback: intVal(item, "requestCount"))
                    return acc + v
                }
                buckets.append(.init(label: shortStart, tooltipLabel: L10n.t("menu_panel.trend.date_range", ["start": startD, "end": endD], fallback: "\(startD) 至 \(endD)"), value: sumVal, isFuture: false))
                idx = endIdx
            }
            trendChart.buckets = buckets
        } else {
            trendChart.buckets = targetSlice.map { d in
                let dateStr = (d["date"] as? String) ?? ""
                let shortDate = dateStr.count >= 10 ? String(dateStr.suffix(5)) : dateStr
                let v = isTokens
                    ? intVal(d, "total_tokens", fallback: intVal(d, "totalTokens"))
                    : intVal(d, "request_count", fallback: intVal(d, "requestCount"))
                return .init(label: shortDate, tooltipLabel: dateStr, value: v, isFuture: false)
            }
        }
        trendCoverageLabel.stringValue = ""
        trendCoverageLabel.alphaValue = 0.0
        trendCoverageLabel.isHidden = true
    }

    func rebuildMenuModelList(models: [[String: Any]], totalTokens: Int) {
        modelsHeaderCountLabel.stringValue = models.isEmpty ? L10n.t("menu_panel.models_none", fallback: "暂无记录") : L10n.t("menu_panel.models_count", ["count": models.count], fallback: "\(models.count) 个模型")

        guard !models.isEmpty else {
            modelRowViewsByName.removeAll()
            modelDividerViewsByName.removeAll()
            renderedModelNames.removeAll()
            modelsListStack.arrangedSubviews.forEach {
                modelsListStack.removeArrangedSubview($0)
                $0.removeFromSuperview()
            }
            let emptyLbl = text(L10n.t("menu_panel.models_empty", fallback: "当前时间范围暂无模型调用记录"), size: 11.5, color: Design.secondary)
            modelsListStack.addArrangedSubview(emptyLbl)
            toggleModelsButton.isHidden = true
            return
        }

        var seenKeys = Set<String>()
        var keyedItems: [(key: String, rawId: String, displayName: String, item: [String: Any])] = []
        keyedItems.reserveCapacity(models.count)
        for (idx, item) in models.enumerated() {
            let rawId = (item["model"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let displayName = InterfaceText.modelDisplayLabel(item)
            let baseKey = rawId.isEmpty ? "model_idx_\(idx)" : rawId
            let uniqueKey = seenKeys.insert(baseKey).inserted ? baseKey : "\(baseKey)#\(idx)"
            keyedItems.append((key: uniqueKey, rawId: rawId, displayName: displayName, item: item))
        }

        let allKeys = keyedItems.map(\.key)
        let validKeys = Set(allKeys)
        modelRowViewsByName = modelRowViewsByName.filter { validKeys.contains($0.key) }
        modelDividerViewsByName = modelDividerViewsByName.filter { validKeys.contains($0.key) }

        for entry in keyedItems {
            let mTokens = intVal(entry.item, "totalTokens", fallback: intVal(entry.item, "total_tokens"))
            let ratio = totalTokens > 0 ? CGFloat(mTokens) / CGFloat(totalTokens) : 0
            let tokensStr = InterfaceText.formatCompactTokens(mTokens, formatSmallWithLocale: true)
            let isPriced = UsageMetricsPresentation.isModelRowPriced(entry.item)
            let isPartialModel = (entry.item["partiallyPriced"] as? Bool) ?? false
            let badgeText: String
            let badgeTint: NSColor
            if !isPriced && !isPartialModel && mTokens > 0 {
                badgeText = L10n.t("menu_panel.model.unpriced_badge", fallback: "待定价")
                badgeTint = accessibleWarningColor()
            } else if isPartialModel {
                badgeText = L10n.t("menu_panel.model.partial_badge", fallback: "部分")
                badgeTint = accessibleWarningColor()
            } else {
                badgeText = ""
                badgeTint = Design.blue
            }

            if let existing = modelRowViewsByName[entry.key] {
                existing.update(displayName: entry.displayName, tokensText: tokensStr, shareFraction: ratio, badgeText: badgeText, badgeTint: badgeTint)
            } else {
                let rowView = MenuModelUsageItemView(
                    model: entry.displayName,
                    rawModelKey: entry.rawId.isEmpty ? entry.displayName : entry.rawId,
                    tokensText: tokensStr,
                    shareFraction: ratio,
                    badgeText: badgeText,
                    badgeTint: badgeTint
                )
                modelRowViewsByName[entry.key] = rowView
            }
        }

        if allKeys != renderedModelNames {
            renderedModelNames = allKeys
            modelsListStack.arrangedSubviews.forEach {
                modelsListStack.removeArrangedSubview($0)
                $0.removeFromSuperview()
            }
            for (idx, key) in allKeys.enumerated() {
                guard let rowView = modelRowViewsByName[key] else { continue }
                if idx > 0 {
                    let line = modelDividerViewsByName[key] ?? {
                        let d = divider()
                        modelDividerViewsByName[key] = d
                        return d
                    }()
                    modelsListStack.addArrangedSubview(line)
                    fillWidth(line, in: modelsListStack)
                }
                modelsListStack.addArrangedSubview(rowView)
                fillWidth(rowView, in: modelsListStack)
            }
        }

        let visibleCount = showAllModels ? allKeys.count : min(3, allKeys.count)
        for (idx, key) in allKeys.enumerated() {
            let shouldHide = idx >= visibleCount
            if let rowView = modelRowViewsByName[key], rowView.isHidden != shouldHide {
                rowView.isHidden = shouldHide
            }
            if idx > 0, let divView = modelDividerViewsByName[key], divView.isHidden != shouldHide {
                divView.isHidden = shouldHide
            }
        }

        if models.count > 3 {
            toggleModelsButton.title = showAllModels ? L10n.t("menu_panel.collapse_other_models", fallback: "收起其余模型") : L10n.t("menu_panel.expand_n_models", ["count": models.count - 3], fallback: "展开其余 \(models.count - 3) 个模型")
            toggleModelsButton.isHidden = false
        } else {
            toggleModelsButton.isHidden = true
        }
    }
}
