import Cocoa
final class DesignCalendarGridView: NSView {
    enum PickerRole {
        case single
        case rangeStart
        case rangeEnd
    }

    static let cellWidth: CGFloat = 32
    static let cellHeight: CGFloat = 28
    static let columns: Int = 7
    static let rows: Int = 6
    static var gridWidth: CGFloat { cellWidth * CGFloat(columns) }
    static var gridHeight: CGFloat { cellHeight * CGFloat(rows) }

    override var isFlipped: Bool { true }
    override var allowsVibrancy: Bool { false }
    override var acceptsFirstResponder: Bool { true }

    private struct DayCell {
        let date: Date
        let dayNumber: Int
        let isCurrentMonth: Bool
        let isToday: Bool
        let isEnabled: Bool
        let row: Int
        let col: Int
    }

    private var calendar: Calendar
    private var monthStart: Date = Date()
    private var selectedDate: Date = Date()
    private var focusedDate: Date = Date()
    private var minDate: Date?
    private var maxDate: Date?
    private var rangeStartDate: Date?
    private var rangeEndDate: Date?
    private var pickerRole: PickerRole = .single
    private var isInvalid: Bool = false
    private var showsSelection: Bool = true

    private var cells: [DayCell] = []
    private var hoveredIndex: Int? {
        didSet {
            if oldValue != hoveredIndex {
                needsDisplay = true
            }
        }
    }
    private var trackingArea: NSTrackingArea?

    var onSelectDate: ((Date) -> Void)?
    var onRequestMonthStep: ((Int) -> Void)?
    var onDismissRequested: (() -> Void)?

    init(calendar: Calendar) {
        self.calendar = calendar
        super.init(frame: NSRect(x: 0, y: 0, width: Self.gridWidth, height: Self.gridHeight))
    }

    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: NSSize {
        NSSize(width: Self.gridWidth, height: Self.gridHeight)
    }

    func updateFirstWeekday(_ firstWeekday: Int) {
        guard calendar.firstWeekday != firstWeekday else { return }
        calendar.firstWeekday = firstWeekday
        rebuildCells()
    }

    func configure(
        monthStart: Date,
        selectedDate: Date,
        minDate: Date?,
        maxDate: Date?,
        rangeStartDate: Date?,
        rangeEndDate: Date?,
        pickerRole: PickerRole,
        isInvalid: Bool,
        preserveFocusedDate: Bool = false,
        showsSelection: Bool = true
    ) {
        self.monthStart = monthStart
        self.selectedDate = selectedDate
        if !preserveFocusedDate {
            self.focusedDate = selectedDate
        }
        self.minDate = minDate
        self.maxDate = maxDate
        self.rangeStartDate = rangeStartDate
        self.rangeEndDate = rangeEndDate
        self.pickerRole = pickerRole
        self.isInvalid = isInvalid
        self.showsSelection = showsSelection
        rebuildCells()
    }

    private func normalizedNoon(_ date: Date) -> Date {
        let comps = calendar.dateComponents([.year, .month, .day], from: date)
        var noon = DateComponents()
        noon.year = comps.year
        noon.month = comps.month
        noon.day = comps.day
        noon.hour = 12
        return calendar.date(from: noon) ?? date
    }

    private func isDateEnabled(_ day: Date) -> Bool {
        if let minDate, calendar.compare(day, to: normalizedNoon(minDate), toGranularity: .day) == .orderedAscending {
            return false
        }
        if let maxDate, calendar.compare(day, to: normalizedNoon(maxDate), toGranularity: .day) == .orderedDescending {
            return false
        }
        return true
    }

    private func rebuildCells() {
        let firstOfMonth = normalizedNoon(monthStart)
        let weekday = calendar.component(.weekday, from: firstOfMonth)
        let leadingDays = (weekday - calendar.firstWeekday + 7) % 7
        guard let gridOriginDate = calendar.date(byAdding: .day, value: -leadingDays, to: firstOfMonth) else { return }
        let today = normalizedNoon(Date())

        var nextCells: [DayCell] = []
        nextCells.reserveCapacity(42)
        for idx in 0..<42 {
            guard let date = calendar.date(byAdding: .day, value: idx, to: gridOriginDate) else { continue }
            let dayNum = calendar.component(.day, from: date)
            let inMonth = calendar.isDate(date, equalTo: firstOfMonth, toGranularity: .month)
            let isToday = calendar.isDate(date, inSameDayAs: today)
            let enabled = isDateEnabled(date)
            nextCells.append(DayCell(
                date: date,
                dayNumber: dayNum,
                isCurrentMonth: inMonth,
                isToday: isToday,
                isEnabled: enabled,
                row: idx / Self.columns,
                col: idx % Self.columns
            ))
        }
        cells = nextCells
        needsDisplay = true
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = trackingArea {
            removeTrackingArea(area)
        }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect],
            owner: self
        )
        trackingArea = area
        addTrackingArea(area)
    }

    private func index(at point: NSPoint) -> Int? {
        guard bounds.contains(point) else { return nil }
        let col = Int(floor(point.x / Self.cellWidth))
        let row = Int(floor(point.y / Self.cellHeight))
        guard col >= 0, col < Self.columns, row >= 0, row < Self.rows else { return nil }
        let idx = row * Self.columns + col
        return cells.indices.contains(idx) ? idx : nil
    }

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        if let idx = index(at: pt), cells[idx].isEnabled {
            hoveredIndex = idx
        } else {
            hoveredIndex = nil
        }
    }

    override func mouseExited(with event: NSEvent) {
        hoveredIndex = nil
    }

    override func mouseDown(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        guard let idx = index(at: pt) else { return }
        let cell = cells[idx]
        guard cell.isEnabled else { return }
        selectDate(cell.date)
    }

    func selectDate(_ date: Date) {
        let normalized = normalizedNoon(date)
        guard isDateEnabled(normalized) else { return }
        selectedDate = normalized
        focusedDate = normalized
        onSelectDate?(normalized)
    }

    override func keyDown(with event: NSEvent) {
        let stepDays: Int?
        switch event.keyCode {
        case 123: stepDays = -1   // Left
        case 124: stepDays = 1    // Right
        case 126: stepDays = -7   // Up
        case 125: stepDays = 7    // Down
        case 36, 76, 49:          // Return / Enter / Space
            selectDate(focusedDate)
            return
        case 53:                  // Esc
            onDismissRequested?()
            return
        default:
            stepDays = nil
        }
        guard let delta = stepDays,
              let next = calendar.date(byAdding: .day, value: delta, to: focusedDate) else {
            super.keyDown(with: event)
            return
        }
        focusedDate = next
        if !calendar.isDate(next, equalTo: monthStart, toGranularity: .month) {
            let curComps = calendar.dateComponents([.year, .month], from: monthStart)
            let nextComps = calendar.dateComponents([.year, .month], from: next)
            let monthDiff = ((nextComps.year ?? 0) - (curComps.year ?? 0)) * 12 + ((nextComps.month ?? 0) - (curComps.month ?? 0))
            if monthDiff != 0 {
                onRequestMonthStep?(monthDiff)
            }
        }
        needsDisplay = true
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua

        // 1. 若有合法多日区间，先按行绘制连续柔和区间高亮带
        if showsSelection && !isInvalid, let rStartRaw = rangeStartDate, let rEndRaw = rangeEndDate {
            let rStart = normalizedNoon(rStartRaw)
            let rEnd = normalizedNoon(rEndRaw)
            let isMultiDayRange = calendar.compare(rStart, to: rEnd, toGranularity: .day) == .orderedAscending
            if isMultiDayRange {
                let bandColor = Design.blue.withAlphaComponent(isDark ? 0.20 : 0.11)
                bandColor.setFill()
                let bandH: CGFloat = 24
                let bandR: CGFloat = bandH / 2.0
                for row in 0..<Self.rows {
                    let rowCells = cells.filter { $0.row == row }
                    let matchingCols = rowCells.filter { cell in
                        calendar.compare(cell.date, to: rStart, toGranularity: .day) != .orderedAscending
                            && calendar.compare(cell.date, to: rEnd, toGranularity: .day) != .orderedDescending
                    }
                    guard let firstMatch = matchingCols.first, let lastMatch = matchingCols.last else { continue }
                    let isStartEdge = calendar.isDate(firstMatch.date, inSameDayAs: rStart)
                    let isEndEdge = calendar.isDate(lastMatch.date, inSameDayAs: rEnd)
                    let minX = CGFloat(firstMatch.col) * Self.cellWidth + (isStartEdge ? 4.0 : 0)
                    let maxX = CGFloat(lastMatch.col + 1) * Self.cellWidth - (isEndEdge ? 4.0 : 0)
                    let y = round(CGFloat(row) * Self.cellHeight + (Self.cellHeight - bandH) / 2.0)
                    let bandRect = NSRect(x: minX, y: y, width: max(0, maxX - minX), height: bandH)
                    let bandPath = NSBezierPath(
                        roundedRect: bandRect,
                        xRadius: (isStartEdge || isEndEdge) ? bandR : 3.0,
                        yRadius: (isStartEdge || isEndEdge) ? bandR : 3.0
                    )
                    bandPath.fill()
                }
            }
        }

        // 2. 逐格绘制端点环、选中实心蓝圆、今日指示点、悬停底与日期数字
        let pairedDate: Date? = {
            switch pickerRole {
            case .rangeStart: return rangeEndDate
            case .rangeEnd: return rangeStartDate
            case .single: return nil
            }
        }()

        for (idx, cell) in cells.enumerated() {
            let cellRect = NSRect(
                x: CGFloat(cell.col) * Self.cellWidth,
                y: CGFloat(cell.row) * Self.cellHeight,
                width: Self.cellWidth,
                height: Self.cellHeight
            )
            let circleD: CGFloat = 24
            let circleRect = NSRect(
                x: round(cellRect.midX - circleD / 2.0),
                y: round(cellRect.midY - circleD / 2.0),
                width: circleD,
                height: circleD
            )
            let circlePath = NSBezierPath(ovalIn: circleRect)

            let isSelected = showsSelection && calendar.isDate(cell.date, inSameDayAs: selectedDate)
            let isPairedEndpoint = showsSelection && (pairedDate.map { calendar.isDate(cell.date, inSameDayAs: $0) } ?? false)
            let isHovered = (hoveredIndex == idx) && cell.isEnabled
            let isKeyboardFocused = (window?.firstResponder === self)
                && calendar.isDate(cell.date, inSameDayAs: focusedDate)
                && !isSelected

            if isSelected {
                NSGraphicsContext.saveGraphicsState()
                let shadow = NSShadow()
                shadow.shadowColor = Design.blue.withAlphaComponent(isDark ? 0.36 : 0.26)
                shadow.shadowOffset = NSSize(width: 0, height: -1)
                shadow.shadowBlurRadius = 3
                shadow.set()
                Design.blue.setFill()
                circlePath.fill()
                NSGraphicsContext.restoreGraphicsState()

                Design.drawSpecularBevel(in: circleRect, cornerRadius: circleD / 2.0, isDark: true)
            } else if isPairedEndpoint && !isInvalid {
                Design.blue.withAlphaComponent(isDark ? 0.16 : 0.10).setFill()
                circlePath.fill()
                Design.blue.withAlphaComponent(isDark ? 0.72 : 0.58).setStroke()
                circlePath.lineWidth = 1.0
                circlePath.stroke()
            } else if isHovered {
                (isDark ? NSColor.white.withAlphaComponent(0.11) : NSColor.black.withAlphaComponent(0.06)).setFill()
                circlePath.fill()
            }

            if isKeyboardFocused {
                Design.blue.withAlphaComponent(0.55).setStroke()
                circlePath.lineWidth = 1.1
                circlePath.stroke()
            }

            let fgColor: NSColor
            if isSelected {
                fgColor = .white
            } else if !cell.isEnabled {
                fgColor = Design.secondary.withAlphaComponent(0.32)
            } else if isPairedEndpoint && !isInvalid {
                fgColor = isDark ? Design.activeBlue : Design.blue
            } else if cell.isToday {
                fgColor = isDark ? Design.activeBlue : Design.blue
            } else if cell.isCurrentMonth {
                fgColor = Design.primary
            } else {
                fgColor = Design.secondary.withAlphaComponent(0.45)
            }

            let weight: NSFont.Weight = (isSelected || cell.isToday || (isPairedEndpoint && !isInvalid)) ? .semibold : .regular
            let font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: weight)
            let style = NSMutableParagraphStyle()
            style.alignment = .center
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: fgColor,
                .paragraphStyle: style
            ]
            let title = "\(cell.dayNumber)"
            let sz = (title as NSString).size(withAttributes: attrs)
            let textY = round(cellRect.midY - sz.height / 2.0) - (cell.isToday && !isSelected ? 1.5 : 0)
            (title as NSString).draw(
                in: NSRect(x: cellRect.minX, y: textY, width: cellRect.width, height: ceil(sz.height) + 1),
                withAttributes: attrs
            )

            // 今日指示小圆点（避免贴近端点圆环底边）
            if cell.isToday && !isSelected {
                let dotD: CGFloat = 2.6
                let dotBottomInset: CGFloat = (isPairedEndpoint && !isInvalid) ? 5.6 : 4.8
                let dotRect = NSRect(x: cellRect.midX - dotD / 2.0, y: circleRect.maxY - dotBottomInset, width: dotD, height: dotD)
                (isDark ? Design.activeBlue : Design.blue).setFill()
                NSBezierPath(ovalIn: dotRect).fill()
            }
        }
    }
}
