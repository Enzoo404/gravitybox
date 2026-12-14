import Cocoa
final class MetricCardBox: NSBox {
    weak var clickTarget: AnyObject?
    var clickAction: Selector?
    var metricTitle: String = ""
    weak var titleField: NSTextField?
    weak var valueField: NSTextField?
    weak var detailField: NSTextField?
    weak var statusBadge: PillBadge?
    weak var chevronView: NSImageView?
    private var hoverTracking: NSTrackingArea?
    private let hoverMotion = DesignMotion()
    private var hoverProgress: CGFloat = 0
    override var allowsVibrancy: Bool { false }
    deinit {
        hoverMotion.cancel()
    }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hoverMotion.cancel()
            if hovered { hovered = false }
            hoverMotion.cancel()
            hoverProgress = 0
            borderColor = Design.border
            chevronView?.contentTintColor = Design.dynamicAlpha(Design.secondary, 0.55)
            needsDisplay = true
        }
    }
    var hovered = false {
        didSet {
            guard oldValue != hovered, clickTarget != nil, clickAction != nil else { return }
            guard window != nil else {
                hoverMotion.cancel()
                hoverProgress = 0
                borderColor = Design.border
                chevronView?.contentTintColor = Design.dynamicAlpha(Design.secondary, 0.55)
                needsDisplay = true
                return
            }
            let target: CGFloat = hovered ? 1.0 : 0.0
            hoverMotion.animate(in: self, from: hoverProgress, to: target, curve: .hover, threshold: 0.04) { [weak self] val in
                guard let self else { return }
                self.hoverProgress = val
                self.borderColor = val > 0.02 ? Design.dynamicAlpha(Design.blue, 0.12 + 0.36 * val) : Design.border
                self.chevronView?.contentTintColor = val > 0.5 ? Design.blue : Design.dynamicAlpha(Design.secondary, 0.55)
                self.needsDisplay = true
            }
        }
    }

    override var acceptsFirstResponder: Bool { clickTarget != nil && clickAction != nil }
    override var canBecomeKeyView: Bool { clickTarget != nil && clickAction != nil }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = hoverTracking { removeTrackingArea(area) }
        guard clickTarget != nil && clickAction != nil else { return }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        hoverTracking = area
        addTrackingArea(area)
    }
    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }

    func setStatusBadge(_ title: String?, tint: NSColor = accessibleWarningColor()) {
        guard let badge = statusBadge else { return }
        let clean = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        badge.isHidden = clean.isEmpty
        if !clean.isEmpty {
            if badge.title != clean { badge.title = clean }
            badge.tint = tint
        }
        refreshAccessibility()
    }

    private func accessibilityHeadingText() -> String {
        guard let badge = statusBadge, !badge.isHidden else { return metricTitle }
        let badgeText = badge.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return badgeText.isEmpty ? metricTitle : "\(metricTitle) · \(badgeText)"
    }

    func refreshAccessibility() {
        let val = valueField?.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let det = detailField?.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let heading = accessibilityHeadingText()
        let sep = L10n.shared.isEnglish ? ", " : "，"
        let label = val.isEmpty ? heading : "\(heading)\(sep)\(val)"
        setAccessibilityLabel(label)
        setAccessibilityValue(det.isEmpty ? val : "\(val) · \(det)")
    }

    override func accessibilityLabel() -> String? {
        let val = valueField?.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let heading = accessibilityHeadingText()
        if !heading.isEmpty {
            let sep = L10n.shared.isEnglish ? ", " : "，"
            return val.isEmpty ? heading : "\(heading)\(sep)\(val)"
        }
        return super.accessibilityLabel()
    }

    override func accessibilityValue() -> Any? {
        let val = valueField?.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let det = detailField?.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !val.isEmpty || !det.isEmpty {
            return det.isEmpty ? val : "\(val) · \(det)"
        }
        return super.accessibilityValue()
    }

    override func accessibilityPerformPress() -> Bool {
        guard let target = clickTarget, let action = clickAction else { return false }
        return NSApp.sendAction(action, to: target, from: self)
    }

    override func keyDown(with event: NSEvent) {
        if let target = clickTarget, let action = clickAction, (event.keyCode == 36 || event.keyCode == 49) { // Return or Space
            NSApp.sendAction(action, to: target, from: self)
            return
        }
        super.keyDown(with: event)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if hoverProgress > 0.005 {
            let hoverRect = bounds.insetBy(dx: 0.5, dy: 0.5)
            let hoverPath = NSBezierPath(roundedRect: hoverRect, xRadius: cornerRadius, yRadius: cornerRadius)
            (isDark
                ? NSColor.white.withAlphaComponent(0.03 * hoverProgress)
                : Design.blue.withAlphaComponent(0.022 * hoverProgress)).setFill()
            hoverPath.fill()
        }
        Design.drawCardTopSheen(in: bounds, cornerRadius: cornerRadius, isDark: isDark)
    }

    override func drawFocusRingMask() {
        let path = NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius)
        path.fill()
    }

    override var focusRingMaskBounds: NSRect { bounds }
}

// MARK: - KPI detail line
// A real-data detail string ("累计 Token 用量 1.1B（统计 30/331 库）· 部分库异常") must not
// contribute to the window's minimum width. This label therefore has no intrinsic width:
// it fills the card, truncates with an ellipsis, and keeps the full copy in its tooltip
// (the accessibility value still exposes the complete stringValue).
final class MetricDetailField: NSTextField {
    override var intrinsicContentSize: NSSize {
        NSSize(width: NSView.noIntrinsicMetric, height: super.intrinsicContentSize.height)
    }
    override var stringValue: String {
        get { super.stringValue }
        set {
            super.stringValue = newValue
            toolTip = nil
        }
    }
    func configureAsMetricDetail() {
        font = .systemFont(ofSize: 11)
        textColor = Design.secondary
        isEditable = false
        isSelectable = false
        isBezeled = false
        drawsBackground = false
        maximumNumberOfLines = 1
        lineBreakMode = .byTruncatingTail
        cell?.wraps = false
        cell?.isScrollable = false
        cell?.truncatesLastVisibleLine = true
        setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        setContentHuggingPriority(.defaultLow, for: .horizontal)
    }
}

func metricDetail(_ value: String) -> MetricDetailField {
    let field = MetricDetailField(labelWithString: value)
    field.configureAsMetricDetail()
    field.toolTip = nil
    return field
}

enum MetricKind {
    case tokens
    case cost
    case requests
    case general
}

func compactMetric(_ title: String, value: NSTextField, detail: NSTextField, action: NSButton? = nil, target: AnyObject? = nil, onClick: Selector? = nil, kind: MetricKind? = nil) -> NSBox {
    _ = kind
    value.font = .monospacedDigitSystemFont(ofSize: 26, weight: .bold)
    detail.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
    detail.textColor = Design.secondary
    detail.maximumNumberOfLines = 2
    detail.lineBreakMode = .byWordWrapping
    detail.cell?.wraps = true
    detail.cell?.isScrollable = false
    detail.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    detail.setContentHuggingPriority(.defaultLow, for: .horizontal)
    detail.toolTip = nil

    let heading = text(title, size: 12, weight: .medium, color: Design.secondary)
    heading.lineBreakMode = .byTruncatingTail
    heading.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let statusBadge = pillBadge("", color: accessibleWarningColor())
    statusBadge.label.font = .systemFont(ofSize: 9.5, weight: .semibold)
    statusBadge.isHidden = true
    statusBadge.setContentHuggingPriority(.required, for: .horizontal)
    statusBadge.setContentCompressionResistancePriority(.required, for: .horizontal)

    var chevron: NSImageView?
    var headerItems: [NSView] = [heading, flexibleSpace(), statusBadge]
    if target != nil && onClick != nil {
        let icon = symbol("chevron.right", size: 10, color: Design.dynamicAlpha(Design.secondary, 0.55))
        icon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold)
        chevron = icon
        headerItems.append(icon)
    }
    let headerRow = horizontal(headerItems, spacing: 4)
    headerRow.alignment = .centerY
    headerRow.detachesHiddenViews = true
    let topRow: NSView = headerRow
    let rows: [NSView] = [topRow, value, detail] + (action.map { [$0] } ?? [])
    let content = vertical(rows, spacing: 6)
    for row in rows { fillWidth(row, in: content) }
    let card = MetricCardBox()
    card.metricTitle = title
    card.titleField = heading
    card.valueField = value
    card.detailField = detail
    card.statusBadge = statusBadge
    card.chevronView = chevron
    card.boxType = .custom
    card.borderWidth = 0.5
    card.cornerRadius = Design.Radius.card
    card.fillColor = Design.card
    card.borderColor = Design.border
    card.shadow = Design.cardShadow()
    card.contentViewMargins = .zero
    card.addSubview(content)
    content.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
        content.leadingAnchor.constraint(equalTo:card.leadingAnchor,constant:16),
        content.trailingAnchor.constraint(equalTo:card.trailingAnchor,constant:-16),
        content.centerYAnchor.constraint(equalTo:card.centerYAnchor),
        content.topAnchor.constraint(greaterThanOrEqualTo:card.topAnchor,constant:12),
        content.bottomAnchor.constraint(lessThanOrEqualTo:card.bottomAnchor,constant:-12)
    ])
    if let target, let onClick {
        card.clickTarget = target
        card.clickAction = onClick
        card.focusRingType = .exterior
        card.setAccessibilityElement(true)
        card.setAccessibilityRole(.button)
        card.refreshAccessibility()
        let gesture = NSClickGestureRecognizer(target: target, action: onClick)
        card.addGestureRecognizer(gesture)
    } else {
        card.setAccessibilityElement(true)
        card.setAccessibilityRole(.group)
        card.refreshAccessibility()
    }
    return card
}

// Legacy NSMenu menu quota components retired in favor of MenuPanelController.

func identityHeader(identity: NSView, actions: NSView) -> NSView {
    let container = NSView(); container.identifier = NSUserInterfaceItemIdentifier("account-identity-header"); actions.identifier = NSUserInterfaceItemIdentifier("account-actions")
    for child in [identity, actions] { child.translatesAutoresizingMaskIntoConstraints = false; container.addSubview(child) }
    container.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
        container.heightAnchor.constraint(greaterThanOrEqualToConstant: 36),
        identity.trailingAnchor.constraint(equalTo: actions.leadingAnchor, constant: -12), identity.centerYAnchor.constraint(equalTo: container.centerYAnchor),
        identity.topAnchor.constraint(greaterThanOrEqualTo: container.topAnchor), identity.bottomAnchor.constraint(lessThanOrEqualTo: container.bottomAnchor),
        actions.trailingAnchor.constraint(equalTo: container.trailingAnchor), actions.centerYAnchor.constraint(equalTo: container.centerYAnchor)
    ])
    let identityHeight = container.heightAnchor.constraint(equalTo: identity.heightAnchor)
    identityHeight.priority = .defaultHigh; identityHeight.isActive = true
    identity.leadingAnchor.constraint(equalTo: container.leadingAnchor).isActive = true
    if let stack = actions as? NSStackView {
        stack.detachesHiddenViews = true
        stack.setHuggingPriority(.required, for: .horizontal)
        stack.setContentCompressionResistancePriority(.required, for: .horizontal)
        for sub in stack.arrangedSubviews {
            sub.setContentHuggingPriority(.required, for: .horizontal)
            sub.setContentCompressionResistancePriority(.required, for: .horizontal)
        }
    }
    if let idStack = identity as? NSStackView {
        idStack.setHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    }
    identity.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    actions.setContentHuggingPriority(.required, for: .horizontal)
    actions.setContentCompressionResistancePriority(.required, for: .horizontal)
    return container
}
