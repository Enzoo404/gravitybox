import Cocoa

extension UsagePage {
    func fetch(force: Bool = false, interruptInFlight: Bool = false) {
        if loading && !interruptInFlight { return }
        pendingFilterFetchWorkItem?.cancel()
        pendingFilterFetchWorkItem = nil
        pendingFilterFetchGeneration &+= 1
        let requestKey = metricsKeyForCurrentPeriod()
        let segIdx = selectedPeriodIndex
        let period = currentPeriod
        let requestedEnv = selectedEnvironmentId
        let requestedAcc = selectedAccountId
        let reqStart = period == "custom" ? customStartDate : ""
        let reqEnd = period == "custom" ? customEndDate : ""
        let reqStartSec = period == "custom" ? customStartSec : nil
        let reqEndSec = period == "custom" ? customEndExclusiveSec : nil
        let reqCycle = period == "custom" ? activeQuotaCycle : nil
        syncCustomDateControls()
        if period == "custom" && !isCustomDateRangeValid() {
            loading = false
            refreshButton.setBusy(false, available: app.reachable)
            syncExportButtonState(for: period, environmentId: requestedEnv, accountId: requestedAcc)
            return
        }
        let periodToken: String
        if period == "custom" {
            if let sSec = reqStartSec, let eSec = reqEndSec {
                periodToken = "\(period):ts:\(sSec)..\(eSec)"
            } else {
                periodToken = "\(period):\(reqStart)..\(reqEnd)"
            }
        } else {
            periodToken = period
        }
        let cacheKey = (requestedEnv == "all" && requestedAcc == "all") ? periodToken : "\(periodToken)|env=\(requestedEnv)|acc=\(requestedAcc)"
        let identity = UsageQueryIdentity(
            period: period,
            environmentId: requestedEnv,
            accountId: requestedAcc,
            customStartDate: reqStart,
            customEndDate: reqEnd,
            customStartSec: reqStartSec,
            customEndExclusiveSec: reqEndSec
        )
        if !force, let preloaded = app.cachedUsageReportsByPeriod[cacheKey], !identity.matches(latestReport), identity.matches(preloaded) {
            applyUsagePayload(preloaded, period: period, segIdx: segIdx, requestKey: requestKey, environmentId: requestedEnv, accountId: requestedAcc)
            if selectedEnvironmentId != requestedEnv || selectedAccountId != requestedAcc {
                return
            }
        }
        requestGeneration += 1
        let gen = requestGeneration
        loading = true
        refreshButton.setBusy(true, available: app.reachable)
        exportButton.isEnabled = false

        app.fetchUsageSummary(
            period: period,
            environmentId: requestedEnv,
            accountId: requestedAcc,
            startDate: period == "custom" ? reqStart : nil,
            endDate: period == "custom" ? reqEnd : nil,
            startSec: reqStartSec,
            endExclusiveSec: reqEndSec,
            cycleWindow: reqCycle?.window,
            cycleFamily: reqCycle?.familyKey,
            cycleResetTime: reqCycle?.resetTimeIso,
            force: force,
            allowCached: !force
        ) { [weak self, weak app = self.app] response in
            guard let self, let _ = app else { return }
            guard gen == self.requestGeneration else { return }
            self.loading = false
            self.refreshButton.setBusy(false, available: self.app.reachable)
            self.lastFetchTime = Date()
            let activePeriod = self.currentPeriod
            let sameCustom = (period != "custom")
                || (reqStartSec != nil
                    ? (reqStartSec == self.customStartSec && reqEndSec == self.customEndExclusiveSec)
                    : (self.customStartSec == nil && reqStart == self.customStartDate && reqEnd == self.customEndDate))
            if activePeriod != period
                || !sameCustom
                || self.selectedEnvironmentId != requestedEnv
                || self.selectedAccountId != requestedAcc {
                self.fetch(force: force, interruptInFlight: true)
                return
            }
            switch response {
            case .failure(let error):
                // 失败同样进入 15s 退避，避免每个 3s tick 反复请求。
                self.metricsKey = requestKey
                let sameScope = self.latestReportIdentity?.environmentId == requestedEnv
                    && self.latestReportIdentity?.accountId == requestedAcc
                let rawOldPeriod = (self.latestReport["period"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                self.rawReadErrorMessage = error.localizedDescription
                if sameScope, !self.latestReport.isEmpty, !rawOldPeriod.isEmpty {
                    self.rawReadErrorFallbackPeriod = rawOldPeriod
                    self.rawReadErrorLastOk = self.lastSuccessfulFetchAt
                } else {
                    self.rawReadErrorFallbackPeriod = nil
                    self.rawReadErrorLastOk = nil
                    self.clearDisplayedUsageState(resetIdentity: true)
                }
                self.applyReadErrorBannerText()
                self.syncExportButtonState(for: period, environmentId: requestedEnv, accountId: requestedAcc)
                self.readErrorBannerLabel.textColor = accessibleWarningColor()
                self.readErrorRetryButton.title = L10n.t("usage.error.retry")
                self.readErrorRetryButton.isEnabled = self.app.reachable
                self.readErrorBannerBox.isHidden = false
            case .success(let value):
                self.applyUsagePayload(value, period: period, segIdx: segIdx, requestKey: requestKey, environmentId: requestedEnv, accountId: requestedAcc)
            }
        }
    }

    @discardableResult
    func updateFilterBar(from value: [String: Any]) -> Bool {
        let prevEnv = selectedEnvironmentId
        let prevAcc = selectedAccountId
        app.syncUsageEnvironmentsFromReport(value)
        let envs = UsageFilterSupport.extractAvailableEnvironments(from: value)
        let accounts = UsageFilterSupport.extractAvailableAccounts(from: value)
        let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: value)
        self.availableEnvironments = envs
        self.availableAccounts = accounts
        let hasSsh = UsageFilterSupport.hasSshEnvironment(environments: envs, breakdown: breakdown)
            || !app.canonicalAllEnvironments(includeLocal: false, includeHistorical: true).isEmpty
        if !hasSsh && selectedEnvironmentId != "all" {
            let stillExists = envs.contains { ($0["id"] as? String) == selectedEnvironmentId }
            if (!stillExists || selectedEnvironmentId == "local") && !envs.isEmpty {
                selectedEnvironmentId = "all"
                app.setUsageFilterScope(
                    .all,
                    persist: true,
                    syncOverview: true,
                    syncUsagePage: false,
                    syncMenuPanel: true
                )
            }
        }
        let pillItems = refreshEnvironmentContextBarFromCurrentState()
        let normalizedAcc = UsageFilterSupport.syncAccountPopup(
            accountPopup,
            accounts: accounts,
            cachedAccounts: app.cachedAccounts,
            selectedId: selectedAccountId,
            allTitle: L10n.t("usage.account.all"),
            maxWidth: 210,
            fitsSelectedTitleOnly: true
        )
        let keepQuotaCycleTargetAccount = activeQuotaCycle != nil
            && selectedAccountId == activeQuotaCycle?.targetAccountId
            && !selectedAccountId.isEmpty
        if !keepQuotaCycleTargetAccount
            && (selectedAccountId == "unattributed"
                || (!(accounts.isEmpty && app.cachedAccounts.isEmpty) && normalizedAcc != selectedAccountId)) {
            selectedAccountId = normalizedAcc
            app.usageSelectedAccount = normalizedAcc
        }
        accountPopup.toolTip = nil
        syncContextBarVisibility()
        let summaryDict = value["summary"] as? [String: Any] ?? [:]
        let isAvailable = (summaryDict["availability"] as? String) != "unavailable"
        syncHistoricalEnvNotice(items: pillItems, available: isAvailable)

        let didFallback = (selectedEnvironmentId != prevEnv) || (selectedAccountId != prevAcc)
        guard didFallback else { return false }
        let reportPeriod = (value["period"] as? String) ?? currentPeriod
        return !UsageQueryIdentity(
            period: reportPeriod,
            environmentId: selectedEnvironmentId,
            accountId: selectedAccountId,
            customStartDate: customStartDate,
            customEndDate: customEndDate,
            customStartSec: customStartSec,
            customEndExclusiveSec: customEndExclusiveSec
        ).matches(value)
    }

    func syncHistoricalEnvNotice(items: [EnvironmentContextPill.Item], available: Bool) {
        guard available,
              selectedEnvironmentId != "all",
              selectedEnvironmentId != "local",
              let selectedItem = items.first(where: { $0.id == selectedEnvironmentId }) else {
            historicalEnvNoticeBox.isHidden = true
            return
        }
        switch selectedItem.state {
        case .historicalOnly:
            historicalEnvNoticeLabel.stringValue = L10n.t(
                "usage.env.historical_notice",
                ["host": selectedItem.hostLabel],
                fallback: "\(selectedItem.hostLabel) 当前未连接，以下为已同步的历史用量记录。"
            )
            historicalEnvBadge.title = L10n.t("usage.env.historical_badge", fallback: "历史已归档")
            historicalEnvBadge.isHidden = false
            historicalEnvNoticeBox.isHidden = false
        case .offlineRecent:
            historicalEnvNoticeLabel.stringValue = L10n.t(
                "usage.env.offline_recent_notice",
                ["host": selectedItem.hostLabel],
                fallback: "\(selectedItem.hostLabel) 刚刚断开连接，以下为已同步的近期与历史用量。"
            )
            historicalEnvBadge.isHidden = true
            historicalEnvNoticeBox.isHidden = false
        case .online, .authExpired:
            historicalEnvNoticeBox.isHidden = true
        }
    }

    func clearDisplayedUsageState(resetIdentity: Bool) {
        if resetIdentity {
            latestReport = [:]
            latestReportIdentity = nil
            renderedSnapshotKey = ""
            historicalEnvNoticeBox.isHidden = true
        }
        for label in [totalTokensMetric, usdMetric, cacheRateMetric] { label.stringValue = "—" }
        Self.applyRequestsMetricValue(requestsMetric, requests: nil)
        Self.applySpeedMetricValue(speedMetric, tps: nil)
        requestsSubcardBox?.setAccessibilityHelp(nil)
        speedSubcardBox?.setAccessibilityHelp(nil)
        speedDetail.stringValue = L10n.t("usage.speed.no_samples")
        costStatusBadge.isHidden = true
        tokensDetail.stringValue = L10n.t("usage.unavailable.tokens")
        usdDetail.stringValue = L10n.t("usage.unavailable.cost")
        usdDetail.textColor = .secondaryLabelColor
        usdDetail.isHidden = false
        requestsDetail.stringValue = L10n.t("usage.unavailable.requests")
        cacheRateDetail.stringValue = L10n.t("usage.unavailable.cache")
        cacheTrack.update(percent: .nan)
        modelRows = []; effortModelRows = []; hasThinkingEffortVariants = false
        syncContextBarVisibility()
        trendChart.points = []; donutChart.slices = []
        donutChart.isHidden = true
        donutLegendStack.arrangedSubviews.forEach { donutLegendStack.removeArrangedSubview($0); $0.removeFromSuperview() }
        modelsCountLabel.stringValue = ""
        modelsBreakdownStack.arrangedSubviews.forEach { modelsBreakdownStack.removeArrangedSubview($0); $0.removeFromSuperview() }
    }

    func applyUsagePayload(_ value: [String: Any], period: String, segIdx: Int, requestKey: String, environmentId: String? = nil, accountId: String? = nil) {
        let expectedEnv = environmentId ?? selectedEnvironmentId
        let expectedAcc = accountId ?? selectedAccountId
        let identity = UsageQueryIdentity(
            period: period,
            environmentId: expectedEnv,
            accountId: expectedAcc,
            customStartDate: customStartDate,
            customEndDate: customEndDate,
            customStartSec: customStartSec,
            customEndExclusiveSec: customEndExclusiveSec
        )
        guard identity.matches(value) else {
            self.rawReadErrorMessage = nil
            self.rawReadErrorFallbackPeriod = nil
            self.rawReadErrorLastOk = nil
            self.readErrorBannerLabel.stringValue = L10n.t("usage.error.period_mismatch")
            self.readErrorBannerLabel.textColor = accessibleWarningColor()
            self.readErrorRetryButton.title = L10n.t("usage.error.retry")
            self.readErrorRetryButton.isEnabled = self.app.reachable
            self.readErrorBannerBox.isHidden = false
            self.exportButton.isEnabled = false
            self.historicalEnvNoticeBox.isHidden = true
            return
        }
        self.rawReadErrorMessage = nil
        self.rawReadErrorFallbackPeriod = nil
        self.rawReadErrorLastOk = nil
        self.readErrorBannerBox.isHidden = true
        self.readErrorBannerLabel.stringValue = ""
        self.lastSuccessfulFetchAt = Date()
        self.metricsKey = requestKey
        self.latestReport = value
        self.latestReportIdentity = identity
        let summary = value["summary"] as? [String: Any] ?? [:]
        // Request state is independent of chart identity: a successful retry must
        // clear the old error even when the data snapshot itself did not change.
        self.updateReadStatus(summary)
        let didFallbackFilter = self.updateFilterBar(from: value)
        if didFallbackFilter {
            let fallbackKey = "\(period)|\(expectedEnv)|\(expectedAcc)->\(self.selectedEnvironmentId)|\(self.selectedAccountId)"
            if self.lastFallbackRefetchKey != fallbackKey {
                self.lastFallbackRefetchKey = fallbackKey
                self.renderedSnapshotKey = ""
                self.metricsKey = ""
                self.fetch(force: false, interruptInFlight: true)
                return
            }
        } else {
            self.lastFallbackRefetchKey = ""
        }
        let envs = UsageFilterSupport.extractAvailableEnvironments(from: value)
        let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: value)
        let total = intVal(summary, "totalTokens")
        let isUnavailable = (summary["availability"] as? String) == "unavailable"
        let envFingerprint = UsageFilterSupport.breakdownFingerprint(breakdown, environments: envs)
        let rawTpsKey = (Self.optionalPositiveDoubleVal(summary, keys: ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps"])
            ?? Self.optionalPositiveDoubleVal(value, keys: ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps"])).map { String(format: "%.1f", $0) } ?? "nil"
        let speedCountKey = intVal(summary, "speedSampleCount", fallback: intVal(summary, "speed_sample_count", fallback: intVal(value, "speedSampleCount", fallback: intVal(value, "speed_sample_count"))))
        let speedOutKey = intVal(summary, "speedOutputTokens", fallback: intVal(summary, "speed_output_tokens", fallback: intVal(value, "speedOutputTokens", fallback: intVal(value, "speed_output_tokens"))))
        let customRangeKey: String
        if period == "custom" {
            if let sSec = customStartSec, let eSec = customEndExclusiveSec {
                customRangeKey = ":ts:\(sSec)..\(eSec)"
            } else {
                customRangeKey = ":\(customStartDate)..\(customEndDate)"
            }
        } else {
            customRangeKey = ""
        }
        let rawHasEffortFlag = (value["hasThinkingEffortVariants"] as? Bool) ?? (value["has_thinking_effort_variants"] as? Bool)
        let snapshotKey = "\(value["snapshotId"] ?? ""):\(period)\(customRangeKey):\(expectedEnv):\(expectedAcc):\(summary["availability"] ?? ""):\(summary["failedDatabasesCount"] ?? 0):\(summary["skippedLargeRecords"] ?? 0):\(summary["unknownTimeRecords"] ?? 0):\(total):\(rawTpsKey):\(speedCountKey):\(speedOutKey):\(rawHasEffortFlag ?? false):\(envFingerprint)"
        if !snapshotKey.hasPrefix(":") && snapshotKey == self.renderedSnapshotKey {
            self.syncExportButtonState(for: period, environmentId: expectedEnv, accountId: expectedAcc)
            return
        }
        self.renderedSnapshotKey = snapshotKey
        self.syncExportButtonState(for: period, environmentId: expectedEnv, accountId: expectedAcc)
        if isUnavailable {
            self.clearDisplayedUsageState(resetIdentity: false)
            self.statusSummary.stringValue = L10n.t("usage.unavailable.banner"); self.statusSummary.textColor = accessibleWarningColor(); self.footerBox.isHidden = false
            return
        }
        let prompt = intVal(summary, "promptTokens")
        let output = intVal(summary, "candidatesTokens")
        let cached = intVal(summary, "cachedTokens")
        let cacheWrite = intVal(summary, "cacheWriteTokens", fallback: intVal(summary, "cache_write_tokens"))
        let requests = intVal(summary, "requestCount")
        let usd = doubleVal(summary, "estimatedUsd")
        let cacheDenom = prompt + cached + cacheWrite
        let cacheHit = doubleVal(summary, "cacheHitRate", fallback: cacheDenom > 0 ? (Double(cached) / Double(cacheDenom)) * 100.0 : 0.0)

        self.totalTokensMetric.stringValue = self.formatCompactTokens(total)
        let cacheWritePart = cacheWrite > 0 ? L10n.t("usage.tokens.cache_write_part", ["count": self.formatCompactTokens(cacheWrite)]) : ""
        let baseTokensSummary = L10n.t("usage.tokens.summary", [
            "input": self.formatCompactTokens(prompt),
            "cached": self.formatCompactTokens(cached),
            "cacheWrite": cacheWritePart,
            "output": self.formatCompactTokens(output)
        ])
        self.tokensDetail.stringValue = baseTokensSummary
        let rawRows = (value["byModel"] as? [[String: Any]]) ?? (value["models"] as? [[String: Any]]) ?? []
        let rows = ModelUsageFold.sortByUsage(ModelUsageFold.foldThinkingVariants(rawRows))
        let rawEffortRows = (value["byModelEffort"] as? [[String: Any]]) ?? (value["by_model_effort"] as? [[String: Any]]) ?? []
        let detectedVariants = rawEffortRows.contains {
            UsageMetricsPresentation.thinkingEffortDisplayLabel(($0["thinkingEffort"] as? String) ?? ($0["thinking_effort"] as? String)) != nil
        }
        self.hasThinkingEffortVariants = rawHasEffortFlag ?? detectedVariants
        self.effortModelRows = rawEffortRows.isEmpty ? rows : ModelUsageFold.sortByUsage(rawEffortRows)
        self.effortModeSegment.selectedSegment = self.isEffortSplitMode ? 1 : 0
        self.syncContextBarVisibility()
        let pricedCount = (summary["pricedModels"] as? Int) ?? (summary["priced_models"] as? Int) ?? (value["pricedModels"] as? Int) ?? 0
        let unpricedCount = (summary["unpricedModels"] as? Int) ?? (summary["unpriced_models"] as? Int) ?? (value["unpricedModels"] as? Int) ?? 0
        let costSummary = UsageMetricsPresentation.evaluateCost(
            foldedModels: rows,
            pricedCount: pricedCount,
            unpricedCount: unpricedCount,
            usd: usd
        )
        let effectiveUnpricedCount = costSummary.effectiveUnpricedCount
        self.costTitle.stringValue = L10n.t("usage.section.cost")
        let isAllUnpriced = costSummary.isAllUnpriced
        let isPartialCost = costSummary.isPartialCost
        self.usdMetric.stringValue = isAllUnpriced ? L10n.t("menu_panel.usage.unpriced") : self.formatUsd(usd)
        self.costStatusBadge.isHidden = !isPartialCost
        if isPartialCost {
            self.costStatusBadge.title = L10n.t("usage.cost.partial_badge")
            self.costStatusBadge.tint = accessibleWarningColor()
        }
        self.usdDetail.stringValue = ""
        self.usdDetail.isHidden = true

        self.cacheRateMetric.stringValue = UsageMetricsPresentation.formatCacheHitRate(denom: cacheDenom, cacheHitRate: cacheHit)
        self.cacheTrack.update(percent: cacheDenom > 0 ? cacheHit : 0)
        self.cacheRateDetail.stringValue = L10n.t("usage.cache.read_detail", ["count": self.formatCompactTokens(cached)])

        Self.applyRequestsMetricValue(self.requestsMetric, requests: requests)
        let avgIn = requests > 0 ? total / requests : 0
        self.requestsDetail.stringValue = requests > 0 ? L10n.t("usage.requests.avg_per_call", ["count": self.formatCompactTokens(avgIn)]) : L10n.t("usage.requests.none")
        let reqHelp: String? = requests > 0
            ? L10n.t("usage.requests.subcard_tooltip", [
                "count": InterfaceText.formatInteger(requests),
                "avg": self.formatCompactTokens(avgIn)
            ])
            : nil
        self.requestsSubcardBox?.setAccessibilityHelp(reqHelp)
        self.requestsMetric.setAccessibilityHelp(reqHelp)
        self.requestsDetail.setAccessibilityHelp(reqHelp)

        let avgTps = Self.optionalPositiveDoubleVal(summary, keys: ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps"])
            ?? Self.optionalPositiveDoubleVal(value, keys: ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps"])
        let speedSamples = intVal(
            summary,
            "speedSampleCount",
            fallback: intVal(summary, "speed_sample_count", fallback: intVal(value, "speedSampleCount", fallback: intVal(value, "speed_sample_count")))
        )
        let speedOutputTokens = intVal(
            summary,
            "speedOutputTokens",
            fallback: intVal(summary, "speed_output_tokens", fallback: intVal(value, "speedOutputTokens", fallback: intVal(value, "speed_output_tokens")))
        )
        Self.applySpeedMetricValue(self.speedMetric, tps: avgTps)
        if UsageMetricsPresentation.formatOutputTps(avgTps) != nil {
            self.speedDetail.stringValue = speedSamples > 0
                ? L10n.t("usage.speed.weighted_desc", ["count": InterfaceText.formatCompactCount(speedSamples, compactThreshold: 10_000)])
                : ""
            let speedHelp: String? = speedSamples > 0
                ? (speedOutputTokens > 0
                    ? L10n.t("usage.speed.subcard_tooltip_tokens", [
                        "count": InterfaceText.formatInteger(speedSamples),
                        "tokens": self.formatCompactTokens(speedOutputTokens)
                    ])
                    : L10n.t("usage.speed.subcard_tooltip", ["count": InterfaceText.formatInteger(speedSamples)]))
                : nil
            self.speedSubcardBox?.setAccessibilityHelp(speedHelp)
            self.speedMetric.setAccessibilityHelp(speedHelp)
            self.speedDetail.setAccessibilityHelp(speedHelp)
        } else {
            self.speedDetail.stringValue = L10n.t("usage.speed.no_samples")
            self.speedSubcardBox?.setAccessibilityHelp(nil)
            self.speedMetric.setAccessibilityHelp(nil)
            self.speedDetail.setAccessibilityHelp(nil)
        }

        self.updateReadStatus(summary, foldedUnpricedCount: effectiveUnpricedCount)

        let outdated = rows.filter { ($0["pricingStatus"] as? String ?? "") == "expired" }.count
        var costNotes: [String] = []
        if effectiveUnpricedCount > 0 {
            costNotes.append(L10n.t("usage.cost.unpriced_models_note", ["count": effectiveUnpricedCount]))
        }
        if outdated > 0 {
            costNotes.append(L10n.t("usage.cost.outdated_models", ["count": outdated]))
        }
        if !costNotes.isEmpty {
            self.usdDetail.stringValue = costNotes.joined(separator: " · ")
            self.usdDetail.textColor = accessibleWarningColor()
            self.usdDetail.isHidden = false
        } else {
            self.usdDetail.textColor = .secondaryLabelColor
            self.usdDetail.isHidden = true
        }
        self.modelRows = rows
        let scroll = self.view as? NSScrollView
        let preservedOrigin = self.restoreScroll ? self.app.usageScrollOrigin : (scroll?.contentView.bounds.origin ?? .zero)
        self.restoreScroll = false
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0
            ctx.allowsImplicitAnimation = false
            self.updateChartsAndBreakdown(summary: summary, value: value, segIdx: segIdx, totalTokens: total, totalUsd: usd)
            scroll?.layoutSubtreeIfNeeded()
            if let scroll {
                let maxY = max(0, (scroll.documentView?.bounds.height ?? 0) - scroll.contentView.bounds.height)
                let clampedY = max(0, min(preservedOrigin.y, maxY))
                scroll.contentView.scroll(to: NSPoint(x: 0, y: clampedY))
                scroll.reflectScrolledClipView(scroll.contentView)
            }
        }
    }

    func updateReadStatus(_ summary: [String: Any], foldedUnpricedCount: Int? = nil) {
        let failed = intVal(summary, "failedDatabasesCount", fallback: intVal(summary, "failed_databases_count"))
        let skipped = intVal(summary, "skippedLargeRecords", fallback: intVal(summary, "skipped_large_records"))
        let unknown = intVal(summary, "unknownTimeRecords")
        let scanned = intVal(summary, "databasesScanned")
        let discovered = intVal(summary, "databasesDiscovered", fallback: scanned)
        let unpriced = foldedUnpricedCount ?? intVal(summary, "unpricedModels", fallback: intVal(summary, "unpriced_models"))
        let scope = InterfaceText.usageScope(scanned: scanned, discovered: discovered, failed: failed, skipped: skipped, unknown: unknown)
        let cached = summary["availability"] as? String == "cached"
        let rawWarnings = summary["pricing_warnings"] as? [String] ?? []
        let warningCodes = summary["pricing_warning_codes"] as? [String]
        let suppressedCodes: Set<String> = ["legacy_json_migrated", "legacy_ledger_migrated", "historical_receipts_locked"]
        let isLegacyWarningText: (String) -> Bool = { text in
            text.hasPrefix("旧JSON")
                || text.hasPrefix("旧账本")
                || text.hasPrefix("历史金额凭据")
                || text.hasPrefix("Legacy JSON")
                || text.hasPrefix("Legacy ledger")
                || text.hasPrefix("Historical cost")
        }
        let warnings: [String]
        if let warningCodes, warningCodes.count == rawWarnings.count {
            warnings = zip(warningCodes, rawWarnings).compactMap { code, text in
                guard !suppressedCodes.contains(code), !isLegacyWarningText(text) else { return nil }
                return text
            }
        } else {
            warnings = rawWarnings.filter { !isLegacyWarningText($0) }
        }
        var parts: [String] = []
        if cached { parts.append(L10n.t("usage.status.cached_record")) }
        let hasScopeIssue = failed > 0 || skipped > 0 || unknown > 0 || (discovered > 0 && scanned < discovered)
        if hasScopeIssue || cached {
            parts.append(scope)
        }
        if unpriced > 0 {
            parts.append(L10n.t("usage.status.unpriced_models", ["count": unpriced]))
        }
        if !warnings.isEmpty {
            parts.append(warnings.joined(separator: L10n.shared.isEnglish ? "; " : "；"))
        }
        statusSummary.stringValue = parts.joined(separator: " · ")
        let hasWarning = hasScopeIssue || cached || unpriced > 0 || !warnings.isEmpty
        statusSummary.textColor = hasWarning ? accessibleWarningColor() : .secondaryLabelColor
        footerBox.isHidden = !hasWarning
    }

    func applyReadErrorBannerText() {
        guard !readErrorBannerBox.isHidden || rawReadErrorMessage != nil else { return }
        guard let rawErr = rawReadErrorMessage else { return }
        let safeError = app.maskSensitiveText(rawErr)
        if let rawOldPeriod = rawReadErrorFallbackPeriod {
            let localizedOldPeriod: String
            switch rawOldPeriod {
            case "today": localizedOldPeriod = L10n.t("usage.period.today")
            case "7d": localizedOldPeriod = L10n.t("usage.period.7d")
            case "30d": localizedOldPeriod = L10n.t("usage.period.30d")
            case "all": localizedOldPeriod = L10n.t("usage.period.all")
            case "custom": localizedOldPeriod = L10n.t("usage.period.custom")
            default: localizedOldPeriod = rawOldPeriod
            }
            if let lastOk = rawReadErrorLastOk {
                let timeStr = Self.snapshotTimeFormatter.string(from: lastOk)
                readErrorBannerLabel.stringValue = L10n.t(
                    "usage.error.read_keep_cached_time",
                    ["period": localizedOldPeriod, "time": timeStr, "error": safeError]
                )
            } else {
                readErrorBannerLabel.stringValue = L10n.t(
                    "usage.error.read_keep_cached",
                    ["period": localizedOldPeriod, "error": safeError]
                )
            }
        } else {
            readErrorBannerLabel.stringValue = L10n.t(
                "menu_panel.usage.read_failed",
                ["error": safeError],
                fallback: "读取失败：\(safeError)"
            )
        }
    }

    func updateChartsAndBreakdown(summary: [String: Any], value: [String: Any], segIdx: Int, totalTokens: Int, totalUsd: Double) {
        let signpost = PerformanceSignpost.begin("UsageChartsAndBreakdown")
        defer { PerformanceSignpost.end("UsageChartsAndBreakdown", signpost) }
        if let rows = (value["byModel"] as? [[String: Any]]) ?? (value["models"] as? [[String: Any]]) {
            self.modelRows = ModelUsageFold.sortByUsage(ModelUsageFold.foldThinkingVariants(rows))
        }
        if let rawEffort = (value["byModelEffort"] as? [[String: Any]]) ?? (value["by_model_effort"] as? [[String: Any]]) {
            let detected = rawEffort.contains {
                UsageMetricsPresentation.thinkingEffortDisplayLabel(($0["thinkingEffort"] as? String) ?? ($0["thinking_effort"] as? String)) != nil
            }
            let backendFlag = (value["hasThinkingEffortVariants"] as? Bool) ?? (value["has_thinking_effort_variants"] as? Bool)
            self.hasThinkingEffortVariants = backendFlag ?? detected
            self.effortModelRows = rawEffort.isEmpty ? self.modelRows : ModelUsageFold.sortByUsage(rawEffort)
            self.syncContextBarVisibility()
        }
        let showEffortSplit = hasThinkingEffortVariants && isEffortSplitMode
        let activeRows = showEffortSplit ? effortModelRows : modelRows

        // 1. 更新趋势柱状图
        let resolvedPeriod = periods[max(0, min(periods.count - 1, segIdx))]
        if resolvedPeriod == "today" {
            let hourly = (value["todayHourly"] as? [[String: Any]]) ?? (summary["today_hourly"] as? [[String: Any]]) ?? []
            let pts = UsageTrendChartView.todayPoints(hourly)
            trendChart.points = pts
        } else if resolvedPeriod == "custom" {
            let customRange = (value["customRange"] as? [String: Any]) ?? (value["custom_range"] as? [String: Any])
            let resolvedStart = ((customRange?["startDate"] as? String) ?? (customRange?["start_date"] as? String) ?? customStartDate)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let isExactTimestamp = (customRange?["isExactTimestamp"] as? Bool)
                ?? (customRange?["is_exact_timestamp"] as? Bool)
                ?? (customStartSec != nil)
            let useHourly = (customRange?["useHourly"] as? Bool)
                ?? (customRange?["use_hourly"] as? Bool)
                ?? false
            let isSingleDay = (customRange?["isSingleDay"] as? Bool)
                ?? (customRange?["is_single_day"] as? Bool)
                ?? (!customStartDate.isEmpty && customStartDate == customEndDate)
            if isExactTimestamp && useHourly {
                let hourly = (value["todayHourly"] as? [[String: Any]]) ?? (summary["today_hourly"] as? [[String: Any]]) ?? []
                trendChart.points = UsageTrendChartView.exactHourlyPoints(hourly)
            } else if isSingleDay && !isExactTimestamp {
                let hourly = (value["todayHourly"] as? [[String: Any]]) ?? (summary["today_hourly"] as? [[String: Any]]) ?? []
                let isToday = resolvedStart == Self.isoDayString(from: Date())
                trendChart.points = UsageTrendChartView.hourlyPoints(hourly, isToday: isToday, datePrefix: resolvedStart.isEmpty ? nil : resolvedStart)
            } else {
                let daily = (value["dailyTrends"] as? [[String: Any]]) ?? (summary["daily_trends"] as? [[String: Any]]) ?? []
                let todayIso = isExactTimestamp ? Self.isoDayString(from: Date()) : nil
                trendChart.points = UsageTrendChartView.dailyPoints(daily, markFutureAfter: todayIso)
            }
        } else {
            let daily = (value["dailyTrends"] as? [[String: Any]]) ?? (summary["daily_trends"] as? [[String: Any]]) ?? []
            // segIdx == 1: 7天; segIdx == 2: 30天; segIdx == 3: 全部 (展示完整 30 天或更长历史，长跨度由 dailyPoints 自动周/月聚合)
            let count = segIdx == 1 ? 7 : (segIdx == 2 ? 30 : max(30, daily.count))
            let slice = Array(daily.suffix(count))
            trendChart.points = UsageTrendChartView.dailyPoints(slice)
        }
        let maxPoint = trendChart.points.max(by: { $0.tokens < $1.tokens })
        let peakText = (maxPoint != nil && maxPoint!.tokens > 0) ? L10n.t("usage.chart.peak_suffix", ["label": maxPoint!.label, "tokens": formatCompactTokens(maxPoint!.tokens)]) : ""
        trendChart.setAccessibilityElement(true)
        trendChart.setAccessibilityLabel("\(trendTitleLabel.stringValue)\(peakText)")

        // 2. 更新环图与图例（始终按模型基座汇总，避免底部思考档切换反向联动上方费用卡；超出项合并为「其他」）
        donutLegendStack.arrangedSubviews.forEach {
            donutLegendStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        var slices: [ModelDonutChartView.Slice] = []

        // 先筛选已计价且有费用的模型（甜甜圈始终按基座模型折叠），按费用降序排序
        let pricedModels = modelRows.filter {
            let mUsd = doubleVal($0, "estimatedUsd", fallback: doubleVal($0, "estimated_usd"))
            let isPriced = (($0["priced"] as? Bool) ?? (mUsd > 0)) || ($0["partiallyPriced"] as? Bool == true)
            return isPriced && mUsd > 0
        }.sorted {
            let u1 = doubleVal($0, "estimatedUsd", fallback: doubleVal($0, "estimated_usd"))
            let u2 = doubleVal($1, "estimatedUsd", fallback: doubleVal($1, "estimated_usd"))
            return u1 > u2
        }

        let totalPricedUsd = pricedModels.reduce(0.0) { $0 + doubleVal($1, "estimatedUsd", fallback: doubleVal($1, "estimated_usd")) }
        let effectiveTotalUsd = max(totalUsd, totalPricedUsd)

        let topCount = 4
        var topSlices: [(name: String, usd: Double, tokens: Int, color: NSColor, accessibilityDetail: String?)] = []
        var otherUsd = 0.0
        var otherTokens = 0
        var otherCount = 0
        var otherItems: [(name: String, usd: Double)] = []

        for (idx, item) in pricedModels.enumerated() {
            let name = InterfaceText.localizedModelLabel(item["model"] as? String)
            let mUsd = doubleVal(item, "estimatedUsd", fallback: doubleVal(item, "estimated_usd"))
            let mTokens = intVal(item, "totalTokens", fallback: intVal(item, "total_tokens"))
            if idx < topCount || pricedModels.count <= 5 {
                let color = palette[idx % palette.count]
                topSlices.append((name: name, usd: mUsd, tokens: mTokens, color: color, accessibilityDetail: nil))
            } else {
                otherUsd += mUsd
                otherTokens += mTokens
                otherCount += 1
                otherItems.append((name: name, usd: mUsd))
            }
        }

        if otherCount > 0 && otherUsd > 0 {
            let sep = L10n.shared.isEnglish ? ", " : "、"
            let preview = otherItems.prefix(6).map { "\($0.name) (\(self.formatUsd($0.usd)))" }.joined(separator: sep)
            let tip = otherItems.count > 6 ? "\(preview)…" : preview
            topSlices.append((
                name: L10n.t("usage.donut.other_models", ["count": otherCount]),
                usd: otherUsd,
                tokens: otherTokens,
                color: Design.color(0x94A3B8, 0x64748B),
                accessibilityDetail: tip
            ))
        }

        let allocatedPcts = ModelDonutChartView.allocateRoundedPercentages(
            values: topSlices.map(\.usd),
            total: effectiveTotalUsd
        )

        for (idx, slice) in topSlices.enumerated() {
            slices.append(.init(model: slice.name, usd: slice.usd, tokens: slice.tokens, color: slice.color))

            let dot = NSBox()
            dot.boxType = .custom; dot.borderWidth = 0; dot.cornerRadius = 4; dot.fillColor = slice.color
            dot.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([dot.widthAnchor.constraint(equalToConstant: 8), dot.heightAnchor.constraint(equalToConstant: 8)])

            let pct = allocatedPcts.indices.contains(idx) ? allocatedPcts[idx] : 0
            let pctText = (slice.usd > 0 && pct == 0) ? "<1%" : "\(pct)%"
            let nameLbl = text(slice.name, size: 12, weight: .medium, wrap: false)
            nameLbl.maximumNumberOfLines = 1
            nameLbl.lineBreakMode = .byTruncatingTail
            nameLbl.cell?.wraps = false
            nameLbl.cell?.truncatesLastVisibleLine = true
            nameLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            let usdDisplay = self.formatUsd(slice.usd)
            let valLbl = text(L10n.t("usage.donut.value_share", ["usd": usdDisplay, "pct": pctText]), size: 10.5, weight: .regular, color: .secondaryLabelColor)
            valLbl.lineBreakMode = .byTruncatingTail
            valLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            valLbl.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
            let details = vertical([nameLbl, valLbl], spacing: 1.5)
            fillWidth(nameLbl, in: details); fillWidth(valLbl, in: details)
            let dotWrap = NSView()
            dotWrap.translatesAutoresizingMaskIntoConstraints = false
            dotWrap.addSubview(dot)
            NSLayoutConstraint.activate([
                dotWrap.widthAnchor.constraint(equalToConstant: 8),
                dotWrap.heightAnchor.constraint(equalToConstant: 14),
                dot.centerXAnchor.constraint(equalTo: dotWrap.centerXAnchor),
                dot.centerYAnchor.constraint(equalTo: dotWrap.centerYAnchor)
            ])
            let row = horizontal([dotWrap, details], spacing: 7)
            row.alignment = .top
            row.setAccessibilityHelp(slice.accessibilityDetail)
            nameLbl.setAccessibilityHelp(slice.accessibilityDetail)
            valLbl.setAccessibilityHelp(slice.accessibilityDetail)
            details.translatesAutoresizingMaskIntoConstraints = false
            details.widthAnchor.constraint(equalTo: row.widthAnchor, constant: -15).isActive = true
            donutLegendStack.addArrangedSubview(row)
            fillWidth(row, in: donutLegendStack)
        }

        if slices.isEmpty {
            let zeroHint = modelRows.isEmpty ? L10n.t("usage.donut.empty_calls") : modelRows.contains(where: { $0["priced"] as? Bool == true }) ? L10n.t("usage.donut.zero_cost") : L10n.t("usage.donut.no_pricing")
            let hintLbl = text(zeroHint, size: 12, color: .secondaryLabelColor, wrap: true)
            donutLegendStack.addArrangedSubview(hintLbl)
            fillWidth(hintLbl, in: donutLegendStack)
        }
        donutChart.isHidden = slices.isEmpty
        donutChart.slices = slices
        donutChart.totalUsd = effectiveTotalUsd
        let topModelName = topSlices.first?.name ?? L10n.t("usage.donut.none_model")
        let topPct = topSlices.first.map { slice in effectiveTotalUsd > 0 ? Int(round((slice.usd / effectiveTotalUsd) * 100)) : 0 } ?? 0
        donutChart.setAccessibilityElement(true)
        donutChart.setAccessibilityLabel(pricedModels.isEmpty && !activeRows.isEmpty ? L10n.t("usage.donut.a11y_unpriced") : L10n.t("usage.donut.a11y_summary", ["total": self.formatUsd(effectiveTotalUsd), "model": topModelName, "pct": topPct]))

        updateModelsBreakdownList(totalTokens: totalTokens, animateTransition: false)
    }

    func updateModelsBreakdownList(totalTokens: Int, animateTransition: Bool = false) {
        let showEffortSplit = hasThinkingEffortVariants && isEffortSplitMode
        let activeRows = showEffortSplit ? effortModelRows : modelRows
        let scroll = animateTransition ? (self.view as? NSScrollView) : nil
        let preservedOrigin = scroll?.contentView.bounds.origin ?? .zero

        if animateTransition && Design.shouldAnimate(in: modelsBreakdownStack) {
            modelsBreakdownStack.wantsLayer = true
            let transition = CATransition()
            transition.type = .fade
            transition.duration = 0.18
            transition.timingFunction = CAMediaTimingFunction(name: .easeOut)
            modelsBreakdownStack.layer?.add(transition, forKey: "gbEffortBreakdownFade")
        }

        // Visible summaries use real model metrics.
        modelsBreakdownStack.arrangedSubviews.forEach {
            modelsBreakdownStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        if activeRows.isEmpty {
            modelsCountLabel.stringValue = ""
        } else if showEffortSplit {
            modelsCountLabel.stringValue = activeRows.count == 1
                ? L10n.t("usage.models.entry_single")
                : L10n.t("usage.models.entries_count", ["count": activeRows.count])
        } else {
            modelsCountLabel.stringValue = L10n.t("usage.models.count", ["count": activeRows.count])
        }

        guard !activeRows.isEmpty else {
            let empty = vertical([symbol("chart.bar.doc.horizontal", size: 22, color: Design.secondary), text(L10n.t("usage.models.empty"), size: 13, color: Design.secondary)], spacing: 10)
            empty.alignment = .centerX; empty.heightAnchor.constraint(greaterThanOrEqualToConstant: 90).isActive = true
            modelsBreakdownStack.addArrangedSubview(empty); fillWidth(empty, in: modelsBreakdownStack)
            return
        }

        for item in activeRows {
            let name = InterfaceText.localizedModelLabel(item["model"] as? String)
            let rawModelId = (item["modelId"] as? String) ?? (item["model_id"] as? String)
            let effortRaw = showEffortSplit ? ((item["thinkingEffort"] as? String) ?? (item["thinking_effort"] as? String)) : nil
            let itemTps = Self.optionalPositiveDoubleVal(item, keys: ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps", "outputTps", "output_tps"])
            let mTokens = intVal(item, "totalTokens", fallback: intVal(item, "total_tokens"))
            let mIn = intVal(item, "promptTokens", fallback: intVal(item, "input_tokens"))
            let mOut = intVal(item, "candidatesTokens", fallback: intVal(item, "output_tokens"))
            let mReq = intVal(item, "requestCount", fallback: intVal(item, "request_count"))
            let mUsd = doubleVal(item, "estimatedUsd", fallback: doubleVal(item, "estimated_usd"))
            let rawRatio = totalTokens > 0 ? (Double(mTokens) / Double(totalTokens)) * 100.0 : 0.0
            let sharePct = totalTokens > 0 ? max(0, min(100, Int(round(rawRatio)))) : 0
            let shareText = (mTokens > 0 && sharePct == 0) ? "<1%" : "\(sharePct)%"
            let isItemPriced = UsageMetricsPresentation.isModelRowPriced(item)
            var usdStr: String
            let isItemUnpriced = !(isItemPriced || (item["partiallyPriced"] as? Bool == true)) && mTokens > 0
            if isItemPriced || (item["partiallyPriced"] as? Bool == true) {
                usdStr = self.formatUsd(mUsd)
            } else {
                usdStr = mTokens > 0 ? L10n.t("menu_panel.usage.unpriced") : "$0.00"
            }
            if item["partiallyPriced"] as? Bool == true { usdStr = L10n.t("usage.models.partial_prefix") + usdStr }
            let row = ModelUsageRow(
                name: name,
                rawModelId: rawModelId,
                tokens: formatCompactTokens(mTokens),
                input: formatCompactTokens(mIn),
                output: formatCompactTokens(mOut),
                requests: mReq,
                cost: usdStr,
                share: sharePct,
                shareText: shareText,
                isUnpriced: isItemUnpriced,
                thinkingEffort: effortRaw,
                medianOutputTps: itemTps
            )
            if !modelsBreakdownStack.arrangedSubviews.isEmpty {
                let line = divider(); modelsBreakdownStack.addArrangedSubview(line); fillWidth(line, in: modelsBreakdownStack)
            }
            modelsBreakdownStack.addArrangedSubview(row); fillWidth(row, in: modelsBreakdownStack)
        }

        if let scroll {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0
                ctx.allowsImplicitAnimation = false
                scroll.layoutSubtreeIfNeeded()
                let maxY = max(0, (scroll.documentView?.bounds.height ?? 0) - scroll.contentView.bounds.height)
                let clampedY = max(0, min(preservedOrigin.y, maxY))
                if abs(scroll.contentView.bounds.origin.y - clampedY) > 0.5 {
                    scroll.contentView.scroll(to: NSPoint(x: 0, y: clampedY))
                    scroll.reflectScrolledClipView(scroll.contentView)
                }
            }
        }
    }

    @objc func showLog() {
        guard let window = app.window, window.activeSheetWindow == nil else { return }
        let selectedPeriod = currentPeriod
        if selectedPeriod == "custom" && !isCustomDateRangeValid() {
            syncCustomDateControls()
            return
        }
        let selectedCycle = (selectedPeriod == "custom") ? activeQuotaCycle : nil
        let customLabel: String? = selectedCycle.map { "\($0.buttonShortTitle) · \($0.rangeSummaryText)" }
        let localizedLabelProvider: (() -> String?)? = selectedCycle.map { cyc in
            { [weak self] in
                guard let self else { return nil }
                let resolved = self.resolveQuotaCycleCatalog().first(where: { $0.id == cyc.id && $0.isAvailable })
                if let resolved {
                    return "\(resolved.buttonShortTitle) · \(resolved.rangeSummaryText)"
                }
                let is5h = cyc.window == "5h"
                let shortTitle: String
                if cyc.familyKey == "all" {
                    shortTitle = L10n.t(is5h ? "usage.custom.cycle.5h" : "usage.custom.cycle.weekly")
                } else {
                    let fShort = cyc.familyTitle == "Claude/GPT"
                        ? "Claude"
                        : (cyc.familyTitle.count > 10
                            ? String(cyc.familyTitle.prefix(10))
                            : (cyc.familyTitle.isEmpty ? cyc.familyKey : cyc.familyTitle))
                    shortTitle = L10n.t(
                        is5h ? "usage.custom.cycle.family_5h_short" : "usage.custom.cycle.family_weekly_short",
                        ["family": fShort]
                    )
                }
                return "\(shortTitle) · \(cyc.rangeSummaryText)"
            }
        }
        let controller = UsageLogController(
            app: app,
            period: selectedPeriod,
            environmentId: selectedEnvironmentId,
            accountId: selectedAccountId,
            customStartDate: selectedPeriod == "custom" ? customStartDate : nil,
            customEndDate: selectedPeriod == "custom" ? customEndDate : nil,
            customStartSec: selectedPeriod == "custom" ? customStartSec : nil,
            customEndExclusiveSec: selectedPeriod == "custom" ? customEndExclusiveSec : nil,
            customRangeLabel: customLabel,
            localizedCustomRangeLabelProvider: localizedLabelProvider
        )
        logController = controller; controller.show(in: window) { [weak self] in self?.logController = nil }
    }
    @objc func showExportMenu() {
        guard !loading, exportButton.isEnabled else { return }
        let menu = NSMenu()
        let jsonItem = NSMenuItem(title: L10n.t("usage.export.json"), action: #selector(exportUsageAsJSON), keyEquivalent: "")
        jsonItem.target = self
        menu.addItem(jsonItem)
        let csvItem = NSMenuItem(title: L10n.t("usage.export.csv"), action: #selector(exportUsageAsCSV), keyEquivalent: "")
        csvItem.target = self
        menu.addItem(csvItem)
        Design.popUpMenu(menu, below: exportButton, spacing: 4)
    }

    @objc func exportUsage() {
        performExportUsage(format: .json)
    }

    @objc func exportUsageAsJSON() {
        performExportUsage(format: .json)
    }

    @objc func exportUsageAsCSV() {
        performExportUsage(format: .csv)
    }

    func performExportUsage(format: UsageExportFormat) {
        let selected = currentPeriod
        let identity = UsageQueryIdentity(
            period: selected,
            environmentId: selectedEnvironmentId,
            accountId: selectedAccountId,
            customStartDate: customStartDate,
            customEndDate: customEndDate,
            customStartSec: customStartSec,
            customEndExclusiveSec: customEndExclusiveSec
        )
        guard !loading, exportButton.isEnabled, identity.matches(latestReport), latestReport["snapshotId"] != nil, let window = app.window else { return }
        var snapshot = latestReport
        if snapshot["environmentId"] == nil { snapshot["environmentId"] = selectedEnvironmentId }
        if snapshot["accountId"] == nil { snapshot["accountId"] = selectedAccountId }
        if snapshot["selectedEnvironmentId"] == nil && snapshot["selected_environment_id"] == nil {
            snapshot["selectedEnvironmentId"] = selectedEnvironmentId
        }
        if snapshot["selectedAccountId"] == nil && snapshot["selected_account_id"] == nil {
            snapshot["selectedAccountId"] = selectedAccountId
        }
        if selected == "custom", snapshot["customRange"] == nil && snapshot["custom_range"] == nil {
            var rangeDict: [String: Any] = ["startDate": customStartDate, "endDate": customEndDate]
            if let s = customStartSec, let e = customEndExclusiveSec {
                rangeDict["startSec"] = s
                rangeDict["endExclusiveSec"] = e
                rangeDict["isExactTimestamp"] = true
            }
            snapshot["customRange"] = rangeDict
        }
        let exportPeriodSlug: String
        if selected == "custom", let cyc = activeQuotaCycle {
            exportPeriodSlug = cyc.familyKey == "all" ? "cycle-\(cyc.window)" : "cycle-\(cyc.familyKey)-\(cyc.window)"
        } else if selected == "custom", !customStartDate.isEmpty, !customEndDate.isEmpty {
            exportPeriodSlug = "custom-\(customStartDate)-to-\(customEndDate)"
        } else {
            exportPeriodSlug = selected
        }
        let privacy = AccountIdentity.isPrivacyMaskEnabled
            ? UsageExportPrivacy(accounts: UsageFilterSupport.extractAvailableAccounts(from: snapshot) + app.cachedAccounts + app.remoteSessions, accountId: selectedAccountId)
            : nil
        let exactCycle: (startSec: Int, endExclusiveSec: Int, window: String)? = {
            guard selected == "custom",
                  let cyc = activeQuotaCycle,
                  let sSec = cyc.startSec,
                  let eSec = cyc.endExclusiveSec,
                  eSec > sSec else {
                return nil
            }
            return (sSec, eSec, cyc.window)
        }()
        switch format {
        case .json:
            var exportSnapshot = snapshot
            if let exactCycle {
                let iso = ISO8601DateFormatter()
                iso.formatOptions = [.withInternetDateTime]
                exportSnapshot["startSec"] = exactCycle.startSec
                exportSnapshot["endExclusiveSec"] = exactCycle.endExclusiveSec
                exportSnapshot["startUtc"] = iso.string(from: Date(timeIntervalSince1970: TimeInterval(exactCycle.startSec)))
                exportSnapshot["endExclusiveUtc"] = iso.string(from: Date(timeIntervalSince1970: TimeInterval(exactCycle.endExclusiveSec)))
                exportSnapshot["cycleWindow"] = exactCycle.window
            }
            saveUsageJSON(privacy?.record(exportSnapshot) ?? exportSnapshot, name: L10n.t("usage.models.export_filename", ["period": exportPeriodSlug]), window: window, app: app)
        case .csv:
            let csv = UsageCsvExporter.buildUsageSummaryCsv(
                report: snapshot,
                period: selected,
                startDate: selected == "custom" ? customStartDate : "",
                endDate: selected == "custom" ? customEndDate : "",
                environmentId: selectedEnvironmentId,
                accountId: selectedAccountId,
                effortSplit: hasThinkingEffortVariants && isEffortSplitMode,
                maskPrivacy: privacy != nil,
                privacy: privacy,
                startSec: exactCycle?.startSec,
                endExclusiveSec: exactCycle?.endExclusiveSec,
                cycleWindow: exactCycle?.window
            )
            saveUsageCSV(csv, name: L10n.t("usage.models.export_csv_filename", ["period": exportPeriodSlug]), window: window, app: app)
        }
    }
}
