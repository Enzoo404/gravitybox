import Cocoa


/// 紧凑的双行选项行，用于「自定义 ▾」弹出卡片左侧列表（官方配额周期 + 日历快捷范围）。
final class UsageCustomPopoverRow: NSControl {
    override var allowsVibrancy: Bool { false }
    override var acceptsFirstResponder: Bool { isEnabled }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private let titleLabel = text("", size: 12, weight: .medium, color: Design.primary, wrap: false)
    private let subtitleLabel = text("", size: 10, weight: .regular, color: Design.secondary, wrap: false)
    private let metaLabel = text("", size: 10.5, weight: .regular, color: Design.secondary, wrap: false)

    private let isSecondaryPreset: Bool
    var isSelectedOption: Bool = false { didSet { updateStyle() } }
    private var hovered: Bool = false { didSet { if oldValue != hovered { needsDisplay = true } } }
    private var isKeyboardFocused: Bool = false { didSet { if oldValue != isKeyboardFocused { needsDisplay = true } } }
    private var trackingArea: NSTrackingArea?
    var onActivate: (() -> Void)?
    var onDismiss: (() -> Void)?

    init(
        title: String,
        subtitle: String? = nil,
        meta: String? = nil,
        enabled: Bool = true,
        selected: Bool = false,
        secondaryPreset: Bool = false,
        accessibilityDetail: String? = nil
    ) {
        self.isSecondaryPreset = secondaryPreset
        super.init(frame: .zero)
        self.isEnabled = enabled
        self.isSelectedOption = selected
        translatesAutoresizingMaskIntoConstraints = false

        titleLabel.stringValue = title
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        subtitleLabel.stringValue = subtitle ?? ""
        subtitleLabel.lineBreakMode = .byTruncatingTail
        subtitleLabel.isHidden = (subtitle ?? "").isEmpty
        subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        metaLabel.stringValue = meta ?? ""
        metaLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        metaLabel.alignment = .right
        metaLabel.isHidden = (meta ?? "").isEmpty
        metaLabel.setContentHuggingPriority(.required, for: .horizontal)
        metaLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        let topSpacer = flexibleSpace()
        topSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let topRow = horizontal([titleLabel, topSpacer, metaLabel], spacing: 6)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        let contentStack = vertical([topRow, subtitleLabel], spacing: 2)
        contentStack.alignment = .leading
        contentStack.detachesHiddenViews = true
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        fillWidth(topRow, in: contentStack)
        fillWidth(subtitleLabel, in: contentStack)
        addSubview(contentStack)
        NSLayoutConstraint.activate([
            contentStack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
            contentStack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
            contentStack.topAnchor.constraint(equalTo: topAnchor, constant: (subtitle ?? "").isEmpty ? 5 : 4.5),
            contentStack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: (subtitle ?? "").isEmpty ? -5 : -4.5)
        ])

        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        let a11yParts = [title, meta, subtitle ?? accessibilityDetail].compactMap { s -> String? in
            guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
            return t
        }
        setAccessibilityLabel(a11yParts.joined(separator: ", "))
        setAccessibilityEnabled(enabled)
        updateStyle()
    }

    required init?(coder: NSCoder) { fatalError() }

    private func updateStyle() {
        let alpha: CGFloat = isEnabled ? 1.0 : 0.45
        alphaValue = alpha
        setAccessibilityEnabled(isEnabled)
        setAccessibilityValue(isSelectedOption ? NSNumber(value: 1) : NSNumber(value: 0))
        if isSelectedOption && isEnabled {
            titleLabel.font = .systemFont(ofSize: 12, weight: .semibold)
            titleLabel.textColor = Design.activeBlue
            subtitleLabel.textColor = Design.activeBlue.withAlphaComponent(0.90)
            metaLabel.textColor = Design.activeBlue.withAlphaComponent(0.92)
        } else {
            titleLabel.font = .systemFont(ofSize: 12, weight: isSecondaryPreset ? .regular : .medium)
            titleLabel.textColor = Design.primary
            subtitleLabel.textColor = Design.secondary
            metaLabel.textColor = Design.secondary
        }
        needsDisplay = true
    }

    override func becomeFirstResponder() -> Bool {
        guard isEnabled else { return false }
        isKeyboardFocused = true
        return true
    }

    override func resignFirstResponder() -> Bool {
        isKeyboardFocused = false
        return true
    }

    override func accessibilityPerformPress() -> Bool {
        guard isEnabled else { return false }
        onActivate?()
        return true
    }

    override func keyDown(with event: NSEvent) {
        guard isEnabled else {
            super.keyDown(with: event)
            return
        }
        switch event.keyCode {
        case 36, 49, 76: // Return, Space, Numpad Enter
            onActivate?()
        case 53: // Escape
            if let onDismiss {
                onDismiss()
            } else {
                super.keyDown(with: event)
            }
        default:
            super.keyDown(with: event)
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        trackingArea = area
        addTrackingArea(area)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hovered = false
            isKeyboardFocused = false
        }
    }

    override func mouseEntered(with event: NSEvent) {
        guard isEnabled else { return }
        hovered = true
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
    }

    override func mouseUp(with event: NSEvent) {
        guard isEnabled else { return }
        let pt = convert(event.locationInWindow, from: nil)
        if bounds.contains(pt) {
            onActivate?()
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard isEnabled && (isSelectedOption || hovered || isKeyboardFocused) else { return }
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let path = NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6)
        if isSelectedOption {
            Design.blue.withAlphaComponent(isDark ? 0.22 : 0.11).setFill()
            path.fill()
        } else if hovered {
            (isDark ? NSColor.white.withAlphaComponent(0.07) : NSColor.black.withAlphaComponent(0.05)).setFill()
            path.fill()
        }
        if isKeyboardFocused {
            let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 5.5, yRadius: 5.5)
            Design.activeBlue.withAlphaComponent(isDark ? 0.85 : 0.78).setStroke()
            ring.lineWidth = 1.4
            ring.stroke()
        }
    }
}


/// 顶栏紧凑筛选胶囊（「更多 ▾」时间胶囊与「环境·账号」作用域胶囊共用）：前导图标 + 文字 + 紧贴下拉箭头，宽度随文字收缩，选中态高亮。
final class UsageCustomTriggerButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    var isActiveState: Bool = false {
        didSet {
            if oldValue != isActiveState {
                invalidateIntrinsicContentSize()
                needsDisplay = true
            }
        }
    }
    private var hovered: Bool = false { didSet { if oldValue != hovered { needsDisplay = true } } }
    private var trackingArea: NSTrackingArea?
    /// 前导 SF Symbol；为 nil 时按时间胶囊语义使用 calendar（激活态 timer）。
    var iconName: String? {
        didSet { if oldValue != iconName { needsDisplay = true } }
    }
    var maxDisplayWidth: CGFloat? = nil {
        didSet {
            if oldValue != maxDisplayWidth {
                invalidateIntrinsicContentSize()
                needsDisplay = true
            }
        }
    }

    static let pillHeight: CGFloat = 26
    private static let horizontalInset: CGFloat = 10
    private static let iconWidth: CGFloat = 13
    private static let iconGap: CGFloat = 5
    private static let chevronGap: CGFloat = 4
    private static let chevronWidth: CGFloat = 8

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        commonInit()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        commonInit()
    }

    private func commonInit() {
        bezelStyle = .rounded
        isBordered = false
        focusRingType = .none
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        heightAnchor.constraint(equalToConstant: Self.pillHeight).isActive = true
        setAccessibilityRole(.popUpButton)
    }

    /// 给定标题与激活态时胶囊的贴合宽度（顶栏自适应折叠测量复用）。
    static func fittingWidth(title: String, active: Bool) -> CGFloat {
        let font = NSFont.systemFont(ofSize: 12, weight: active ? .semibold : .medium)
        let titleW = ceil((title as NSString).size(withAttributes: [.font: font]).width)
        return max(56, horizontalInset + iconWidth + iconGap + titleW + chevronGap + chevronWidth + horizontalInset)
    }

    override var intrinsicContentSize: NSSize {
        let w = Self.fittingWidth(title: title, active: isActiveState)
        let cappedW = maxDisplayWidth.map { min(w, $0) } ?? w
        return NSSize(width: cappedW, height: Self.pillHeight)
    }

    override var title: String {
        didSet {
            invalidateIntrinsicContentSize()
            needsDisplay = true
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hovered = false
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8)
        if isActiveState {
            Design.blue.withAlphaComponent(isDark ? 0.24 : 0.11).setFill()
            path.fill()
            Design.activeBlue.withAlphaComponent(isDark ? 0.50 : 0.30).setStroke()
            path.lineWidth = 0.8
            path.stroke()
        } else {
            let bg = hovered
                ? (isDark ? NSColor.white.withAlphaComponent(0.14) : NSColor.black.withAlphaComponent(0.055))
                : (isDark ? NSColor.white.withAlphaComponent(0.08) : NSColor.white.withAlphaComponent(0.96))
            bg.setFill()
            path.fill()
            (isDark ? NSColor.white.withAlphaComponent(0.14) : NSColor.black.withAlphaComponent(0.10)).setStroke()
            path.lineWidth = 0.65
            path.stroke()
        }

        let fg = isActiveState ? Design.activeBlue : Design.primary
        let font = NSFont.systemFont(ofSize: 12, weight: isActiveState ? .semibold : .medium)
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: fg]
        let textSize = (title as NSString).size(withAttributes: attrs)
        let chevronW = Self.chevronWidth
        let gap = Self.chevronGap
        let iconW = Self.iconWidth
        let totalW = iconW + Self.iconGap + textSize.width + gap + chevronW
        let startX = max(Self.horizontalInset, floor((bounds.width - totalW) / 2))
        let symName = iconName ?? (isActiveState ? "timer" : "calendar")
        let iconColor = isActiveState ? Design.activeBlue : Design.secondary
        if let img = NSImage(systemSymbolName: symName, accessibilityDescription: nil)?
            .withSymbolConfiguration(
                NSImage.SymbolConfiguration(pointSize: 11.5, weight: .medium)
                    .applying(NSImage.SymbolConfiguration(paletteColors: [iconColor]))
            ) {
            let s = img.size
            img.draw(in: NSRect(x: startX + (iconW - s.width) / 2, y: round(bounds.midY - s.height / 2), width: s.width, height: s.height))
        }
        let textX = startX + iconW + Self.iconGap
        let maxTextW = max(0, bounds.width - textX - gap - chevronW - Self.horizontalInset)
        let textRect = NSRect(x: textX, y: floor((bounds.height - textSize.height) / 2), width: min(textSize.width, maxTextW), height: textSize.height)
        let truncAttrs: [NSAttributedString.Key: Any] = attrs.merging([.paragraphStyle: {
            let p = NSMutableParagraphStyle(); p.lineBreakMode = .byTruncatingTail; return p
        }()]) { $1 }
        (title as NSString).draw(in: textRect, withAttributes: truncAttrs)

        let cx = textRect.maxX + gap + chevronW / 2
        let cy = bounds.midY
        let chevron = NSBezierPath()
        chevron.move(to: NSPoint(x: cx - 3.2, y: cy - 1.5))
        chevron.line(to: NSPoint(x: cx, y: cy + 1.7))
        chevron.line(to: NSPoint(x: cx + 3.2, y: cy - 1.5))
        chevron.lineWidth = 1.35
        chevron.lineCapStyle = .round
        chevron.lineJoinStyle = .round
        fg.withAlphaComponent(0.8).setStroke()
        chevron.stroke()

        if window?.firstResponder === self {
            let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 8, yRadius: 8)
            Design.blue.setStroke()
            ring.lineWidth = 2
            ring.stroke()
        }
    }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { needsDisplay = true }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { needsDisplay = true }
        return ok
    }
}


/// 轻量级起止日期聚焦胶囊按钮，去重阴影并在聚焦端显示清晰的蓝色焦点边。
final class UsageDatePillButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    var isFocusedEnd: Bool = false { didSet { if oldValue != isFocusedEnd { needsDisplay = true } } }
    var isDimmedByCycle: Bool = false { didSet { if oldValue != isDimmedByCycle { needsDisplay = true } } }
    private var hovered: Bool = false { didSet { if oldValue != hovered { needsDisplay = true } } }
    private var trackingArea: NSTrackingArea?

    init(target: AnyObject?, action: Selector) {
        super.init(frame: .zero)
        self.target = target
        self.action = action
        bezelStyle = .rounded
        isBordered = false
        focusRingType = .none
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 26).isActive = true
    }

    required init?(coder: NSCoder) { fatalError() }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hovered = false
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let rect = bounds.insetBy(dx: 0.75, dy: 0.75)
        let path = NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8)

        if isFocusedEnd && !isDimmedByCycle {
            Design.blue.withAlphaComponent(isDark ? 0.18 : 0.08).setFill()
            path.fill()
            Design.activeBlue.withAlphaComponent(isDark ? 0.85 : 0.75).setStroke()
            path.lineWidth = 1.2
            path.stroke()
        } else {
            let bg = hovered
                ? (isDark ? NSColor.white.withAlphaComponent(0.11) : NSColor.white.withAlphaComponent(0.84))
                : (isDark ? NSColor.white.withAlphaComponent(0.06) : NSColor.white.withAlphaComponent(0.58))
            bg.setFill()
            path.fill()
            (isDark ? NSColor.white.withAlphaComponent(0.11) : NSColor.black.withAlphaComponent(0.08)).setStroke()
            path.lineWidth = 0.65
            path.stroke()
        }

        let fg: NSColor = isDimmedByCycle
            ? Design.secondary
            : (isFocusedEnd ? Design.activeBlue : Design.primary)
        let font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: (isFocusedEnd && !isDimmedByCycle) ? .semibold : .medium)
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: fg]
        let sz = (title as NSString).size(withAttributes: attrs)
        let textRect = NSRect(
            x: round((bounds.width - sz.width) / 2),
            y: round((bounds.height - sz.height) / 2),
            width: sz.width,
            height: sz.height
        )
        (title as NSString).draw(in: textRect, withAttributes: attrs)

        if window?.firstResponder === self {
            let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 8, yRadius: 8)
            Design.blue.setStroke()
            ring.lineWidth = 2
            ring.stroke()
        }
    }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { needsDisplay = true }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { needsDisplay = true }
        return ok
    }
}


/// 窄窗顶栏折叠时嵌入左栏顶部的单行 4 段常用周期分段条（今日｜7 天｜30 天｜全部）。
final class UsageCompactCommonSegmentBar: NSView {
    override var allowsVibrancy: Bool { false }

    private final class SegmentItemButton: NSControl {
        override var allowsVibrancy: Bool { false }
        override var acceptsFirstResponder: Bool { true }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

        let labelText: String
        var isSelectedSegment: Bool = false { didSet { if oldValue != isSelectedSegment { updateA11y(); needsDisplay = true } } }
        private var hovered: Bool = false { didSet { if oldValue != hovered { needsDisplay = true } } }
        private var isKeyboardFocused: Bool = false { didSet { if oldValue != isKeyboardFocused { needsDisplay = true } } }
        private var trackingArea: NSTrackingArea?
        var onActivate: (() -> Void)?
        var onDismiss: (() -> Void)?

        init(title: String, selected: Bool) {
            self.labelText = title
            self.isSelectedSegment = selected
            super.init(frame: .zero)
            translatesAutoresizingMaskIntoConstraints = false
            setAccessibilityElement(true)
            setAccessibilityRole(.radioButton)
            setAccessibilityLabel(title)
            updateA11y()
        }

        required init?(coder: NSCoder) { fatalError() }

        private func updateA11y() {
            setAccessibilityValue(isSelectedSegment ? NSNumber(value: 1) : NSNumber(value: 0))
        }

        override func becomeFirstResponder() -> Bool { isKeyboardFocused = true; return true }
        override func resignFirstResponder() -> Bool { isKeyboardFocused = false; return true }
        override func accessibilityPerformPress() -> Bool { onActivate?(); return true }

        override func keyDown(with event: NSEvent) {
            switch event.keyCode {
            case 36, 49, 76:
                onActivate?()
            case 53:
                if let onDismiss { onDismiss() } else { super.keyDown(with: event) }
            default:
                super.keyDown(with: event)
            }
        }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            if let trackingArea { removeTrackingArea(trackingArea) }
            let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
            trackingArea = area
            addTrackingArea(area)
        }

        override func mouseEntered(with event: NSEvent) { hovered = true }
        override func mouseExited(with event: NSEvent) { hovered = false }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window == nil { hovered = false; isKeyboardFocused = false }
        }

        override func mouseUp(with event: NSEvent) {
            let pt = convert(event.locationInWindow, from: nil)
            if bounds.contains(pt) {
                onActivate?()
            }
        }

        override func draw(_ dirtyRect: NSRect) {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let path = NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6)
            if isSelectedSegment {
                NSGraphicsContext.saveGraphicsState()
                let shadow = NSShadow()
                shadow.shadowColor = NSColor.black.withAlphaComponent(isDark ? 0.28 : 0.10)
                shadow.shadowOffset = NSSize(width: 0, height: -0.8)
                shadow.shadowBlurRadius = 2.0
                shadow.set()
                (isDark ? NSColor.white.withAlphaComponent(0.16) : NSColor.white).setFill()
                path.fill()
                NSGraphicsContext.restoreGraphicsState()
            } else if hovered {
                (isDark ? NSColor.white.withAlphaComponent(0.06) : NSColor.black.withAlphaComponent(0.04)).setFill()
                path.fill()
            }

            if isKeyboardFocused {
                let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.75, dy: 0.75), xRadius: 5.5, yRadius: 5.5)
                Design.activeBlue.withAlphaComponent(isDark ? 0.85 : 0.78).setStroke()
                ring.lineWidth = 1.25
                ring.stroke()
            }

            let fg: NSColor = isSelectedSegment ? Design.primary : (hovered ? Design.primary : Design.secondary)
            let font = NSFont.systemFont(ofSize: 11, weight: isSelectedSegment ? .semibold : .medium)
            let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: fg]
            let sz = (labelText as NSString).size(withAttributes: attrs)
            let rect = NSRect(
                x: round((bounds.width - sz.width) / 2),
                y: round((bounds.height - sz.height) / 2),
                width: sz.width,
                height: sz.height
            )
            (labelText as NSString).draw(in: rect, withAttributes: attrs)
        }
    }

    private var buttons: [SegmentItemButton] = []
    var onSelect: ((Int) -> Void)?
    var onDismiss: (() -> Void)?

    init(titles: [String], selectedIndex: Int?) {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        identifier = NSUserInterfaceItemIdentifier("usage-custom-common-seg")
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)
        heightAnchor.constraint(equalToConstant: 27).isActive = true

        let row = NSStackView()
        row.orientation = .horizontal
        row.distribution = .fillEqually
        row.alignment = .centerY
        row.spacing = 2
        row.translatesAutoresizingMaskIntoConstraints = false
        for (idx, title) in titles.enumerated() {
            let btn = SegmentItemButton(title: title, selected: selectedIndex == idx)
            btn.identifier = NSUserInterfaceItemIdentifier("usage-custom-common-\(idx)")
            btn.heightAnchor.constraint(equalToConstant: 23).isActive = true
            btn.onActivate = { [weak self] in
                self?.onSelect?(idx)
            }
            btn.onDismiss = { [weak self] in
                self?.onDismiss?()
            }
            buttons.append(btn)
            row.addArrangedSubview(btn)
        }
        addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 2),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -2),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let path = NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8)
        (isDark ? NSColor.white.withAlphaComponent(0.08) : NSColor.black.withAlphaComponent(0.055)).setFill()
        path.fill()
    }
}
