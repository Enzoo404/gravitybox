import Cocoa
final class DesignPopUpHoverOverlay: NSView {
    private var tracking: NSTrackingArea?
    private let motion = DesignMotion()

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let activeOption: NSTrackingArea.Options = Design.isInPopover(self) ? .activeAlways : .activeInActiveApp
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, activeOption, .inVisibleRect], owner: self)
        tracking = area
        addTrackingArea(area)
    }

    private func animateHover(to target: CGFloat) {
        guard let popup = superview as? NSPopUpButton, let cell = popup.cell as? DesignPopUpCell else { return }
        guard popup.isEnabled else {
            motion.cancel()
            cell.hoverProgress = 0
            popup.needsDisplay = true
            return
        }
        motion.animate(in: popup, from: cell.hoverProgress, to: target, curve: .hover, threshold: 0.01) { [weak popup, weak cell] value in
            cell?.hoverProgress = value
            popup?.needsDisplay = true
        }
    }

    override func mouseEntered(with event: NSEvent) {
        animateHover(to: 1.0)
    }

    override func mouseExited(with event: NSEvent) {
        animateHover(to: 0.0)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            motion.cancel()
            if let popup = superview as? NSPopUpButton, let cell = popup.cell as? DesignPopUpCell {
                cell.hoverProgress = 0
            }
        } else {
            updateTrackingAreas()
        }
    }

    deinit { motion.cancel() }
}

final class DesignPopUpCell: NSPopUpButtonCell {
    enum VisualStyle {
        case form
        case headerPill
        case menuHeaderPill
    }

    var visualStyle: VisualStyle = .form
    var hoverProgress: CGFloat = 0
    var leadingSymbolName: String?
    var leadingImage: NSImage?
    var fitsSelectedTitleOnly: Bool = false
    var isActiveState: Bool = false
    var customHeight: CGFloat? = nil
    private(set) var isTrackingMenu: Bool = false

    private func presentMenuBelow(_ controlView: NSView) {
        guard isEnabled, let menu, !menu.items.isEmpty else { return }
        synchronizeTitleAndSelectedItem()
        isTrackingMenu = true
        isHighlighted = true
        controlView.needsDisplay = true
        defer {
            isTrackingMenu = false
            isHighlighted = false
            controlView.needsDisplay = true
        }
        Design.popUpMenu(menu, below: controlView, matchAnchorWidth: true)
    }

    override func trackMouse(with event: NSEvent, in cellFrame: NSRect, of controlView: NSView, untilMouseUp flag: Bool) -> Bool {
        guard isEnabled else { return false }
        presentMenuBelow(controlView)
        return true
    }

    override func performClick(withFrame cellFrame: NSRect, in controlView: NSView) {
        presentMenuBelow(controlView)
    }

    override func draw(withFrame cellFrame: NSRect, in controlView: NSView) {
        let focused = controlView.window?.firstResponder === controlView
        let isSmall = controlSize == .small
        let isDark = controlView.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let hp = hoverProgress
        let pp: CGFloat = isHighlighted ? 1.0 : 0.0
        let enableScale: CGFloat = isEnabled ? 1.0 : 0.45

        switch visualStyle {
        case .form:
            let cornerR: CGFloat = isSmall ? 7.0 : 7.5
            let rect = cellFrame.insetBy(dx: 0.75, dy: 0.75)
            let path = NSBezierPath(roundedRect: rect, xRadius: cornerR, yRadius: cornerR)

            NSGraphicsContext.saveGraphicsState()
            if isEnabled {
                let shadow = NSShadow()
                shadow.shadowColor = isDark
                    ? NSColor.black.withAlphaComponent(0.32 * (1.0 - 0.5 * pp))
                    : NSColor(srgbRed: 0.05, green: 0.08, blue: 0.16, alpha: (0.075 + 0.03 * hp) * (1.0 - 0.5 * pp))
                shadow.shadowOffset = NSSize(width: 0, height: -1.0)
                shadow.shadowBlurRadius = 2.2
                shadow.set()
            }
            let baseFill = isDark
                ? NSColor.white.withAlphaComponent((0.095 + 0.045 * hp - 0.025 * pp) * enableScale)
                : NSColor(srgbRed: 0.965, green: 0.972, blue: 0.988, alpha: (0.94 + 0.05 * hp - 0.06 * pp) * enableScale)
            baseFill.setFill()
            path.fill()
            NSGraphicsContext.restoreGraphicsState()

            let topGlass = isDark
                ? NSColor.white.withAlphaComponent((0.13 + 0.05 * hp - 0.03 * pp) * enableScale)
                : NSColor.white.withAlphaComponent((0.97 + 0.03 * hp - 0.08 * pp) * enableScale)
            let botGlass = isDark
                ? NSColor.white.withAlphaComponent((0.07 + 0.035 * hp - 0.02 * pp) * enableScale)
                : NSColor(srgbRed: 0.935, green: 0.945, blue: 0.970, alpha: (0.88 + 0.06 * hp) * enableScale)
            if let grad = NSGradient(starting: topGlass, ending: botGlass) {
                grad.draw(in: path, angle: controlView.isFlipped ? -90 : 90)
            }
            if isEnabled && hp > 0.01 {
                Design.blue.withAlphaComponent((isDark ? 0.08 : 0.045) * hp).setFill()
                path.fill()
            }
            if isEnabled && isActiveState {
                let activeTintAlpha: CGFloat = isDark ? (0.18 + 0.04 * hp - 0.03 * pp) : (0.095 + 0.035 * hp - 0.02 * pp)
                Design.blue.withAlphaComponent(max(0.04, activeTintAlpha)).setFill()
                path.fill()
            }

            if focused {
                Design.blue.setStroke()
                path.lineWidth = 1.5
                path.stroke()
            } else {
                let strokeColor: NSColor
                if isEnabled && isActiveState {
                    strokeColor = Design.blue.withAlphaComponent(isDark ? (0.46 + 0.10 * hp) : (0.34 + 0.10 * hp))
                } else if isEnabled && hp > 0.05 {
                    strokeColor = isDark
                        ? NSColor.white.withAlphaComponent(0.14 + 0.08 * hp)
                        : Design.blue.withAlphaComponent(0.18 * hp + 0.085 * (1.0 - hp))
                } else {
                    strokeColor = isDark
                        ? NSColor.white.withAlphaComponent(0.12 * enableScale)
                        : NSColor.black.withAlphaComponent(0.085 * enableScale)
                }
                strokeColor.setStroke()
                path.lineWidth = isActiveState ? 0.85 : 0.75
                path.stroke()
            }
            if isEnabled {
                Design.drawSpecularBevel(in: rect, cornerRadius: cornerR, isDark: isDark)
            }

        case .headerPill, .menuHeaderPill:
            let rect = cellFrame.insetBy(dx: 0.5, dy: 0.5)
            let isMenuPill = visualStyle == .menuHeaderPill
            let cornerR: CGFloat = isMenuPill ? Design.Radius.controlCompact : Design.Radius.control
            let path = NSBezierPath(roundedRect: rect, xRadius: cornerR, yRadius: cornerR)

            let fillColor: NSColor
            let strokeColor: NSColor
            if isEnabled && isActiveState {
                let lightFillAlpha: CGFloat = (isMenuPill ? 0.11 : 0.10) + 0.04 * hp + 0.02 * pp
                let darkFillAlpha: CGFloat = (isMenuPill ? 0.22 : 0.20) + 0.05 * hp + 0.03 * pp
                let lightStrokeAlpha: CGFloat = (isMenuPill ? 0.24 : 0.26) + 0.10 * hp
                let darkStrokeAlpha: CGFloat = (isMenuPill ? 0.36 : 0.38) + 0.10 * hp
                fillColor = Design.blue.withAlphaComponent(isDark ? darkFillAlpha : lightFillAlpha)
                strokeColor = Design.blue.withAlphaComponent(isDark ? darkStrokeAlpha : lightStrokeAlpha)
            } else if isDark {
                let fillAlpha = (0.08 + 0.05 * hp - 0.02 * pp) * enableScale
                let strokeAlpha = ((isMenuPill ? 0.10 : 0.12) + 0.08 * hp) * enableScale
                fillColor = NSColor.white.withAlphaComponent(fillAlpha)
                strokeColor = NSColor.white.withAlphaComponent(strokeAlpha)
            } else {
                let baseLightAlpha: CGFloat = isMenuPill ? 0.72 : 0.82
                let fillAlpha = (baseLightAlpha + 0.10 * hp - 0.08 * pp) * enableScale
                let baseStrokeAlpha: CGFloat = isMenuPill ? 0.07 : 0.09
                let strokeAlpha = (baseStrokeAlpha + 0.05 * hp) * enableScale
                fillColor = NSColor.white.withAlphaComponent(fillAlpha)
                strokeColor = NSColor.black.withAlphaComponent(strokeAlpha)
            }
            fillColor.setFill()
            path.fill()

            if focused {
                Design.blue.setStroke()
                path.lineWidth = 1.5
                path.stroke()
            } else {
                strokeColor.setStroke()
                path.lineWidth = 0.5
                path.stroke()
            }
        }

        var textLeadingOffset: CGFloat = visualStyle == .form ? (isSmall ? 9.5 : 11) : (isSmall ? 10 : 11)

        let activeAccentColor: NSColor = {
            if visualStyle == .form {
                return isDark
                    ? NSColor(srgbRed: 122/255, green: 192/255, blue: 1.0, alpha: 1.0)
                    : NSColor(srgbRed: 0.0, green: 94.0 / 255.0, blue: 196.0 / 255.0, alpha: 1.0)
            }
            return isDark ? Design.activeBlue : Design.blue
        }()

        let resolvedLeadingIcon: NSImage? = leadingImage ?? {
            guard let symbolName = leadingSymbolName, !symbolName.isEmpty else { return nil }
            return NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)
        }()
        if let iconImg = resolvedLeadingIcon {
            let iconBox: CGFloat = isSmall ? 11.5 : 12.5
            let rawSz = iconImg.size
            let scale = (rawSz.width > 0 && rawSz.height > 0) ? min(iconBox / rawSz.width, iconBox / rawSz.height) : 1.0
            let iconW = max(4, round(rawSz.width * scale * 2.0) / 2.0)
            let iconH = max(4, round(rawSz.height * scale * 2.0) / 2.0)
            let iconRect = NSRect(
                x: cellFrame.minX + textLeadingOffset,
                y: cellFrame.midY - iconH / 2,
                width: iconW,
                height: iconH
            )
            let iconColor = focused
                ? Design.blue
                : (isActiveState && isEnabled
                    ? activeAccentColor
                    : (isEnabled ? (hp > 0.25 ? Design.primary : Design.secondary) : Design.secondary.withAlphaComponent(0.5)))
            if iconImg.isTemplate {
                if let cg = NSGraphicsContext.current?.cgContext {
                    cg.saveGState()
                    cg.beginTransparencyLayer(in: iconRect, auxiliaryInfo: nil)
                    iconImg.draw(in: iconRect, from: .zero, operation: .sourceOver, fraction: 1.0, respectFlipped: controlView.isFlipped, hints: [.interpolation: NSNumber(value: NSImageInterpolation.high.rawValue)])
                    cg.setBlendMode(.sourceAtop)
                    iconColor.setFill()
                    cg.fill(iconRect)
                    cg.endTransparencyLayer()
                    cg.restoreGState()
                }
            } else {
                iconImg.draw(
                    in: iconRect,
                    from: .zero,
                    operation: .sourceOver,
                    fraction: isEnabled ? 1.0 : 0.5,
                    respectFlipped: controlView.isFlipped,
                    hints: [.interpolation: NSNumber(value: NSImageInterpolation.high.rawValue)]
                )
            }
            textLeadingOffset += iconW + 5.0
        }

        let fontSize: CGFloat = isSmall ? 11.5 : 12
        let drawFont = NSFont.systemFont(ofSize: fontSize, weight: .medium)
        let textH = (title as NSString).size(withAttributes: [.font: drawFont]).height
        let trailingZone: CGFloat = visualStyle == .form ? (isSmall ? 22 : 24) : (isSmall ? 21 : 23)
        let titleY = round((cellFrame.midY - textH / 2.0) * 2.0) / 2.0
        let titleRect = NSRect(
            x: cellFrame.minX + textLeadingOffset,
            y: titleY,
            width: max(0, cellFrame.width - textLeadingOffset - trailingZone),
            height: ceil(textH) + 1
        )
        let style = NSMutableParagraphStyle(); style.lineBreakMode = .byTruncatingTail
        let fgColor = isEnabled
            ? (isActiveState ? activeAccentColor : Design.primary)
            : Design.secondary.withAlphaComponent(0.55)
        (title as NSString).draw(in: titleRect, withAttributes: [
            .font: drawFont,
            .foregroundColor: fgColor,
            .paragraphStyle: style
        ])

        let chevColor = focused
            ? Design.blue
            : (isActiveState && isEnabled
                ? activeAccentColor.withAlphaComponent(0.88)
                : (hp > 0.25 && isEnabled ? Design.primary : Design.secondary))
        chevColor.setStroke()

        let ySign: CGFloat = controlView.isFlipped ? 1.0 : -1.0
        let chev = NSBezierPath()
        chev.lineCapStyle = .round
        chev.lineJoinStyle = .round
        if visualStyle == .form {
            // 精细双箭头指示器（与左内边距对称）
            let cx = cellFrame.maxX - (isSmall ? 11.5 : 12.5)
            let cy = cellFrame.midY
            chev.move(to: NSPoint(x: cx - 2.6, y: cy - 1.3 * ySign))
            chev.line(to: NSPoint(x: cx, y: cy - 3.8 * ySign))
            chev.line(to: NSPoint(x: cx + 2.6, y: cy - 1.3 * ySign))
            chev.move(to: NSPoint(x: cx - 2.6, y: cy + 1.3 * ySign))
            chev.line(to: NSPoint(x: cx, y: cy + 3.8 * ySign))
            chev.line(to: NSPoint(x: cx + 2.6, y: cy + 1.3 * ySign))
            chev.lineWidth = 1.2
        } else {
            // 轻量化单向下箭头指示器（与设置页表单双箭头明确分层）
            let cx = cellFrame.maxX - (isSmall ? 11.5 : 12.5)
            let cy = cellFrame.midY
            chev.move(to: NSPoint(x: cx - 3.2, y: cy - 1.4 * ySign))
            chev.line(to: NSPoint(x: cx, y: cy + 1.8 * ySign))
            chev.line(to: NSPoint(x: cx + 3.2, y: cy - 1.4 * ySign))
            chev.lineWidth = 1.3
        }
        chev.stroke()
    }
    override func cellSize(forBounds rect: NSRect) -> NSSize {
        let isSmall = controlSize == .small
        let drawFont = NSFont.systemFont(ofSize: isSmall ? 11.5 : 12, weight: .medium)
        let candidates: [String]
        if fitsSelectedTitleOnly {
            candidates = [selectedItem?.title ?? title]
        } else if pullsDown {
            candidates = [title]
        } else {
            let itemTitles = (menu?.items ?? []).filter { !$0.isSeparatorItem }.map(\.title)
            candidates = itemTitles.isEmpty ? [title] : itemTitles
        }
        let maxTitleW = candidates.reduce(CGFloat(0)) { acc, item in
            max(acc, ceil((item as NSString).size(withAttributes: [.font: drawFont]).width))
        }
        let iconExtra: CGFloat = (leadingImage != nil || leadingSymbolName?.isEmpty == false) ? 18 : 0
        let baseChrome: CGFloat = visualStyle == .form ? (isSmall ? 34 : 38) : (isSmall ? 35 : 39)
        let chrome: CGFloat = baseChrome + iconExtra
        let minW: CGFloat = isSmall ? 58 : 64
        return NSSize(width: max(minW, maxTitleW + chrome), height: customHeight ?? (isSmall ? 26 : 28))
    }
}

func drawInput(_ rect: NSRect, focused: Bool = false) {
    let insetRect = rect.insetBy(dx: 1.5, dy: 1.5)
    let path = NSBezierPath(roundedRect: insetRect, xRadius: 6, yRadius: 6)
    Design.color(0xFFFFFF, 0x2C2C2E).setFill()
    path.fill()
    if focused {
        NSGraphicsContext.current?.saveGraphicsState()
        let glowRect = rect.insetBy(dx: 0.5, dy: 0.5)
        let glowPath = NSBezierPath(roundedRect: glowRect, xRadius: 7, yRadius: 7)
        Design.blue.withAlphaComponent(0.24).setStroke()
        glowPath.lineWidth = 2.0
        glowPath.stroke()
        let borderPath = NSBezierPath(roundedRect: insetRect, xRadius: 6, yRadius: 6)
        Design.blue.setStroke()
        borderPath.lineWidth = 1.25
        borderPath.stroke()
        NSGraphicsContext.current?.restoreGraphicsState()
    } else {
        Design.border.setStroke()
        path.lineWidth = 1
        path.stroke()
    }
}
private func inputTextRect(_ rect: NSRect, font: NSFont? = nil) -> NSRect {
    let f = font ?? .systemFont(ofSize: 12)
    let height = ceil(f.ascender - f.descender + f.leading)
    return NSRect(x: rect.minX + 6, y: rect.midY - height / 2, width: max(0, rect.width - 12), height: height)
}
final class DesignTextCell: NSTextFieldCell {
    override func drawingRect(forBounds theRect: NSRect) -> NSRect {
        inputTextRect(theRect, font: font)
    }
    override func titleRect(forBounds theRect: NSRect) -> NSRect {
        inputTextRect(theRect, font: font)
    }
    override func draw(withFrame rect: NSRect, in view: NSView) {
        let focused = (view as? NSTextField)?.currentEditor() != nil
        drawInput(rect, focused: focused)
        // Focused state is rendered exclusively by the AppKit field editor (including empty placeholder
        // on macOS 14+); never draw a second text/placeholder layer underneath.
        guard !focused else { return }
        textColor = isEnabled ? NSColor.labelColor : Design.secondary
        super.drawInterior(withFrame: rect, in: view)
    }
    override func edit(withFrame rect: NSRect, in view: NSView, editor: NSText, delegate: Any?, event: NSEvent?) {
        let textRect = inputTextRect(rect, font: font)
        editor.alignment = alignment
        if let tv = editor as? NSTextView {
            tv.drawsBackground = false
            tv.textContainerInset = .zero
            tv.textContainer?.lineFragmentPadding = 2
        }
        super.edit(withFrame: textRect, in: view, editor: editor, delegate: delegate, event: event)
    }
    override func select(withFrame rect: NSRect, in view: NSView, editor: NSText, delegate: Any?, start: Int, length: Int) {
        let textRect = inputTextRect(rect, font: font)
        editor.alignment = alignment
        if let tv = editor as? NSTextView {
            tv.drawsBackground = false
            tv.textContainerInset = .zero
            tv.textContainer?.lineFragmentPadding = 2
        }
        super.select(withFrame: textRect, in: view, editor: editor, delegate: delegate, start: start, length: length)
    }
}

// Shared feedback for quota actions in the dashboard and account cards.
final class QuotaRefreshButton: DesignButton {
    let spinner = NSProgressIndicator()
    private var spinnerLeadingConstraint: NSLayoutConstraint!
    var localBusy = false
    var lastError: String?
    private var appliedDisplayState: (busy: Bool, available: Bool, error: String)?
    override var isActivitySpinning: Bool { !spinner.isHidden }
    override var title: String {
        didSet {
            guard oldValue != title else { return }
            invalidateIntrinsicContentSize()
            needsLayout = true
            needsDisplay = true
        }
    }
    override var intrinsicContentSize: NSSize {
        let isSmall = controlSize == .small
        let resolvedFont = font ?? NSFont.systemFont(ofSize: isSmall ? 11.5 : 12, weight: .medium)
        let textW = ceil((title as NSString).size(withAttributes: [.font: resolvedFont]).width)
        let pad: CGFloat = isSmall ? 32 : 42
        let minW: CGFloat = isSmall ? 86 : 84
        return NSSize(width: max(minW, textW + pad), height: isSmall ? 24 : 28)
    }
    init(target: AnyObject?, action: Selector) {
        super.init(frame: .zero); title = L10n.t("common.refresh_quota", fallback: "刷新配额"); self.target = target; self.action = action
        bezelStyle = .rounded; isBordered = false; font = .systemFont(ofSize: 12, weight: .medium)
        spinner.style = .spinning; spinner.controlSize = .small; spinner.isDisplayedWhenStopped = false; spinner.isHidden = true
        spinner.translatesAutoresizingMaskIntoConstraints = false; addSubview(spinner)
        spinnerLeadingConstraint = spinner.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12)
        NSLayoutConstraint.activate([spinnerLeadingConstraint, spinner.centerYAnchor.constraint(equalTo: centerYAnchor), spinner.widthAnchor.constraint(equalToConstant: 13), spinner.heightAnchor.constraint(equalToConstant: 13)])
        setAccessibilityLabel(L10n.t("common.refresh_quota", fallback: "刷新配额"))
    }
    required init?(coder: NSCoder) { fatalError() }
    private func updateSpinnerLeading() {
        let spinnerW: CGFloat = 13
        let gap: CGFloat = title.isEmpty ? 0 : 5
        let textW = title.isEmpty ? 0 : (title as NSString).size(withAttributes: [
            .font: font ?? NSFont.systemFont(ofSize: 12, weight: .medium)
        ]).width
        let effectiveW = bounds.width > 1 ? bounds.width : intrinsicContentSize.width
        let clampedTextW = min(textW, max(0, effectiveW - 16 - spinnerW - gap))
        let totalW = spinnerW + gap + clampedTextW
        let target = title.isEmpty
            ? round((effectiveW - spinnerW) / 2)
            : max(8, round((effectiveW - totalW) / 2))
        if abs(spinnerLeadingConstraint.constant - target) > 0.5 {
            spinnerLeadingConstraint.constant = target
        }
    }
    override func layout() {
        updateSpinnerLeading()
        super.layout()
    }
    override func draw(_ dirtyRect: NSRect) {
        if spinner.isHidden {
            drawButtonChromeAndLabel(spinnerLeftInset: nil)
        } else {
            drawButtonChromeAndLabel(centeredSpinnerWidth: 13)
        }
    }
    func setRefreshState(busy: Bool, available: Bool, error: String?) {
        localBusy = busy
        lastError = error
        applyDisplayState(busy: busy, available: available, error: error)
    }
    func applyGlobalRefreshState(globalBusy: Bool, available: Bool, error: String?, cardBusy: Bool = false) {
        let effectiveBusy = globalBusy || localBusy || cardBusy
        let effectiveError = lastError ?? error
        applyDisplayState(busy: effectiveBusy, available: available, error: effectiveError)
    }
    private func applyDisplayState(busy: Bool, available: Bool, error: String?) {
        let normalizedError = error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let safeError = AccountIdentity.maskEmailsInText(normalizedError, masked: AccountIdentity.isPrivacyMaskEnabled)
        if let prev = appliedDisplayState, prev.busy == busy && prev.available == available && prev.error == safeError {
            return
        }
        appliedDisplayState = (busy: busy, available: available, error: safeError)
        isEnabled = available && !busy
        if spinner.isHidden != !busy {
            spinner.isHidden = !busy
            if busy { spinner.startAnimation(nil) } else { spinner.stopAnimation(nil) }
            needsLayout = true
        }
        toolTip = nil
        setAccessibilityHelp(!safeError.isEmpty ? L10n.t("design.quota_refresh.incomplete", ["error": safeError], fallback: "刷新未完成：\(safeError)") : (busy ? L10n.t("design.quota_refresh.busy", fallback: "正在刷新配额") : L10n.t("design.quota_refresh.idle", fallback: "刷新账号配额")))
        needsDisplay = true
    }
}

// Fixed-width inline refresh button with embedded spinner or compact icon-only rotating arrow mode.
final class InlineRefreshButton: DesignButton {
    private final class SpinLinkTarget: NSObject {
        private weak var owner: InlineRefreshButton?
        private var didInvalidate = false

        init(owner: InlineRefreshButton) {
            self.owner = owner
            super.init()
        }

        func invalidateOnce(_ link: CADisplayLink?) {
            owner = nil
            guard !didInvalidate else { return }
            didInvalidate = true
            link?.invalidate()
        }

        @objc func step(_ sender: CADisplayLink) {
            guard !didInvalidate, let owner else {
                invalidateOnce(sender)
                return
            }
            owner.handleSpinDisplayLink(sender)
        }
    }

    let spinner = NSProgressIndicator()
    let fixedWidth: CGFloat
    let iconOnly: Bool
    let iconButtonSize: CGFloat
    private(set) var isBusy = false
    private var appliedBusyState: (busy: Bool, available: Bool, error: String)?
    private var baseAccessibilityLabel: String
    private var isUpdatingA11yLabel = false

    private var spinAngle: CGFloat = 0
    private var spinDisplayLink: CADisplayLink?
    private var spinDisplayLinkTarget: SpinLinkTarget?
    private var spinTimer: Timer?
    private var spinLastTime: CFTimeInterval = 0
    private let spinSettleMotion = DesignMotion()

    override var isActivitySpinning: Bool { iconOnly ? isBusy : !spinner.isHidden }
    override var intrinsicContentSize: NSSize {
        if iconOnly {
            return NSSize(width: iconButtonSize, height: iconButtonSize)
        }
        let textWidth = ceil((title as NSString).size(withAttributes: [
            .font: font ?? NSFont.systemFont(ofSize: 12, weight: .medium)
        ]).width)
        return NSSize(width: max(fixedWidth, textWidth + 32), height: 28)
    }

    init(
        _ buttonTitle: String = L10n.t("common.refresh", fallback: "刷新"),
        width: CGFloat = 78,
        iconOnly: Bool = false,
        size: CGFloat = 28,
        target: AnyObject? = nil,
        action: Selector
    ) {
        self.fixedWidth = width
        self.iconOnly = iconOnly
        self.iconButtonSize = max(20, size)
        let fallbackLabel = L10n.t("common.refresh", fallback: "刷新")
        let resolvedLabel = buttonTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? fallbackLabel : buttonTitle
        self.baseAccessibilityLabel = resolvedLabel
        super.init(frame: .zero)
        self.target = target
        self.action = action
        bezelStyle = .rounded
        isBordered = false
        font = .systemFont(ofSize: 12, weight: .medium)
        spinner.isHidden = true
        if iconOnly {
            title = ""
            toolTip = nil
            let iconImg = NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: nil)?
                .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 12.5, weight: .medium))
            iconImg?.isTemplate = true
            image = iconImg
            imagePosition = .imageOnly
            setContentHuggingPriority(.required, for: .horizontal)
            setContentHuggingPriority(.required, for: .vertical)
            setContentCompressionResistancePriority(.required, for: .horizontal)
            setContentCompressionResistancePriority(.required, for: .vertical)
        } else {
            title = buttonTitle
            spinner.style = .spinning
            spinner.controlSize = .small
            spinner.isDisplayedWhenStopped = false
            spinner.translatesAutoresizingMaskIntoConstraints = false
            addSubview(spinner)
            NSLayoutConstraint.activate([
                spinner.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
                spinner.centerYAnchor.constraint(equalTo: centerYAnchor),
                spinner.widthAnchor.constraint(equalToConstant: 13),
                spinner.heightAnchor.constraint(equalToConstant: 13)
            ])
        }
        isUpdatingA11yLabel = true
        super.setAccessibilityLabel(resolvedLabel)
        isUpdatingA11yLabel = false
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        stopSpinDriver(resetAngle: false, settle: false)
    }

    override func setAccessibilityLabel(_ accessibilityLabel: String?) {
        if !isUpdatingA11yLabel, let label = accessibilityLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            baseAccessibilityLabel = label
        }
        super.setAccessibilityLabel(accessibilityLabel)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            stopSpinDriver(resetAngle: true, settle: false)
        } else if iconOnly && isBusy {
            startSpinDriver()
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        if iconOnly {
            drawButtonChromeAndLabel(iconRotationRadians: spinAngle)
        } else {
            drawButtonChromeAndLabel(spinnerLeftInset: spinner.isHidden ? 6 : 22)
        }
    }

    func setBusy(_ busy: Bool, available: Bool = true, error: String? = nil) {
        let normalizedError = error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let safeError = AccountIdentity.maskEmailsInText(normalizedError, masked: AccountIdentity.isPrivacyMaskEnabled)
        let targetEnabled = available && !busy
        if let prev = appliedBusyState, prev.busy == busy && prev.available == available && prev.error == safeError {
            if isEnabled != targetEnabled {
                isEnabled = targetEnabled
                needsDisplay = true
            }
            return
        }
        appliedBusyState = (busy: busy, available: available, error: safeError)
        isBusy = busy
        isEnabled = targetEnabled
        if iconOnly {
            if !title.isEmpty {
                title = ""
            }
            if busy {
                startSpinDriver()
            } else {
                stopSpinDriver(resetAngle: true, settle: true)
            }
        } else if spinner.isHidden != !busy {
            spinner.isHidden = !busy
            if busy { spinner.startAnimation(nil) } else { spinner.stopAnimation(nil) }
        }
        let labelSource = iconOnly ? baseAccessibilityLabel : (title.isEmpty ? baseAccessibilityLabel : title)
        isUpdatingA11yLabel = true
        super.setAccessibilityLabel(busy ? L10n.t("design.inline_refresh.busy", ["title": labelSource], fallback: "\(labelSource)，刷新中") : labelSource)
        isUpdatingA11yLabel = false
        if !safeError.isEmpty {
            setAccessibilityHelp(L10n.t("design.quota_refresh.incomplete", ["error": safeError], fallback: "刷新未完成：\(safeError)"))
        } else if iconOnly {
            setAccessibilityHelp(busy ? L10n.t("design.inline_refresh.busy", ["title": labelSource], fallback: "\(labelSource)，刷新中") : labelSource)
        } else {
            setAccessibilityHelp(nil)
        }
        needsDisplay = true
    }

    private func startSpinDriver() {
        guard iconOnly, isBusy, Design.shouldAnimate(in: self) else { return }
        spinSettleMotion.cancel()
        guard spinDisplayLink == nil, spinTimer == nil else { return }
        spinLastTime = CACurrentMediaTime()
        let proxy = SpinLinkTarget(owner: self)
        if let link = DesignMotion.defaultMakeDisplayLink(for: self, target: proxy, selector: #selector(SpinLinkTarget.step(_:))) {
            if #available(macOS 14.0, *) {
                link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
            }
            link.add(to: .main, forMode: .common)
            spinDisplayLinkTarget = proxy
            spinDisplayLink = link
        } else {
            let t = Timer(timeInterval: 1.0 / 120.0, repeats: true) { [weak self] _ in
                self?.stepSpinFrame()
            }
            spinTimer = t
            RunLoop.main.add(t, forMode: .common)
        }
    }

    private func handleSpinDisplayLink(_ link: CADisplayLink) {
        guard link === spinDisplayLink else { return }
        stepSpinFrame()
    }

    private func stepSpinFrame() {
        guard iconOnly, isBusy, Design.shouldAnimate(in: self) else {
            stopSpinDriver(resetAngle: true, settle: false)
            return
        }
        let now = CACurrentMediaTime()
        let dt = max(0, min(0.05, now - spinLastTime))
        spinLastTime = now
        spinAngle = (spinAngle + CGFloat(dt) * (.pi * 2.0 / 0.85)).truncatingRemainder(dividingBy: .pi * 2.0)
        needsDisplay = true
    }

    private func stopSpinDriver(resetAngle: Bool, settle: Bool) {
        let link = spinDisplayLink
        spinDisplayLink = nil
        let proxy = spinDisplayLinkTarget
        spinDisplayLinkTarget = nil
        if let proxy {
            proxy.invalidateOnce(link)
        } else {
            link?.invalidate()
        }
        let activeTimer = spinTimer
        spinTimer = nil
        activeTimer?.invalidate()

        spinSettleMotion.cancel()
        if settle && Design.shouldAnimate(in: self) {
            let normalized = spinAngle.truncatingRemainder(dividingBy: .pi * 2.0)
            if normalized > 0.02 {
                spinSettleMotion.animate(in: self, from: normalized, to: .pi * 2.0, curve: .hover, threshold: 0.01) { [weak self] angle in
                    guard let self else { return }
                    self.spinAngle = angle >= (.pi * 2.0 - 0.01) ? 0 : angle
                    self.needsDisplay = true
                }
                return
            }
        }
        if resetAngle && spinAngle != 0 {
            spinAngle = 0
            needsDisplay = true
        }
    }
}

// Unified capsule segmented control with 120Hz sliding pill thumb and directional specular bevel, drop-in compatible with NSSegmentedControl.
