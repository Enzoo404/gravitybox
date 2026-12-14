import Cocoa
import QuartzCore

extension DashboardPage {
    func formatTrendDetail(_ point: UsageTrendChartView.Point) -> String {
        if point.isFuture {
            return L10n.t("menu_panel.hover.future", ["label": point.tooltipLabel], fallback: "\(point.tooltipLabel) · 尚未到达")
        }
        let tokens = InterfaceText.formatCompactTokens(point.tokens, formatSmallWithLocale: true)
        return L10n.t("menu_panel.hover.tokens", ["label": point.tooltipLabel, "tokens": tokens], fallback: "\(point.tooltipLabel) · \(tokens) Token")
    }

    func syncTrendDetailLabel(currentHour: Int? = nil) {
        let hasData = currentTrendPoints.contains { $0.tokens > 0 }
        guard hasData else {
            trendDetailLabel.stringValue = ""
            trendDetailLabel.isHidden = true
            return
        }
        let resolvedHour = currentHour ?? Calendar.current.component(.hour, from: Date())
        let defaultPoint = currentTrendPoints.indices.contains(resolvedHour)
            ? currentTrendPoints[resolvedHour]
            : currentTrendPoints.last
        if let target = hoveredTrendPoint ?? defaultPoint {
            trendDetailLabel.stringValue = formatTrendDetail(target)
            trendDetailLabel.isHidden = false
        } else {
            trendDetailLabel.stringValue = ""
            trendDetailLabel.isHidden = true
        }
    }

    func currentOverviewEnvironmentId() -> String {
        let key = app.overviewEnvironmentKey
        if key == "local" { return "local" }
        if key.hasPrefix("env:") {
            let id = String(key.dropFirst("env:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            return id.isEmpty ? "all" : id
        }
        return "all"
    }

    func summaryEnvironmentId(_ result: [String: Any]) -> String {
        let usg = result["usage"] as? [String: Any]
        let raw = (usg?["selectedEnvironmentId"] as? String)
            ?? (usg?["selected_environment_id"] as? String)
            ?? "all"
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "all" : trimmed
    }

    func updateReadinessMatrix() {
        let envId = currentOverviewEnvironmentId()
        let activeSummary: [String: Any]? = cachedSummariesByEnv[envId]
            ?? (lastSuccessfulSummary.flatMap { summaryEnvironmentId($0) == envId ? $0 : nil })
        let dashUsage = (activeSummary?["usage"] as? [String: Any]) ?? [:]
        if (dashUsage["availability"] as? String) == "unavailable" {
            trendTitleLabel.stringValue = L10n.t("overview.trend.title")
            hoveredTrendPoint = nil
            currentTrendPoints = []
            todayTrendChart.points = []
            syncTrendDetailLabel()
            todayPeakBadge.stringValue = L10n.t("overview.trend.24h_badge")
            todayPeakBadge.textColor = Design.secondary
            let unavailableFp = "\(envId)||unavailable"
            if bentoFingerprint != unavailableFp {
                bentoFingerprint = unavailableFp
                renderEmptyActiveModelsBento()
            }
            return
        }
        let reportCacheKey = envId == "all" ? "today" : "today|env=\(envId)|acc=all"
        let report = app.cachedUsageReportsByPeriod[reportCacheKey]
            ?? (envId == "all" ? app.cachedUsageReportsByPeriod["today:all"] : nil)
            ?? [:]
        let summary = report["summary"] as? [String: Any] ?? [:]
        let hourly = (dashUsage["todayHourly"] as? [[String: Any]])
            ?? (report["todayHourly"] as? [[String: Any]])
            ?? (summary["today_hourly"] as? [[String: Any]])
            ?? []
        let pts = UsageTrendChartView.todayPoints(hourly)
        trendTitleLabel.stringValue = L10n.t("overview.trend.title")
        currentTrendPoints = pts
        hoveredTrendPoint = nil
        todayTrendChart.points = pts
        syncTrendDetailLabel()
        if let maxPt = pts.max(by: { $0.tokens < $1.tokens }), maxPt.tokens > 0 {
            let peakStr = InterfaceText.formatCompactTokens(maxPt.tokens)
            todayPeakBadge.stringValue = L10n.t("overview.trend.peak_badge", ["label": maxPt.label, "peak": peakStr])
            todayPeakBadge.textColor = Design.secondary
        } else {
            todayPeakBadge.stringValue = L10n.t("overview.trend.24h_badge")
            todayPeakBadge.textColor = Design.secondary
        }

        let rawModels = (dashUsage["todayByModel"] as? [[String: Any]])
            ?? (report["byModel"] as? [[String: Any]])
            ?? (report["models"] as? [[String: Any]])
            ?? []
        let models = ModelUsageFold.foldThinkingVariants(rawModels).filter {
            let t = intVal($0, "totalTokens", fallback: intVal($0, "total_tokens"))
            let r = intVal($0, "requestCount", fallback: intVal($0, "request_count"))
            return t > 0 || r > 0
        }.sorted { m1, m2 in
            let t1 = intVal(m1, "totalTokens", fallback: intVal(m1, "total_tokens"))
            let t2 = intVal(m2, "totalTokens", fallback: intVal(m2, "total_tokens"))
            if t1 != t2 { return t1 > t2 }
            let r1 = intVal(m1, "requestCount", fallback: intVal(m1, "request_count"))
            let r2 = intVal(m2, "requestCount", fallback: intVal(m2, "request_count"))
            return r1 > r2
        }

        let totalTokens = models.reduce(0) { $0 + intVal($1, "totalTokens", fallback: intVal($1, "total_tokens")) }
        let totalReqs = models.reduce(0) { $0 + intVal($1, "requestCount", fallback: intVal($1, "request_count")) }
        let displayLimit = models.count >= 3 ? activeModelDisplayLimit : 2

        let fp = "\(envId)||" + models.prefix(3).map {
            let m = "\($0["model"] ?? "")"
            let t = intVal($0, "totalTokens", fallback: intVal($0, "total_tokens"))
            let r = intVal($0, "requestCount", fallback: intVal($0, "request_count"))
            let u = doubleVal($0, "estimatedUsd", fallback: doubleVal($0, "estimated_usd"))
            return "\(m):\(t):\(r):\(u)"
        }.joined(separator: "|") + "||\(models.count)||\(displayLimit)"
        guard fp != bentoFingerprint else { return }
        bentoFingerprint = fp

        bentoRightStack.arrangedSubviews.forEach {
            bentoRightStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }

        rightBentoTitleLabel.stringValue = L10n.t("overview.bento.active_models")

        if models.count >= 2 {
            let shown = min(models.count, displayLimit)
            if models.count > shown {
                if shown == 2 {
                    rightBentoCountBadge.stringValue = L10n.t("overview.bento.top2_of_n", ["count": models.count], fallback: L10n.shared.isEnglish ? "Top 2 / \(models.count) total" : "Top 2 / 共 \(models.count) 个")
                } else {
                    rightBentoCountBadge.stringValue = L10n.t("overview.bento.topn_of_m", ["shown": shown, "count": models.count], fallback: L10n.shared.isEnglish ? "Top \(shown) / \(models.count) total" : "Top \(shown) / 共 \(models.count) 个")
                }
            } else {
                rightBentoCountBadge.stringValue = L10n.t("overview.bento.n_models", ["count": models.count])
            }
            rightBentoCountBadge.textColor = Design.secondary
            for (idx, item) in models.prefix(shown).enumerated() {
                if idx > 0 {
                    let sep = divider()
                    bentoRightStack.addArrangedSubview(sep)
                    fillWidth(sep, in: bentoRightStack)
                }
                let displayModel = InterfaceText.localizedModelLabel(item["model"] as? String)
                let rawModelId = (item["modelId"] as? String) ?? (item["model_id"] as? String) ?? displayModel
                let mTokens = intVal(item, "totalTokens", fallback: intVal(item, "total_tokens"))
                let mReqs = intVal(item, "requestCount", fallback: intVal(item, "request_count"))
                let mUsd = doubleVal(item, "estimatedUsd", fallback: doubleVal(item, "estimated_usd"))
                let shareRatio: Double
                if totalTokens > 0 {
                    shareRatio = Double(mTokens) / Double(totalTokens)
                } else if totalReqs > 0 {
                    shareRatio = Double(mReqs) / Double(totalReqs)
                } else {
                    shareRatio = 0
                }
                let sharePct = Int(round(shareRatio * 100))
                let shareNote = sharePct > 0 ? L10n.t("overview.bento.share_pct", ["pct": sharePct]) : ""
                let isPriced = UsageMetricsPresentation.isModelRowPriced(item)
                let isPartialModel = (item["partiallyPriced"] as? Bool) ?? false
                let isUnpricedModel = !isPriced && !isPartialModel && mTokens > 0
                let badgeText: String
                let badgeTint: NSColor
                if isUnpricedModel {
                    badgeText = L10n.t("overview.model.unpriced_badge")
                    badgeTint = accessibleWarningColor()
                } else if isPartialModel {
                    badgeText = L10n.t("overview.model.partial_badge")
                    badgeTint = accessibleWarningColor()
                } else {
                    badgeText = ""
                    badgeTint = Design.blue
                }
                let costNote: String
                if isPartialModel && mUsd > 0 {
                    costNote = L10n.t("overview.bento.cost_partial", ["cost": InterfaceText.formatUsd(mUsd)])
                } else if !isUnpricedModel && mUsd > 0 {
                    costNote = " · \(InterfaceText.formatUsd(mUsd))"
                } else {
                    costNote = ""
                }
                let row = Self.makeBentoSubRow(
                    title: displayModel,
                    copyModelId: rawModelId,
                    badgeText: badgeText,
                    badgeTint: badgeTint,
                    subtitle: L10n.t("overview.bento.model_sub_multi", ["reqs": InterfaceText.formatInteger(mReqs), "share": shareNote, "cost": costNote]),
                    trailingText: L10n.t("overview.bento.tokens_trailing", ["tokens": InterfaceText.formatCompactTokens(mTokens)]),
                    trailingTint: .labelColor,
                    shareFraction: CGFloat(shareRatio)
                )
                bentoRightStack.addArrangedSubview(row)
                fillWidth(row, in: bentoRightStack)
            }
        } else if models.count == 1 {
            rightBentoCountBadge.stringValue = L10n.t("overview.bento.n_models", ["count": 1])
            rightBentoCountBadge.textColor = Design.secondary
            let topModel = models[0]
            let displayModel = InterfaceText.localizedModelLabel(topModel["model"] as? String)
            let rawModelId = (topModel["modelId"] as? String) ?? (topModel["model_id"] as? String) ?? displayModel
            let mTokens = intVal(topModel, "totalTokens", fallback: intVal(topModel, "total_tokens"))
            let mReqs = intVal(topModel, "requestCount", fallback: intVal(topModel, "request_count"))
            let mUsd = doubleVal(topModel, "estimatedUsd", fallback: doubleVal(topModel, "estimated_usd"))
            let isPriced = UsageMetricsPresentation.isModelRowPriced(topModel)
            let isPartialModel = (topModel["partiallyPriced"] as? Bool) ?? false
            let isUnpricedModel = !isPriced && !isPartialModel && mTokens > 0
            let badgeText: String
            let badgeTint: NSColor
            if isUnpricedModel {
                badgeText = L10n.t("overview.model.unpriced_badge")
                badgeTint = accessibleWarningColor()
            } else if isPartialModel {
                badgeText = L10n.t("overview.model.partial_badge")
                badgeTint = accessibleWarningColor()
            } else {
                badgeText = ""
                badgeTint = Design.blue
            }
            let costNote: String
            if isPartialModel && mUsd > 0 {
                costNote = L10n.t("overview.bento.cost_partial", ["cost": InterfaceText.formatUsd(mUsd)])
            } else if !isUnpricedModel && mUsd > 0 {
                costNote = " · \(InterfaceText.formatUsd(mUsd))"
            } else {
                costNote = ""
            }
            let row1 = Self.makeBentoSubRow(
                title: displayModel,
                copyModelId: rawModelId,
                badgeText: badgeText,
                badgeTint: badgeTint,
                subtitle: L10n.t("overview.bento.model_sub_single", ["reqs": InterfaceText.formatInteger(mReqs), "cost": costNote]),
                trailingText: L10n.t("overview.bento.tokens_trailing", ["tokens": InterfaceText.formatCompactTokens(mTokens)]),
                trailingTint: .labelColor,
                shareFraction: 1.0
            )
            bentoRightStack.addArrangedSubview(row1)
            fillWidth(row1, in: bentoRightStack)

            let bottomSpacer = NSView()
            bottomSpacer.translatesAutoresizingMaskIntoConstraints = false
            bottomSpacer.setContentHuggingPriority(NSLayoutConstraint.Priority(150), for: .vertical)
            bottomSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(150), for: .vertical)
            bentoRightStack.addArrangedSubview(bottomSpacer)
            fillWidth(bottomSpacer, in: bentoRightStack)
        } else {
            renderEmptyActiveModelsBento()
        }
    }

    func renderEmptyActiveModelsBento() {
        bentoRightStack.arrangedSubviews.forEach {
            bentoRightStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        rightBentoTitleLabel.stringValue = L10n.t("overview.bento.active_models")
        rightBentoCountBadge.stringValue = L10n.t("overview.bento.no_calls_badge")
        rightBentoCountBadge.textColor = Design.secondary

        let titleLbl = text(L10n.t("overview.bento.empty_title"), size: 12.5, weight: .medium, color: .secondaryLabelColor)
        titleLbl.alignment = .center
        titleLbl.lineBreakMode = .byTruncatingTail

        let subLbl = text(L10n.t("overview.bento.empty_sub"), size: 11, weight: .regular, color: Design.secondary.withAlphaComponent(0.85), wrap: true)
        subLbl.alignment = .center
        subLbl.maximumNumberOfLines = 2

        let centerStack = vertical([titleLbl, subLbl], spacing: 4)
        centerStack.alignment = .centerX
        centerStack.translatesAutoresizingMaskIntoConstraints = false

        let emptyHost = NSView()
        emptyHost.translatesAutoresizingMaskIntoConstraints = false
        emptyHost.identifier = NSUserInterfaceItemIdentifier("overview-bento-empty-state")
        emptyHost.setAccessibilityElement(true)
        emptyHost.setAccessibilityRole(.group)
        emptyHost.setAccessibilityLabel("\(titleLbl.stringValue)，\(subLbl.stringValue)")
        emptyHost.setContentHuggingPriority(NSLayoutConstraint.Priority(180), for: .vertical)
        emptyHost.addSubview(centerStack)
        NSLayoutConstraint.activate([
            emptyHost.heightAnchor.constraint(greaterThanOrEqualToConstant: 96),
            centerStack.centerXAnchor.constraint(equalTo: emptyHost.centerXAnchor),
            centerStack.centerYAnchor.constraint(equalTo: emptyHost.centerYAnchor),
            centerStack.leadingAnchor.constraint(greaterThanOrEqualTo: emptyHost.leadingAnchor, constant: 12),
            centerStack.trailingAnchor.constraint(lessThanOrEqualTo: emptyHost.trailingAnchor, constant: -12),
            centerStack.topAnchor.constraint(greaterThanOrEqualTo: emptyHost.topAnchor, constant: 8),
            centerStack.bottomAnchor.constraint(lessThanOrEqualTo: emptyHost.bottomAnchor, constant: -8)
        ])

        bentoRightStack.addArrangedSubview(emptyHost)
        fillWidth(emptyHost, in: bentoRightStack)
    }

    @objc func safeRelaunchAntigravityPressed() {
        app.safeRelaunchAntigravityForDebug()
    }

    func syncDebugPortBanner() {
        let showBanner = app.statusValue.mode == "debug-port-missing"
        let inFlight = app.isSafeRelaunchInFlight
        let visibilityChanged = debugPortBannerBox.isHidden != !showBanner
        debugPortTitleLabel.stringValue = L10n.t("status.debug_port_missing", fallback: "未开启调试端口")
        debugPortBodyLabel.stringValue = L10n.t("debug_port_missing.banner_body", fallback: "未带调试端口运行，请安全重启以连接；建议通过 GravityBox 启动 Antigravity。")
        let btnTitle = inFlight
            ? L10n.t("assistant.safe_relaunch_busy", fallback: "正在安全重启…")
            : L10n.t("assistant.safe_relaunch_btn", fallback: "安全重启以连接")
        safeRelaunchButton.title = btnTitle
        safeRelaunchButton.setAccessibilityLabel(btnTitle)
        safeRelaunchButton.isEnabled = !inFlight
        safeRelaunchButton.toolTip = nil
        debugPortBannerBox.isHidden = !showBanner
        safeRelaunchButton.isHidden = !showBanner
        if visibilityChanged {
            syncBentoModelLimitForViewport()
        }
    }

    func currentOverviewScope() -> EnvironmentScope {
        EnvironmentScope(rawEnvironmentId: app.overviewEnvironmentKey)
    }

    /// 当用户点击总览「刷新配额」遇到失败或恢复时，立即将前端刷新错误状态同步到总览状态行（零额外 RPC）。
    func syncLiveQuotaRefreshStatus() {
        guard app.selectedOverviewRemoteSession() == nil else { return }
        let envId = currentOverviewEnvironmentId()
        guard let summary = cachedSummariesByEnv[envId] ?? lastSuccessfulSummary ?? lastRenderedSummary else { return }
        let activeId = ((summary["accounts"] as? [String: Any])?["currentAccountId"] as? String) ?? app.activeAccountId
        let activeErr = (!activeId.isEmpty ? app.singleAccountRefreshErrors[activeId] : nil) ?? ""
        let globalErr = app.quotaRefreshError ?? ""
        let nextKey = "\(envId)|\(activeId)|\(app.quotaRefreshing ? 1 : 0)|\(app.reachable ? 1 : 0)|\(activeErr)|\(globalErr)"
        guard nextKey != lastLiveQuotaRefreshBannerKey else { return }
        lastLiveQuotaRefreshBannerKey = nextKey
        renderSummary(summary, isStaleFallback: false)
    }

    @objc func refreshActiveQuota() {
        if let remote = app.selectedOverviewRemoteSession() {
            app.refreshRemoteQuota(
                remoteKey: remote["remoteKey"] as? String,
                environmentId: currentOverviewEnvironmentId()
            )
            return
        }
        let activeId = ((lastSuccessfulSummary?["accounts"] as? [String: Any])?["currentAccountId"] as? String)
            ?? (app.resolvedActiveAccount()?["id"] as? String)
            ?? app.activeAccountId
        if !activeId.isEmpty {
            app.refreshSingleAccountQuota(id: activeId)
        } else {
            app.refreshAccountQuotas()
        }
    }

    func handleOverviewEnvironmentChanged() {
        syncContextHeader()
        let envId = currentOverviewEnvironmentId()
        let cached = cachedSummariesByEnv[envId] ?? syntheticSummaryFromUsageCache(for: envId)
        if let cached {
            renderSummary(cached, isStaleFallback: false)
        } else if let remote = app.selectedOverviewRemoteSession() {
            animateContextTransitionIfNeeded()
            renderRemoteHeroSection(remote)
        } else if let base = lastSuccessfulSummary {
            renderSummary(base, isStaleFallback: false)
        }
        metricsKey = ""
        environmentChangeGeneration &+= 1
        let targetGeneration = environmentChangeGeneration
        DispatchQueue.main.async { [weak self] in
            guard let self, self.environmentChangeGeneration == targetGeneration else { return }
            self.update(force: false)
        }
    }

    func syncRemoteSessionsUI() {
        syncContextHeader()
        let envId = currentOverviewEnvironmentId()
        if let summary = cachedSummariesByEnv[envId] ?? syntheticSummaryFromUsageCache(for: envId) ?? lastSuccessfulSummary {
            renderSummary(summary, isStaleFallback: false)
        } else if let remote = app.selectedOverviewRemoteSession() {
            renderRemoteHeroSection(remote)
        }
    }

    func syntheticSummaryFromUsageCache(for envId: String) -> [String: Any]? {
        let cacheKey = envId == "all" ? "today" : "today|env=\(envId)|acc=all"
        guard let report = app.cachedUsageReportsByPeriod[cacheKey]
            ?? (envId == "all" ? app.cachedUsageReportsByPeriod["today:all"] : nil) else {
            return nil
        }
        let summary = report["summary"] as? [String: Any] ?? [:]
        let todayTokens = intVal(summary, "totalTokens", fallback: intVal(summary, "total_tokens"))
        let todayUsd = doubleVal(summary, "estimatedUsd", fallback: doubleVal(summary, "estimated_usd"))
        let todayRequests = intVal(summary, "requestCount", fallback: intVal(summary, "request_count"))
        var usageDict: [String: Any] = [
            "selectedEnvironmentId": envId,
            "todayTokens": todayTokens,
            "estimatedUsd": todayUsd,
            "requestCount": todayRequests,
            "todayPricedModels": intVal(summary, "pricedModels", fallback: intVal(summary, "priced_models")),
            "todayUnpricedModels": intVal(summary, "unpricedModels", fallback: intVal(summary, "unpriced_models")),
            "databasesScanned": intVal(summary, "databasesScanned"),
            "databasesDiscovered": intVal(summary, "databasesDiscovered"),
            "availability": (summary["availability"] as? String) ?? "complete",
            "todayHourly": (report["todayHourly"] as? [[String: Any]]) ?? [],
            "todayByModel": (report["byModel"] as? [[String: Any]]) ?? (report["models"] as? [[String: Any]]) ?? []
        ]
        let allTimeKey = envId == "all" ? "all" : "all|env=\(envId)|acc=all"
        if let allReport = app.cachedUsageReportsByPeriod[allTimeKey]
            ?? (envId == "all" ? app.cachedUsageReportsByPeriod["all:all"] : nil),
           let allSummary = allReport["summary"] as? [String: Any],
           !allSummary.isEmpty {
            usageDict["totalTokens"] = max(todayTokens, intVal(allSummary, "totalTokens", fallback: intVal(allSummary, "total_tokens")))
            usageDict["allTimeEstimatedUsd"] = max(todayUsd, doubleVal(allSummary, "estimatedUsd", fallback: doubleVal(allSummary, "estimated_usd")))
            usageDict["totalRequestCount"] = max(todayRequests, intVal(allSummary, "requestCount", fallback: intVal(allSummary, "request_count")))
            usageDict["pricedModels"] = intVal(allSummary, "pricedModels", fallback: intVal(allSummary, "priced_models"))
            usageDict["unpricedModels"] = intVal(allSummary, "unpricedModels", fallback: intVal(allSummary, "unpriced_models"))
        } else if let cachedUsage = cachedSummariesByEnv[envId]?["usage"] as? [String: Any],
                  (cachedUsage["allTimePending"] as? Bool) != true,
                  cachedUsage["totalTokens"] != nil || cachedUsage["allTimeEstimatedUsd"] != nil || cachedUsage["totalRequestCount"] != nil {
            usageDict["totalTokens"] = max(todayTokens, intVal(cachedUsage, "totalTokens", fallback: intVal(cachedUsage, "total_tokens")))
            usageDict["allTimeEstimatedUsd"] = max(todayUsd, doubleVal(cachedUsage, "allTimeEstimatedUsd", fallback: doubleVal(cachedUsage, "estimatedUsd")))
            usageDict["totalRequestCount"] = max(todayRequests, intVal(cachedUsage, "totalRequestCount", fallback: intVal(cachedUsage, "requestCount")))
            usageDict["pricedModels"] = intVal(cachedUsage, "pricedModels", fallback: intVal(cachedUsage, "priced_models"))
            usageDict["unpricedModels"] = intVal(cachedUsage, "unpricedModels", fallback: intVal(cachedUsage, "unpriced_models"))
        } else {
            usageDict["allTimePending"] = true
        }
        if let bd = (report["environmentBreakdown"] as? [String: Any]) ?? (report["environment_breakdown"] as? [String: Any]) {
            usageDict["environmentBreakdown"] = bd
        }
        var synthetic: [String: Any] = ["usage": usageDict]
        if let baseAccounts = (cachedSummariesByEnv["all"]?["accounts"] as? [String: Any])
            ?? (lastSuccessfulSummary?["accounts"] as? [String: Any]) {
            synthetic["accounts"] = baseAccounts
        }
        return synthetic
    }

    static func overviewShareNote(
        from usageDict: [String: Any]?,
        fallbackShares: [String: Double]
    ) -> String? {
        if let breakdown = (usageDict?["environmentBreakdown"] as? [String: Any])
            ?? (usageDict?["environment_breakdown"] as? [String: Any]) {
            let localTokens = intVal(breakdown, "local_tokens", fallback: intVal(breakdown, "localTokens"))
            let sshTokens = intVal(breakdown, "ssh_tokens", fallback: intVal(breakdown, "sshTokens"))
            let hasSsh = (breakdown["has_ssh_data"] as? Bool) ?? (breakdown["hasSshData"] as? Bool) ?? (sshTokens > 0)
            if hasSsh {
                let localPct: Int
                let sshPct: Int
                if breakdown["local_share_pct"] != nil || breakdown["localSharePct"] != nil {
                    let rawLocal = doubleVal(breakdown, "local_share_pct", fallback: doubleVal(breakdown, "localSharePct"))
                    let clampedLocal = max(0, min(100, Int(round(rawLocal))))
                    localPct = clampedLocal
                    if breakdown["ssh_share_pct"] != nil || breakdown["sshSharePct"] != nil {
                        let rawSsh = doubleVal(breakdown, "ssh_share_pct", fallback: doubleVal(breakdown, "sshSharePct"))
                        sshPct = max(0, min(100, Int(round(rawSsh))))
                    } else {
                        sshPct = 100 - clampedLocal
                    }
                } else {
                    let total = localTokens + sshTokens
                    guard total > 0 else { return nil }
                    localPct = max(0, min(100, Int(round((Double(localTokens) / Double(total)) * 100.0))))
                    sshPct = 100 - localPct
                }
                if localTokens + sshTokens > 0 || localPct + sshPct > 0 {
                    return L10n.t("usage.env.share_note", ["localPct": localPct, "sshPct": sshPct])
                }
            }
        }
        if let rawLocal = fallbackShares["local"] {
            let clampedLocal = max(0, min(100, Int(round(rawLocal))))
            let remoteSum = fallbackShares
                .filter { $0.key != "local" && $0.key != "all" }
                .values
                .filter { $0.isFinite && $0 > 0 }
                .reduce(0, +)
            if remoteSum > 0 {
                let sshPct = max(0, min(100, Int(round(remoteSum))))
                return L10n.t("usage.env.share_note", ["localPct": clampedLocal, "sshPct": sshPct])
            }
        }
        return nil
    }

    func syncContextHeader(usageDict: [String: Any]? = nil) {
        let items = app.buildContextPillItems(includeAll: true, includeHistorical: false, includeSharePct: true)
        let scope = currentOverviewScope()
        contextPill.update(items: items, selectedScope: scope, isActive: !scope.isAll)
        let hasLiveSsh = items.contains { $0.kind == .ssh }

        guard hasLiveSsh else {
            contextMetaLabel.stringValue = ""
            contextMetaLabel.isHidden = true
            heroLocalScopeBadge.isHidden = true
            heroRemoteHostBadge.isHidden = true
            return
        }

        heroLocalScopeBadge.refreshTitleAndColors()
        switch scope {
        case .all:
            let allUsage = usageDict
                ?? (cachedSummariesByEnv["all"]?["usage"] as? [String: Any])
                ?? (lastSuccessfulSummary?["usage"] as? [String: Any])
                ?? app.cachedUsageReportsByPeriod["today"]
            if let note = Self.overviewShareNote(from: allUsage, fallbackShares: app.usageEnvironmentShareById) {
                contextMetaLabel.stringValue = note
                contextMetaLabel.isHidden = false
            } else {
                contextMetaLabel.stringValue = ""
                contextMetaLabel.isHidden = true
            }
            heroRemoteHostBadge.isHidden = true
            heroLocalScopeBadge.isHidden = false
        case .local:
            contextMetaLabel.stringValue = ""
            contextMetaLabel.isHidden = true
            heroRemoteHostBadge.isHidden = true
            heroLocalScopeBadge.isHidden = false
        case .remote(let envId):
            let host = app.environmentNode(for: envId)
                ?? app.canonicalRemoteHosts().first { $0.environmentId == envId }
            let winCount = host?.windowCount ?? 1
            let meta = winCount > 1
                ? L10n.t("overview.ssh.remote_pill_window_meta", ["count": winCount], fallback: "远程只读 · \(winCount) 窗口")
                : L10n.t("overview.ssh.remote_pill_meta", fallback: "远程只读")
            contextMetaLabel.stringValue = meta
            contextMetaLabel.isHidden = false
            heroLocalScopeBadge.isHidden = true
            if let host {
                heroRemoteHostBadge.update(
                    hostLabel: host.cleanHostLabel,
                    state: host.state,
                    windowCount: host.windowCount,
                    showStatusDot: true
                )
                heroRemoteHostBadge.isHidden = false
            } else {
                heroRemoteHostBadge.isHidden = true
            }
        }
    }

    func isLowCoreQuota(_ contract: QuotaPresentation.Contract) -> Bool {
        for group in contract.coreGroups {
            for win in group.windows {
                if let pct = win.percentage, pct <= 20 {
                    return true
                }
            }
        }
        return false
    }

    func primaryCoreQuotaPercentage(_ contract: QuotaPresentation.Contract) -> Int? {
        for group in contract.coreGroups {
            if let pct = group.windows.compactMap(\.percentage).min() {
                return pct
            }
        }
        return nil
    }

    @objc func inspectCompanionHost(_ sender: NSButton) {
        guard let envId = sender.identifier?.rawValue, !envId.isEmpty else { return }
        app.selectOverviewEnvironment("env:\(envId)")
    }

    @objc func companionMoreHostsPressed(_ sender: NSButton) {
        let items = app.buildContextPillItems(includeAll: true, includeHistorical: false, includeSharePct: true)
        guard items.contains(where: { $0.kind == .ssh }) else { return }
        let menu = SshEnvironmentVisuals.buildGroupedMenu(items: items, fontSize: 12.5, minimumWidth: 204)
        let currentId = currentOverviewScope().rawEnvironmentId
        for menuItem in menu.items where menuItem.representedObject != nil {
            menuItem.target = self
            menuItem.action = #selector(companionMoreMenuItemSelected(_:))
            menuItem.state = (menuItem.representedObject as? String) == currentId ? .on : .off
        }
        Design.popUpMenu(menu, below: sender)
    }

    @objc func companionMoreMenuItemSelected(_ sender: NSMenuItem) {
        guard let rawId = sender.representedObject as? String, !rawId.isEmpty else { return }
        let scope = EnvironmentScope(rawEnvironmentId: rawId)
        app.selectOverviewEnvironment(scope.overviewKey)
    }

    func clearCompanionSection() {
        companionFingerprint = ""
        if !companionRowsStack.arrangedSubviews.isEmpty {
            companionRowsStack.arrangedSubviews.forEach {
                companionRowsStack.removeArrangedSubview($0)
                $0.removeFromSuperview()
            }
        }
        companionMoreButton.isHidden = true
        companionSection.isHidden = true
    }

    func animateContextTransitionIfNeeded() {
        let nextCtx = app.overviewEnvironmentKey
        guard nextCtx != lastRenderedContextKey else { return }
        lastRenderedContextKey = nextCtx
        guard Design.shouldAnimate(in: view) else { return }
        guard let layer = heroCardBox?.layer else { return }
        let transition = CATransition()
        transition.type = .fade
        transition.duration = 0.14
        transition.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer.add(transition, forKey: kCATransition)
    }

    func applyStatusLine(warnings: [String], hasWarning: Bool) {
        let joined = warnings.joined(separator: " · ")
        if !joined.isEmpty {
            self.accountStatusLabel.isHidden = false
            self.accountStatusLabel.stringValue = joined
            self.accountStatusLabel.textColor = hasWarning ? accessibleWarningColor() : Design.secondary
        } else {
            self.accountStatusLabel.isHidden = true
            self.accountStatusLabel.stringValue = ""
        }
        self.accountStatusLabel.toolTip = nil
    }
}
