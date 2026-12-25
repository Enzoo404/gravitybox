import Cocoa


final class QuotaEstProgressTrack: NSView {
    override var allowsVibrancy: Bool { false }
    var progress: CGFloat = 0 { didSet { needsDisplay = true } }
    var fillTint: NSColor = Design.blue { didSet { needsDisplay = true } }

    override init(frame frameRect: NSRect = .zero) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 4).isActive = true
        setContentHuggingPriority(.defaultLow, for: .horizontal)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 1, bounds.height > 0 else { return }
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let radius = bounds.height / 2
        let trackPath = NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius)
        (isDark ? NSColor.white.withAlphaComponent(0.11) : NSColor.black.withAlphaComponent(0.075)).setFill()
        trackPath.fill()

        let clamped = max(0, min(1, progress))
        guard clamped > 0.001 else { return }
        let fillW = max(bounds.height, bounds.width * clamped)
        let fillRect = NSRect(x: 0, y: 0, width: min(bounds.width, fillW), height: bounds.height)
        let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius)
        fillTint.setFill()
        fillPath.fill()
    }
}


final class QuotaEstWindowLinkButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    let cycleOption: UsageQuotaCycleOption
    private let labelFont = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)
    private let padH: CGFloat = 5
    private let padV: CGFloat = 2
    private let chevronGap: CGFloat = 4
    private let chevronBoxWidth: CGFloat = 8
    private var trackingArea: NSTrackingArea?
    private var hovered = false {
        didSet {
            if oldValue != hovered { needsDisplay = true }
        }
    }

    init(title: String, option: UsageQuotaCycleOption, target: AnyObject?, action: Selector) {
        self.cycleOption = option
        super.init(frame: .zero)
        self.target = target
        self.action = action
        self.title = title
        isBordered = false
        bezelStyle = .inline
        focusRingType = .default
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(L10n.t("usage.quota_est.view_cycle"))
        identifier = NSUserInterfaceItemIdentifier("quota-est-inspect-\(option.id)")
    }

    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: NSSize {
        if title.isEmpty {
            return NSSize(width: padH * 2 + chevronBoxWidth, height: 20)
        }
        let sz = (title as NSString).size(withAttributes: [.font: labelFont])
        return NSSize(
            width: ceil(sz.width) + chevronGap + chevronBoxWidth + padH * 2,
            height: max(20, ceil(sz.height) + padV * 2)
        )
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if hovered {
            let bgPath = NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6)
            (isDark ? NSColor.white.withAlphaComponent(0.08) : NSColor.black.withAlphaComponent(0.055)).setFill()
            bgPath.fill()
        }

        let midY = bounds.height / 2
        let textColor = hovered ? Design.activeBlue : Design.secondary
        let chevColor = hovered ? Design.activeBlue : NSColor.tertiaryLabelColor

        var cursorX = padH
        if !title.isEmpty {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: labelFont,
                .foregroundColor: textColor
            ]
            let sz = (title as NSString).size(withAttributes: attrs)
            let textRect = NSRect(
                x: cursorX,
                y: round(midY - sz.height / 2),
                width: ceil(sz.width),
                height: ceil(sz.height)
            )
            (title as NSString).draw(in: textRect, withAttributes: attrs)
            cursorX = textRect.maxX + chevronGap
        }

        let chevCfg = NSImage.SymbolConfiguration(pointSize: 9.0, weight: .semibold)
            .applying(NSImage.SymbolConfiguration(paletteColors: [chevColor]))
        if let chevImg = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?
            .withSymbolConfiguration(chevCfg) {
            let cSz = chevImg.size
            let shiftX: CGFloat = hovered ? 1.5 : 0
            let cRect = NSRect(
                x: cursorX + max(0, (chevronBoxWidth - cSz.width) / 2) + shiftX,
                y: round(midY - cSz.height / 2),
                width: cSz.width,
                height: cSz.height
            )
            chevImg.draw(in: cRect)
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { hovered = false }
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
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
}


final class QuotaEstInspectLinkButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    let cycleOption: UsageQuotaCycleOption
    private let labelFont = NSFont.systemFont(ofSize: 11, weight: .medium)
    private let chevronGap: CGFloat = 2.5
    private let chevronBoxWidth: CGFloat = 7
    private var trackingArea: NSTrackingArea?
    private var hovered = false {
        didSet {
            if oldValue != hovered { needsDisplay = true }
        }
    }

    init(title: String, option: UsageQuotaCycleOption, target: AnyObject?, action: Selector) {
        self.cycleOption = option
        super.init(frame: .zero)
        self.target = target
        self.action = action
        self.title = title
        isBordered = false
        bezelStyle = .inline
        focusRingType = .none
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(title)
    }

    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: NSSize {
        let sz = (title as NSString).size(withAttributes: [.font: labelFont])
        return NSSize(width: ceil(sz.width) + chevronGap + chevronBoxWidth, height: max(15, ceil(sz.height)))
    }

    override func draw(_ dirtyRect: NSRect) {
        let color = hovered ? Design.activeBlue.withAlphaComponent(0.78) : Design.activeBlue
        var attrs: [NSAttributedString.Key: Any] = [
            .font: labelFont,
            .foregroundColor: color
        ]
        if hovered {
            attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
        }
        let textSize = (title as NSString).size(withAttributes: attrs)
        let midY = bounds.height / 2
        let textRect = NSRect(
            x: 0,
            y: round(midY - textSize.height / 2),
            width: ceil(textSize.width),
            height: ceil(textSize.height)
        )
        (title as NSString).draw(in: textRect, withAttributes: attrs)

        let chevCfg = NSImage.SymbolConfiguration(pointSize: 8.5, weight: .semibold)
            .applying(NSImage.SymbolConfiguration(paletteColors: [color]))
        if let chevImg = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?.withSymbolConfiguration(chevCfg) {
            let cSz = chevImg.size
            let shiftX: CGFloat = hovered ? 1.0 : 0
            let cRect = NSRect(
                x: textRect.maxX + chevronGap + max(0, (chevronBoxWidth - cSz.width) / 2) + shiftX,
                y: round(midY - cSz.height / 2),
                width: cSz.width,
                height: cSz.height
            )
            chevImg.draw(in: cRect)
        }

        if window?.firstResponder === self {
            let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.75, dy: 0.75), xRadius: 4, yRadius: 4)
            Design.blue.setStroke()
            ring.lineWidth = 1.5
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

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { hovered = false }
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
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
}


final class QuotaEstBadgeButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    let section: QuotaEquivalenceSheetController.RulesSection
    private let badgeTint: NSColor
    private let labelFont = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
    private var trackingArea: NSTrackingArea?
    private var hovered = false {
        didSet {
            if oldValue != hovered { needsDisplay = true }
        }
    }

    init(
        title: String,
        color: NSColor,
        section: QuotaEquivalenceSheetController.RulesSection,
        target: AnyObject?,
        action: Selector
    ) {
        self.badgeTint = color
        self.section = section
        super.init(frame: .zero)
        self.target = target
        self.action = action
        self.title = title
        isBordered = false
        bezelStyle = .inline
        focusRingType = .none
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 18).isActive = true
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(title)
    }

    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: NSSize {
        let sz = (title as NSString).size(withAttributes: [.font: labelFont])
        return NSSize(width: ceil(sz.width) + 14, height: 18)
    }

    override func draw(_ dirtyRect: NSRect) {
        let radius: CGFloat = 5.5
        let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua

        let textColor: NSColor
        if PillBadge.isNeutralOrInactiveTint(badgeTint, in: effectiveAppearance) {
            if hovered {
                Design.inactivePill.withAlphaComponent(isDark ? 0.22 : 0.14).setFill()
            } else {
                Design.inactivePillFill.setFill()
            }
            path.fill()
            Design.inactivePillBorder.setStroke()
            path.lineWidth = 0.75
            path.stroke()
            textColor = Design.inactivePill
        } else {
            let display = readablePillTint(badgeTint)
            let fillAlpha: CGFloat = (isDark ? 0.18 : 0.12) + (hovered ? 0.05 : 0)
            let strokeAlpha: CGFloat = (isDark ? 0.34 : 0.24) + (hovered ? 0.08 : 0)
            display.withAlphaComponent(fillAlpha).setFill()
            path.fill()
            display.withAlphaComponent(strokeAlpha).setStroke()
            path.lineWidth = 0.75
            path.stroke()
            textColor = display
        }

        let attrs: [NSAttributedString.Key: Any] = [
            .font: labelFont,
            .foregroundColor: textColor
        ]
        let sz = (title as NSString).size(withAttributes: attrs)
        let textRect = NSRect(
            x: round((bounds.width - sz.width) / 2),
            y: round((bounds.height - sz.height) / 2),
            width: ceil(sz.width),
            height: ceil(sz.height)
        )
        (title as NSString).draw(in: textRect, withAttributes: attrs)

        if window?.firstResponder === self {
            let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: radius, yRadius: radius)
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

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { hovered = false }
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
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
}


final class QuotaEstRulesSectionView: NSView {
    let isHighlighted: Bool

    init(isHighlighted: Bool) {
        self.isHighlighted = isHighlighted
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard isHighlighted else { return }
        let bgPath = NSBezierPath(roundedRect: bounds, xRadius: 7, yRadius: 7)
        Design.dynamicAlpha(Design.blue, 0.08, 0.14).setFill()
        bgPath.fill()

        let barRect = NSRect(x: 0, y: 6, width: 2.5, height: max(4, bounds.height - 12))
        let barPath = NSBezierPath(roundedRect: barRect, xRadius: 1.25, yRadius: 1.25)
        Design.blue.withAlphaComponent(0.78).setFill()
        barPath.fill()
    }
}
