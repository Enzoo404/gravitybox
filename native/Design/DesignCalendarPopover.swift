import Cocoa
final class DesignCalendarPopoverViewController: NSViewController {
    private let calendar: Calendar
    private(set) var displayedMonthStart: Date
    private var selectedDate: Date
    private var minDate: Date?
    private var maxDate: Date?
    private var rangeStartDate: Date?
    private var rangeEndDate: Date?
    private var pickerRole: DesignDatePicker.PickerRole
    private var isInvalid: Bool
    private(set) var pickerMode: DesignCalendarPickerMode = .days
    private var yearPageStart: Int

    var onSelectDate: ((Date) -> Void)?
    var onDismissRequested: (() -> Void)?

    let monthTitleButton = DesignCalendarHeaderTitleButton(fontSize: 13)
    let prevMonthButton = DesignButton(title: "", target: nil, action: #selector(prevMonthPressed))
    let todayButton = DesignButton(title: "", target: nil, action: #selector(todayPressed))
    let nextMonthButton = DesignButton(title: "", target: nil, action: #selector(nextMonthPressed))
    let weekdayRow = NSStackView()
    let gridView: DesignCalendarGridView
    let monthYearGridView: DesignCalendarMonthYearGridView
    private let dayBodyStack = NSStackView()
    private let calendarBodyHost = NSView()

    private var weekdayLabels: [NSTextField] = []
    private var languageObserver: NSObjectProtocol?

    private static let zhMonthFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_Hans_CN")
        f.calendar = Calendar(identifier: .gregorian)
        f.dateFormat = "yyyy年M月"
        return f
    }()

    private static let enMonthFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US")
        f.calendar = Calendar(identifier: .gregorian)
        f.dateFormat = "MMMM yyyy"
        return f
    }()

    init(
        calendar: Calendar,
        selectedDate: Date,
        minDate: Date?,
        maxDate: Date?,
        rangeStartDate: Date?,
        rangeEndDate: Date?,
        pickerRole: DesignDatePicker.PickerRole,
        isInvalid: Bool
    ) {
        var cal = calendar
        cal.firstWeekday = L10n.shared.isEnglish ? 1 : 2
        self.calendar = cal
        self.selectedDate = selectedDate
        self.minDate = minDate
        self.maxDate = maxDate
        self.rangeStartDate = rangeStartDate
        self.rangeEndDate = rangeEndDate
        self.pickerRole = pickerRole
        self.isInvalid = isInvalid
        let startMonth = Self.startOfMonth(for: selectedDate, calendar: cal)
        self.displayedMonthStart = startMonth
        self.yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(
            for: cal.component(.year, from: startMonth)
        )
        self.gridView = DesignCalendarGridView(calendar: cal)
        self.monthYearGridView = DesignCalendarMonthYearGridView(calendar: cal)
        super.init(nibName: nil, bundle: nil)
        self.gridView.onSelectDate = { [weak self] picked in
            self?.handlePickedDate(picked)
        }
        self.gridView.onRequestMonthStep = { [weak self] delta in
            self?.stepDisplayedMonth(by: delta, preserveFocusedDate: true)
        }
        self.gridView.onDismissRequested = { [weak self] in
            self?.cancelOperation(nil)
        }
        self.monthYearGridView.onSelectMonth = { [weak self] year, month in
            self?.selectMonth(year: year, month: month, focusGrid: true)
        }
        self.monthYearGridView.onSelectYear = { [weak self] year in
            self?.selectYear(year, focusGrid: true)
        }
        self.monthYearGridView.onStepPage = { [weak self] delta in
            self?.stepByCurrentMode(by: delta, preserveFocusedItem: true)
        }
        self.monthYearGridView.onStepBack = { [weak self] in
            self?.cancelOperation(nil)
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
        }
    }

    private static func startOfMonth(for date: Date, calendar: Calendar) -> Date {
        let comps = calendar.dateComponents([.year, .month], from: date)
        var target = DateComponents()
        target.year = comps.year
        target.month = comps.month
        target.day = 1
        target.hour = 12
        return calendar.date(from: target) ?? date
    }

    override func loadView() {
        monthTitleButton.target = self
        monthTitleButton.action = #selector(titleButtonPressed)

        for (btn, sym, fallbackKey) in [
            (prevMonthButton, "chevron.left", "usage.custom.prev_month"),
            (nextMonthButton, "chevron.right", "usage.custom.next_month")
        ] {
            let img = NSImage(systemSymbolName: sym, accessibilityDescription: nil)?
                .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
            img?.isTemplate = true
            btn.image = img
            btn.imagePosition = .imageOnly
            btn.isQuietAccessory = true
            btn.preferredIconButtonSize = 24
            btn.controlSize = .small
            btn.target = self
            btn.setAccessibilityLabel(L10n.t(fallbackKey))
            btn.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                btn.widthAnchor.constraint(equalToConstant: 24),
                btn.heightAnchor.constraint(equalToConstant: 24)
            ])
        }

        todayButton.isQuietAccessory = true
        todayButton.controlSize = .small
        todayButton.font = .systemFont(ofSize: 11.5, weight: .medium)
        todayButton.target = self
        todayButton.translatesAutoresizingMaskIntoConstraints = false
        todayButton.heightAnchor.constraint(equalToConstant: 22).isActive = true

        let navControls = horizontal([prevMonthButton, todayButton, nextMonthButton], spacing: 2)
        navControls.alignment = .centerY
        navControls.setContentHuggingPriority(.required, for: .horizontal)
        navControls.setContentCompressionResistancePriority(.required, for: .horizontal)

        let headerRow = horizontal([monthTitleButton, flexibleSpace(), navControls], spacing: 6)
        headerRow.alignment = .centerY
        headerRow.translatesAutoresizingMaskIntoConstraints = false
        headerRow.heightAnchor.constraint(equalToConstant: 26).isActive = true

        weekdayRow.orientation = .horizontal
        weekdayRow.distribution = .fillEqually
        weekdayRow.alignment = .centerY
        weekdayRow.spacing = 0
        weekdayRow.translatesAutoresizingMaskIntoConstraints = false
        weekdayRow.heightAnchor.constraint(equalToConstant: 20).isActive = true
        for _ in 0..<7 {
            let lbl = text("", size: 10.5, weight: .medium, color: Design.secondary)
            lbl.alignment = .center
            weekdayLabels.append(lbl)
            weekdayRow.addArrangedSubview(lbl)
        }

        gridView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            gridView.widthAnchor.constraint(equalToConstant: DesignCalendarGridView.gridWidth),
            gridView.heightAnchor.constraint(equalToConstant: DesignCalendarGridView.gridHeight)
        ])

        dayBodyStack.orientation = .vertical
        dayBodyStack.alignment = .leading
        dayBodyStack.spacing = 6
        dayBodyStack.addArrangedSubview(weekdayRow)
        dayBodyStack.addArrangedSubview(gridView)
        fillWidth(weekdayRow, in: dayBodyStack)
        fillWidth(gridView, in: dayBodyStack)
        dayBodyStack.translatesAutoresizingMaskIntoConstraints = false

        monthYearGridView.translatesAutoresizingMaskIntoConstraints = false
        monthYearGridView.isHidden = true

        calendarBodyHost.translatesAutoresizingMaskIntoConstraints = false
        calendarBodyHost.addSubview(dayBodyStack)
        calendarBodyHost.addSubview(monthYearGridView)
        pin(dayBodyStack, to: calendarBodyHost)
        pin(monthYearGridView, to: calendarBodyHost)

        let contentStack = vertical([headerRow, calendarBodyHost], spacing: 6)
        contentStack.alignment = .leading
        fillWidth(headerRow, in: contentStack)
        fillWidth(calendarBodyHost, in: contentStack)

        let container = NSView()
        container.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(contentStack)
        pin(contentStack, to: container, inset: 12)
        container.widthAnchor.constraint(equalToConstant: 248).isActive = true

        view = container
        syncLocalizedTexts()
        reloadCalendar()

        languageObserver = NotificationCenter.default.addObserver(
            forName: L10n.didChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.syncLocalizedTexts()
            self?.reloadCalendar()
        }
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        focusActiveCalendarGrid()
    }

    override func cancelOperation(_ sender: Any?) {
        if pickerMode == .years {
            setPickerMode(.months, focusGrid: true)
        } else if pickerMode == .months {
            setPickerMode(.days, focusGrid: true)
        } else {
            onDismissRequested?()
        }
    }

    private func focusActiveCalendarGrid() {
        let target: NSView = pickerMode == .days ? gridView : monthYearGridView
        view.window?.makeFirstResponder(target)
    }

    private func syncLocalizedTexts() {
        let isEn = L10n.shared.isEnglish
        todayButton.title = L10n.t("usage.custom.today", fallback: isEn ? "Today" : "今天")
        todayButton.setAccessibilityLabel(todayButton.title)

        let symbols = isEn
            ? ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"]
            : ["一", "二", "三", "四", "五", "六", "日"]
        for (idx, lbl) in weekdayLabels.enumerated() where idx < symbols.count {
            lbl.stringValue = symbols[idx]
        }
        gridView.updateFirstWeekday(isEn ? 1 : 2)
        syncNavigationAccessibilityLabels()
    }

    private func syncNavigationAccessibilityLabels() {
        switch pickerMode {
        case .days:
            prevMonthButton.setAccessibilityLabel(L10n.t("usage.custom.prev_month"))
            nextMonthButton.setAccessibilityLabel(L10n.t("usage.custom.next_month"))
            monthTitleButton.setAccessibilityHelp(L10n.t("usage.custom.pick_month_year"))
        case .months:
            prevMonthButton.setAccessibilityLabel(L10n.t("usage.custom.prev_year"))
            nextMonthButton.setAccessibilityLabel(L10n.t("usage.custom.next_year"))
            monthTitleButton.setAccessibilityHelp(L10n.t("usage.custom.pick_year"))
        case .years:
            prevMonthButton.setAccessibilityLabel(L10n.t("usage.custom.prev_years"))
            nextMonthButton.setAccessibilityLabel(L10n.t("usage.custom.next_years"))
            monthTitleButton.setAccessibilityHelp(L10n.t("usage.custom.back_to_months"))
        }
    }

    func reloadCalendar(preserveFocusedDate: Bool = false) {
        let isEn = L10n.shared.isEnglish
        let year = calendar.component(.year, from: displayedMonthStart)
        switch pickerMode {
        case .days:
            let formatter = isEn ? Self.enMonthFormatter : Self.zhMonthFormatter
            formatter.timeZone = calendar.timeZone
            monthTitleButton.title = formatter.string(from: displayedMonthStart)
        case .months:
            monthTitleButton.title = isEn ? "\(year)" : "\(year) 年"
        case .years:
            monthTitleButton.title = "\(yearPageStart) – \(yearPageStart + 11)"
        }
        monthTitleButton.pickerMode = pickerMode
        syncNavigationAccessibilityLabels()

        let showDays = pickerMode == .days
        dayBodyStack.isHidden = !showDays
        monthYearGridView.isHidden = showDays

        if showDays {
            gridView.configure(
                monthStart: displayedMonthStart,
                selectedDate: selectedDate,
                minDate: minDate,
                maxDate: maxDate,
                rangeStartDate: rangeStartDate,
                rangeEndDate: rangeEndDate,
                pickerRole: pickerRole,
                isInvalid: isInvalid,
                preserveFocusedDate: preserveFocusedDate
            )
        } else {
            monthYearGridView.configure(
                mode: pickerMode,
                monthStart: displayedMonthStart,
                yearPageStart: yearPageStart,
                selectedDate: selectedDate,
                minDate: minDate,
                maxDate: maxDate,
                rangeStartDate: rangeStartDate,
                rangeEndDate: rangeEndDate,
                isInvalid: isInvalid,
                preserveFocusedItem: preserveFocusedDate
            )
        }
    }

    func setPickerMode(_ nextMode: DesignCalendarPickerMode, focusGrid: Bool = false) {
        if nextMode == .years && pickerMode != .years {
            let y = calendar.component(.year, from: displayedMonthStart)
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: y)
        }
        pickerMode = nextMode
        reloadCalendar()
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
        if let target = calendar.date(from: comps) {
            displayedMonthStart = Self.startOfMonth(for: target, calendar: calendar)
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
        if let target = calendar.date(from: comps) {
            displayedMonthStart = Self.startOfMonth(for: target, calendar: calendar)
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: year)
        }
        setPickerMode(.months, focusGrid: focusGrid)
    }

    func syncSelection(selectedDate: Date, moveMonthToSelection: Bool) {
        self.selectedDate = selectedDate
        if moveMonthToSelection {
            displayedMonthStart = Self.startOfMonth(for: selectedDate, calendar: calendar)
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(
                for: calendar.component(.year, from: displayedMonthStart)
            )
            pickerMode = .days
        }
        reloadCalendar()
    }

    func syncRange(start: Date?, end: Date?, role: DesignDatePicker.PickerRole, isInvalid: Bool) {
        self.rangeStartDate = start
        self.rangeEndDate = end
        self.pickerRole = role
        self.isInvalid = isInvalid
        reloadCalendar()
    }

    private func stepDisplayedMonth(by delta: Int, preserveFocusedDate: Bool = false) {
        if let next = calendar.date(byAdding: .month, value: delta, to: displayedMonthStart) {
            displayedMonthStart = Self.startOfMonth(for: next, calendar: calendar)
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(
                for: calendar.component(.year, from: displayedMonthStart)
            )
            reloadCalendar(preserveFocusedDate: preserveFocusedDate)
        }
    }

    private func stepByCurrentMode(by delta: Int, preserveFocusedItem: Bool = false) {
        switch pickerMode {
        case .days:
            stepDisplayedMonth(by: delta, preserveFocusedDate: preserveFocusedItem)
        case .months:
            stepDisplayedMonth(by: delta * 12, preserveFocusedDate: preserveFocusedItem)
        case .years:
            yearPageStart += delta * 12
            reloadCalendar(preserveFocusedDate: preserveFocusedItem)
        }
    }

    private func handlePickedDate(_ date: Date) {
        let clickedMonth = Self.startOfMonth(for: date, calendar: calendar)
        if !calendar.isDate(clickedMonth, equalTo: displayedMonthStart, toGranularity: .month) {
            displayedMonthStart = clickedMonth
        }
        pickerMode = .days
        selectedDate = date
        onSelectDate?(date)
    }

    @objc func titleButtonPressed() {
        switch pickerMode {
        case .days:
            setPickerMode(.months, focusGrid: true)
        case .months:
            setPickerMode(.years, focusGrid: true)
        case .years:
            setPickerMode(.months, focusGrid: true)
        }
    }

    @objc func prevMonthPressed() {
        stepByCurrentMode(by: -1)
    }

    @objc func nextMonthPressed() {
        stepByCurrentMode(by: 1)
    }

    @objc func todayPressed() {
        let comps = calendar.dateComponents([.year, .month, .day], from: Date())
        var noon = DateComponents()
        noon.year = comps.year
        noon.month = comps.month
        noon.day = comps.day
        noon.hour = 12
        let today = calendar.date(from: noon) ?? Date()
        displayedMonthStart = Self.startOfMonth(for: today, calendar: calendar)
        yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: comps.year ?? 2026)
        handlePickedDate(today)
    }
}

