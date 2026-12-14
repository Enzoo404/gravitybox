import Cocoa

extension UsageCustomRangePopoverController {

    func refreshRightPane(preserveFocusedItem: Bool = false) {
        let activeCycle = summaryMode == .cycle
            ? activeCycleId.flatMap { id in cycleOptions.first(where: { $0.id == id && $0.isAvailable }) }
            : nil
        let isAllCommon = (summaryMode == .common && activeCommonPeriodIndex == 3)
        let isCustomMode = (summaryMode == .custom)

        rightTitleLabel.stringValue = L10n.t("usage.custom.section.selected_range")
        cycleInfoBox.isHidden = false
        dayBadge.tint = Design.blue

        startPillBtn.title = isAllCommon ? "—" : draftStartDate
        endPillBtn.title = isAllCommon ? "—" : draftEndDate
        startPillBtn.isFocusedEnd = isCustomMode && pickingStart
        endPillBtn.isFocusedEnd = isCustomMode && !pickingStart
        startPillBtn.isDimmedByCycle = !isCustomMode
        endPillBtn.isDimmedByCycle = !isCustomMode
        startPillBtn.needsDisplay = true
        endPillBtn.needsDisplay = true

        let startD = isAllCommon ? nil : UsagePage.parseIsoDay(draftStartDate)
        let endD = isAllCommon ? nil : UsagePage.parseIsoDay(draftEndDate)
        var isValid = false
        var daysCount = 0
        if isAllCommon {
            isValid = true
            errorLabel.isHidden = true
        } else if let s = startD, let e = endD, draftStartDate <= draftEndDate {
            let sDay = calendar.startOfDay(for: s)
            let eDay = calendar.startOfDay(for: e)
            let diff = calendar.dateComponents([.day], from: sDay, to: eDay).day ?? 0
            daysCount = max(1, diff + 1)
            if daysCount <= UsagePage.maxCustomDateRangeDays {
                isValid = true
                errorLabel.isHidden = true
            } else {
                errorLabel.stringValue = L10n.t("usage.custom.range_too_large", ["max": UsagePage.maxCustomDateRangeDays])
                errorLabel.isHidden = false
            }
        } else {
            errorLabel.stringValue = L10n.t("usage.custom.invalid_range")
            errorLabel.isHidden = false
        }

        let daysBadgeText = daysCount == 1
            ? L10n.t("usage.custom.single_day")
            : L10n.t("usage.custom.days_count", ["days": daysCount])

        if let cyc = activeCycle {
            dayBadge.title = cyc.window == "5h"
                ? L10n.t("usage.custom.cycle.duration_5h")
                : L10n.t("usage.custom.cycle.duration_7d")
            dayBadge.isHidden = false
            cycleInfoTitleLabel.stringValue = cyc.menuTitle
            cycleInfoMetricLabel.stringValue = cyc.remainingPct.map {
                L10n.t("usage.custom.cycle.remaining_pct", ["pct": $0])
            } ?? ""
            cycleInfoRangeLabel.stringValue = cyc.rangeSummaryText
            cycleInfoNoteLabel.stringValue = cyc.countdownText
        } else if summaryMode == .common, let idx = activeCommonPeriodIndex, (0...3).contains(idx) {
            let periodKeys = ["today", "7d", "30d", "all"]
            let pKey = periodKeys[idx]
            dayBadge.title = L10n.t("usage.custom.badge.common")
            dayBadge.isHidden = false
            cycleInfoTitleLabel.stringValue = L10n.t("usage.period.\(pKey)")
            if idx == 3 {
                cycleInfoMetricLabel.stringValue = L10n.t("usage.custom.summary.all_history_badge")
                cycleInfoRangeLabel.stringValue = L10n.t("usage.custom.summary.all_history_range")
                cycleInfoNoteLabel.stringValue = L10n.t("usage.custom.summary.all_history_note")
            } else {
                cycleInfoMetricLabel.stringValue = daysBadgeText
                cycleInfoRangeLabel.stringValue = Self.formatDayWindow(start: draftStartDate, end: draftEndDate)
                cycleInfoNoteLabel.stringValue = L10n.t(idx == 0 ? "usage.custom.summary.full_day" : "usage.custom.summary.inclusive")
            }
        } else if summaryMode == .preset, let preset = activeCalendarPreset {
            dayBadge.title = L10n.t("usage.custom.badge.preset")
            dayBadge.isHidden = false
            cycleInfoTitleLabel.stringValue = Self.presetTitle(preset)
            cycleInfoMetricLabel.stringValue = isValid ? daysBadgeText : ""
            cycleInfoRangeLabel.stringValue = Self.formatDayWindow(start: draftStartDate, end: draftEndDate)
            cycleInfoNoteLabel.stringValue = Self.presetSummaryNote(preset)
        } else {
            dayBadge.title = L10n.t("usage.custom.badge.custom")
            dayBadge.isHidden = false
            cycleInfoTitleLabel.stringValue = L10n.t("usage.custom.section.date_range")
            if isValid {
                let pending = isCustomDraftModified || draftStartDate != initialStartDate || draftEndDate != initialEndDate
                cycleInfoMetricLabel.stringValue = daysBadgeText
                cycleInfoRangeLabel.stringValue = Self.formatDayWindow(start: draftStartDate, end: draftEndDate)
                cycleInfoNoteLabel.stringValue = L10n.t(pending ? "usage.custom.summary.pending_apply" : "usage.custom.summary.inclusive")
            } else {
                cycleInfoMetricLabel.stringValue = ""
                cycleInfoRangeLabel.stringValue = L10n.t("usage.custom.summary.invalid_range")
                cycleInfoNoteLabel.stringValue = ""
            }
        }

        applyButton.isEnabled = !isAllCommon && isValid

        let isEn = L10n.shared.isEnglish
        let dispYear = calendar.component(.year, from: displayedMonthStart)
        switch pickerMode {
        case .days:
            monthTitleButton.title = isEn
                ? Self.monthFormatterEn.string(from: displayedMonthStart)
                : Self.monthFormatterZh.string(from: displayedMonthStart)
            prevMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.prev_month"))
            nextMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.next_month"))
            monthTitleButton.setAccessibilityHelp(L10n.t("usage.custom.pick_month_year"))
        case .months:
            monthTitleButton.title = isEn ? "\(dispYear)" : "\(dispYear) 年"
            prevMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.prev_year"))
            nextMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.next_year"))
            monthTitleButton.setAccessibilityHelp(L10n.t("usage.custom.pick_year"))
        case .years:
            monthTitleButton.title = "\(yearPageStart) – \(yearPageStart + 11)"
            prevMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.prev_years"))
            nextMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.next_years"))
            monthTitleButton.setAccessibilityHelp(L10n.t("usage.custom.back_to_months"))
        }
        monthTitleButton.pickerMode = pickerMode

        let showDays = pickerMode == .days
        dayBodyStack.isHidden = !showDays
        monthYearGridView.isHidden = showDays

        let selectedDate = (pickingStart ? startD : endD) ?? Date()
        if showDays {
            gridView.configure(
                monthStart: displayedMonthStart,
                selectedDate: selectedDate,
                minDate: nil,
                maxDate: nil,
                rangeStartDate: startD,
                rangeEndDate: endD,
                pickerRole: pickingStart ? .rangeStart : .rangeEnd,
                isInvalid: !isValid,
                preserveFocusedDate: preserveFocusedItem,
                showsSelection: !isAllCommon
            )
        } else {
            monthYearGridView.configure(
                mode: pickerMode,
                monthStart: displayedMonthStart,
                yearPageStart: yearPageStart,
                selectedDate: selectedDate,
                minDate: nil,
                maxDate: nil,
                rangeStartDate: startD,
                rangeEndDate: endD,
                isInvalid: !isValid,
                showsSelection: !isAllCommon,
                preserveFocusedItem: preserveFocusedItem
            )
        }
        syncPreferredPopoverSize()
    }

    func transitionToCustomDraftIfAll() {
        if summaryMode == .common && activeCommonPeriodIndex == 3 {
            let todayIso = UsagePage.isoDayString(from: Date())
            draftStartDate = initialStartDate.isEmpty ? todayIso : initialStartDate
            draftEndDate = initialEndDate.isEmpty ? todayIso : initialEndDate
        }
    }

    func handleCalendarDatePick(_ date: Date) {
        let iso = UsagePage.isoDayString(from: date)
        let wasAll = (summaryMode == .common && activeCommonPeriodIndex == 3)
        if wasAll || pickingStart {
            draftStartDate = iso
            if wasAll || draftEndDate < iso {
                draftEndDate = iso
            }
            pickingStart = false
        } else {
            if iso < draftStartDate {
                draftEndDate = draftStartDate
                draftStartDate = iso
            } else {
                draftEndDate = iso
            }
            pickingStart = true
        }
        pickerMode = .days
        summaryMode = .custom
        isCustomDraftModified = true
        activeCycleId = nil
        activeCalendarPreset = nil
        activeCommonPeriodIndex = nil
        let comps = calendar.dateComponents([.year, .month], from: date)
        if let mStart = calendar.date(from: comps) {
            displayedMonthStart = mStart
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: comps.year ?? 2026)
        }
        rebuildLeftList()
        refreshRightPane()
    }

    func setPickerMode(_ nextMode: DesignCalendarPickerMode, focusGrid: Bool = false) {
        if nextMode == .years && pickerMode != .years {
            let y = calendar.component(.year, from: displayedMonthStart)
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: y)
        }
        pickerMode = nextMode
        refreshRightPane()
        if focusGrid {
            focusActiveCalendarGrid()
        }
    }

    func selectMonth(year: Int, month: Int, focusGrid: Bool = false) {
        var comps = DateComponents()
        comps.year = year
        comps.month = month
        comps.day = 1
        comps.hour = 12
        if let mStart = calendar.date(from: comps) {
            displayedMonthStart = mStart
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: year)
        }
        setPickerMode(.days, focusGrid: focusGrid)
    }

    func selectYear(_ year: Int, focusGrid: Bool = false) {
        let curMonth = calendar.component(.month, from: displayedMonthStart)
        var comps = DateComponents()
        comps.year = year
        comps.month = curMonth
        comps.day = 1
        comps.hour = 12
        if let mStart = calendar.date(from: comps) {
            displayedMonthStart = mStart
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: year)
        }
        setPickerMode(.months, focusGrid: focusGrid)
    }

    func stepMonth(by delta: Int, preserveFocusedItem: Bool = false) {
        if let next = calendar.date(byAdding: .month, value: delta, to: displayedMonthStart) {
            displayedMonthStart = next
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(
                for: calendar.component(.year, from: next)
            )
            refreshRightPane(preserveFocusedItem: preserveFocusedItem)
        }
    }

    func stepByCurrentMode(by delta: Int, preserveFocusedItem: Bool = false) {
        switch pickerMode {
        case .days:
            stepMonth(by: delta, preserveFocusedItem: preserveFocusedItem)
        case .months:
            stepMonth(by: delta * 12, preserveFocusedItem: preserveFocusedItem)
        case .years:
            yearPageStart += delta * 12
            refreshRightPane(preserveFocusedItem: preserveFocusedItem)
        }
    }

    @objc func togglePickerMode() {
        switch pickerMode {
        case .days:
            setPickerMode(.months, focusGrid: true)
        case .months:
            setPickerMode(.years, focusGrid: true)
        case .years:
            setPickerMode(.months, focusGrid: true)
        }
    }

    @objc func focusStartPicker() {
        transitionToCustomDraftIfAll()
        pickerMode = .days
        pickingStart = true
        summaryMode = .custom
        isCustomDraftModified = true
        activeCycleId = nil
        activeCalendarPreset = nil
        activeCommonPeriodIndex = nil
        if let s = UsagePage.parseIsoDay(draftStartDate) {
            let comps = calendar.dateComponents([.year, .month], from: s)
            if let mStart = calendar.date(from: comps) {
                displayedMonthStart = mStart
                yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: comps.year ?? 2026)
            }
        }
        rebuildLeftList()
        refreshRightPane()
    }

    @objc func focusEndPicker() {
        transitionToCustomDraftIfAll()
        pickerMode = .days
        pickingStart = false
        summaryMode = .custom
        isCustomDraftModified = true
        activeCycleId = nil
        activeCalendarPreset = nil
        activeCommonPeriodIndex = nil
        if let e = UsagePage.parseIsoDay(draftEndDate) {
            let comps = calendar.dateComponents([.year, .month], from: e)
            if let mStart = calendar.date(from: comps) {
                displayedMonthStart = mStart
                yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: comps.year ?? 2026)
            }
        }
        rebuildLeftList()
        refreshRightPane()
    }

    @objc func prevMonth() { stepByCurrentMode(by: -1) }
    @objc func nextMonth() { stepByCurrentMode(by: 1) }

    @objc func pickToday() {
        pickerMode = .days
        handleCalendarDatePick(Date())
    }

    @objc func applyDateRange() {
        guard applyButton.isEnabled else { return }
        onApplyDates?(draftStartDate, draftEndDate)
    }
}
