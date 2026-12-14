import Cocoa
enum DesignCalendarPickerMode: Equatable {
    case days
    case months
    case years
}

final class DesignCalendarHeaderTitleButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private let labelFont: NSFont
    private let horizontalInset: CGFloat = 5
    private let innerSpacing: CGFloat = 4
    private let chevronWidth: CGFloat = 8
    private var hovered = false {
        didSet {
            if oldValue != hovered { needsDisplay = true }
        }
    }
    private var trackingArea: NSTrackingArea?

    var pickerMode: DesignCalendarPickerMode = .days {
        didSet {
            if oldValue != pickerMode {
                needsDisplay = true
            }
        }
    }

    init(fontSize: CGFloat = 12, target: AnyObject? = nil, action: Selector? = nil) {
        self.labelFont = NSFont.monospacedDigitSystemFont(ofSize: fontSize, weight: .semibold)
        super.init(frame: .zero)
        self.target = target
        self.action = action
        bezelStyle = .rounded
        isBordered = false
        focusRingType = .none
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 22).isActive = true
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
    }

    required init?(coder: NSCoder) { fatalError() }

    override var title: String {
        didSet {
            setAccessibilityLabel(title)
            invalidateIntrinsicContentSize()
            needsDisplay = true
        }
    }

    override var intrinsicContentSize: NSSize {
        let textW = ceil((title as NSString).size(withAttributes: [.font: labelFont]).width)
        let totalW = horizontalInset + textW + innerSpacing + chevronWidth + horizontalInset
        return NSSize(width: max(40, ceil(totalW)), height: 22)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hovered = false
        }
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        if isEnabled {
            addCursorRect(bounds, cursor: .pointingHand)
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) {
        guard isEnabled else { return }
        hovered = true
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let pressed = isEnabled && (cell?.isHighlighted == true)
        let activeHover = isEnabled && hovered
        let pillRect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: 6, yRadius: 6)

        if activeHover || pressed {
            let fill = isDark
                ? NSColor.white.withAlphaComponent(pressed ? 0.16 : 0.10)
                : NSColor.black.withAlphaComponent(pressed ? 0.09 : 0.055)
            fill.setFill()
            pillPath.fill()
        }

        if window?.firstResponder === self {
            Design.blue.withAlphaComponent(0.60).setStroke()
            pillPath.lineWidth = 1.2
            pillPath.stroke()
        }

        let fgColor: NSColor = isEnabled
            ? (pressed ? Design.activeBlue : Design.primary)
            : Design.secondary.withAlphaComponent(0.45)
        let style = NSMutableParagraphStyle()
        style.alignment = .left
        style.lineBreakMode = .byTruncatingTail
        let attrs: [NSAttributedString.Key: Any] = [
            .font: labelFont,
            .foregroundColor: fgColor,
            .paragraphStyle: style
        ]
        let textSize = (title as NSString).size(withAttributes: attrs)
        let maxTextW = max(12, bounds.width - horizontalInset * 2 - innerSpacing - chevronWidth)
        let drawTextW = min(ceil(textSize.width), maxTextW)
        let textRect = NSRect(
            x: horizontalInset,
            y: round(bounds.midY - textSize.height / 2.0),
            width: drawTextW,
            height: ceil(textSize.height)
        )
        (title as NSString).draw(in: textRect, withAttributes: attrs)

        let chevronColor: NSColor = (activeHover || pressed || pickerMode != .days)
            ? Design.activeBlue
            : Design.secondary
        let symbolName = pickerMode == .years ? "chevron.up" : "chevron.down"
        let chevCfg = NSImage.SymbolConfiguration(pointSize: 8.5, weight: .semibold)
            .applying(NSImage.SymbolConfiguration(paletteColors: [chevronColor]))
        if let chevImg = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)?.withSymbolConfiguration(chevCfg) {
            let cSz = chevImg.size
            let cX = horizontalInset + drawTextW + innerSpacing + max(0, (chevronWidth - cSz.width) / 2.0)
            let cRect = NSRect(
                x: cX,
                y: round(bounds.midY - cSz.height / 2.0),
                width: cSz.width,
                height: cSz.height
            )
            chevImg.draw(in: cRect)
        }
    }
}

final class DesignCalendarMonthYearGridView: NSView {
    static let columns: Int = 3
    static let rows: Int = 4

    override var isFlipped: Bool { true }
    override var allowsVibrancy: Bool { false }
    override var acceptsFirstResponder: Bool { true }

    private struct PickerCell {
        let title: String
        let year: Int
        let month: Int?
        let isDisplayed: Bool
        let isInSelectedRange: Bool
        let isCurrentPeriod: Bool
        let isEnabled: Bool
        let row: Int
        let col: Int
    }

    private var calendar: Calendar
    private var mode: DesignCalendarPickerMode = .months
    private var monthStart: Date = Date()
    private var yearPageStart: Int = DesignCalendarMonthYearGridView.yearPageStart(for: 2026)
    private var selectedDate: Date = Date()
    private var minDate: Date?
    private var maxDate: Date?
    private var rangeStartDate: Date?
    private var rangeEndDate: Date?
    private var isInvalid: Bool = false
    private var showsSelection: Bool = true

    private var focusedMonth: Int = 1
    private var focusedYear: Int = 2026
    private var cells: [PickerCell] = []
    private var hoveredIndex: Int? {
        didSet {
            if oldValue != hoveredIndex { needsDisplay = true }
        }
    }
    private var trackingArea: NSTrackingArea?

    var onSelectMonth: ((Int, Int) -> Void)?
    var onSelectYear: ((Int) -> Void)?
    var onStepPage: ((Int) -> Void)?
    var onStepBack: (() -> Void)?

    static func yearPageStart(for year: Int) -> Int {
        let mod = ((year % 12) + 12) % 12
        return year - mod
    }

    init(calendar: Calendar) {
        self.calendar = calendar
        super.init(frame: .zero)
    }

    required init?(coder: NSCoder) { fatalError() }

    var visibleCellTitles: [String] { cells.map(\.title) }
    var visibleYears: [Int] { cells.map(\.year) }

    func configure(
        mode: DesignCalendarPickerMode,
        monthStart: Date,
        yearPageStart: Int,
        selectedDate: Date,
        minDate: Date?,
        maxDate: Date?,
        rangeStartDate: Date?,
        rangeEndDate: Date?,
        isInvalid: Bool,
        showsSelection: Bool = true,
        preserveFocusedItem: Bool = false
    ) {
        self.mode = mode == .years ? .years : .months
        self.monthStart = monthStart
        self.yearPageStart = yearPageStart
        self.selectedDate = selectedDate
        self.minDate = minDate
        self.maxDate = maxDate
        self.rangeStartDate = rangeStartDate
        self.rangeEndDate = rangeEndDate
        self.isInvalid = isInvalid
        self.showsSelection = showsSelection
        let comps = calendar.dateComponents([.year, .month], from: monthStart)
        if !preserveFocusedItem {
            self.focusedYear = comps.year ?? 2026
            self.focusedMonth = comps.month ?? 1
        }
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

    private func makeNoon(year: Int, month: Int, day: Int) -> Date? {
        var comps = DateComponents()
        comps.year = year
        comps.month = month
        comps.day = day
        comps.hour = 12
        return calendar.date(from: comps)
    }

    private func isMonthEnabled(year: Int, month: Int) -> Bool {
        guard let first = makeNoon(year: year, month: month, day: 1),
              let dayRange = calendar.range(of: .day, in: .month, for: first),
              let last = makeNoon(year: year, month: month, day: dayRange.count) else {
            return true
        }
        if let minDate, calendar.compare(normalizedNoon(minDate), to: last, toGranularity: .day) == .orderedDescending {
            return false
        }
        if let maxDate, calendar.compare(normalizedNoon(maxDate), to: first, toGranularity: .day) == .orderedAscending {
            return false
        }
        return true
    }

    private func isYearEnabled(_ year: Int) -> Bool {
        guard let first = makeNoon(year: year, month: 1, day: 1),
              let last = makeNoon(year: year, month: 12, day: 31) else {
            return true
        }
        if let minDate, calendar.compare(normalizedNoon(minDate), to: last, toGranularity: .day) == .orderedDescending {
            return false
        }
        if let maxDate, calendar.compare(normalizedNoon(maxDate), to: first, toGranularity: .day) == .orderedAscending {
            return false
        }
        return true
    }

    private func resolvedSelectionBounds() -> (loYear: Int, loMonth: Int, hiYear: Int, hiMonth: Int)? {
        guard showsSelection && !isInvalid else { return nil }
        let startRaw = rangeStartDate ?? selectedDate
        let endRaw = rangeEndDate ?? selectedDate
        let a = normalizedNoon(startRaw)
        let b = normalizedNoon(endRaw)
        let lo = calendar.compare(a, to: b, toGranularity: .day) == .orderedDescending ? b : a
        let hi = calendar.compare(a, to: b, toGranularity: .day) == .orderedDescending ? a : b
        let lc = calendar.dateComponents([.year, .month], from: lo)
        let hc = calendar.dateComponents([.year, .month], from: hi)
        return (lc.year ?? 0, lc.month ?? 1, hc.year ?? 0, hc.month ?? 1)
    }

    private func rebuildCells() {
        let dispComps = calendar.dateComponents([.year, .month], from: monthStart)
        let dispYear = dispComps.year ?? 2026
        let dispMonth = dispComps.month ?? 1
        let nowComps = calendar.dateComponents([.year, .month], from: Date())
        let todayYear = nowComps.year ?? dispYear
        let todayMonth = nowComps.month ?? dispMonth
        let boundsTuple = resolvedSelectionBounds()
        let isEn = L10n.shared.isEnglish
        let enMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

        var nextCells: [PickerCell] = []
        nextCells.reserveCapacity(12)
        if mode == .months {
            for idx in 0..<12 {
                let m = idx + 1
                let title = isEn ? enMonths[idx] : "\(m)月"
                let ymKey = dispYear * 12 + m
                let inRange: Bool = boundsTuple.map {
                    let loKey = $0.loYear * 12 + $0.loMonth
                    let hiKey = $0.hiYear * 12 + $0.hiMonth
                    return ymKey >= loKey && ymKey <= hiKey
                } ?? false
                nextCells.append(PickerCell(
                    title: title,
                    year: dispYear,
                    month: m,
                    isDisplayed: m == dispMonth,
                    isInSelectedRange: inRange,
                    isCurrentPeriod: dispYear == todayYear && m == todayMonth,
                    isEnabled: isMonthEnabled(year: dispYear, month: m),
                    row: idx / Self.columns,
                    col: idx % Self.columns
                ))
            }
        } else {
            for idx in 0..<12 {
                let y = yearPageStart + idx
                let inRange: Bool = boundsTuple.map { y >= $0.loYear && y <= $0.hiYear } ?? false
                nextCells.append(PickerCell(
                    title: "\(y)",
                    year: y,
                    month: nil,
                    isDisplayed: y == dispYear,
                    isInSelectedRange: inRange,
                    isCurrentPeriod: y == todayYear,
                    isEnabled: isYearEnabled(y),
                    row: idx / Self.columns,
                    col: idx % Self.columns
                ))
            }
        }
        cells = nextCells
        needsDisplay = true
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = trackingArea { removeTrackingArea(area) }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect],
            owner: self
        )
        trackingArea = area
        addTrackingArea(area)
    }

    private func cellRectFor(row: Int, col: Int) -> NSRect {
        let cellW = bounds.width / CGFloat(Self.columns)
        let cellH = bounds.height / CGFloat(Self.rows)
        return NSRect(
            x: CGFloat(col) * cellW,
            y: CGFloat(row) * cellH,
            width: cellW,
            height: cellH
        )
    }

    private func index(at point: NSPoint) -> Int? {
        guard bounds.contains(point), bounds.width > 0, bounds.height > 0 else { return nil }
        let col = Int(floor(point.x / (bounds.width / CGFloat(Self.columns))))
        let row = Int(floor(point.y / (bounds.height / CGFloat(Self.rows))))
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
        activateCell(at: idx)
    }

    func activateCell(at index: Int) {
        guard cells.indices.contains(index) else { return }
        let cell = cells[index]
        guard cell.isEnabled else { return }
        if mode == .months, let month = cell.month {
            focusedMonth = month
            onSelectMonth?(cell.year, month)
        } else {
            focusedYear = cell.year
            onSelectYear?(cell.year)
        }
    }

    override func cancelOperation(_ sender: Any?) {
        onStepBack?()
    }

    override func keyDown(with event: NSEvent) {
        switch event.keyCode {
        case 53: // Esc
            onStepBack?()
            return
        case 116: // PageUp
            onStepPage?(-1)
            return
        case 121: // PageDown
            onStepPage?(1)
            return
        case 36, 76, 49: // Return / Enter / Space
            if mode == .months {
                if let idx = cells.firstIndex(where: { $0.month == focusedMonth }) {
                    activateCell(at: idx)
                }
            } else {
                if let idx = cells.firstIndex(where: { $0.year == focusedYear }) {
                    activateCell(at: idx)
                }
            }
            return
        case 123, 124, 125, 126:
            let delta: Int
            switch event.keyCode {
            case 123: delta = -1
            case 124: delta = 1
            case 126: delta = -Self.columns
            default: delta = Self.columns
            }
            if mode == .months {
                var target = focusedMonth + delta
                var pageStep = 0
                while target < 1 {
                    target += 12
                    pageStep -= 1
                }
                while target > 12 {
                    target -= 12
                    pageStep += 1
                }
                focusedMonth = target
                if pageStep != 0 {
                    onStepPage?(pageStep)
                } else {
                    needsDisplay = true
                }
            } else {
                let targetYear = focusedYear + delta
                focusedYear = targetYear
                if targetYear < yearPageStart {
                    onStepPage?(-1)
                } else if targetYear >= yearPageStart + 12 {
                    onStepPage?(1)
                } else {
                    needsDisplay = true
                }
            }
            return
        default:
            super.keyDown(with: event)
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let hasFocus = window?.firstResponder === self

        for (idx, cell) in cells.enumerated() {
            let rawRect = cellRectFor(row: cell.row, col: cell.col)
            let pillRect = rawRect.insetBy(dx: 4.0, dy: 5.0).integral
            guard pillRect.width > 4, pillRect.height > 4 else { continue }
            let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: 8, yRadius: 8)
            let isHovered = (hoveredIndex == idx) && cell.isEnabled
            let isKeyboardFocused = hasFocus && (
                (mode == .months && cell.month == focusedMonth) || (mode == .years && cell.year == focusedYear)
            )

            if cell.isDisplayed {
                NSGraphicsContext.saveGraphicsState()
                let shadow = NSShadow()
                shadow.shadowColor = Design.blue.withAlphaComponent(isDark ? 0.34 : 0.24)
                shadow.shadowOffset = NSSize(width: 0, height: -1)
                shadow.shadowBlurRadius = 3
                shadow.set()
                Design.blue.setFill()
                pillPath.fill()
                NSGraphicsContext.restoreGraphicsState()
                Design.drawSpecularBevel(in: pillRect, cornerRadius: 8, isDark: true)
            } else if cell.isInSelectedRange {
                Design.blue.withAlphaComponent(isDark ? 0.18 : 0.10).setFill()
                pillPath.fill()
                Design.blue.withAlphaComponent(isDark ? 0.42 : 0.28).setStroke()
                pillPath.lineWidth = 0.85
                pillPath.stroke()
            } else if isHovered {
                (isDark ? NSColor.white.withAlphaComponent(0.11) : NSColor.black.withAlphaComponent(0.06)).setFill()
                pillPath.fill()
            }

            if isKeyboardFocused {
                (cell.isDisplayed ? NSColor.white.withAlphaComponent(0.75) : Design.blue.withAlphaComponent(0.60)).setStroke()
                pillPath.lineWidth = 1.2
                pillPath.stroke()
            }

            let fgColor: NSColor
            if cell.isDisplayed {
                fgColor = .white
            } else if !cell.isEnabled {
                fgColor = Design.secondary.withAlphaComponent(0.32)
            } else if cell.isInSelectedRange || cell.isCurrentPeriod {
                fgColor = isDark ? Design.activeBlue : Design.blue
            } else {
                fgColor = Design.primary
            }

            let weight: NSFont.Weight = (cell.isDisplayed || cell.isCurrentPeriod || cell.isInSelectedRange) ? .semibold : .medium
            let font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: weight)
            let style = NSMutableParagraphStyle()
            style.alignment = .center
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: fgColor,
                .paragraphStyle: style
            ]
            let sz = (cell.title as NSString).size(withAttributes: attrs)
            let textY = round(pillRect.midY - sz.height / 2.0) - (cell.isCurrentPeriod && !cell.isDisplayed ? 1.5 : 0)
            (cell.title as NSString).draw(
                in: NSRect(x: pillRect.minX + 2, y: textY, width: max(0, pillRect.width - 4), height: ceil(sz.height) + 1),
                withAttributes: attrs
            )

            if cell.isCurrentPeriod && !cell.isDisplayed {
                let dotD: CGFloat = 2.8
                let dotRect = NSRect(x: pillRect.midX - dotD / 2.0, y: pillRect.maxY - 6.0, width: dotD, height: dotD)
                (isDark ? Design.activeBlue : Design.blue).setFill()
                NSBezierPath(ovalIn: dotRect).fill()
            }
        }
    }
}

