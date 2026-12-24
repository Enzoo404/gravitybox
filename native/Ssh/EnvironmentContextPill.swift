import Cocoa


/// Unified anchored context selector pill shared across MenuPanel, Overview, Usage, and UsageLog.
final class EnvironmentContextPill: NSView, NSMenuDelegate {
    enum VisualStyle: Equatable {
        case headerPill
        case menuHeaderPill
    }

    struct Item: Equatable {
        enum Kind: Equatable {
            case all
            case local
            case ssh
        }

        let id: String
        let scope: EnvironmentScope
        let hostLabel: String
        let kind: Kind
        let state: SshHostState
        let windowCount: Int
        let email: String?
        let secondaryText: String?

        init(
            scope: EnvironmentScope,
            hostLabel: String,
            state: SshHostState = .online,
            windowCount: Int = 1,
            email: String? = nil,
            secondaryText: String? = nil
        ) {
            self.scope = scope
            self.id = scope.rawEnvironmentId
            switch scope {
            case .all:
                self.kind = .all
            case .local:
                self.kind = .local
            case .remote:
                self.kind = .ssh
            }
            self.hostLabel = hostLabel
            self.state = state
            self.windowCount = windowCount
            self.email = email
            self.secondaryText = secondaryText
        }

        #if NATIVE_UI_TEST
        init(option: EnvironmentPickerControl.Option, secondaryText: String? = nil) {
            self.id = option.id
            self.scope = EnvironmentScope(rawEnvironmentId: option.id)
            switch option.kind {
            case .all: self.kind = .all
            case .local: self.kind = .local
            case .ssh: self.kind = .ssh
            }
            self.hostLabel = option.hostLabel
            self.state = option.state
            self.windowCount = option.windowCount
            self.email = nil
            self.secondaryText = secondaryText
        }
        #endif
    }

    final class TriggerButton: NSButton {
        var visualStyle: VisualStyle = .headerPill {
            didSet {
                guard oldValue != visualStyle else { return }
                updateTrackingAreas()
                needsDisplay = true
            }
        }
        var compact: Bool = true {
            didSet {
                guard oldValue != compact else { return }
                needsDisplay = true
            }
        }
        var isActiveState: Bool = false {
            didSet {
                guard oldValue != isActiveState else { return }
                needsDisplay = true
            }
        }
        var itemKind: Item.Kind = .all {
            didSet {
                guard oldValue != itemKind else { return }
                needsDisplay = true
            }
        }
        var hostState: SshHostState = .online {
            didSet {
                guard oldValue != hostState else { return }
                needsDisplay = true
            }
        }
        var displayTitle: String = "" {
            didSet {
                guard oldValue != displayTitle else { return }
                if title != displayTitle {
                    title = displayTitle
                }
                setAccessibilityValue(displayTitle)
                needsDisplay = true
            }
        }
        var onPress: (() -> Void)?

        private var hoverTracking: NSTrackingArea?
        private let hoverMotion = DesignMotion()
        private let pressMotion = DesignMotion()
        private var hoverProgress: CGFloat = 0
        private var pressProgress: CGFloat = 0
        private var lastHighlighted = false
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
        override var isOpaque: Bool { false }
        override var wantsDefaultClipping: Bool { true }

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            isBordered = false
            bezelStyle = .inline
            focusRingType = .none
            setButtonType(.momentaryChange)
            refusesFirstResponder = false
            toolTip = nil
            setAccessibilityElement(true)
            setAccessibilityRole(.popUpButton)
        }

        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        deinit {
            hoverMotion.cancel()
            pressMotion.cancel()
        }

        override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
            true
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window == nil {
                hoverMotion.cancel()
                pressMotion.cancel()
                hoverProgress = 0
                pressProgress = 0
                hovered = false
                isHighlighted = false
            }
        }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            needsDisplay = true
        }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            if let area = hoverTracking { removeTrackingArea(area) }
            let inPopover = (visualStyle == .menuHeaderPill) || Design.isInPopover(self)
            let activeOption: NSTrackingArea.Options = inPopover ? .activeAlways : .activeInActiveApp
            let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, activeOption, .inVisibleRect], owner: self)
            hoverTracking = area
            addTrackingArea(area)
        }

        override func mouseEntered(with event: NSEvent) {
            if isEnabled { hovered = true }
        }

        override func mouseExited(with event: NSEvent) {
            hovered = false
        }

        override func mouseDown(with event: NSEvent) {
            guard isEnabled else { return }
            if let panel = window as? MenuFloatingPanel, !panel.isKeyWindow {
                panel.makeKey()
            }
            isHighlighted = true
            needsDisplay = true
            defer {
                if isHighlighted {
                    isHighlighted = false
                    needsDisplay = true
                }
            }
            onPress?()
        }

        override func keyDown(with event: NSEvent) {
            // Space (49), Return (36), DownArrow (125)
            if isEnabled && (event.keyCode == 49 || event.keyCode == 36 || event.keyCode == 125) {
                onPress?()
                return
            }
            super.keyDown(with: event)
        }

        override func performClick(_ sender: Any?) {
            guard isEnabled else { return }
            onPress?()
        }

        override func draw(_ dirtyRect: NSRect) {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let hp = isEnabled ? hoverProgress : 0
            let pp = isHighlighted ? max(pressProgress, 0.72) : pressProgress
            let enableScale: CGFloat = isEnabled ? 1.0 : 0.45

            let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
            guard rect.width > 2 && rect.height > 2 else { return }
            let cornerR: CGFloat = visualStyle == .menuHeaderPill ? Design.Radius.controlCompact : Design.Radius.control
            let path = NSBezierPath(roundedRect: rect, xRadius: cornerR, yRadius: cornerR)

            let fillColor: NSColor
            let borderColor: NSColor
            switch visualStyle {
            case .headerPill:
                if isActiveState {
                    fillColor = Design.blue.withAlphaComponent((isDark ? (0.20 + 0.04 * hp - 0.03 * pp) : (0.10 + 0.035 * hp - 0.02 * pp)) * enableScale)
                    borderColor = Design.blue.withAlphaComponent((isDark ? (0.38 + 0.10 * hp) : (0.26 + 0.10 * hp)) * enableScale)
                } else {
                    fillColor = isDark
                        ? NSColor.white.withAlphaComponent((0.08 + 0.045 * hp - 0.02 * pp) * enableScale)
                        : NSColor.white.withAlphaComponent((0.82 + 0.10 * hp - 0.06 * pp) * enableScale)
                    if isDark {
                        borderColor = NSColor.white.withAlphaComponent((0.12 + 0.06 * hp) * enableScale)
                    } else if isEnabled && hp > 0.05 {
                        borderColor = Design.blue.withAlphaComponent((0.16 * hp + 0.085 * (1.0 - hp)) * enableScale)
                    } else {
                        borderColor = NSColor.black.withAlphaComponent(0.085 * enableScale)
                    }
                }
            case .menuHeaderPill:
                if isActiveState {
                    fillColor = Design.blue.withAlphaComponent((isDark ? (0.22 + 0.04 * hp - 0.03 * pp) : (0.11 + 0.035 * hp - 0.02 * pp)) * enableScale)
                    borderColor = Design.blue.withAlphaComponent((isDark ? (0.38 + 0.08 * hp) : (0.28 + 0.08 * hp)) * enableScale)
                } else {
                    fillColor = isDark
                        ? NSColor.white.withAlphaComponent((0.085 + 0.045 * hp - 0.02 * pp) * enableScale)
                        : NSColor.white.withAlphaComponent((0.56 + 0.16 * hp - 0.08 * pp) * enableScale)
                    borderColor = isDark
                        ? NSColor.white.withAlphaComponent((0.12 + 0.05 * hp) * enableScale)
                        : NSColor.black.withAlphaComponent((0.08 + 0.04 * hp) * enableScale)
                }
            }

            fillColor.setFill()
            path.fill()

            if window?.firstResponder === self {
                Design.blue.setStroke()
                path.lineWidth = 1.5
                path.stroke()
            } else {
                borderColor.setStroke()
                path.lineWidth = 0.5
                path.stroke()
            }

            let activeFg = isDark
                ? NSColor(srgbRed: 112/255, green: 184/255, blue: 1.0, alpha: 1.0)
                : NSColor(srgbRed: 0.0, green: 94.0 / 255.0, blue: 196.0 / 255.0, alpha: 1.0)
            let fgColor: NSColor
            if !isEnabled {
                fgColor = Design.secondary.withAlphaComponent(0.55)
            } else if isActiveState {
                fgColor = activeFg
            } else {
                fgColor = Design.primary
            }

            var xOffset: CGFloat = compact ? 9.0 : 10.0

            // Only SSH state draws a single 5.5pt status dot to the left of SshTerminalIcon.
            if itemKind == .ssh {
                let dotSize: CGFloat = 5.5
                let dotRect = NSRect(x: xOffset, y: (bounds.height - dotSize) * 0.5, width: dotSize, height: dotSize)
                let dotColor = SshEnvironmentVisuals.statusDotColor(for: hostState, appearance: effectiveAppearance)
                    .withAlphaComponent(isEnabled ? 1.0 : 0.45)
                if SshEnvironmentVisuals.isStatusDotFilled(for: hostState) {
                    dotColor.setFill()
                    NSBezierPath(ovalIn: dotRect).fill()
                } else {
                    dotColor.setStroke()
                    let ring = NSBezierPath(ovalIn: dotRect.insetBy(dx: 0.65, dy: 0.65))
                    ring.lineWidth = 1.15
                    ring.stroke()
                }
                xOffset += dotSize + 4.5
            }

            let iconBox: CGFloat = compact ? 11.5 : 12.5
            if let iconImg = SshEnvironmentVisuals.leadingIcon(for: itemKind, pointSize: iconBox) {
                let rawSz = iconImg.size
                let scale = (rawSz.width > 0 && rawSz.height > 0) ? min(iconBox / rawSz.width, iconBox / rawSz.height) : 1.0
                let iconW = max(4.0, round(rawSz.width * scale * 2.0) / 2.0)
                let iconH = max(4.0, round(rawSz.height * scale * 2.0) / 2.0)
                let iconRect = NSRect(
                    x: xOffset,
                    y: (bounds.height - iconH) * 0.5,
                    width: iconW,
                    height: iconH
                )
                let iconColor: NSColor
                if !isEnabled {
                    iconColor = Design.secondary.withAlphaComponent(0.50)
                } else if isActiveState {
                    iconColor = activeFg
                } else if hp > 0.25 {
                    iconColor = Design.primary
                } else {
                    iconColor = Design.secondary
                }
                if iconImg.isTemplate, let cg = NSGraphicsContext.current?.cgContext {
                    cg.saveGState()
                    cg.beginTransparencyLayer(in: iconRect, auxiliaryInfo: nil)
                    iconImg.draw(
                        in: iconRect,
                        from: .zero,
                        operation: .sourceOver,
                        fraction: 1.0,
                        respectFlipped: isFlipped,
                        hints: [.interpolation: NSNumber(value: NSImageInterpolation.high.rawValue)]
                    )
                    cg.setBlendMode(.sourceAtop)
                    iconColor.setFill()
                    cg.fill(iconRect)
                    cg.endTransparencyLayer()
                    cg.restoreGState()
                } else {
                    iconImg.draw(
                        in: iconRect,
                        from: .zero,
                        operation: .sourceOver,
                        fraction: isEnabled ? 1.0 : 0.50,
                        respectFlipped: isFlipped,
                        hints: [.interpolation: NSNumber(value: NSImageInterpolation.high.rawValue)]
                    )
                }
                xOffset += iconW + 4.5
            }

            let fontSize: CGFloat = compact ? 11.5 : 12.0
            let drawFont = NSFont.systemFont(ofSize: fontSize, weight: .medium)
            let textH = (displayTitle as NSString).size(withAttributes: [.font: drawFont]).height
            let trailingZone: CGFloat = compact ? 19.0 : 21.0
            let titleWidth = max(0, bounds.width - xOffset - trailingZone)
            let titleY = round(((bounds.height - textH) * 0.5) * 2.0) / 2.0
            let titleRect = NSRect(
                x: xOffset,
                y: titleY,
                width: titleWidth,
                height: ceil(textH) + 1
            )
            let paraStyle = NSMutableParagraphStyle()
            paraStyle.alignment = .left
            paraStyle.lineBreakMode = .byTruncatingTail
            (displayTitle as NSString).draw(in: titleRect, withAttributes: [
                .font: drawFont,
                .foregroundColor: fgColor,
                .paragraphStyle: paraStyle
            ])

            // Delicate single downward chevron
            let cx = bounds.maxX - (compact ? 10.5 : 11.5)
            let cy = bounds.midY
            let ySign: CGFloat = isFlipped ? 1.0 : -1.0
            let chev = NSBezierPath()
            chev.move(to: NSPoint(x: cx - 2.8, y: cy - 1.3 * ySign))
            chev.line(to: NSPoint(x: cx, y: cy + 1.7 * ySign))
            chev.line(to: NSPoint(x: cx + 2.8, y: cy - 1.3 * ySign))
            chev.lineWidth = 1.2
            chev.lineCapStyle = .round
            chev.lineJoinStyle = .round
            let chevColor: NSColor
            if !isEnabled {
                chevColor = Design.secondary.withAlphaComponent(0.45)
            } else if isActiveState {
                chevColor = activeFg.withAlphaComponent(0.90)
            } else if hp > 0.25 {
                chevColor = Design.primary
            } else {
                chevColor = Design.secondary
            }
            chevColor.setStroke()
            chev.stroke()
        }
    }

    struct RenderFingerprint: Equatable {
        let style: VisualStyle
        let items: [Item]
        var selectedId: String
        var isActive: Bool
        let locale: String
        let privacyMasked: Bool
        let maxWidth: CGFloat
        let minWidth: CGFloat
        let pillHeight: CGFloat
    }

    let style: VisualStyle
    let triggerButton = TriggerButton(frame: .zero)
    let compact: Bool
    var isEnabled: Bool {
        get { triggerButton.isEnabled }
        set {
            triggerButton.isEnabled = newValue
            triggerButton.needsDisplay = true
        }
    }
    var minWidth: CGFloat {
        didSet {
            guard oldValue != minWidth else { return }
            syncLayoutWidth()
        }
    }
    var maxWidth: CGFloat {
        didSet {
            guard oldValue != maxWidth else { return }
            syncLayoutWidth()
        }
    }
    var pillHeight: CGFloat {
        didSet {
            guard oldValue != pillHeight else { return }
            heightConstraint.constant = pillHeight
            invalidateIntrinsicContentSize()
            triggerButton.needsDisplay = true
        }
    }
    var onSelectScope: ((EnvironmentScope) -> Void)?
    #if NATIVE_UI_TEST
    var onSelectId: ((String) -> Void)?
    #endif

    var items: [Item] = []
    var selectedScope: EnvironmentScope = .all
    var selectedId: String { selectedScope.rawEnvironmentId }
    var isActive: Bool = false
    var displayTitle: String { triggerButton.displayTitle }

    var renderedFingerprint: RenderFingerprint?
    var heightConstraint: NSLayoutConstraint!
    var widthConstraint: NSLayoutConstraint!
    var maxWidthConstraint: NSLayoutConstraint!
    var isMenuTrackingOpen = false
    var pendingUpdate: (items: [Item], selectedScope: EnvironmentScope, isActive: Bool)?

    init(
        style: VisualStyle = .headerPill,
        compact: Bool = true,
        minWidth: CGFloat = 68,
        maxWidth: CGFloat = 154,
        height: CGFloat? = nil
    ) {
        self.style = style
        self.compact = compact
        self.minWidth = max(54, minWidth)
        self.maxWidth = max(self.minWidth, maxWidth)
        self.pillHeight = height ?? (style == .menuHeaderPill ? 24.0 : 26.0)
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false

        triggerButton.visualStyle = style
        triggerButton.compact = compact
        triggerButton.translatesAutoresizingMaskIntoConstraints = false
        triggerButton.target = self
        triggerButton.action = #selector(triggerButtonPressed(_:))
        triggerButton.onPress = { [weak self] in
            self?.presentMenu()
        }

        addSubview(triggerButton)
        heightConstraint = heightAnchor.constraint(equalToConstant: pillHeight)
        widthConstraint = widthAnchor.constraint(equalToConstant: self.minWidth)
        widthConstraint.priority = NSLayoutConstraint.Priority(998)
        maxWidthConstraint = widthAnchor.constraint(lessThanOrEqualToConstant: self.maxWidth)
        maxWidthConstraint.priority = .required
        NSLayoutConstraint.activate([
            triggerButton.leadingAnchor.constraint(equalTo: leadingAnchor),
            triggerButton.trailingAnchor.constraint(equalTo: trailingAnchor),
            triggerButton.topAnchor.constraint(equalTo: topAnchor),
            triggerButton.bottomAnchor.constraint(equalTo: bottomAnchor),
            heightConstraint,
            widthConstraint,
            maxWidthConstraint
        ])
        setContentHuggingPriority(NSLayoutConstraint.Priority(998), for: .horizontal)
        setContentCompressionResistancePriority(NSLayoutConstraint.Priority(995), for: .horizontal)
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)
        triggerButton.setAccessibilityLabel(L10n.t("ssh.scope.a11y", fallback: "切换环境"))
        setAccessibilityElement(false)
        isHidden = true
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override var allowsVibrancy: Bool { false }
    override var isOpaque: Bool { false }

    override func setAccessibilityLabel(_ accessibilityLabel: String?) {
        super.setAccessibilityLabel(accessibilityLabel)
        let resolved = (accessibilityLabel?.isEmpty == false)
            ? accessibilityLabel
            : L10n.t("ssh.scope.a11y", fallback: "切换环境")
        triggerButton.setAccessibilityLabel(resolved)
    }

    override var intrinsicContentSize: NSSize {
        if isHidden {
            return .zero
        }
        return NSSize(width: widthConstraint.constant, height: pillHeight)
    }

    func update(
        items incoming: [Item],
        selectedScope rawScope: EnvironmentScope,
        isActive explicitActive: Bool? = nil
    ) {
        let hasSshItems = incoming.contains { $0.kind == .ssh }
        let selectedExists = incoming.contains { $0.scope == rawScope }
        let resolvedScope: EnvironmentScope
        if selectedExists {
            resolvedScope = rawScope
        } else if let first = incoming.first {
            resolvedScope = first.scope
        } else {
            resolvedScope = rawScope
        }

        if !hasSshItems && !resolvedScope.isRemote {
            self.items = incoming
            self.selectedScope = resolvedScope
            self.isActive = false
            self.renderedFingerprint = nil
            self.pendingUpdate = nil
            if !isHidden {
                isHidden = true
                invalidateIntrinsicContentSize()
            }
            return
        }

        let resolvedActive = explicitActive ?? !resolvedScope.isAll
        if isMenuTrackingOpen {
            pendingUpdate = (items: incoming, selectedScope: resolvedScope, isActive: resolvedActive)
            return
        }

        applyUpdate(items: incoming, selectedScope: resolvedScope, isActive: resolvedActive)
    }

    #if NATIVE_UI_TEST
    func update(
        options: [EnvironmentPickerControl.Option],
        selectedId: String,
        isActive explicitActive: Bool? = nil,
        secondaryTextById: [String: String] = [:]
    ) {
        let mapped = options.map { Item(option: $0, secondaryText: secondaryTextById[$0.id]) }
        let scope = EnvironmentScope(rawEnvironmentId: selectedId)
        update(items: mapped, selectedScope: scope, isActive: explicitActive)
    }
    #endif

    func buildMenu() -> NSMenu {
        let menu = SshEnvironmentVisuals.buildGroupedMenu(
            items: items,
            fontSize: compact ? 12.5 : 13,
            minimumWidth: max(188, widthConstraint.constant)
        )
        menu.delegate = self
        let activeId = selectedScope.rawEnvironmentId
        for menuItem in menu.items {
            guard let itemId = menuItem.representedObject as? String else { continue }
            menuItem.target = self
            menuItem.action = #selector(menuItemSelected(_:))
            menuItem.isEnabled = true
            menuItem.state = (itemId == activeId) ? .on : .off
        }
        return menu
    }

    func presentMenu() {
        guard triggerButton.isEnabled, !isMenuTrackingOpen else { return }
        let menu = buildMenu()
        guard !menu.items.isEmpty else {
            if triggerButton.isHighlighted {
                triggerButton.isHighlighted = false
                triggerButton.needsDisplay = true
            }
            return
        }
        if let panel = window as? MenuFloatingPanel, !panel.isKeyWindow {
            panel.makeKey()
        }
        isMenuTrackingOpen = true
        triggerButton.isHighlighted = true
        triggerButton.needsDisplay = true
        defer {
            isMenuTrackingOpen = false
            triggerButton.isHighlighted = false
            triggerButton.hovered = false
            triggerButton.needsDisplay = true
            flushPendingUpdateIfNeeded()
        }
        Design.popUpMenu(menu, below: self)
    }

    @discardableResult
    func selectItem(id nextId: String, notify: Bool = true) -> Bool {
        guard items.contains(where: { $0.id == nextId }) else { return false }
        applySelection(id: nextId, notify: notify)
        return true
    }

    func applyUpdate(items incoming: [Item], selectedScope resolvedScope: EnvironmentScope, isActive resolvedActive: Bool) {
        let wasHidden = isHidden
        if wasHidden {
            isHidden = false
        }
        self.items = incoming
        self.selectedScope = resolvedScope
        self.isActive = resolvedActive

        let fingerprint = RenderFingerprint(
            style: style,
            items: incoming,
            selectedId: resolvedScope.rawEnvironmentId,
            isActive: resolvedActive,
            locale: L10n.shared.currentLocale,
            privacyMasked: AccountIdentity.isPrivacyMaskEnabled,
            maxWidth: maxWidth,
            minWidth: minWidth,
            pillHeight: pillHeight
        )
        if !wasHidden, renderedFingerprint == fingerprint {
            return
        }
        renderedFingerprint = fingerprint

        let selectedItem = incoming.first(where: { $0.scope == resolvedScope }) ?? incoming.first
        applyTriggerPresentation(for: selectedItem, scope: resolvedScope, isActive: resolvedActive)
        syncLayoutWidth()
    }
}
