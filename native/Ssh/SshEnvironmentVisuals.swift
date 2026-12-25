import Cocoa


enum SshTerminalIcon {
    private static var cache: [Int: NSImage] = [:]
    private static let cacheLock = NSLock()

    static func image(pointSize: CGFloat = 13) -> NSImage {
        let clamped = max(8, pointSize)
        let key = Int(round(clamped * 2))
        cacheLock.lock()
        if let cached = cache[key] {
            cacheLock.unlock()
            return cached
        }
        cacheLock.unlock()

        let s = CGFloat(key) / 2.0
        let img = NSImage(size: NSSize(width: s, height: s), flipped: false) { _ in
            let strokeW = max(0.95, round(s * 0.088 * 2.0) / 2.0)
            let frameH = s * 0.80
            let frameRect = NSRect(
                x: strokeW * 0.55,
                y: (s - frameH) * 0.5,
                width: s - strokeW * 1.1,
                height: frameH
            )
            let cornerR = max(1.6, s * 0.165)
            let outerPath = NSBezierPath(roundedRect: frameRect, xRadius: cornerR, yRadius: cornerR)
            outerPath.lineWidth = strokeW

            let titleBarH = frameRect.height * 0.27
            let titleBarY = frameRect.maxY - titleBarH
            NSGraphicsContext.saveGraphicsState()
            outerPath.addClip()
            NSColor.black.withAlphaComponent(0.20).setFill()
            NSRect(x: frameRect.minX, y: titleBarY, width: frameRect.width, height: titleBarH).fill()
            NSGraphicsContext.restoreGraphicsState()

            NSColor.black.setStroke()
            outerPath.stroke()

            let sepPath = NSBezierPath()
            sepPath.move(to: NSPoint(x: frameRect.minX + strokeW * 0.35, y: titleBarY))
            sepPath.line(to: NSPoint(x: frameRect.maxX - strokeW * 0.35, y: titleBarY))
            sepPath.lineWidth = max(0.85, strokeW * 0.85)
            sepPath.stroke()

            let bodyMinY = frameRect.minY + strokeW * 0.45
            let bodyMaxY = titleBarY - strokeW * 0.45
            let bodyH = max(2.0, bodyMaxY - bodyMinY)
            let promptMidY = bodyMinY + bodyH * 0.50
            let chevHalfH = bodyH * 0.23
            let chevLeftX = frameRect.minX + frameRect.width * 0.22
            let chevTipX = frameRect.minX + frameRect.width * 0.42

            let promptPath = NSBezierPath()
            promptPath.move(to: NSPoint(x: chevLeftX, y: promptMidY + chevHalfH))
            promptPath.line(to: NSPoint(x: chevTipX, y: promptMidY))
            promptPath.line(to: NSPoint(x: chevLeftX, y: promptMidY - chevHalfH))

            let underLeftX = frameRect.minX + frameRect.width * 0.51
            let underRightX = frameRect.minX + frameRect.width * 0.76
            let underY = promptMidY - chevHalfH * 0.82
            promptPath.move(to: NSPoint(x: underLeftX, y: underY))
            promptPath.line(to: NSPoint(x: underRightX, y: underY))

            promptPath.lineWidth = max(0.95, strokeW * 0.92)
            promptPath.lineCapStyle = .round
            promptPath.lineJoinStyle = .round
            promptPath.stroke()
            return true
        }
        img.isTemplate = true
        cacheLock.lock()
        if let existing = cache[key] {
            cacheLock.unlock()
            return existing
        }
        cache[key] = img
        cacheLock.unlock()
        return img
    }
}


/// Single source of truth for SSH status dots, icons, and grouped environment menus.
enum SshEnvironmentVisuals {
    static func statusDotChar(for state: SshHostState) -> String {
        switch state {
        case .online, .authExpired:
            return "●"
        case .offlineRecent, .historicalOnly:
            return "○"
        }
    }

    static func isStatusDotFilled(for state: SshHostState) -> Bool {
        state == .online || state == .authExpired
    }

    static func statusDotColor(for state: SshHostState) -> NSColor {
        NSColor(name: nil) { appearance in
            statusDotColor(for: state, appearance: appearance)
        }
    }

    static func statusDotColor(for state: SshHostState, appearance: NSAppearance) -> NSColor {
        let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        switch state {
        case .online:
            return isDark
                ? NSColor(srgbRed: 74/255, green: 222/255, blue: 128/255, alpha: 0.96)
                : NSColor(srgbRed: 22/255, green: 163/255, blue: 74/255, alpha: 0.94)
        case .authExpired:
            return isDark
                ? NSColor(srgbRed: 251/255, green: 191/255, blue: 36/255, alpha: 1.0)
                : NSColor(srgbRed: 217/255, green: 119/255, blue: 6/255, alpha: 1.0)
        case .offlineRecent, .historicalOnly:
            return isDark
                ? NSColor(srgbRed: 142/255, green: 142/255, blue: 147/255, alpha: 0.90)
                : NSColor(srgbRed: 156/255, green: 163/255, blue: 175/255, alpha: 1.0)
        }
    }

    static func leadingIcon(for kind: EnvironmentContextPill.Item.Kind, pointSize: CGFloat = 12) -> NSImage? {
        switch kind {
        case .all:
            let img = NSImage(systemSymbolName: "square.3.layers.3d", accessibilityDescription: nil)?
                .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: pointSize, weight: .medium))
            img?.isTemplate = true
            return img
        case .local:
            let img = NSImage(systemSymbolName: "laptopcomputer", accessibilityDescription: nil)?
                .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: pointSize, weight: .medium))
            img?.isTemplate = true
            return img
        case .ssh:
            return SshTerminalIcon.image(pointSize: pointSize)
        }
    }

    static func makeMenuItem(
        for item: EnvironmentContextPill.Item,
        fontSize: CGFloat = 13,
        tabStopLocation: CGFloat? = nil
    ) -> NSMenuItem {
        let cleanTitle: String
        switch item.kind {
        case .all:
            let raw = item.hostLabel.trimmingCharacters(in: .whitespacesAndNewlines)
            cleanTitle = raw.isEmpty ? L10n.t("ssh.scope.all", fallback: "全部") : raw
        case .local:
            let raw = item.hostLabel.trimmingCharacters(in: .whitespacesAndNewlines)
            cleanTitle = raw.isEmpty ? L10n.t("ssh.scope.local", fallback: "本机") : raw
        case .ssh:
            let cleaned = SshEnvironmentResolver.displayHostLabel(item.hostLabel, masked: AccountIdentity.isPrivacyMaskEnabled)
            cleanTitle = cleaned.isEmpty ? L10n.t("ssh.remote_fallback", fallback: "远端") : cleaned
        }

        let menuItem = NSMenuItem(title: cleanTitle, action: nil, keyEquivalent: "")
        menuItem.representedObject = item.id
        menuItem.isEnabled = true
        menuItem.toolTip = nil
        menuItem.image = leadingIcon(for: item.kind, pointSize: 12)

        let font = NSFont.menuFont(ofSize: fontSize)
        let secondaryFont = NSFont.monospacedDigitSystemFont(ofSize: max(11, fontSize - 1.5), weight: .regular)
        let dotFont = NSFont.systemFont(ofSize: 8.5, weight: .bold)

        let attr = NSMutableAttributedString()
        if item.kind == .ssh {
            attr.append(NSAttributedString(
                string: "\(statusDotChar(for: item.state)) ",
                attributes: [
                    .foregroundColor: statusDotColor(for: item.state),
                    .font: dotFont,
                    .baselineOffset: 1.0
                ]
            ))
        }

        let primaryColor: NSColor = (item.kind == .ssh && item.state.isOfflineLike)
            ? .secondaryLabelColor
            : .labelColor
        var rowPrimary = cleanTitle
        if item.kind == .ssh {
            if item.state != .online {
                rowPrimary += " · \(item.state.localizedStateLabel)"
            } else if let email = item.email?.trimmingCharacters(in: .whitespacesAndNewlines), !email.isEmpty {
                let shownEmail = AccountIdentity.displayEmail(email, masked: AccountIdentity.isPrivacyMaskEnabled)
                let displayEmail = shownEmail.count > 22 ? String(shownEmail.prefix(20)) + "…" : shownEmail
                rowPrimary += " · \(displayEmail)"
            }
        }
        attr.append(NSAttributedString(string: rowPrimary, attributes: [
            .foregroundColor: primaryColor,
            .font: font
        ]))

        let secondary = item.secondaryText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !secondary.isEmpty {
            let resolvedTabX = tabStopLocation ?? 186
            let para = NSMutableParagraphStyle()
            para.tabStops = [NSTextTab(textAlignment: .right, location: resolvedTabX)]
            attr.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: attr.length))
            attr.append(NSAttributedString(string: "\t\(secondary)", attributes: [
                .foregroundColor: NSColor.secondaryLabelColor,
                .font: secondaryFont
            ]))
            attr.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: attr.length))
        }

        menuItem.attributedTitle = attr
        return menuItem
    }

    static func buildGroupedMenu(
        items: [EnvironmentContextPill.Item],
        fontSize: CGFloat = 13,
        minimumWidth: CGFloat = 188
    ) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false

        let menuFont = NSFont.menuFont(ofSize: fontSize)
        let secondaryFont = NSFont.monospacedDigitSystemFont(ofSize: max(11, fontSize - 1.5), weight: .regular)
        var maxPrimaryW: CGFloat = 0
        var maxSecondaryW: CGFloat = 0
        for item in items {
            let primaryStr: String
            switch item.kind {
            case .all, .local:
                primaryStr = item.hostLabel
            case .ssh:
                let cleaned = SshEnvironmentResolver.displayHostLabel(item.hostLabel, masked: AccountIdentity.isPrivacyMaskEnabled)
                let base = cleaned.isEmpty ? L10n.t("ssh.remote_fallback", fallback: "远端") : cleaned
                if item.state != .online {
                    primaryStr = "● \(base) · \(item.state.localizedStateLabel)"
                } else if let email = item.email, !email.isEmpty {
                    let shownEmail = AccountIdentity.displayEmail(email, masked: AccountIdentity.isPrivacyMaskEnabled)
                    let shortEmail = shownEmail.count > 22 ? String(shownEmail.prefix(20)) + "…" : shownEmail
                    primaryStr = "● \(base) · \(shortEmail)"
                } else {
                    primaryStr = "● \(base)"
                }
            }
            maxPrimaryW = max(maxPrimaryW, ceil((primaryStr as NSString).size(withAttributes: [.font: menuFont]).width))
            if let sec = item.secondaryText, !sec.isEmpty {
                maxSecondaryW = max(maxSecondaryW, ceil((sec as NSString).size(withAttributes: [.font: secondaryFont]).width))
            }
        }
        let hasSecondary = maxSecondaryW > 0
        let tabStopLocation: CGFloat? = hasSecondary
            ? min(380, max(260, ceil(maxPrimaryW + max(56, maxSecondaryW + 24))))
            : nil
        if let tabStopLocation {
            menu.minimumWidth = max(minimumWidth, tabStopLocation + 38)
        } else {
            menu.minimumWidth = max(minimumWidth, maxPrimaryW + 56)
        }

        let baseGroup = items.filter { $0.kind == .all || $0.kind == .local }
        let onlineSshGroup = items.filter { $0.kind == .ssh && $0.state.isOnlineOrAuthExpired }
        let offlineSshGroup = items.filter { $0.kind == .ssh && $0.state.isOfflineLike }

        for item in baseGroup {
            menu.addItem(makeMenuItem(for: item, fontSize: fontSize, tabStopLocation: tabStopLocation))
        }

        if !onlineSshGroup.isEmpty {
            if !menu.items.isEmpty {
                menu.addItem(.separator())
            }
            menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("ssh.picker.group.online", fallback: "在线 SSH")))
            for item in onlineSshGroup {
                menu.addItem(makeMenuItem(for: item, fontSize: fontSize, tabStopLocation: tabStopLocation))
            }
        }

        if !offlineSshGroup.isEmpty {
            if !menu.items.isEmpty {
                menu.addItem(.separator())
            }
            menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("ssh.picker.group.offline", fallback: "离线 / 历史 SSH")))
            for item in offlineSshGroup {
                menu.addItem(makeMenuItem(for: item, fontSize: fontSize, tabStopLocation: tabStopLocation))
            }
        }

        return menu
    }
}


final class SshHostTagBadge: NSView {
    enum Scale {
        case regular
        case compact

        var height: CGFloat { self == .regular ? 19.0 : 17.0 }
        var cornerRadius: CGFloat { self == .regular ? 5.5 : 4.5 }
        var dotSize: CGFloat { 5.5 }
        var iconSize: CGFloat { self == .regular ? 11.5 : 10.5 }
        var fontSize: CGFloat { 10.5 }
        var leadingPad: CGFloat { self == .regular ? 6.0 : 5.5 }
        var trailingPad: CGFloat { self == .regular ? 6.5 : 5.5 }
        var dotToIconGap: CGFloat { self == .regular ? 4.5 : 4.0 }
        var iconToTextGap: CGFloat { self == .regular ? 3.5 : 3.0 }
    }

    override var allowsVibrancy: Bool { false }
    let scale: Scale
    let label = text("", size: 10.5, weight: .medium)
    var showStatusDot: Bool {
        didSet {
            guard oldValue != showStatusDot else { return }
            labelLeadingConstraint.constant = leadingContentInset
            invalidateIntrinsicContentSize()
            needsDisplay = true
        }
    }
    private(set) var hostLabel: String = ""
    private(set) var state: SshHostState = .online
    private(set) var windowCount: Int = 1
    private(set) var extraCount: Int = 0
    private var labelLeadingConstraint: NSLayoutConstraint!

    private var leadingContentInset: CGFloat {
        let dotPart: CGFloat = showStatusDot ? (scale.dotSize + scale.dotToIconGap) : 0
        return scale.leadingPad + dotPart + scale.iconSize + scale.iconToTextGap
    }

    init(scale: Scale = .regular, showStatusDot: Bool = true) {
        self.scale = scale
        self.showStatusDot = showStatusDot
        super.init(frame: .zero)
        label.setAccessibilityElement(false)
        label.font = .systemFont(ofSize: scale.fontSize, weight: .medium)
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        label.allowsDefaultTighteningForTruncation = false
        addSubview(label)
        label.translatesAutoresizingMaskIntoConstraints = false
        labelLeadingConstraint = label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: leadingContentInset)
        NSLayoutConstraint.activate([
            labelLeadingConstraint,
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -scale.trailingPad),
            label.centerYAnchor.constraint(equalTo: centerYAnchor),
            heightAnchor.constraint(equalToConstant: scale.height)
        ])
        label.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(720), for: .horizontal)
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(NSLayoutConstraint.Priority(720), for: .horizontal)
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
        update(hostLabel: "", state: .online, windowCount: 1, extraCount: 0, showStatusDot: showStatusDot)
    }

    convenience init(
        hostLabel: String,
        environmentId: String? = nil,
        state: SshHostState = .online,
        windowCount: Int = 1,
        extraCount: Int = 0,
        scale: Scale = .regular,
        showStatusDot: Bool = true,
        masked: Bool = AccountIdentity.isPrivacyMaskEnabled
    ) {
        self.init(scale: scale, showStatusDot: showStatusDot)
        update(
            hostLabel: hostLabel,
            environmentId: environmentId,
            state: state,
            windowCount: windowCount,
            extraCount: extraCount,
            showStatusDot: showStatusDot,
            masked: masked
        )
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func update(
        hostLabel: String,
        environmentId: String? = nil,
        state: SshHostState = .online,
        windowCount: Int = 1,
        extraCount: Int = 0,
        showStatusDot: Bool? = nil,
        masked: Bool = AccountIdentity.isPrivacyMaskEnabled
    ) {
        if let showStatusDot, showStatusDot != self.showStatusDot {
            self.showStatusDot = showStatusDot
        }
        let resolvedHost = SshEnvironmentResolver.displayHostLabel(
            hostLabel,
            environmentId: environmentId,
            masked: masked
        )
        let clampedWindows = max(0, windowCount)
        let clampedExtra = max(0, extraCount)

        self.hostLabel = resolvedHost
        self.state = state
        self.windowCount = clampedWindows
        self.extraCount = clampedExtra

        let displayText = clampedExtra > 0 ? "\(resolvedHost) +\(clampedExtra)" : resolvedHost
        if label.stringValue != displayText {
            label.stringValue = displayText
        }
        applyResolvedColors()
        let maxVisualWidth: CGFloat = scale == .compact ? 160.0 : 220.0
        toolTip = intrinsicContentSize.width > maxVisualWidth ? resolvedHost : nil

        var a11yParts: [String] = []
        if clampedWindows > 1 {
            a11yParts.append(
                L10n.t(
                    "ssh.picker.tooltip_host_windows",
                    ["host": resolvedHost, "count": clampedWindows],
                    fallback: "\(resolvedHost) · \(clampedWindows) 个窗口"
                )
            )
        } else {
            a11yParts.append(resolvedHost)
        }
        if self.showStatusDot && state != .online {
            a11yParts.append(state.localizedStateLabel)
        }
        if clampedExtra > 0 {
            a11yParts.append("+\(clampedExtra)")
        }
        setAccessibilityLabel(a11yParts.joined(separator: " · "))
        invalidateIntrinsicContentSize()
        needsDisplay = true
    }

    override var intrinsicContentSize: NSSize {
        let width = leadingContentInset + ceil(label.intrinsicContentSize.width) + scale.trailingPad
        return NSSize(width: width, height: scale.height)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyResolvedColors()
        needsDisplay = true
    }

    private func applyResolvedColors() {
        let currentState = state
        let isMutedOffline = showStatusDot && currentState.isOfflineLike
        label.textColor = NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            if isMutedOffline {
                return isDark
                    ? NSColor(srgbRed: 152/255, green: 152/255, blue: 157/255, alpha: 1.0)
                    : NSColor(srgbRed: 107/255, green: 114/255, blue: 128/255, alpha: 1.0)
            }
            return isDark
                ? NSColor(srgbRed: 235/255, green: 235/255, blue: 240/255, alpha: 1.0)
                : NSColor(srgbRed: 55/255, green: 65/255, blue: 81/255, alpha: 1.0)
        }
    }

    override func draw(_ rect: NSRect) {
        guard bounds.width > 2 && bounds.height > 2 else { return }
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua

        let outerRect = bounds.insetBy(dx: 0.25, dy: 0.25)
        let cornerR = max(1.0, scale.cornerRadius - 0.25)
        let path = NSBezierPath(roundedRect: outerRect, xRadius: cornerR, yRadius: cornerR)

        let bgColor: NSColor = isDark
            ? NSColor.white.withAlphaComponent(0.08)
            : NSColor(srgbRed: 243/255, green: 244/255, blue: 246/255, alpha: 1.0)
        bgColor.setFill()
        path.fill()

        let borderColor: NSColor
        if showStatusDot && state == .authExpired {
            borderColor = isDark
                ? NSColor(srgbRed: 251/255, green: 191/255, blue: 36/255, alpha: 0.45)
                : NSColor(srgbRed: 217/255, green: 119/255, blue: 6/255, alpha: 0.42)
        } else {
            borderColor = isDark
                ? NSColor.white.withAlphaComponent(0.12)
                : NSColor.black.withAlphaComponent(0.085)
        }
        borderColor.setStroke()
        path.lineWidth = 0.5
        path.stroke()

        // Unified status dot (5.5pt): solid for online/authExpired, hollow ○ for offlineRecent/historicalOnly
        if showStatusDot {
            let dotColor = SshEnvironmentVisuals.statusDotColor(for: state, appearance: effectiveAppearance)
            let dotRect = NSRect(
                x: scale.leadingPad,
                y: (bounds.height - scale.dotSize) * 0.5,
                width: scale.dotSize,
                height: scale.dotSize
            )
            if SshEnvironmentVisuals.isStatusDotFilled(for: state) {
                dotColor.setFill()
                NSBezierPath(ovalIn: dotRect).fill()
            } else {
                dotColor.setStroke()
                let ring = NSBezierPath(ovalIn: dotRect.insetBy(dx: 0.65, dy: 0.65))
                ring.lineWidth = 1.15
                ring.stroke()
            }
        }

        // Vector terminal icon (SshTerminalIcon)
        let iconX = showStatusDot ? (scale.leadingPad + scale.dotSize + scale.dotToIconGap) : scale.leadingPad
        let iconRect = NSRect(
            x: iconX,
            y: (bounds.height - scale.iconSize) * 0.5,
            width: scale.iconSize,
            height: scale.iconSize
        )
        let iconTint: NSColor
        if showStatusDot && state.isOfflineLike {
            iconTint = isDark
                ? NSColor(srgbRed: 142/255, green: 142/255, blue: 147/255, alpha: 0.95)
                : NSColor(srgbRed: 107/255, green: 114/255, blue: 128/255, alpha: 0.95)
        } else {
            iconTint = isDark
                ? NSColor(white: 0.78, alpha: 1.0)
                : NSColor(srgbRed: 75/255, green: 85/255, blue: 99/255, alpha: 1.0)
        }
        let iconImg = SshTerminalIcon.image(pointSize: scale.iconSize)
        if let cg = NSGraphicsContext.current?.cgContext {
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
            iconTint.setFill()
            cg.fill(iconRect)
            cg.endTransparencyLayer()
            cg.restoreGState()
        }
    }
}
