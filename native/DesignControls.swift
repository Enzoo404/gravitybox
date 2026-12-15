import Cocoa
import QuartzCore

class DesignPopUpButton: NSPopUpButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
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

class DesignInlineButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

class DesignButton: NSButton {
    private var hoverTracking: NSTrackingArea?
    private let hoverMotion = DesignMotion()
    private let pressMotion = DesignMotion()
    private let iconTransitionMotion = DesignMotion()
    private(set) var hoverProgress: CGFloat = 0
    private(set) var pressProgress: CGFloat = 0
    private var outgoingTransitionImage: NSImage?
    private var iconTransitionProgress: CGFloat = 1.0
    private var lastHighlighted = false
    var isQuietAccessory: Bool = false {
        didSet {
            guard oldValue != isQuietAccessory else { return }
            invalidateIntrinsicContentSize()
            needsDisplay = true
        }
    }
    var hidesQuietHoverBackground: Bool = false {
        didSet {
            guard oldValue != hidesQuietHoverBackground else { return }
            needsDisplay = true
        }
    }
    var preferredIconButtonSize: CGFloat? {
        didSet {
            guard oldValue != preferredIconButtonSize else { return }
            invalidateIntrinsicContentSize()
        }
    }
    var softAccentTint: NSColor? = nil {
        didSet {
            needsDisplay = true
        }
    }
    var softAccentForeground: NSColor? = nil {
        didSet {
            needsDisplay = true
        }
    }

    var isActivitySpinning: Bool { false }

    var hovered = false {
        didSet {
            guard oldValue != hovered else { return }
            let target: CGFloat = hovered ? 1.0 : 0.0
            hoverMotion.animate(in: self, from: hoverProgress, to: target, curve: .hover, threshold: 0.02) { [weak self] val in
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
    override var allowsVibrancy: Bool { false }
    // The shared renderer owns keyboard focus; suppress AppKit's second bezel-shaped ring.
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        focusRingType = .none
        isBordered = false
        bezelStyle = .rounded
    }
    required init?(coder: NSCoder) {
        super.init(coder: coder)
        focusRingType = .none
        isBordered = false
        bezelStyle = .rounded
    }
    deinit {
        hoverMotion.cancel()
        pressMotion.cancel()
        iconTransitionMotion.cancel()
    }
    override var wantsDefaultClipping: Bool { true }
    override var alignmentRectInsets: NSEdgeInsets { NSEdgeInsets() }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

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

    override func accessibilityLabel() -> String? {
        if let explicit = super.accessibilityLabel(), !explicit.isEmpty {
            return explicit
        }
        return title.isEmpty ? nil : title
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hoverMotion.cancel()
            pressMotion.cancel()
            iconTransitionMotion.cancel()
            outgoingTransitionImage = nil
            iconTransitionProgress = 1.0
            if hoverProgress != 0 { hoverProgress = 0 }
            if pressProgress != 0 { pressProgress = 0 }
        } else {
            updateTrackingAreas()
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = hoverTracking { removeTrackingArea(area) }
        let activeOption: NSTrackingArea.Options = Design.isInPopover(self) ? .activeAlways : .activeInKeyWindow
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, activeOption, .inVisibleRect], owner: self)
        hoverTracking = area
        addTrackingArea(area)
    }
    override func mouseEntered(with event: NSEvent) { if isEnabled { hovered = true } }
    override func mouseExited(with event: NSEvent) { hovered = false }

    func resetInteractionState() {
        hovered = false
        hoverMotion.cancel()
        pressMotion.cancel()
        iconTransitionMotion.cancel()
        outgoingTransitionImage = nil
        iconTransitionProgress = 1.0
        lastHighlighted = false
        let changed = hoverProgress != 0 || pressProgress != 0
        hoverProgress = 0
        pressProgress = 0
        if changed { needsDisplay = true }
    }

    func setImage(_ newImage: NSImage?, animated: Bool) {
        let previous = self.image
        let hasPreviousGlyph = (previous?.size.width ?? 0) > 2 && (previous?.size.height ?? 0) > 2
        if !animated || !hasPreviousGlyph || previous === newImage || !Design.shouldAnimate(in: self) {
            iconTransitionMotion.cancel()
            outgoingTransitionImage = nil
            iconTransitionProgress = 1.0
            self.image = newImage
            needsDisplay = true
            return
        }
        outgoingTransitionImage = previous
        iconTransitionProgress = 0.0
        self.image = newImage
        iconTransitionMotion.animate(in: self, from: 0.0, to: 1.0, curve: .slide, threshold: 0.01, apply: { [weak self] val in
            guard let self else { return }
            self.iconTransitionProgress = val
            self.needsDisplay = true
        }, completion: { [weak self] in
            guard let self else { return }
            self.outgoingTransitionImage = nil
            self.iconTransitionProgress = 1.0
            self.needsDisplay = true
        })
    }

    override var intrinsicContentSize: NSSize {
        let isSmall = controlSize == .small
        let btnHeight: CGFloat = isSmall ? 24 : 28
        if title.isEmpty, image != nil {
            if let side = preferredIconButtonSize {
                return NSSize(width: side, height: side)
            }
            return NSSize(width: isQuietAccessory ? 26 : 30, height: isQuietAccessory ? 26 : btnHeight)
        }
        let defaultFont = NSFont.systemFont(ofSize: isSmall ? 11.5 : 12, weight: .medium)
        let width = (title as NSString).size(withAttributes: [.font: font ?? defaultFont]).width
        let iconExtra: CGFloat = image != nil ? 16 : 0
        let pad: CGFloat = isQuietAccessory ? 16 : (isSmall ? 18 : 24)
        return NSSize(width: ceil(width) + pad + iconExtra, height: btnHeight)
    }

    func drawButtonChromeAndLabel(spinnerLeftInset: CGFloat? = nil, centeredSpinnerWidth: CGFloat? = nil, iconRotationRadians: CGFloat = 0) {
        let primary = bezelColor != nil
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let inPopover = Design.isInPopover(self)
        let hp = isEnabled ? hoverProgress : 0
        let pp = isHighlighted ? max(pressProgress, 0.72) : pressProgress

        // 统一轻快按压回弹：悬停不越界放大、按压优雅内缩 2.5%、松手沿 140ms 阻尼干脆回弹（异步禁用态亦不截断释放动画）
        let scale: CGFloat = 1.0 - 0.025 * pp
        let gctx = NSGraphicsContext.current
        gctx?.saveGraphicsState()
        if abs(scale - 1.0) > 0.001, let cg = gctx?.cgContext {
            let cx = bounds.midX
            let cy = bounds.midY
            cg.translateBy(x: cx, y: cy)
            cg.scaleBy(x: scale, y: scale)
            cg.translateBy(x: -cx, y: -cy)
        }

        let rect = bounds.insetBy(dx: 1.0, dy: 1.0)
        let cornerR: CGFloat = 8.5
        let path = NSBezierPath(roundedRect: rect, xRadius: cornerR, yRadius: cornerR)

        if primary {
            let activeLook = isEnabled || isActivitySpinning
            let topBlue = activeLook
                ? Design.color(0x1A82FF, 0x389BFF).withAlphaComponent(1.0 - 0.12 * pp + 0.04 * hp)
                : Design.color(0x4CA0FF, 0x2B7AE0)
            let botBlue = activeLook
                ? Design.blue.withAlphaComponent(0.96 - 0.12 * pp)
                : Design.color(0x2E84EB, 0x1F68C9)
            if activeLook && !inPopover {
                NSGraphicsContext.saveGraphicsState()
                let btnShadow = NSShadow()
                btnShadow.shadowColor = Design.blue.withAlphaComponent(isDark ? 0.32 : 0.22)
                btnShadow.shadowOffset = NSSize(width: 0, height: -1.0)
                btnShadow.shadowBlurRadius = 2.5
                btnShadow.set()
                botBlue.setFill()
                path.fill()
                NSGraphicsContext.restoreGraphicsState()
            } else {
                botBlue.setFill()
                path.fill()
            }
            if let grad = NSGradient(starting: topBlue, ending: botBlue) {
                grad.draw(in: path, angle: 90)
            }
            Design.drawSpecularBevel(in: rect, cornerRadius: cornerR, isDark: true)
        } else if isQuietAccessory {
            if !hidesQuietHoverBackground {
                let activeHighlight = max(hp, pp)
                if isEnabled && activeHighlight > 0.01 {
                    let fill = isDark
                        ? NSColor.white.withAlphaComponent(0.10 * hp + 0.06 * pp)
                        : NSColor.black.withAlphaComponent(0.055 * hp + 0.04 * pp)
                    fill.setFill()
                    NSBezierPath(roundedRect: rect.insetBy(dx: 0.5, dy: 0.5), xRadius: 7, yRadius: 7).fill()
                }
            }
        } else if inPopover {
            // Pure translucent glass overlay that blends with the popover's vibrant wallpaper tint in both Light and Dark mode.
            let enableScale: CGFloat = isEnabled ? 1.0 : 0.45
            let fillColor: NSColor
            let borderColor: NSColor
            if isDark {
                let fillAlpha: CGFloat = (isHighlighted ? 0.15 : (0.08 + 0.05 * hp)) * enableScale
                let strokeAlpha: CGFloat = (0.10 + 0.06 * hp) * enableScale
                fillColor = NSColor.white.withAlphaComponent(fillAlpha)
                borderColor = NSColor.white.withAlphaComponent(strokeAlpha)
            } else {
                let fillAlpha: CGFloat = (isHighlighted ? 0.62 : (0.76 + 0.14 * hp)) * enableScale
                let strokeAlpha: CGFloat = (0.065 + 0.045 * hp) * enableScale
                fillColor = NSColor.white.withAlphaComponent(fillAlpha)
                borderColor = NSColor.black.withAlphaComponent(strokeAlpha)
            }
            fillColor.setFill()
            path.fill()
            borderColor.setStroke()
            path.lineWidth = 0.8
            path.stroke()
            if isEnabled {
                Design.drawSpecularBevel(in: rect, cornerRadius: cornerR, isDark: isDark)
            }
        } else if let accentTint = softAccentTint {
            let enableScale: CGFloat = isEnabled ? 1.0 : 0.45
            let fillAlpha: CGFloat = (isDark ? (0.14 + 0.07 * hp - 0.03 * pp) : (0.10 + 0.06 * hp - 0.02 * pp)) * enableScale
            let strokeAlpha: CGFloat = (isDark ? (0.34 + 0.10 * hp) : (0.32 + 0.10 * hp)) * enableScale
            accentTint.withAlphaComponent(max(0, fillAlpha)).setFill()
            path.fill()
            accentTint.withAlphaComponent(max(0, strokeAlpha)).setStroke()
            path.lineWidth = 0.85
            path.stroke()
        } else {
            // 主窗口轻玻璃立体胶囊按钮（与左侧毛玻璃导航栏和菜单栏质感拉齐）
            let enableScale: CGFloat = isEnabled ? 1.0 : (isActivitySpinning ? 0.88 : 0.45)
            NSGraphicsContext.saveGraphicsState()
            if isEnabled || isActivitySpinning {
                let btnShadow = NSShadow()
                btnShadow.shadowColor = isDark
                    ? NSColor.black.withAlphaComponent(0.32 * (1.0 - 0.5 * pp))
                    : NSColor(srgbRed: 0.05, green: 0.08, blue: 0.16, alpha: (0.075 + 0.03 * hp) * (1.0 - 0.5 * pp))
                btnShadow.shadowOffset = NSSize(width: 0, height: -1.0)
                btnShadow.shadowBlurRadius = 2.2
                btnShadow.set()
            }
            let baseFill = isDark
                ? NSColor.white.withAlphaComponent((0.095 + 0.045 * hp - 0.025 * pp) * enableScale)
                : NSColor(srgbRed: 0.965, green: 0.972, blue: 0.988, alpha: (0.92 + 0.06 * hp - 0.06 * pp) * enableScale)
            baseFill.setFill()
            path.fill()
            NSGraphicsContext.restoreGraphicsState()

            let topGlass = isDark
                ? NSColor.white.withAlphaComponent((0.13 + 0.05 * hp - 0.03 * pp) * enableScale)
                : NSColor.white.withAlphaComponent((0.96 + 0.04 * hp - 0.08 * pp) * enableScale)
            let botGlass = isDark
                ? NSColor.white.withAlphaComponent((0.07 + 0.035 * hp - 0.02 * pp) * enableScale)
                : NSColor(srgbRed: 0.935, green: 0.945, blue: 0.970, alpha: (0.86 + 0.06 * hp) * enableScale)
            if let grad = NSGradient(starting: topGlass, ending: botGlass) {
                grad.draw(in: path, angle: 90)
            }
            if isEnabled && hp > 0.01 {
                Design.blue.withAlphaComponent((isDark ? 0.08 : 0.045) * hp).setFill()
                path.fill()
            }
            let strokeColor: NSColor
            if isEnabled && hp > 0.05 {
                strokeColor = isDark
                    ? NSColor.white.withAlphaComponent(0.14 + 0.08 * hp)
                    : Design.blue.withAlphaComponent(0.18 * hp + 0.08 * (1.0 - hp))
            } else {
                strokeColor = isDark
                    ? NSColor.white.withAlphaComponent(0.12 * enableScale)
                    : NSColor.black.withAlphaComponent(0.085 * enableScale)
            }
            strokeColor.setStroke()
            path.lineWidth = 0.75
            path.stroke()
            if isEnabled {
                Design.drawSpecularBevel(in: rect, cornerRadius: cornerR, isDark: isDark)
            }
        }

        let fgAlpha: CGFloat = primary ? ((isEnabled || isActivitySpinning) ? 1.0 : 0.88) : (isEnabled ? 1.0 : (isActivitySpinning ? 0.86 : 0.42))
        let baseFg: NSColor
        if primary {
            baseFg = .white
        } else if isQuietAccessory {
            if let tint = contentTintColor {
                baseFg = tint
            } else if hidesQuietHoverBackground {
                let hoverMix = min(1.0, max(hp, pp * 1.15))
                baseFg = isDark
                    ? NSColor(white: 0.58 + 0.18 * hoverMix, alpha: 0.86 + 0.09 * hoverMix)
                    : NSColor(white: 0.48 - 0.18 * hoverMix, alpha: 0.88 + 0.08 * hoverMix)
            } else {
                baseFg = hp > 0.25 ? Design.primary : Design.secondary
            }
        } else if let accentFg = softAccentForeground ?? softAccentTint {
            baseFg = accentFg
        } else {
            baseFg = Design.primary
        }
        let fgColor = baseFg.withAlphaComponent(fgAlpha)
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font ?? NSFont.systemFont(ofSize: 12, weight: .medium),
            .foregroundColor: fgColor
        ]

        let resolvedSpinnerInset = spinnerLeftInset
        if let spinnerW = centeredSpinnerWidth {
            let textSize = title.isEmpty ? .zero : (title as NSString).size(withAttributes: attrs)
            let gap: CGFloat = title.isEmpty ? 0 : 5
            let maxTextW = max(0, bounds.width - 16 - spinnerW - gap)
            let clampedTextW = min(textSize.width, maxTextW)
            let totalW = spinnerW + gap + clampedTextW
            let startX = title.isEmpty ? round((bounds.width - spinnerW) / 2) : max(8, round((bounds.width - totalW) / 2))
            if !title.isEmpty {
                let textX = startX + spinnerW + gap
                let style = NSMutableParagraphStyle(); style.alignment = .left; style.lineBreakMode = .byTruncatingTail
                var leftAttrs = attrs; leftAttrs[.paragraphStyle] = style
                (title as NSString).draw(
                    in: NSRect(x: textX, y: (bounds.height - textSize.height) / 2, width: maxTextW, height: textSize.height),
                    withAttributes: leftAttrs
                )
            }
        } else if let leftInset = resolvedSpinnerInset {
            let style = NSMutableParagraphStyle(); style.alignment = .center; style.lineBreakMode = .byTruncatingTail
            var centeredAttrs = attrs; centeredAttrs[.paragraphStyle] = style
            let size = (title as NSString).size(withAttributes: centeredAttrs)
            let rightInset: CGFloat = 6
            (title as NSString).draw(
                in: NSRect(x: leftInset, y: (bounds.height - size.height) / 2, width: max(0, bounds.width - leftInset - rightInset), height: size.height),
                withAttributes: centeredAttrs
            )
        } else if let img = image {
            let textSize = title.isEmpty ? .zero : (title as NSString).size(withAttributes: attrs)
            let maxBox: CGFloat = title.isEmpty ? 14.0 : 13.0
            let rawSize = img.size
            let iconW: CGFloat
            let iconH: CGFloat
            if rawSize.width > 0 && rawSize.height > 0 {
                let scale = min(maxBox / rawSize.width, maxBox / rawSize.height)
                iconW = max(3.5, round(rawSize.width * scale * 2.0) / 2.0)
                iconH = max(3.5, round(rawSize.height * scale * 2.0) / 2.0)
            } else {
                iconW = maxBox
                iconH = maxBox
            }
            let gap: CGFloat = title.isEmpty ? 0 : 5
            let isTrailingIcon = !title.isEmpty && (imagePosition == .imageTrailing || imagePosition == .imageRight)
            let maxTextW = max(0, bounds.width - 16 - iconW - gap)
            let clampedTextW = min(textSize.width, maxTextW)
            let totalW = iconW + gap + clampedTextW
            let startX = title.isEmpty ? (bounds.width - iconW) / 2 : max(8, (bounds.width - totalW) / 2)
            let textX = isTrailingIcon ? startX : (startX + iconW + gap)
            let iconX = isTrailingIcon ? (textX + clampedTextW + gap) : startX
            let iconRect = NSRect(x: iconX, y: (bounds.height - iconH) / 2, width: iconW, height: iconH)
            let signedRotation = isFlipped ? iconRotationRadians : -iconRotationRadians
            let rotatedCG = (abs(signedRotation) > 0.0001) ? gctx?.cgContext : nil
            if let cg = rotatedCG {
                cg.saveGState()
                cg.translateBy(x: iconRect.midX, y: iconRect.midY)
                cg.rotate(by: signedRotation)
                cg.translateBy(x: -iconRect.midX, y: -iconRect.midY)
            }
            func drawGlyph(_ glyph: NSImage, scale glyphScale: CGFloat, alpha glyphAlpha: CGFloat) {
                let ctx = gctx?.cgContext
                if abs(glyphScale - 1.0) > 0.001, let cg = ctx {
                    cg.saveGState()
                    cg.translateBy(x: iconRect.midX, y: iconRect.midY)
                    cg.scaleBy(x: glyphScale, y: glyphScale)
                    cg.translateBy(x: -iconRect.midX, y: -iconRect.midY)
                }
                if glyph.isTemplate, let cg = ctx {
                    let layerRect = iconRect.insetBy(dx: -1, dy: -1)
                    cg.saveGState()
                    if glyphAlpha < 0.999 {
                        cg.setAlpha(glyphAlpha)
                    }
                    cg.beginTransparencyLayer(in: layerRect, auxiliaryInfo: nil)
                    glyph.draw(in: iconRect, from: .zero, operation: .sourceOver, fraction: 1.0, respectFlipped: true, hints: [.interpolation: NSNumber(value: NSImageInterpolation.high.rawValue)])
                    cg.setBlendMode(.sourceIn)
                    fgColor.setFill()
                    cg.fill(layerRect)
                    cg.endTransparencyLayer()
                    cg.restoreGState()
                } else {
                    glyph.draw(in: iconRect, from: .zero, operation: .sourceOver, fraction: glyphAlpha, respectFlipped: true, hints: [.interpolation: NSNumber(value: NSImageInterpolation.high.rawValue)])
                }
                if abs(glyphScale - 1.0) > 0.001, let cg = ctx {
                    cg.restoreGState()
                }
            }
            if let outgoing = outgoingTransitionImage, iconTransitionProgress < 0.999 {
                let p = max(0, min(1, iconTransitionProgress))
                let outAlpha = max(0, 1.0 - p * 1.65)
                let outScale = 1.0 - 0.22 * p
                let inAlpha = min(1, max(0, (p - 0.14) / 0.86))
                let inScale = 0.78 + 0.22 * p
                if outAlpha > 0.01 {
                    drawGlyph(outgoing, scale: outScale, alpha: outAlpha)
                }
                if inAlpha > 0.01 {
                    drawGlyph(img, scale: inScale, alpha: inAlpha)
                }
            } else {
                drawGlyph(img, scale: 1.0, alpha: 1.0)
            }
            if let cg = rotatedCG {
                cg.restoreGState()
            }
            if !title.isEmpty {
                let style = NSMutableParagraphStyle(); style.alignment = .left; style.lineBreakMode = .byTruncatingTail
                var imageTextAttrs = attrs; imageTextAttrs[.paragraphStyle] = style
                (title as NSString).draw(
                    in: NSRect(x: textX, y: (bounds.height - textSize.height) / 2, width: maxTextW, height: textSize.height),
                    withAttributes: imageTextAttrs
                )
            }
        } else {
            let textSize = (title as NSString).size(withAttributes: attrs)
            let style = NSMutableParagraphStyle(); style.alignment = .center; style.lineBreakMode = .byTruncatingTail
            var centeredAttrs = attrs; centeredAttrs[.paragraphStyle] = style
            (title as NSString).draw(in: NSRect(x: 6, y: (bounds.height - textSize.height) / 2, width: bounds.width - 12, height: textSize.height), withAttributes: centeredAttrs)
        }
        if window?.firstResponder === self { Design.blue.setStroke(); path.lineWidth = 2; path.stroke() }
        gctx?.restoreGraphicsState()
    }

    override func draw(_ dirtyRect: NSRect) {
        drawButtonChromeAndLabel(spinnerLeftInset: nil)
    }
}

