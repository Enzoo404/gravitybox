import Cocoa

extension UsagePage {

    func refreshPrivacyMaskState() {
        quotaEquivalenceSheet?.syncPrivacyMaskUI(animated: true)
        applyReadErrorBannerText()
        if !latestReport.isEmpty {
            _ = updateFilterBar(from: latestReport)
        } else {
            _ = UsageFilterSupport.syncAccountPopup(
                accountPopup,
                accounts: availableAccounts,
                cachedAccounts: app.cachedAccounts,
                selectedId: selectedAccountId,
                allTitle: L10n.t("usage.account.all"),
                maxWidth: 210,
                fitsSelectedTitleOnly: true
            )
            refreshEnvironmentContextBarFromCurrentState()
            syncContextBarVisibility()
        }
    }

    func scheduleFilterFetch(debounceMs: Int = 0) {
        pendingFilterFetchWorkItem?.cancel()
        pendingFilterFetchWorkItem = nil
        pendingFilterFetchGeneration &+= 1
        let scheduledGen = pendingFilterFetchGeneration
        // Invalidate any older in-flight fetch immediately and expose loading state
        // right away while deferring heavy IPC + chart work until rapid date stepping settles.
        requestGeneration += 1
        loading = true
        refreshButton.setBusy(true, available: app.reachable)
        exportButton.isEnabled = false
        let work = DispatchWorkItem { [weak self, weak app = self.app] in
            guard let self, let _ = app, scheduledGen == self.pendingFilterFetchGeneration else { return }
            self.pendingFilterFetchWorkItem = nil
            self.fetch(force: false, interruptInFlight: true)
        }
        pendingFilterFetchWorkItem = work
        #if NATIVE_UI_TEST
        DispatchQueue.main.async(execute: work)
        #else
        if debounceMs > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(debounceMs), execute: work)
        } else {
            DispatchQueue.main.async(execute: work)
        }
        #endif
    }

    func applyEnvironmentSelection(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.isEmpty ? "all" : trimmed
        guard normalized != selectedEnvironmentId else { return }
        environmentIdBeforeQuotaCycle = nil
        selectedEnvironmentId = normalized
        let scope = EnvironmentScope(rawEnvironmentId: normalized)
        app.setUsageFilterScope(
            scope,
            persist: true,
            syncOverview: true,
            syncUsagePage: false,
            syncMenuPanel: true
        )
        if activeQuotaCycle != nil {
            reconcileActiveQuotaCycleForCurrentScope()
        }
        refreshEnvironmentContextBarFromCurrentState()
        syncContextBarVisibility()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        scheduleFilterFetch()
    }

    func resolvedEnvironmentPillItems(
        environments: [[String: Any]],
        breakdown: [String: Any]?
    ) -> [EnvironmentContextPill.Item] {
        UsageFilterSupport.resolvedEnvironmentPillItems(
            app: app,
            environments: environments,
            breakdown: breakdown,
            selectedEnvironmentId: selectedEnvironmentId
        )
    }

    @discardableResult
    func refreshEnvironmentContextBarFromCurrentState() -> [EnvironmentContextPill.Item] {
        let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: latestReport)
        let items = resolvedEnvironmentPillItems(environments: availableEnvironments, breakdown: breakdown)
        let selectedScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        environmentPill.update(items: items, selectedScope: selectedScope)

        let sshTokensInBreakdown = breakdown.map { intVal($0, "ssh_tokens", fallback: intVal($0, "sshTokens")) } ?? 0
        let sshPctInBreakdown = breakdown.map { Int(round(doubleVal($0, "ssh_share_pct", fallback: doubleVal($0, "sshSharePct")))) } ?? 0
        let hasPositiveSshShare = sshTokensInBreakdown > 0 || sshPctInBreakdown > 0
        if !environmentPill.isHidden,
           selectedScope == .all,
           hasPositiveSshShare,
           let shareNote = UsageFilterSupport.environmentShareNote(breakdown: breakdown, selectedEnvironmentId: "all") {
            shareNoteLabel.stringValue = shareNote
            shareNoteLabel.isHidden = false
        } else {
            shareNoteLabel.stringValue = ""
            shareNoteLabel.isHidden = true
        }
        return items
    }

    func syncContextBarVisibility() {
        let realAccountIds = Set(
            (accountPopup.menu?.items ?? [])
                .compactMap { $0.representedObject as? String }
                .filter { !$0.isEmpty && $0 != "all" && $0 != "unattributed" }
        )
        let showEnvPill = !environmentPill.isHidden
        let showAccountPopup = realAccountIds.count > 1 || selectedAccountId != "all"
        let showEffortToggle = hasThinkingEffortVariants
        accountPopup.isHidden = !showAccountPopup
        effortModeSegment.isHidden = !showEffortToggle
        // v1.3.1：上下文栏不再显示，环境与账号合并进单行顶栏的 scopeButton。
        if !contextBarRow.isHidden {
            contextBarRow.isHidden = true
            (view as? StickyHeaderScrollView)?.refreshHeaderHeight()
        }
        scopeButton.isHidden = !(showEnvPill || showAccountPopup)
        syncScopeButton()
        updateHeaderFold()
    }

    // MARK: - v1.3.1 合并作用域胶囊（环境 · 账号）

    /// 账号简称：取 @ 前本地部分按 . _ - 切分的第一段；与其他账号第一段重名时退回完整本地部分；最多 10 字符。
    /// 基于账号菜单的显示标题计算，隐私遮挡开启时天然只用到已遮挡文本。
    static func scopeAccountShortLabel(_ title: String, others: [String]) -> String {
        func clip(_ t: String, _ n: Int) -> String { t.count <= n ? t : String(t.prefix(max(1, n - 1))) + "…" }
        func local(_ t: String) -> String {
            let trimmed = t.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let at = trimmed.firstIndex(of: "@") else { return trimmed }
            return String(trimmed[..<at])
        }
        func firstToken(_ t: String) -> String {
            let parts = t.split(whereSeparator: { ".-_".contains($0) })
            return parts.first.map(String.init) ?? t
        }
        let selfLocal = local(title)
        guard title.contains("@") else { return clip(selfLocal, 10) }
        let token = firstToken(selfLocal)
        let clash = others.contains { other in
            other.contains("@") && firstToken(local(other)) == token && local(other) != selfLocal
        }
        return clip(clash || token.isEmpty ? selfLocal : token, 10)
    }

    static func scopeEnvironmentShortLabel(_ title: String) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.count <= 12 ? trimmed : String(trimmed.prefix(11)) + "…"
    }

    func scopeAccountTitles() -> (selected: String?, others: [String]) {
        let items = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all" && id != "unattributed"
        }
        let selected = items.first { ($0.representedObject as? String) == selectedAccountId }?.title
        let others = items.filter { ($0.representedObject as? String) != selectedAccountId }.map(\.title)
        return (selected, others)
    }

    func syncScopeButton() {
        let envVisible = !environmentPill.isHidden
        let titles = scopeAccountTitles()
        let accountShort: String? = (selectedAccountId == "all") ? nil
            : titles.selected.map { Self.scopeAccountShortLabel($0, others: titles.others) }
        let envActive = envVisible && !EnvironmentScope(rawEnvironmentId: selectedEnvironmentId).isAll
        let nextTitle: String
        if envVisible {
            scopeButton.iconName = "square.3.layers.3d"
            let envTitle = Self.scopeEnvironmentShortLabel(environmentPill.displayTitle)
            nextTitle = accountShort.map { "\(envTitle) · \($0)" } ?? envTitle
        } else {
            scopeButton.iconName = "person.crop.circle"
            nextTitle = accountShort ?? L10n.t("usage.scope.all_accounts_short")
        }
        if scopeButton.title != nextTitle { scopeButton.title = nextTitle }
        scopeButton.isActiveState = envActive || selectedAccountId != "all"
        scopeButton.setAccessibilityLabel(L10n.t("usage.scope.a11y"))
        scopeButton.setAccessibilityValue(nextTitle)
    }

    /// 分组原生菜单：「环境」（含各环境 Token 占比）+「账号」，各组当前项打勾。
    func buildScopeMenu() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let envVisible = !environmentPill.isHidden
        let accountVisible = !accountPopup.isHidden
        if envVisible {
            if accountVisible {
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.environment")))
            }
            let envMenu = environmentPill.buildMenu()
            let envItems = envMenu.items
            envMenu.removeAllItems()
            for item in envItems {
                if item.representedObject is String {
                    item.target = self
                    item.action = #selector(scopeEnvironmentItemSelected(_:))
                    item.isEnabled = true
                }
                menu.addItem(item)
            }
        }
        if accountVisible {
            if envVisible {
                menu.addItem(.separator())
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.account")))
            }
            for (idx, source) in (accountPopup.menu?.items ?? []).enumerated() where !source.isSeparatorItem {
                let item = NSMenuItem(title: source.title, action: #selector(scopeAccountItemSelected(_:)), keyEquivalent: "")
                item.target = self
                item.tag = idx
                item.representedObject = source.representedObject
                item.isEnabled = true
                item.state = (accountPopup.indexOfSelectedItem == idx) ? .on : .off
                menu.addItem(item)
            }
        }
        return menu
    }

    @objc func showScopeMenu() {
        let menu = buildScopeMenu()
        guard !menu.items.isEmpty else { return }
        Design.popUpMenu(menu, below: scopeButton)
    }

    @objc func scopeEnvironmentItemSelected(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        environmentPill.selectItem(id: id, notify: true)
        syncScopeButton()
        updateHeaderFold()
    }

    @objc func scopeAccountItemSelected(_ sender: NSMenuItem) {
        guard sender.tag >= 0, sender.tag < accountPopup.numberOfItems else { return }
        accountPopup.selectItem(at: sender.tag)
        accountChanged(accountPopup)
        syncScopeButton()
        updateHeaderFold()
    }

    // MARK: - v1.3.1 单行顶栏自适应折叠

    /// 「更多」胶囊在未折叠状态下应显示的标题与激活态。
    func unfoldedTimeTriggerState() -> (title: String, active: Bool) {
        if currentPeriod == "custom" { return (customRangeButton.title, true) }
        return (L10n.t("usage.period.more"), false)
    }

    func updateHeaderFold() {
        guard !isEvaluatingHeaderFold, let headerRow = headerRowRef, let titleView = headerTitleRef else { return }
        let available = headerRow.bounds.width
        guard available > 1 else { return }
        isEvaluatingHeaderFold = true
        defer { isEvaluatingHeaderFold = false }
        let time = unfoldedTimeTriggerState()
        var need: CGFloat = titleView.intrinsicContentSize.width + 12
        if !scopeButton.isHidden { need += min(165, max(76, scopeButton.intrinsicContentSize.width)) + 8 }
        need += periodSegment.intrinsicContentSize.width + 6
        need += UsageCustomTriggerButton.fittingWidth(title: time.title, active: time.active)
        need += 10 + refreshButton.intrinsicContentSize.width + 8 + exportButton.intrinsicContentSize.width
        let shouldFold = need + 16 > available
        guard shouldFold != isPeriodSegmentFolded else { return }
        isPeriodSegmentFolded = shouldFold
        periodSegment.isHidden = shouldFold
        syncCustomDateControls()
    }

    static func trendTitleForPeriod(_ period: String) -> String {
        switch period {
        case "today": return L10n.t("usage.trend_title.today")
        case "7d": return L10n.t("usage.trend_title.7d")
        case "30d": return L10n.t("usage.trend_title.30d")
        case "all": return L10n.t("usage.trend_title.all")
        case "custom": return L10n.t("usage.trend_title.custom")
        default: return period
        }
    }

    static func optionalPositiveDoubleVal(_ dict: [String: Any], keys: [String]) -> Double? {
        for key in keys {
            if let num = dict[key] as? NSNumber {
                let d = num.doubleValue
                if d.isFinite && d > 0 { return d }
            } else if let str = dict[key] as? String, let d = Double(str), d.isFinite && d > 0 {
                return d
            }
        }
        return nil
    }

    static func applyRequestsMetricValue(_ label: NSTextField, requests: Int?) {
        let mainFont = NSFont.monospacedDigitSystemFont(ofSize: 18, weight: .semibold)
        let unitFont = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        guard let requests else {
            label.font = mainFont
            label.textColor = Design.primary
            label.stringValue = "—"
            return
        }
        let countStr = InterfaceText.formatCompactCount(requests, compactThreshold: 100_000)
        let full = L10n.t("usage.requests.value", ["count": countStr])
        let attr = NSMutableAttributedString(string: full, attributes: [
            .font: mainFont,
            .foregroundColor: Design.primary
        ])
        if let countRange = full.range(of: countStr) {
            let nsCount = NSRange(countRange, in: full)
            if nsCount.location > 0 {
                attr.addAttributes([.font: unitFont, .foregroundColor: Design.secondary], range: NSRange(location: 0, length: nsCount.location))
            }
            let suffixStart = nsCount.location + nsCount.length
            let fullLength = (full as NSString).length
            if suffixStart < fullLength {
                attr.addAttributes([.font: unitFont, .foregroundColor: Design.secondary], range: NSRange(location: suffixStart, length: fullLength - suffixStart))
            }
        }
        label.attributedStringValue = attr
    }

    static func applySpeedMetricValue(_ label: NSTextField, tps: Double?) {
        let mainFont = NSFont.monospacedDigitSystemFont(ofSize: 18, weight: .semibold)
        let unitFont = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        guard let tps, tps.isFinite, tps > 0 else {
            label.font = mainFont
            label.textColor = .tertiaryLabelColor
            label.stringValue = "—"
            return
        }
        let numStr = String(format: "%.1f", locale: Locale(identifier: "en_US_POSIX"), tps)
        let attr = NSMutableAttributedString(string: numStr, attributes: [
            .font: mainFont,
            .foregroundColor: Design.primary
        ])
        attr.append(NSAttributedString(string: " tok/s", attributes: [
            .font: unitFont,
            .foregroundColor: Design.secondary
        ]))
        label.attributedStringValue = attr
    }

    static let maxCustomDateRangeDays = 3660

    enum CustomDateRangeValidation {
        case valid(days: Int)
        case reversed
        case tooLarge(days: Int)
    }

    func customDateRangeValidation() -> CustomDateRangeValidation {
        guard !customStartDate.isEmpty,
              !customEndDate.isEmpty,
              customStartDate <= customEndDate,
              let start = Self.parseIsoDay(customStartDate),
              let end = Self.parseIsoDay(customEndDate) else {
            return .reversed
        }
        let cal = Calendar(identifier: .gregorian)
        let startDay = cal.startOfDay(for: start)
        let endDay = cal.startOfDay(for: end)
        let diff = cal.dateComponents([.day], from: startDay, to: endDay).day ?? 0
        let days = max(1, diff + 1)
        if days > Self.maxCustomDateRangeDays {
            return .tooLarge(days: days)
        }
        return .valid(days: days)
    }

    func isCustomDateRangeValid() -> Bool {
        if activeQuotaCycle != nil, let s = customStartSec, let e = customEndExclusiveSec, e > s {
            return true
        }
        if case .valid = customDateRangeValidation() { return true }
        return false
    }

    func customRangeDayCount() -> Int? {
        if case .valid(let days) = customDateRangeValidation() { return days }
        return nil
    }

    enum CustomDatePreset: Int, CaseIterable {
        case thisWeek = 0
        case lastWeek = 1
        case thisMonth = 2
        case lastMonth = 3
        case thisYear = 4
    }

    static func presetDateRange(
        _ preset: CustomDatePreset,
        now: Date = Date(),
        firstWeekday: Int = Calendar.current.firstWeekday
    ) -> (start: String, end: String) {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = .current
        cal.firstWeekday = firstWeekday
        let today = cal.startOfDay(for: now)
        let weekday = cal.component(.weekday, from: today)
        let weekOffset = (weekday - firstWeekday + 7) % 7
        switch preset {
        case .thisWeek:
            let start = cal.date(byAdding: .day, value: -weekOffset, to: today) ?? today
            return (isoDayString(from: start), isoDayString(from: today))
        case .lastWeek:
            let thisWeekStart = cal.date(byAdding: .day, value: -weekOffset, to: today) ?? today
            let start = cal.date(byAdding: .day, value: -7, to: thisWeekStart) ?? thisWeekStart
            let end = cal.date(byAdding: .day, value: -1, to: thisWeekStart) ?? thisWeekStart
            return (isoDayString(from: start), isoDayString(from: end))
        case .thisMonth:
            let comps = cal.dateComponents([.year, .month], from: today)
            let firstOfMonth = cal.date(from: comps) ?? today
            return (isoDayString(from: firstOfMonth), isoDayString(from: today))
        case .lastMonth:
            let comps = cal.dateComponents([.year, .month], from: today)
            let firstOfCurrent = cal.date(from: comps) ?? today
            let lastOfPrev = cal.date(byAdding: .day, value: -1, to: firstOfCurrent) ?? today
            let prevComps = cal.dateComponents([.year, .month], from: lastOfPrev)
            let firstOfPrev = cal.date(from: prevComps) ?? lastOfPrev
            return (isoDayString(from: firstOfPrev), isoDayString(from: lastOfPrev))
        case .thisYear:
            let comps = cal.dateComponents([.year], from: today)
            let firstOfYear = cal.date(from: DateComponents(year: comps.year, month: 1, day: 1)) ?? today
            return (isoDayString(from: firstOfYear), isoDayString(from: today))
        }
    }

    func matchedCalendarPreset() -> CustomDatePreset? {
        guard activeQuotaCycle == nil else { return nil }
        if let preferred = selectedCalendarPreset {
            let range = Self.presetDateRange(preferred)
            if customStartDate == range.start && customEndDate == range.end {
                return preferred
            }
        }
        for preset in CustomDatePreset.allCases {
            let range = Self.presetDateRange(preset)
            if customStartDate == range.start && customEndDate == range.end {
                return preset
            }
        }
        return nil
    }

    func presetShortTitle(_ preset: CustomDatePreset) -> String {
        switch preset {
        case .thisWeek: return L10n.t("usage.custom.preset.this_week")
        case .lastWeek: return L10n.t("usage.custom.preset.last_week")
        case .thisMonth: return L10n.t("usage.custom.preset.this_month")
        case .lastMonth: return L10n.t("usage.custom.preset.last_month")
        case .thisYear: return L10n.t("usage.custom.preset.this_year")
        }
    }

    struct QuotaCycleContext {
        let options: [UsageQuotaCycleOption]
        let poolEstimateOptions: [UsageQuotaCycleOption]
        let targetAccountId: String?
        let sourceEnvironmentId: String?
        let displayName: String
        let email: String
        let subscriptionTier: String?
    }

    func liveDashboardQuotaSource(matchingEmailLower targetLower: String) -> [String: Any]? {
        let candidates = [
            app.overview?.lastSuccessfulSummary?["accounts"] as? [String: Any],
            app.cachedDashboardBootstrapSummary?["accounts"] as? [String: Any]
        ].compactMap { $0 }
        for cand in candidates {
            let activeEmail = ((cand["activeEmail"] as? String) ?? (cand["email"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let liveEmail = (cand["liveAccountEmail"] as? String ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let matchesEmail = (!activeEmail.isEmpty && activeEmail.lowercased() == targetLower)
                || (activeEmail.isEmpty && !liveEmail.isEmpty && liveEmail.lowercased() == targetLower)
            guard matchesEmail else { continue }
            let contract = QuotaPresentation.contract(cand)
            guard !contract.displayGroups.isEmpty || contract.hasContract else { continue }
            var normalized = cand
            let resolvedEmail = activeEmail.isEmpty ? liveEmail : activeEmail
            if (normalized["email"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               !resolvedEmail.isEmpty {
                normalized["email"] = resolvedEmail
            }
            if (normalized["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               let activeName = (cand["activeName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !activeName.isEmpty {
                normalized["name"] = activeName
            }
            if (normalized["subscription_tier"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let tier = ((cand["activeTier"] as? String) ?? (cand["tier"] as? String) ?? app.statusValue.activeSubscriptionTier)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !tier.isEmpty {
                    normalized["subscription_tier"] = tier
                }
            }
            return normalized
        }
        return nil
    }
}
