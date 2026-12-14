import Cocoa
final class DesignSwitch: NSSwitch {
        override func becomeFirstResponder() -> Bool { let result = super.becomeFirstResponder(); needsDisplay = true; return result }
        override func resignFirstResponder() -> Bool { let result = super.resignFirstResponder(); needsDisplay = true; return result }
    private let thumbMotion = DesignMotion()
    private var thumbProgress: CGFloat = 0
    private var isPressedState = false

    override var wantsUpdateLayer: Bool { false }
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override var intrinsicContentSize: NSSize {
        NSSize(width: 34, height: 20)
    }

    override var state: NSControl.StateValue {
        get { super.state }
        set {
            let changed = super.state != newValue
            super.state = newValue
            suppressNativeLayers()
            let target: CGFloat = (newValue == .on) ? 1.0 : 0.0
            if changed && Design.shouldAnimate(in: self) {
                thumbMotion.animate(in: self, from: thumbProgress, to: target, curve: .spring, threshold: 0.01) { [weak self] val in
                    self?.thumbProgress = val
                    self?.needsDisplay = true
                }
            } else {
                thumbMotion.cancel()
                thumbProgress = target
                needsDisplay = true
            }
        }
    }

    override var isEnabled: Bool {
        didSet {
            suppressNativeLayers()
            needsDisplay = true
        }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        focusRingType = .exterior
        thumbProgress = (super.state == .on) ? 1.0 : 0.0
        suppressNativeLayers()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        focusRingType = .exterior
        thumbProgress = (super.state == .on) ? 1.0 : 0.0
        suppressNativeLayers()
    }

    deinit {
        thumbMotion.cancel()
    }

    private func suppressNativeLayers() {
        for sub in subviews {
            sub.isHidden = true
            sub.alphaValue = 0
        }
    }

    override func didAddSubview(_ subview: NSView) {
        super.didAddSubview(subview)
        subview.isHidden = true
        subview.alphaValue = 0
    }

    override func layout() {
        super.layout()
        suppressNativeLayers()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            thumbMotion.cancel()
        }
        suppressNativeLayers()
        needsDisplay = true
    }

    override func performClick(_ sender: Any?) {
        guard isEnabled else { return }
        state = (state == .on) ? .off : .on
        if let action {
            NSApp.sendAction(action, to: target, from: self)
        }
    }

    override func mouseDown(with event: NSEvent) {
        guard isEnabled else { return }
        isPressedState = true; needsDisplay = true
        defer { isPressedState = false; needsDisplay = true }
        // Let AppKit own event tracking, cancellation and action delivery.
        super.mouseDown(with: event)
    }

    override func keyDown(with event: NSEvent) {
        if isEnabled && (event.keyCode == 49 || event.keyCode == 36) {
            performClick(self)
            return
        }
        super.keyDown(with: event)
    }

    private var switchTrackRect: NSRect {
        let trackW: CGFloat = 32
        let trackH: CGFloat = 18
        return NSRect(
            x: round((bounds.width - trackW) / 2),
            y: round((bounds.height - trackH) / 2),
            width: trackW,
            height: trackH
        )
    }

    override var focusRingMaskBounds: NSRect {
        switchTrackRect
    }

    override func drawFocusRingMask() {
        let rect = switchTrackRect
        let radius = rect.height / 2
        NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let trackRect = switchTrackRect
        let trackRadius = trackRect.height / 2
        let trackPath = NSBezierPath(roundedRect: trackRect, xRadius: trackRadius, yRadius: trackRadius)

        let p = min(1.0, max(0.0, thumbProgress))
        let enableAlpha: CGFloat = isEnabled ? 1.0 : 0.45

        let offFill = isDark
            ? NSColor.white.withAlphaComponent(0.16 * enableAlpha)
            : NSColor.black.withAlphaComponent(0.12 * enableAlpha)
        let onFill = Design.blue.withAlphaComponent(enableAlpha)
        let trackFill = offFill.blended(withFraction: p, of: onFill) ?? (p >= 0.5 ? onFill : offFill)
        trackFill.setFill()
        trackPath.fill()

        let borderColor = p >= 0.5
            ? NSColor.white.withAlphaComponent((isDark ? 0.14 : 0.18) * enableAlpha)
            : (isDark ? NSColor.white.withAlphaComponent(0.10 * enableAlpha) : NSColor.black.withAlphaComponent(0.08 * enableAlpha))
        borderColor.setStroke()
        trackPath.lineWidth = 0.5
        trackPath.stroke()

        let thumbD: CGFloat = 14
        let stretch: CGFloat = (isEnabled && isPressedState) ? 2.0 : 0.0
        let thumbW = thumbD + stretch
        let minX = trackRect.minX + 2.0
        let maxX = trackRect.maxX - 2.0 - thumbW
        let thumbX = minX + (maxX - minX) * p
        let thumbRect = NSRect(x: thumbX, y: trackRect.midY - thumbD / 2, width: thumbW, height: thumbD)
        let thumbPath = NSBezierPath(roundedRect: thumbRect, xRadius: thumbD / 2, yRadius: thumbD / 2)

        NSGraphicsContext.saveGraphicsState()
        if isEnabled {
            let shadow = NSShadow()
            shadow.shadowColor = NSColor.black.withAlphaComponent(isDark ? 0.36 : 0.20)
            shadow.shadowOffset = NSSize(width: 0, height: -0.8)
            shadow.shadowBlurRadius = 1.8
            shadow.set()
        }
        NSColor.white.withAlphaComponent(isEnabled ? 1.0 : 0.78).setFill()
        thumbPath.fill()
        NSGraphicsContext.restoreGraphicsState()
    }
}

/// 卡片标题栏通用 Liquid Glass 全胶囊披露按钮（24pt 高、全圆角、顶边镜面高光、120Hz 阻尼悬停与箭头微位移）。
/// 用于所有「点击后弹出独立次级数据卡片（Sheet）」的卡片内入口，确保全局统一且与只读微标明确区分。
final class DesignDisclosureButton: NSButton {
    static let pillHeight: CGFloat = 24

    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private let symbolName: String
    private let fallbackSymbolName: String
    private let labelFont = NSFont.systemFont(ofSize: 11.0, weight: .medium)
    private let leadingIconSize: CGFloat = 11.0
    private let chevronWidth: CGFloat = 6.0
    private let leadingInset: CGFloat = 8.5
    private let trailingInset: CGFloat = 7.5
    private let iconGap: CGFloat = 4.0
    private let chevronGap: CGFloat = 3.5

    private let hoverMotion = DesignMotion()
    private let pressMotion = DesignMotion()
    private(set) var hoverProgress: CGFloat = 0
    private(set) var pressProgress: CGFloat = 0
    private var lastHighlighted = false
    private var trackingArea: NSTrackingArea?

    private var hovered = false {
        didSet {
            guard oldValue != hovered else { return }
            let target: CGFloat = hovered ? 1.0 : 0.0
            hoverMotion.animate(in: self, from: hoverProgress, to: target, curve: .hover, threshold: 0.015) { [weak self] val in
                guard let self else { return }
                self.hoverProgress = val
                self.needsDisplay = true
            }
        }
    }

    override var isHighlighted: Bool {
        didSet {
            guard isHighlighted != lastHighlighted else { return }
            lastHighlighted = isHighlighted
            let target: CGFloat = isHighlighted ? 1.0 : 0.0
            pressMotion.animate(in: self, from: pressProgress, to: target, curve: .press, threshold: 0.01) { [weak self] val in
                guard let self else { return }
                self.pressProgress = val
                self.needsDisplay = true
            }
        }
    }

    init(
        title: String,
        symbolName: String,
        fallbackSymbolName: String,
        accessibilityHelp: String? = nil,
        target: AnyObject? = nil,
        action: Selector? = nil
    ) {
        self.symbolName = symbolName
        self.fallbackSymbolName = fallbackSymbolName
        super.init(frame: .zero)
        self.title = title
        self.target = target
        self.action = action
        commonInit(accessibilityHelp: accessibilityHelp)
    }

    required init?(coder: NSCoder) {
        self.symbolName = "gauge.with.dots.needle.67percent"
        self.fallbackSymbolName = "gauge.medium"
        super.init(coder: coder)
        commonInit(accessibilityHelp: nil)
    }

    deinit {
        hoverMotion.cancel()
        pressMotion.cancel()
    }

    private func commonInit(accessibilityHelp: String?) {
        bezelStyle = .rounded
        isBordered = false
        focusRingType = .none
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: Self.pillHeight).isActive = true
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)
        toolTip = nil
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(title)
        if let accessibilityHelp, !accessibilityHelp.isEmpty {
            setAccessibilityHelp(accessibilityHelp)
        }
    }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        needsDisplay = true
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        needsDisplay = true
        return ok
    }

    override var isEnabled: Bool {
        didSet {
            if !isEnabled {
                hovered = false
                hoverMotion.cancel()
                pressMotion.cancel()
                hoverProgress = 0
                pressProgress = 0
                lastHighlighted = false
            }
            if oldValue != isEnabled {
                window?.invalidateCursorRects(for: self)
                needsDisplay = true
            }
        }
    }

    override var title: String {
        didSet {
            setAccessibilityLabel(title)
            invalidateIntrinsicContentSize()
            needsDisplay = true
        }
    }

    override var intrinsicContentSize: NSSize {
        let textW = ceil((title as NSString).size(withAttributes: [.font: labelFont]).width)
        let totalW = leadingInset + leadingIconSize + iconGap + textW + chevronGap + chevronWidth + trailingInset
        return NSSize(width: ceil(totalW), height: Self.pillHeight)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hovered = false
            hoverMotion.cancel()
            pressMotion.cancel()
            hoverProgress = 0
            pressProgress = 0
            lastHighlighted = false
        } else {
            updateTrackingAreas()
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
        let activeOption: NSTrackingArea.Options = Design.isInPopover(self) ? .activeAlways : .activeInKeyWindow
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, activeOption, .inVisibleRect], owner: self)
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

    private func blendColor(_ from: NSColor, to: NSColor, fraction: CGFloat) -> NSColor {
        let f = max(0, min(1, fraction))
        guard f > 0.001 else { return from }
        guard f < 0.999 else { return to }
        if let a = from.usingColorSpace(.sRGB), let b = to.usingColorSpace(.sRGB),
           let mixed = a.blended(withFraction: f, of: b) {
            return mixed
        }
        return f >= 0.5 ? to : from
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let enabled = isEnabled
        let hp: CGFloat = enabled ? hoverProgress : 0
        let pp: CGFloat = enabled ? (isHighlighted ? max(pressProgress, 0.72) : pressProgress) : 0
        let accentMix = max(hp, pp)
        let enableScale: CGFloat = enabled ? 1.0 : 0.42

        let gctx = NSGraphicsContext.current
        gctx?.saveGraphicsState()

        let scale: CGFloat = 1.0 - 0.025 * pp
        if abs(scale - 1.0) > 0.001, let cg = gctx?.cgContext {
            let cx = bounds.midX
            let cy = bounds.midY
            cg.translateBy(x: cx, y: cy)
            cg.scaleBy(x: scale, y: scale)
            cg.translateBy(x: -cx, y: -cy)
        }

        let rect = bounds.insetBy(dx: 1.0, dy: 1.0)
        let cornerR: CGFloat = rect.height / 2.0
        let path = NSBezierPath(roundedRect: rect, xRadius: cornerR, yRadius: cornerR)

        // 1. 轻玻璃立体底座 + 微阴影
        NSGraphicsContext.saveGraphicsState()
        if enabled {
            let shadow = NSShadow()
            shadow.shadowColor = isDark
                ? NSColor.black.withAlphaComponent(0.24 * (1.0 - 0.5 * pp))
                : NSColor(srgbRed: 0.05, green: 0.08, blue: 0.16, alpha: (0.06 + 0.025 * hp) * (1.0 - 0.5 * pp))
            shadow.shadowOffset = NSSize(width: 0, height: -0.8)
            shadow.shadowBlurRadius = 2.0
            shadow.set()
        }
        let baseFill = isDark
            ? NSColor.white.withAlphaComponent((0.085 + 0.04 * hp - 0.02 * pp) * enableScale)
            : NSColor(srgbRed: 0.965, green: 0.972, blue: 0.990, alpha: (0.90 + 0.06 * hp - 0.06 * pp) * enableScale)
        baseFill.setFill()
        path.fill()
        NSGraphicsContext.restoreGraphicsState()

        // 2. 顶部到低部垂直玻璃微渐变
        let topGlass = isDark
            ? NSColor.white.withAlphaComponent((0.115 + 0.045 * hp - 0.025 * pp) * enableScale)
            : NSColor.white.withAlphaComponent((0.96 + 0.04 * hp - 0.07 * pp) * enableScale)
        let botGlass = isDark
            ? NSColor.white.withAlphaComponent((0.062 + 0.03 * hp - 0.018 * pp) * enableScale)
            : NSColor(srgbRed: 0.935, green: 0.946, blue: 0.972, alpha: (0.85 + 0.06 * hp - 0.04 * pp) * enableScale)
        if let grad = NSGradient(starting: topGlass, ending: botGlass) {
            grad.draw(in: path, angle: isFlipped ? -90 : 90)
        }

        // 3. 悬停/按压柔蓝光晕层（默认态完全保持中性克制）
        if enabled && accentMix > 0.01 {
            Design.blue.withAlphaComponent((isDark ? 0.12 : 0.055) * hp + (isDark ? 0.05 : 0.035) * pp).setFill()
            path.fill()
        }

        // 4. 细腻柔边 + 顶边镜面高光
        let restBorder = isDark
            ? NSColor.white.withAlphaComponent(0.135 * enableScale)
            : NSColor.black.withAlphaComponent(0.095 * enableScale)
        let hoverBorder = isDark
            ? Design.activeBlue.withAlphaComponent(0.42)
            : Design.blue.withAlphaComponent(0.28)
        let strokeColor = enabled ? blendColor(restBorder, to: hoverBorder, fraction: accentMix) : restBorder
        strokeColor.setStroke()
        path.lineWidth = 0.75
        path.stroke()

        if enabled {
            Design.drawSpecularBevel(in: rect, cornerRadius: cornerR, isDark: isDark)
        }

        // 5. 前景排版（克制中性三阶明度，悬停平滑过渡至苹果蓝）
        let hoverAccent = isDark ? Design.activeBlue : Design.blue
        let restIconColor = isDark
            ? NSColor(white: 0.78, alpha: 0.92)
            : NSColor(srgbRed: 0.30, green: 0.33, blue: 0.39, alpha: 0.92)
        let restChevronColor = Design.secondary.withAlphaComponent(isDark ? 0.72 : 0.70)

        let iconColor = blendColor(restIconColor, to: hoverAccent, fraction: accentMix).withAlphaComponent(enableScale)
        let textColor = blendColor(Design.primary, to: hoverAccent, fraction: accentMix).withAlphaComponent(enableScale)
        let chevronColor = blendColor(restChevronColor, to: hoverAccent, fraction: accentMix).withAlphaComponent(enableScale)

        let attrs: [NSAttributedString.Key: Any] = [
            .font: labelFont,
            .foregroundColor: textColor
        ]
        let textSize = (title as NSString).size(withAttributes: attrs)
        let midY = rect.midY
        var cursorX = leadingInset

        let iconCfg = NSImage.SymbolConfiguration(pointSize: 10.5, weight: .medium)
            .applying(NSImage.SymbolConfiguration(paletteColors: [iconColor]))
        let leadingImg = (NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)
            ?? NSImage(systemSymbolName: fallbackSymbolName, accessibilityDescription: nil))?
            .withSymbolConfiguration(iconCfg)
        if let leadingImg {
            let iconSz = leadingImg.size
            let iconScale = (iconSz.width > 0 && iconSz.height > 0)
                ? min(1.0, min(leadingIconSize / iconSz.width, leadingIconSize / iconSz.height))
                : 1.0
            let drawW = (iconSz.width > 0 && iconSz.height > 0) ? iconSz.width * iconScale : leadingIconSize
            let drawH = (iconSz.width > 0 && iconSz.height > 0) ? iconSz.height * iconScale : leadingIconSize
            let iconRect = NSRect(
                x: cursorX + (leadingIconSize - drawW) / 2,
                y: round((midY - drawH / 2) * 2.0) / 2.0,
                width: drawW,
                height: drawH
            )
            leadingImg.draw(in: iconRect)
        }
        cursorX += leadingIconSize + iconGap

        let textRect = NSRect(
            x: cursorX,
            y: round((midY - textSize.height / 2) * 2.0) / 2.0,
            width: ceil(textSize.width),
            height: ceil(textSize.height)
        )
        (title as NSString).draw(in: textRect, withAttributes: attrs)
        cursorX += textSize.width + chevronGap

        let chevronShiftX: CGFloat = (enabled && Design.shouldAnimate(in: self)) ? (1.5 * hp) : 0
        let chevCfg = NSImage.SymbolConfiguration(pointSize: 8.5, weight: .semibold)
            .applying(NSImage.SymbolConfiguration(paletteColors: [chevronColor]))
        if let chevImg = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?.withSymbolConfiguration(chevCfg) {
            let cSz = chevImg.size
            let cRect = NSRect(
                x: cursorX + max(0, (chevronWidth - cSz.width) / 2) + chevronShiftX,
                y: round((midY - cSz.height / 2) * 2.0) / 2.0,
                width: cSz.width,
                height: cSz.height
            )
            chevImg.draw(in: cRect)
        }

        // 6. 键盘焦点环
        if window?.firstResponder === self {
            Design.blue.setStroke()
            path.lineWidth = 2.0
            path.stroke()
        }

        gctx?.restoreGraphicsState()
    }
}
