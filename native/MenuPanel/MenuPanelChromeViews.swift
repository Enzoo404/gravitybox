import Cocoa
final class MenuHeaderVerticalDividerView: NSView {
    override var allowsVibrancy: Bool { false }

    override init(frame frameRect: NSRect = .zero) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: NSSize { NSSize(width: 1, height: 14) }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let color = isDark
            ? NSColor.white.withAlphaComponent(0.14)
            : NSColor.black.withAlphaComponent(0.10)
        color.setFill()
        bounds.fill()
    }
}

/// 统一 5.5pt SSH 状态圆点（在线=绿实心，过期=琥珀实心，离线=灰空心）。
final class MenuSshStatusDotView: NSView {
    override var allowsVibrancy: Bool { false }
    var state: SshHostState = .online {
        didSet {
            guard oldValue != state else { return }
            needsDisplay = true
        }
    }

    override init(frame frameRect: NSRect = .zero) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 6),
            heightAnchor.constraint(equalToConstant: 6)
        ])
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let dotRect = NSRect(x: 0.25, y: 0.25, width: 5.5, height: 5.5)
        let color = SshEnvironmentVisuals.statusDotColor(for: state, appearance: effectiveAppearance)
        if SshEnvironmentVisuals.isStatusDotFilled(for: state) {
            color.setFill()
            NSBezierPath(ovalIn: dotRect).fill()
        } else {
            color.setStroke()
            let ring = NSBezierPath(ovalIn: dotRect.insetBy(dx: 0.65, dy: 0.65))
            ring.lineWidth = 1.15
            ring.stroke()
        }
    }
}

/// Tab 2 底部紧凑「远程只读会话」单行跳转条目：[● >_ <Host> · <Email>   <主配额%>  ›]
final class MenuRemoteHostJumpRow: NSBox {
    private let clickButton = MenuPlainClickButton(frame: .zero)
    private let statusDot = MenuSshStatusDotView()
    private let iconView = NSImageView()
    let summaryLabel = text("", size: 11, color: .labelColor)
    let quotaLabel = text("—", size: 11, weight: .semibold, color: .labelColor)
    private let chevronView: NSImageView = {
        let iv = symbol("chevron.right", size: 10.5, color: Design.secondary)
        iv.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 10, weight: .semibold)
        iv.translatesAutoresizingMaskIntoConstraints = false
        iv.setAccessibilityElement(false)
        NSLayoutConstraint.activate([
            iv.widthAnchor.constraint(equalToConstant: 8),
            iv.heightAnchor.constraint(equalToConstant: 12)
        ])
        return iv
    }()
    private(set) var environmentId: String = ""
    var onSelect: ((String) -> Void)?
    private var hoverTrackingArea: NSTrackingArea?
    private var isHovered = false { didSet { if oldValue != isHovered { needsDisplay = true } } }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        boxType = .custom
        cornerRadius = 8
        borderWidth = 1
        borderColor = Design.popoverCardBorder
        fillColor = Design.popoverCardBackground
        contentViewMargins = .zero

        iconView.image = SshTerminalIcon.image(pointSize: 12)
        iconView.imageScaling = .scaleProportionallyDown
        iconView.contentTintColor = .secondaryLabelColor
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.setAccessibilityElement(false)
        NSLayoutConstraint.activate([
            iconView.widthAnchor.constraint(equalToConstant: 12),
            iconView.heightAnchor.constraint(equalToConstant: 12)
        ])

        summaryLabel.lineBreakMode = .byTruncatingMiddle
        summaryLabel.maximumNumberOfLines = 1
        summaryLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        summaryLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        quotaLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        quotaLabel.alignment = .right
        quotaLabel.setContentHuggingPriority(.required, for: .horizontal)
        quotaLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        chevronView.setContentHuggingPriority(.required, for: .horizontal)
        chevronView.setContentCompressionResistancePriority(.required, for: .horizontal)

        let row = horizontal([statusDot, iconView, summaryLabel, flexibleSpace(), quotaLabel, chevronView], spacing: 5)
        row.alignment = .centerY

        clickButton.target = self
        clickButton.action = #selector(rowPressed)
        clickButton.addSubview(row)
        pin(row, to: clickButton, inset: 0)

        addSubview(clickButton)
        clickButton.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: 28),
            clickButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            clickButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            clickButton.topAnchor.constraint(equalTo: topAnchor),
            clickButton.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = hoverTrackingArea { removeTrackingArea(area) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        hoverTrackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if isHovered {
            let hoverPath = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: cornerRadius, yRadius: cornerRadius)
            (isDark ? NSColor.white.withAlphaComponent(0.045) : NSColor.black.withAlphaComponent(0.025)).setFill()
            hoverPath.fill()
        }
    }

    func apply(host: CanonicalHostEnvironment, masked: Bool = AccountIdentity.isPrivacyMaskEnabled) {
        environmentId = host.environmentId
        statusDot.state = host.state
        let fallbackHost = host.cleanHostLabel
        let hostPart = fallbackHost.count > 14 ? String(fallbackHost.prefix(13)) + "…" : fallbackHost
        let shownEmail = AccountIdentity.displayEmail(host.email, masked: masked)
        let emailPart = shownEmail.isEmpty ? L10n.t("common.unknown", fallback: "未知") : shownEmail
        summaryLabel.stringValue = "\(hostPart) · \(emailPart)"
        summaryLabel.textColor = host.state.isOfflineLike ? Design.secondary : .labelColor

        switch host.state {
        case .authExpired:
            iconView.contentTintColor = accessibleWarningColor()
        case .offlineRecent, .historicalOnly:
            iconView.contentTintColor = Design.secondary
        case .online:
            iconView.contentTintColor = .secondaryLabelColor
        }

        let contract = QuotaPresentation.contract(host.rawSession)
        let preferredGroup = contract.displayGroups.first(where: { $0.key.lowercased() == "gemini" })
            ?? contract.displayGroups.first
        let primaryPct = preferredGroup?.windows.compactMap(\.percentage).first
            ?? contract.displayGroups.flatMap(\.windows).compactMap(\.percentage).first

        if host.state == .authExpired {
            quotaLabel.stringValue = L10n.t("ssh.picker.state.auth_expired", fallback: "授权已过期")
            quotaLabel.textColor = accessibleWarningColor()
        } else if let pct = primaryPct {
            let clamped = max(0, min(100, pct))
            quotaLabel.stringValue = "\(clamped)%"
            if clamped <= 10 {
                quotaLabel.textColor = accessibleDangerColor()
            } else if clamped <= 20 {
                quotaLabel.textColor = accessibleWarningColor()
            } else {
                quotaLabel.textColor = host.state.isOfflineLike ? Design.secondary : .labelColor
            }
        } else {
            quotaLabel.stringValue = "—"
            quotaLabel.textColor = Design.secondary
        }

        let safeTip = "\(fallbackHost) · \(emailPart)"
        toolTip = nil
        clickButton.toolTip = fallbackHost.count > 14 ? safeTip : nil
        clickButton.setAccessibilityHelp(safeTip)
        clickButton.setAccessibilityLabel("\(fallbackHost), \(emailPart), \(quotaLabel.stringValue)")
    }

    @objc private func rowPressed() {
        guard !environmentId.isEmpty else { return }
        onSelect?(environmentId)
    }
}

/// Tab 2 超过 2 台未保存远端主机时展示的可点击 `+N 台 ▾` 分组菜单按钮。
final class MenuRemoteMoreHostsButton: DesignButton {
    private(set) var extraHosts: [CanonicalHostEnvironment] = []
    var onSelect: ((String) -> Void)?

    init() {
        super.init(frame: .zero)
        title = ""
        bezelStyle = .rounded
        isBordered = false
        controlSize = .small
        font = .systemFont(ofSize: 11, weight: .medium)
        let chevron = NSImage(systemSymbolName: "chevron.down", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold))
        chevron?.isTemplate = true
        image = chevron
        imagePosition = .imageTrailing
        target = self
        action = #selector(buttonPressed)
        toolTip = nil
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        isHidden = true
    }

    required init?(coder: NSCoder) { fatalError() }

    func update(extraHosts: [CanonicalHostEnvironment]) {
        self.extraHosts = extraHosts
        guard !extraHosts.isEmpty else {
            isHidden = true
            title = ""
            toolTip = nil
            return
        }
        title = L10n.t("overview.ssh.more_hosts_menu", ["count": extraHosts.count], fallback: "+\(extraHosts.count) 台")
        toolTip = nil
        setAccessibilityLabel(
            L10n.t("usage.env.more_hosts_a11y", ["count": extraHosts.count], fallback: "更多 \(extraHosts.count) 台 SSH 主机")
        )
        isHidden = false
    }

    func buildMenu() -> NSMenu {
        let items: [EnvironmentContextPill.Item] = extraHosts.map { host in
            let contract = QuotaPresentation.contract(host.rawSession)
            let preferredGroup = contract.displayGroups.first(where: { $0.key.lowercased() == "gemini" })
                ?? contract.displayGroups.first
            let primaryPct = preferredGroup?.windows.compactMap(\.percentage).first
                ?? contract.displayGroups.flatMap(\.windows).compactMap(\.percentage).first
            let secondary: String?
            if host.state == .authExpired {
                secondary = L10n.t("ssh.picker.state.auth_expired", fallback: "授权已过期")
            } else if let pct = primaryPct {
                secondary = "\(max(0, min(100, pct)))%"
            } else {
                secondary = nil
            }
            return EnvironmentContextPill.Item(
                scope: .remote(environmentId: host.environmentId),
                hostLabel: host.cleanHostLabel,
                state: host.state,
                windowCount: host.windowCount,
                email: host.email.isEmpty ? nil : host.email,
                secondaryText: secondary
            )
        }
        let menu = SshEnvironmentVisuals.buildGroupedMenu(items: items, fontSize: 12.5, minimumWidth: 204)
        for item in menu.items where item.representedObject != nil {
            item.target = self
            item.action = #selector(menuItemSelected(_:))
        }
        return menu
    }

    @objc private func buttonPressed() {
        guard !extraHosts.isEmpty else { return }
        if let panel = window as? MenuFloatingPanel, !panel.isKeyWindow {
            panel.makeKey()
        }
        Design.popUpMenu(buildMenu(), below: self)
    }

    @objc private func menuItemSelected(_ sender: NSMenuItem) {
        guard let envId = sender.representedObject as? String, !envId.isEmpty else { return }
        onSelect?(envId)
    }
}

final class MenuPanelRimOverlayView: NSView {
    private let cornerRadius: CGFloat

    init(cornerRadius: CGFloat) {
        self.cornerRadius = cornerRadius
        super.init(frame: .zero)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError() }
    override var isOpaque: Bool { false }
    override var allowsVibrancy: Bool { false }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 2, bounds.height > 2 else { return }
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let outerColor = isDark
                ? NSColor.black.withAlphaComponent(0.45)
                : NSColor.black.withAlphaComponent(0.11)
            let outerRadius = max(1, cornerRadius - 0.25)
            let outerPath = NSBezierPath(
                roundedRect: bounds.insetBy(dx: 0.25, dy: 0.25),
                xRadius: outerRadius,
                yRadius: outerRadius
            )
            outerPath.lineWidth = 0.5
            outerColor.setStroke()
            outerPath.stroke()

            let innerColor = isDark
                ? NSColor.white.withAlphaComponent(0.16)
                : NSColor.white.withAlphaComponent(0.55)
            let innerRadius = max(1, cornerRadius - 0.75)
            let innerPath = NSBezierPath(
                roundedRect: bounds.insetBy(dx: 0.75, dy: 0.75),
                xRadius: innerRadius,
                yRadius: innerRadius
            )
            innerPath.lineWidth = 0.5
            innerColor.setStroke()
            innerPath.stroke()
        }
    }
}

private final class MenuPanelGlassUnderlayView: NSView {
    let cornerRadius: CGFloat
    init(cornerRadius: CGFloat) {
        self.cornerRadius = cornerRadius
        super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { fatalError() }
    override var isOpaque: Bool { false }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let path = NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius)
        // Lift Light Mode .popover behind-window vibrancy into a bright, airy cool-pearl glass canvas
        // so white module cards sit with gentle Apple optical contrast instead of stark contrast against gray.
        (isDark
            ? NSColor(srgbRed: 0.11, green: 0.11, blue: 0.135, alpha: 0.28)
            : NSColor(srgbRed: 0.958, green: 0.964, blue: 0.980, alpha: 0.74)).setFill()
        path.fill()
    }
}

final class MenuPanelRootView: NSVisualEffectView {
    static let cornerRadius: CGFloat = Design.Radius.card

    private static let cachedCornerMaskImage: NSImage = {
        let r = cornerRadius
        let dim = r * 2 + 2
        let img = NSImage(size: NSSize(width: dim, height: dim), flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r).fill()
            return true
        }
        img.capInsets = NSEdgeInsets(top: r, left: r, bottom: r, right: r)
        img.resizingMode = .stretch
        img.isTemplate = false
        return img
    }()

    private let glassUnderlay = MenuPanelGlassUnderlayView(cornerRadius: MenuPanelRootView.cornerRadius)
    let rimOverlay = MenuPanelRimOverlayView(cornerRadius: MenuPanelRootView.cornerRadius)

    override var allowsVibrancy: Bool { false }
    init() {
        super.init(frame: .zero)
        material = .popover
        blendingMode = .behindWindow
        state = .active
        wantsLayer = true
        maskImage = Self.cachedCornerMaskImage
        glassUnderlay.translatesAutoresizingMaskIntoConstraints = false
        addSubview(glassUnderlay)
        NSLayoutConstraint.activate([
            glassUnderlay.leadingAnchor.constraint(equalTo: leadingAnchor),
            glassUnderlay.trailingAnchor.constraint(equalTo: trailingAnchor),
            glassUnderlay.topAnchor.constraint(equalTo: topAnchor),
            glassUnderlay.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    override var isOpaque: Bool { false }

    func installRimOverlay() {
        if rimOverlay.superview === self {
            if subviews.last !== rimOverlay {
                rimOverlay.removeFromSuperview()
            } else {
                return
            }
        }
        rimOverlay.translatesAutoresizingMaskIntoConstraints = false
        addSubview(rimOverlay)
        NSLayoutConstraint.activate([
            rimOverlay.leadingAnchor.constraint(equalTo: leadingAnchor),
            rimOverlay.trailingAnchor.constraint(equalTo: trailingAnchor),
            rimOverlay.topAnchor.constraint(equalTo: topAnchor),
            rimOverlay.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        glassUnderlay.needsDisplay = true
        rimOverlay.needsDisplay = true
    }
}

final class MenuPanelFooterHostView: NSView {
    override var allowsVibrancy: Bool { false }
    override var isOpaque: Bool { false }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 0, bounds.height > 0 else { return }
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        let r = min(MenuPanelRootView.cornerRadius, min(bounds.width / 2, bounds.height))
        if r > 0 {
            let path = NSBezierPath()
            path.move(to: NSPoint(x: bounds.minX, y: bounds.maxY))
            path.line(to: NSPoint(x: bounds.minX, y: bounds.minY + r))
            path.appendArc(
                withCenter: NSPoint(x: bounds.minX + r, y: bounds.minY + r),
                radius: r,
                startAngle: 180,
                endAngle: 270,
                clockwise: false
            )
            path.line(to: NSPoint(x: bounds.maxX - r, y: bounds.minY))
            path.appendArc(
                withCenter: NSPoint(x: bounds.maxX - r, y: bounds.minY + r),
                radius: r,
                startAngle: 270,
                endAngle: 360,
                clockwise: false
            )
            path.line(to: NSPoint(x: bounds.maxX, y: bounds.maxY))
            path.close()
            path.addClip()
        }
        Design.popoverFooterBackground.setFill()
        bounds.fill()
    }
}
