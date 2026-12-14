import Cocoa


/// 单层双栏自定义时间范围弹出卡片（左侧单行常用分段 + 官方配额周期 + 日历快捷，右侧常驻 2×2 摘要卡 + 起止日期 + 内嵌日历）。
final class UsageCustomRangePopoverController: NSViewController {
    enum SummaryMode {
        case cycle
        case common
        case preset
        case custom
    }

    var calendar: Calendar = {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = .current
        return cal
    }()

    let initialStartDate: String
    let initialEndDate: String
    var draftStartDate: String
    var draftEndDate: String
    var pickingStart: Bool = true
    var displayedMonthStart: Date
    var pickerMode: DesignCalendarPickerMode = .days
    var yearPageStart: Int
    var cycleOptions: [UsageQuotaCycleOption]
    var activeCycleId: String?
    var activeCalendarPreset: UsagePage.CustomDatePreset?
    var summaryMode: SummaryMode = .custom
    var isCustomDraftModified: Bool = false

    let leftStack = NSStackView()
    let rightTitleLabel = text(L10n.t("usage.custom.section.selected_range"), size: 12, weight: .semibold)
    let dayBadge = pillBadge("", color: Design.blue)
    let cycleInfoBox = DesignCardBox()
    let cycleInfoTitleLabel = text("", size: 11.5, weight: .semibold, color: Design.primary, wrap: false)
    let cycleInfoMetricLabel = text("", size: 11, weight: .semibold, color: Design.activeBlue, wrap: false)
    let cycleInfoRangeLabel = text("", size: 10.5, weight: .regular, color: Design.secondary, wrap: false)
    let cycleInfoNoteLabel = text("", size: 10.5, weight: .regular, color: Design.secondary, wrap: false)
    let startPillBtn = UsageDatePillButton(target: nil, action: #selector(focusStartPicker))
    let endPillBtn = UsageDatePillButton(target: nil, action: #selector(focusEndPicker))
    let errorLabel = text("", size: 10.5, weight: .medium, color: Design.warningText, wrap: true)
    let monthTitleButton = DesignCalendarHeaderTitleButton(fontSize: 12)
    let prevMonthBtn = DesignButton(title: "‹", target: nil, action: #selector(prevMonth))
    let nextMonthBtn = DesignButton(title: "›", target: nil, action: #selector(nextMonth))
    let todayShortcutBtn = DesignButton(title: L10n.t("usage.custom.today"), target: nil, action: #selector(pickToday))
    let calBox = DesignCardBox()
    let gridView: DesignCalendarGridView
    let monthYearGridView: DesignCalendarMonthYearGridView
    let dayBodyStack = NSStackView()
    let calendarBodyHost = NSView()
    let hintLabel = text(L10n.t("usage.custom.calendar_hint"), size: 10.5, color: Design.secondary, wrap: false)
    let applyButton = DesignButton(title: L10n.t("usage.custom.apply"), target: nil, action: #selector(applyDateRange))

    var onSelectCycle: ((UsageQuotaCycleOption) -> Void)?
    var onSelectPreset: ((UsagePage.CustomDatePreset) -> Void)?
    /// 顶栏折叠（4 段常用周期并入「更多」胶囊）时在左栏顶部以单行 4 段分段条展示；未折叠时为空。
    var commonPeriodTitles: [String] = []
    /// 当前生效的常用周期索引（0=今日, 1=近7天, 2=近30天, 3=全部），宽窗与窄窗均透传以驱动右侧统一 2×2 摘要卡。
    var activeCommonPeriodIndex: Int?
    var onSelectCommonPeriod: ((Int) -> Void)?
    var onApplyDates: ((String, String) -> Void)?
    var onDismiss: (() -> Void)?

    static let monthFormatterZh: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_Hans_CN")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "yyyy 年 M 月"
        return f
    }()

    static let monthFormatterEn: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "MMM yyyy"
        return f
    }()

    init(
        startDate: String,
        endDate: String,
        cycleOptions: [UsageQuotaCycleOption],
        activeCycleId: String?,
        activeCalendarPreset: UsagePage.CustomDatePreset?
    ) {
        self.initialStartDate = startDate
        self.initialEndDate = endDate
        self.draftStartDate = startDate
        self.draftEndDate = endDate
        self.cycleOptions = cycleOptions
        self.activeCycleId = activeCycleId
        self.activeCalendarPreset = activeCalendarPreset
        let anchor = UsagePage.parseIsoDay(endDate) ?? UsagePage.parseIsoDay(startDate) ?? Date()
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = .current
        cal.firstWeekday = Calendar.current.firstWeekday
        self.calendar = cal
        let comps = cal.dateComponents([.year, .month], from: anchor)
        let mStart = cal.date(from: comps) ?? anchor
        self.displayedMonthStart = mStart
        self.yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(
            for: cal.component(.year, from: mStart)
        )
        self.gridView = DesignCalendarGridView(calendar: cal)
        self.monthYearGridView = DesignCalendarMonthYearGridView(calendar: cal)
        super.init(nibName: nil, bundle: nil)
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        if let rows = leftStack.arrangedSubviews.compactMap({ $0 as? UsageCustomPopoverRow }) as [UsageCustomPopoverRow]?,
           let target = rows.first(where: { $0.isEnabled && $0.isSelectedOption }) ?? rows.first(where: { $0.isEnabled }) {
            view.window?.makeFirstResponder(target)
        }
    }

    override func cancelOperation(_ sender: Any?) {
        if pickerMode == .years {
            setPickerMode(.months, focusGrid: true)
        } else if pickerMode == .months {
            setPickerMode(.days, focusGrid: true)
        } else {
            onDismiss?()
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    func resolveInitialSummaryMode() {
        if let id = activeCycleId, cycleOptions.contains(where: { $0.id == id && $0.isAvailable }) {
            summaryMode = .cycle
        } else if activeCalendarPreset != nil {
            summaryMode = .preset
        } else if let idx = activeCommonPeriodIndex, (0...3).contains(idx) {
            summaryMode = .common
            if let range = Self.commonPeriodDateRange(for: idx, calendar: calendar) {
                draftStartDate = range.start
                draftEndDate = range.end
                if let endD = UsagePage.parseIsoDay(range.end) {
                    let comps = calendar.dateComponents([.year, .month], from: endD)
                    if let mStart = calendar.date(from: comps) {
                        displayedMonthStart = mStart
                    }
                }
            } else {
                let comps = calendar.dateComponents([.year, .month], from: Date())
                if let mStart = calendar.date(from: comps) {
                    displayedMonthStart = mStart
                }
            }
        } else {
            summaryMode = .custom
        }
        yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(
            for: calendar.component(.year, from: displayedMonthStart)
        )
    }

    static func commonPeriodDateRange(for idx: Int, calendar: Calendar, now: Date = Date()) -> (start: String, end: String)? {
        let today = calendar.startOfDay(for: now)
        let todayIso = UsagePage.isoDayString(from: today)
        switch idx {
        case 0:
            return (todayIso, todayIso)
        case 1:
            let start = calendar.date(byAdding: .day, value: -6, to: today) ?? today
            return (UsagePage.isoDayString(from: start), todayIso)
        case 2:
            let start = calendar.date(byAdding: .day, value: -29, to: today) ?? today
            return (UsagePage.isoDayString(from: start), todayIso)
        default:
            return nil
        }
    }

    static func formatDayWindow(start: String, end: String) -> String {
        if start.count >= 10, end.count >= 10, start.prefix(4) == end.prefix(4) {
            return "\(start.suffix(5)) 00:00 → \(end.suffix(5)) 23:59"
        }
        return "\(start) → \(end)"
    }

    static func presetTitle(_ preset: UsagePage.CustomDatePreset) -> String {
        switch preset {
        case .thisWeek: return L10n.t("usage.custom.preset.this_week")
        case .lastWeek: return L10n.t("usage.custom.preset.last_week")
        case .thisMonth: return L10n.t("usage.custom.preset.this_month")
        case .lastMonth: return L10n.t("usage.custom.preset.last_month")
        case .thisYear: return L10n.t("usage.custom.preset.this_year")
        }
    }

    static func presetSummaryNote(_ preset: UsagePage.CustomDatePreset) -> String {
        switch preset {
        case .thisWeek: return L10n.t("usage.custom.summary.preset_this_week")
        case .lastWeek: return L10n.t("usage.custom.summary.preset_last_week")
        case .thisMonth: return L10n.t("usage.custom.summary.preset_this_month")
        case .lastMonth: return L10n.t("usage.custom.summary.preset_last_month")
        case .thisYear: return L10n.t("usage.custom.summary.preset_this_year")
        }
    }

    override func loadView() {
        resolveInitialSummaryMode()

        let root = NSView()
        root.translatesAutoresizingMaskIntoConstraints = false

        // Left column: Optional 4-segment common bar + Single-line official cycles + Calendar presets
        leftStack.orientation = .vertical
        leftStack.alignment = .leading
        leftStack.spacing = 2
        leftStack.translatesAutoresizingMaskIntoConstraints = false
        let leftPane = NSView()
        leftPane.translatesAutoresizingMaskIntoConstraints = false
        leftPane.addSubview(leftStack)
        NSLayoutConstraint.activate([
            leftPane.widthAnchor.constraint(equalToConstant: 244),
            leftStack.leadingAnchor.constraint(equalTo: leftPane.leadingAnchor, constant: 8),
            leftStack.trailingAnchor.constraint(equalTo: leftPane.trailingAnchor, constant: -8),
            leftStack.topAnchor.constraint(equalTo: leftPane.topAnchor, constant: 10),
            leftStack.bottomAnchor.constraint(lessThanOrEqualTo: leftPane.bottomAnchor, constant: -10)
        ])

        let vDivider = NSBox()
        vDivider.boxType = .custom
        vDivider.borderWidth = 0
        vDivider.fillColor = NSColor(name: nil) { app in
            app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.white.withAlphaComponent(0.08)
                : NSColor.black.withAlphaComponent(0.07)
        }
        vDivider.translatesAutoresizingMaskIntoConstraints = false
        vDivider.widthAnchor.constraint(equalToConstant: 0.75).isActive = true

        // Right column: Unified Header + Always-On 2x2 Summary Card + Date Pills + Embedded Calendar + Pinned Footer
        dayBadge.label.font = .monospacedDigitSystemFont(ofSize: 10, weight: .semibold)
        let rightHeader = horizontal([rightTitleLabel, flexibleSpace(), dayBadge], spacing: 6)
        rightHeader.alignment = .centerY
        rightHeader.setContentHuggingPriority(.required, for: .vertical)
        rightHeader.setContentCompressionResistancePriority(.required, for: .vertical)

        // Always-visible 2x2 summary card (never stretches vertically)
        cycleInfoTitleLabel.lineBreakMode = .byTruncatingTail
        cycleInfoTitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        cycleInfoMetricLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        cycleInfoMetricLabel.alignment = .right
        cycleInfoMetricLabel.setContentHuggingPriority(.required, for: .horizontal)
        cycleInfoMetricLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        cycleInfoRangeLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        cycleInfoRangeLabel.lineBreakMode = .byTruncatingTail
        cycleInfoRangeLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        cycleInfoNoteLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        cycleInfoNoteLabel.alignment = .right
        cycleInfoNoteLabel.setContentHuggingPriority(.required, for: .horizontal)
        cycleInfoNoteLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        let summaryTop = horizontal([cycleInfoTitleLabel, flexibleSpace(), cycleInfoMetricLabel], spacing: 6)
        summaryTop.alignment = .centerY
        let summaryBottom = horizontal([cycleInfoRangeLabel, flexibleSpace(), cycleInfoNoteLabel], spacing: 8)
        summaryBottom.alignment = .centerY
        let cycleContent = vertical([summaryTop, summaryBottom], spacing: 3)
        cycleContent.alignment = .leading
        cycleContent.setContentHuggingPriority(.required, for: .vertical)
        cycleContent.setContentCompressionResistancePriority(.required, for: .vertical)
        fillWidth(summaryTop, in: cycleContent)
        fillWidth(summaryBottom, in: cycleContent)

        cycleInfoBox.identifier = NSUserInterfaceItemIdentifier("usage-custom-summary-card")
        cycleInfoBox.boxType = .custom
        cycleInfoBox.cornerRadius = 8
        cycleInfoBox.borderWidth = 0.75
        cycleInfoBox.borderColor = Design.dynamicAlpha(Design.blue, 0.24, 0.36)
        cycleInfoBox.fillColor = Design.dynamicAlpha(Design.blue, 0.07, 0.14)
        cycleInfoBox.contentViewMargins = .zero
        cycleInfoBox.enablesHoverHighlight = false
        cycleInfoBox.setContentHuggingPriority(.required, for: .vertical)
        cycleInfoBox.setContentCompressionResistancePriority(.required, for: .vertical)
        cycleInfoBox.addSubview(cycleContent)
        cycleContent.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            cycleContent.leadingAnchor.constraint(equalTo: cycleInfoBox.leadingAnchor, constant: 9),
            cycleContent.trailingAnchor.constraint(equalTo: cycleInfoBox.trailingAnchor, constant: -9),
            cycleContent.topAnchor.constraint(equalTo: cycleInfoBox.topAnchor, constant: 7),
            cycleContent.bottomAnchor.constraint(equalTo: cycleInfoBox.bottomAnchor, constant: -7)
        ])

        for btn in [startPillBtn, endPillBtn] {
            btn.target = self
        }
        let arrow = symbol("arrow.right", size: 10, color: Design.secondary)
        arrow.setContentHuggingPriority(.required, for: .horizontal)
        let datePillRow = horizontal([startPillBtn, arrow, endPillBtn], spacing: 6)
        datePillRow.alignment = .centerY
        datePillRow.distribution = .fill
        datePillRow.setContentHuggingPriority(.required, for: .vertical)
        datePillRow.setContentCompressionResistancePriority(.required, for: .vertical)
        startPillBtn.widthAnchor.constraint(equalTo: endPillBtn.widthAnchor).isActive = true

        errorLabel.isHidden = true

        // Month navigation: Apple Calendar 经典左标题 + 右导航组（< 今天 >）
        monthTitleButton.identifier = NSUserInterfaceItemIdentifier("usage-custom-month-title-btn")
        monthTitleButton.target = self
        monthTitleButton.action = #selector(togglePickerMode)
        for btn in [prevMonthBtn, nextMonthBtn, todayShortcutBtn] {
            btn.target = self
            btn.bezelStyle = .rounded
            btn.isBordered = false
            btn.isQuietAccessory = true
            btn.controlSize = .small
            btn.font = .systemFont(ofSize: 12, weight: .semibold)
            btn.contentTintColor = Design.secondary
        }
        todayShortcutBtn.font = .systemFont(ofSize: 10.5, weight: .medium)
        todayShortcutBtn.setAccessibilityLabel(todayShortcutBtn.title)
        let monthNavGroup = horizontal([prevMonthBtn, todayShortcutBtn, nextMonthBtn], spacing: 2)
        monthNavGroup.alignment = .centerY
        let monthBar = horizontal([monthTitleButton, flexibleSpace(), monthNavGroup], spacing: 6)
        monthBar.alignment = .centerY

        // Weekday header rotated to match calendar.firstWeekday (1 = Sunday ... 7 = Saturday)
        let sundayBasedSymbols = L10n.shared.isEnglish
            ? ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"]
            : ["日", "一", "二", "三", "四", "五", "六"]
        let startIdx = max(0, min(6, calendar.firstWeekday - 1))
        let weekdaySymbols = Array(sundayBasedSymbols[startIdx...]) + Array(sundayBasedSymbols[..<startIdx])
        let dowViews = weekdaySymbols.map { sym -> NSTextField in
            let lbl = text(sym, size: 10, weight: .medium, color: Design.secondary)
            lbl.alignment = .center
            lbl.translatesAutoresizingMaskIntoConstraints = false
            lbl.widthAnchor.constraint(equalToConstant: DesignCalendarGridView.cellWidth).isActive = true
            return lbl
        }
        let dowRow = horizontal(dowViews, spacing: 0)
        dowRow.alignment = .centerY

        gridView.translatesAutoresizingMaskIntoConstraints = false
        gridView.onSelectDate = { [weak self] picked in
            self?.handleCalendarDatePick(picked)
        }
        gridView.onRequestMonthStep = { [weak self] delta in
            self?.stepMonth(by: delta)
        }
        gridView.onDismissRequested = { [weak self] in
            self?.cancelOperation(nil)
        }

        monthYearGridView.onSelectMonth = { [weak self] year, month in
            self?.selectMonth(year: year, month: month, focusGrid: true)
        }
        monthYearGridView.onSelectYear = { [weak self] year in
            self?.selectYear(year, focusGrid: true)
        }
        monthYearGridView.onStepPage = { [weak self] delta in
            self?.stepByCurrentMode(by: delta, preserveFocusedItem: true)
        }
        monthYearGridView.onStepBack = { [weak self] in
            self?.cancelOperation(nil)
        }

        dayBodyStack.orientation = .vertical
        dayBodyStack.alignment = .centerX
        dayBodyStack.spacing = 4
        dayBodyStack.addArrangedSubview(dowRow)
        dayBodyStack.addArrangedSubview(gridView)
        dayBodyStack.translatesAutoresizingMaskIntoConstraints = false

        monthYearGridView.translatesAutoresizingMaskIntoConstraints = false
        monthYearGridView.isHidden = true

        calendarBodyHost.translatesAutoresizingMaskIntoConstraints = false
        calendarBodyHost.widthAnchor.constraint(equalToConstant: DesignCalendarGridView.gridWidth).isActive = true
        calendarBodyHost.addSubview(dayBodyStack)
        calendarBodyHost.addSubview(monthYearGridView)
        pin(dayBodyStack, to: calendarBodyHost)
        pin(monthYearGridView, to: calendarBodyHost)

        let calContainer = vertical([monthBar, calendarBodyHost], spacing: 4)
        calContainer.alignment = .centerX
        fillWidth(monthBar, in: calContainer)

        calBox.boxType = .custom
        calBox.cornerRadius = 10
        calBox.borderWidth = 0.6
        calBox.borderColor = NSColor(name: nil) { app in
            app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.white.withAlphaComponent(0.10)
                : NSColor.black.withAlphaComponent(0.06)
        }
        calBox.fillColor = NSColor(name: nil) { app in
            app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.white.withAlphaComponent(0.055)
                : NSColor.white.withAlphaComponent(0.62)
        }
        calBox.contentViewMargins = .zero
        calBox.enablesHoverHighlight = false
        calBox.setContentHuggingPriority(.required, for: .vertical)
        calBox.setContentCompressionResistancePriority(.required, for: .vertical)
        calBox.addSubview(calContainer)
        calContainer.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            calContainer.leadingAnchor.constraint(equalTo: calBox.leadingAnchor, constant: 9),
            calContainer.trailingAnchor.constraint(equalTo: calBox.trailingAnchor, constant: -9),
            calContainer.topAnchor.constraint(equalTo: calBox.topAnchor, constant: 8),
            calContainer.bottomAnchor.constraint(equalTo: calBox.bottomAnchor, constant: -7)
        ])

        applyButton.target = self
        applyButton.bezelStyle = .rounded
        applyButton.isBordered = false
        applyButton.bezelColor = Design.blue
        applyButton.keyEquivalent = "\r"
        applyButton.controlSize = .small
        applyButton.font = .systemFont(ofSize: 11.5, weight: .semibold)
        applyButton.translatesAutoresizingMaskIntoConstraints = false
        applyButton.heightAnchor.constraint(equalToConstant: 26).isActive = true

        let footerDivider = NSBox()
        footerDivider.boxType = .custom
        footerDivider.borderWidth = 0
        footerDivider.fillColor = NSColor(name: nil) { app in
            app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.white.withAlphaComponent(0.08)
                : NSColor.black.withAlphaComponent(0.07)
        }
        footerDivider.translatesAutoresizingMaskIntoConstraints = false
        footerDivider.heightAnchor.constraint(equalToConstant: 0.75).isActive = true

        hintLabel.identifier = NSUserInterfaceItemIdentifier("usage-custom-calendar-hint")
        hintLabel.lineBreakMode = .byTruncatingTail
        hintLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        hintLabel.translatesAutoresizingMaskIntoConstraints = false
        let hintWrap = NSView()
        hintWrap.translatesAutoresizingMaskIntoConstraints = false
        hintWrap.addSubview(hintLabel)
        NSLayoutConstraint.activate([
            hintLabel.leadingAnchor.constraint(equalTo: hintWrap.leadingAnchor, constant: 9),
            hintLabel.trailingAnchor.constraint(equalTo: hintWrap.trailingAnchor),
            hintLabel.topAnchor.constraint(equalTo: hintWrap.topAnchor),
            hintLabel.bottomAnchor.constraint(equalTo: hintWrap.bottomAnchor)
        ])
        let footerRow = horizontal([hintWrap, flexibleSpace(), applyButton], spacing: 8)
        footerRow.alignment = .centerY
        footerRow.setContentHuggingPriority(.required, for: .vertical)
        footerRow.setContentCompressionResistancePriority(.required, for: .vertical)

        let rightFlexGap = NSView()
        rightFlexGap.translatesAutoresizingMaskIntoConstraints = false
        rightFlexGap.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .vertical)
        rightFlexGap.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .vertical)
        let collapseGap = rightFlexGap.heightAnchor.constraint(equalToConstant: 0)
        collapseGap.priority = NSLayoutConstraint.Priority(750)
        collapseGap.isActive = true

        let rightStack = vertical([rightHeader, cycleInfoBox, datePillRow, errorLabel, calBox, rightFlexGap, footerDivider, footerRow], spacing: 8)
        rightStack.alignment = .leading
        rightStack.detachesHiddenViews = true
        rightStack.setCustomSpacing(0, after: calBox)
        for child in rightStack.arrangedSubviews {
            fillWidth(child, in: rightStack)
        }
        rightStack.translatesAutoresizingMaskIntoConstraints = false

        let rightPane = NSView()
        rightPane.translatesAutoresizingMaskIntoConstraints = false
        rightPane.addSubview(rightStack)
        NSLayoutConstraint.activate([
            rightPane.widthAnchor.constraint(equalToConstant: 305),
            rightStack.leadingAnchor.constraint(equalTo: rightPane.leadingAnchor, constant: 12),
            rightStack.trailingAnchor.constraint(equalTo: rightPane.trailingAnchor, constant: -12),
            rightStack.topAnchor.constraint(equalTo: rightPane.topAnchor, constant: 10),
            rightStack.bottomAnchor.constraint(equalTo: rightPane.bottomAnchor, constant: -10)
        ])

        let body = horizontal([leftPane, vDivider, rightPane], spacing: 0)
        body.alignment = .top
        body.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(body)
        NSLayoutConstraint.activate([
            body.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            body.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            body.topAnchor.constraint(equalTo: root.topAnchor),
            body.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            leftPane.heightAnchor.constraint(equalTo: body.heightAnchor),
            rightPane.heightAnchor.constraint(equalTo: body.heightAnchor),
            vDivider.heightAnchor.constraint(equalTo: body.heightAnchor)
        ])

        self.view = root
        rebuildLeftList()
        refreshRightPane()
    }

    func makeSectionHeader(_ title: String) -> NSView {
        let header = text(title, size: 10.5, weight: .semibold, color: Design.secondary)
        let wrap = NSView()
        wrap.translatesAutoresizingMaskIntoConstraints = false
        wrap.addSubview(header)
        header.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            header.leadingAnchor.constraint(equalTo: wrap.leadingAnchor, constant: 8),
            header.trailingAnchor.constraint(equalTo: wrap.trailingAnchor, constant: -8),
            header.topAnchor.constraint(equalTo: wrap.topAnchor, constant: 2),
            header.bottomAnchor.constraint(equalTo: wrap.bottomAnchor, constant: -2)
        ])
        return wrap
    }

    func rebuildLeftList() {
        leftStack.arrangedSubviews.forEach {
            leftStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }

        if !commonPeriodTitles.isEmpty {
            let commonHeader = makeSectionHeader(L10n.t("usage.custom.section.common"))
            commonHeader.identifier = NSUserInterfaceItemIdentifier("usage-custom-common-section")
            leftStack.addArrangedSubview(commonHeader)
            fillWidth(commonHeader, in: leftStack)

            let selectedCommonIdx = summaryMode == .common ? activeCommonPeriodIndex : nil
            let segBar = UsageCompactCommonSegmentBar(titles: commonPeriodTitles, selectedIndex: selectedCommonIdx)
            segBar.onSelect = { [weak self] idx in
                self?.onSelectCommonPeriod?(idx)
            }
            segBar.onDismiss = { [weak self] in
                self?.onDismiss?()
            }
            let segWrap = NSView()
            segWrap.translatesAutoresizingMaskIntoConstraints = false
            segWrap.addSubview(segBar)
            NSLayoutConstraint.activate([
                segBar.leadingAnchor.constraint(equalTo: segWrap.leadingAnchor, constant: 4),
                segBar.trailingAnchor.constraint(equalTo: segWrap.trailingAnchor, constant: -4),
                segBar.topAnchor.constraint(equalTo: segWrap.topAnchor, constant: 1),
                segBar.bottomAnchor.constraint(equalTo: segWrap.bottomAnchor, constant: -2)
            ])
            leftStack.addArrangedSubview(segWrap)
            fillWidth(segWrap, in: leftStack)

            let commonSep = divider()
            leftStack.addArrangedSubview(commonSep)
            fillWidth(commonSep, in: leftStack)
            leftStack.setCustomSpacing(5, after: commonSep)
        }

        let quotaHeaderWrap = makeSectionHeader(L10n.t("usage.custom.section.quota_cycles"))
        leftStack.addArrangedSubview(quotaHeaderWrap)
        fillWidth(quotaHeaderWrap, in: leftStack)

        for opt in cycleOptions {
            let row = UsageCustomPopoverRow(
                title: opt.menuTitle,
                subtitle: nil,
                meta: opt.metaText,
                enabled: opt.isAvailable,
                selected: summaryMode == .cycle && opt.isAvailable && opt.id == activeCycleId,
                accessibilityDetail: opt.subtitle
            )
            if !opt.subtitle.isEmpty {
                row.toolTip = opt.subtitle
            }
            row.onActivate = { [weak self] in
                self?.onSelectCycle?(opt)
            }
            row.onDismiss = { [weak self] in
                self?.onDismiss?()
            }
            leftStack.addArrangedSubview(row)
            fillWidth(row, in: leftStack)
        }

        let sep = divider()
        leftStack.addArrangedSubview(sep)
        fillWidth(sep, in: leftStack)
        leftStack.setCustomSpacing(5, after: sep)

        let presetHeaderWrap = makeSectionHeader(L10n.t("usage.custom.section.calendar_presets"))
        leftStack.addArrangedSubview(presetHeaderWrap)
        fillWidth(presetHeaderWrap, in: leftStack)

        let presetSpecs: [(UsagePage.CustomDatePreset, String)] = [
            (.thisWeek, L10n.t("usage.custom.preset.this_week")),
            (.lastWeek, L10n.t("usage.custom.preset.last_week")),
            (.thisMonth, L10n.t("usage.custom.preset.this_month")),
            (.lastMonth, L10n.t("usage.custom.preset.last_month")),
            (.thisYear, L10n.t("usage.custom.preset.this_year"))
        ]
        for (preset, label) in presetSpecs {
            let isSel = (summaryMode == .preset && activeCalendarPreset == preset)
            let rangePreview = Self.presetRangePreview(for: preset, calendar: calendar)
            let row = UsageCustomPopoverRow(
                title: label,
                meta: rangePreview,
                selected: isSel,
                secondaryPreset: true
            )
            row.onActivate = { [weak self] in
                self?.onSelectPreset?(preset)
            }
            row.onDismiss = { [weak self] in
                self?.onDismiss?()
            }
            leftStack.addArrangedSubview(row)
            fillWidth(row, in: leftStack)
        }
    }

    static func presetRangePreview(for preset: UsagePage.CustomDatePreset, calendar: Calendar) -> String {
        let range = UsagePage.presetDateRange(preset, firstWeekday: calendar.firstWeekday)
        let s = range.start
        let e = range.end
        let sShort = s.count >= 10 ? String(s.suffix(5)) : s
        let eShort = e.count >= 10 ? String(e.suffix(5)) : e
        return "\(sShort)–\(eShort)"
    }

    func syncPreferredPopoverSize() {
        view.layoutSubtreeIfNeeded()
        let fit = view.fittingSize
        if fit.width > 0 && fit.height > 0 {
            let target = NSSize(width: max(550, ceil(fit.width)), height: ceil(fit.height))
            if abs(preferredContentSize.width - target.width) > 0.5 || abs(preferredContentSize.height - target.height) > 0.5 {
                preferredContentSize = target
            }
        }
    }

    func focusActiveCalendarGrid() {
        let target: NSView = pickerMode == .days ? gridView : monthYearGridView
        view.window?.makeFirstResponder(target)
    }
}
