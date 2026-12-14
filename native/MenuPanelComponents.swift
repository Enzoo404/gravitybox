import Cocoa

/// 状态栏弹出卡片：固定宽度的纵向信息卡，直接展示当前账号与各家族配额。
/// 只使用语义色与透明背景，叠加在系统菜单毛玻璃材质上，浅色/深色外观自动适配。
final class MenuMeterBar: NSView {
    private let motion = DesignMotion()
    private var displayedFraction: CGFloat = 0
    var fraction: CGFloat? {
        didSet {
            guard oldValue != fraction else { return }
            guard let target = fraction, target > 0 else {
                motion.cancel()
                displayedFraction = 0
                needsDisplay = true
                return
            }
            let clamped = min(1, max(0, target))
            motion.animate(in: self, from: displayedFraction, to: clamped, curve: .sweep, threshold: 0.005) { [weak self] val in
                self?.displayedFraction = val
                self?.needsDisplay = true
            }
        }
    }
    var tint: NSColor = Design.blue { didSet { needsDisplay = true } }
    override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: 6) }
    override var isOpaque: Bool { false }
    override var allowsVibrancy: Bool { false }
    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let radius = bounds.height / 2
        let track = NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius)
        NSColor.labelColor.withAlphaComponent(isDark ? 0.16 : 0.10).setFill(); track.fill()

        guard let fraction, fraction > 0 else { return }
        let effective = displayedFraction > 0 ? displayedFraction : min(1, fraction)
        let width = max(bounds.height, bounds.width * min(1, effective))
        NSGraphicsContext.current?.saveGraphicsState(); track.addClip()
        let fillRect = NSRect(x: 0, y: 0, width: width, height: bounds.height)
        let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius)
        if let grad = NSGradient(starting: tint.withAlphaComponent(0.78), ending: tint) {
            grad.draw(in: fillPath, angle: 0)
        } else {
            tint.setFill(); fillPath.fill()
        }
        let highlightRect = NSRect(x: 0, y: bounds.height * 0.52, width: width, height: bounds.height * 0.42)
        NSColor.white.withAlphaComponent(isDark ? 0.14 : 0.22).setFill()
        NSBezierPath(roundedRect: highlightRect, xRadius: radius, yRadius: radius).fill()
        NSGraphicsContext.current?.restoreGraphicsState()
    }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); needsDisplay = true }
    deinit { motion.cancel() }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { motion.cancel() }
    }
}

/// 菜单卡片与面板共用的配额展示辅助。
enum MenuQuotaHelpers {
    /// "4 小时 13 分钟后重置" -> "4小时13分后重置"，菜单内保持一行。
    static func compactReset(_ raw: String) -> String {
        let converted = InterfaceText.countdown(raw)
        if L10n.shared.isEnglish {
            return converted
        }
        return converted
            .replacingOccurrences(of: "分钟", with: "分")
            .replacingOccurrences(of: " ", with: "")
            .replacingOccurrences(of: "·", with: " · ")
    }

    static func groupHeader(_ title: String, brands: [String], fontSize: CGFloat = 11.5, iconSize: CGFloat = 13, spacing: CGFloat = 5) -> NSView {
        var views: [NSView] = brands.compactMap { brand in
            guard let image = ModelIcons.image(brand) else { return nil }
            let icon = NSImageView(image: image)
            icon.imageScaling = .scaleProportionallyUpOrDown
            icon.contentTintColor = ModelIcons.tintColor(for: image)
            icon.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([icon.widthAnchor.constraint(equalToConstant: iconSize), icon.heightAnchor.constraint(equalToConstant: iconSize)])
            icon.setAccessibilityElement(false)
            return icon
        }
        if views.isEmpty, let fallback = ModelIcons.fallbackIcon(size: iconSize) {
            let icon = NSImageView(image: fallback)
            icon.imageScaling = .scaleProportionallyUpOrDown
            icon.contentTintColor = .secondaryLabelColor
            icon.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([icon.widthAnchor.constraint(equalToConstant: iconSize), icon.heightAnchor.constraint(equalToConstant: iconSize)])
            icon.setAccessibilityElement(false)
            views.append(icon)
        }
        let lbl = text(title, size: fontSize, weight: .semibold, color: .secondaryLabelColor)
        lbl.alignment = .left
        views.append(lbl)
        let row = horizontal(views, spacing: spacing)
        row.alignment = .centerY
        return row
    }
}

/// 单个配额窗口：标题 + 重置时间 + 百分比，下方一条细进度条。
final class MenuMeterRow: NSView {
    override var allowsVibrancy: Bool { false }
    let titleLabel = text("", size: 12, color: .labelColor)
    let resetLabel = text("", size: 10.5, color: .secondaryLabelColor)
    let valueLabel = text("", size: 12, weight: .semibold, color: .labelColor)
    let bar = MenuMeterBar()
    private(set) var lastAppliedKey = ""

    init(title: String) {
        super.init(frame: .zero)
        titleLabel.stringValue = title
        titleLabel.alignment = .left
        if let cell = titleLabel.cell as? NSTextFieldCell { cell.lineBreakMode = .byTruncatingTail }
        valueLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        valueLabel.alignment = .right
        resetLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        resetLabel.alignment = .right
        resetLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        valueLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        resetLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let top = horizontal([titleLabel, flexibleSpace(), resetLabel, valueLabel], spacing: 6)
        top.alignment = .firstBaseline
        top.detachesHiddenViews = true
        let stack = vertical([top, bar], spacing: 4)
        stack.alignment = .leading
        addSubview(stack); pin(stack, to: self)
        fillWidth(top, in: stack); fillWidth(bar, in: stack)
        bar.heightAnchor.constraint(equalToConstant: 6).isActive = true
        valueLabel.widthAnchor.constraint(greaterThanOrEqualToConstant: 38).isActive = true
        setAccessibilityElement(true); setAccessibilityRole(.progressIndicator)
    }
    required init?(coder: NSCoder) { fatalError() }

    private var healthyTint: NSColor {
        Design.blue
    }

    /// percentage == nil 时只画灰色空轨道，并显示占位文字（未知 / 不可用 / 已过期）。
    var accessibilityGroupName = ""
    func apply(percentage: Int?, placeholder: String, reset: String, stale: Bool) {
        let compactReset = MenuQuotaHelpers.compactReset(reset)
        let titleEmpty = titleLabel.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if titleLabel.isHidden != titleEmpty { titleLabel.isHidden = titleEmpty }
        let key = "\(titleLabel.stringValue)|\(percentage.map(String.init) ?? "nil")|\(placeholder)|\(compactReset)|\(stale)"
        guard key != lastAppliedKey else { return }
        lastAppliedKey = key
        if resetLabel.stringValue != compactReset { resetLabel.stringValue = compactReset }
        if resetLabel.isHidden != compactReset.isEmpty { resetLabel.isHidden = compactReset.isEmpty }
        if let percentage {
            let value = max(0, min(100, percentage))
            valueLabel.stringValue = "\(value)%"
            let baseTint: NSColor
            if value <= 10 {
                baseTint = accessibleDangerColor()
            } else if value <= 30 {
                baseTint = accessibleWarningColor()
            } else {
                baseTint = healthyTint
            }
            bar.tint = stale ? Design.dynamicAlpha(baseTint, 0.45) : baseTint
            bar.fraction = CGFloat(value) / 100
            valueLabel.textColor = value <= 10 ? accessibleDangerColor() : value <= 30 ? accessibleWarningColor() : .labelColor
            resetLabel.textColor = stale ? accessibleWarningColor() : .secondaryLabelColor
            setAccessibilityValue(NSNumber(value: value))
        } else {
            valueLabel.stringValue = placeholder
            valueLabel.textColor = .secondaryLabelColor
            bar.fraction = nil
            bar.tint = healthyTint
            resetLabel.textColor = .secondaryLabelColor
            setAccessibilityValue(nil)
        }
        let sep = L10n.shared.isEnglish ? ", " : "，"
        setAccessibilityLabel([accessibilityGroupName, titleLabel.stringValue, valueLabel.stringValue, compactReset].filter { !$0.isEmpty }.joined(separator: sep))
    }
}

// MARK: - Three-Tab Native Menu Panel ("用量｜配额｜账号", 424pt Popover)

final class MenuSegmentedTabsView: NSView {
    enum Style {
        case primaryTabs
        case secondaryRange
        case compactToggle
    }

    override var allowsVibrancy: Bool { false }
    let items: [String]
    let style: Style
    var onSelect: ((Int) -> Void)?
    private var buttons: [SegmentItemButton] = []
    private(set) var selectedIndex: Int = 0
    private var slidePosition: CGFloat = 0
    private let slideMotion = DesignMotion()

    final class SegmentItemButton: NSButton {
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override func becomeFirstResponder() -> Bool { let result = super.becomeFirstResponder(); needsDisplay = true; return result }
        override func resignFirstResponder() -> Bool { let result = super.resignFirstResponder(); needsDisplay = true; return result }
        override var allowsVibrancy: Bool { false }
        let index: Int
        let barStyle: Style
        weak var owner: MenuSegmentedTabsView?
        var isSelectedSegment = false { didSet { if oldValue != isSelectedSegment { needsDisplay = true } } }
        private var hoverTracking: NSTrackingArea?
        var hovered = false { didSet { if oldValue != hovered { needsDisplay = true } } }

        init(title: String, index: Int, style: Style, owner: MenuSegmentedTabsView, action: Selector) {
            self.index = index
            self.barStyle = style
            self.owner = owner
            super.init(frame: .zero)
            self.title = title
            self.target = owner
            self.action = action
            bezelStyle = .inline
            isBordered = false
            focusRingType = .none
            setButtonType(.momentaryChange)
            setAccessibilityElement(true)
            setAccessibilityRole(.radioButton)
            setAccessibilityLabel(title)
        }
        required init?(coder: NSCoder) { fatalError() }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            if let area = hoverTracking { removeTrackingArea(area) }
            let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
            hoverTracking = area
            addTrackingArea(area)
        }
        override func mouseEntered(with event: NSEvent) { if isEnabled { hovered = true } }
        override func mouseExited(with event: NSEvent) { hovered = false }
        override func keyDown(with event: NSEvent) {
            if event.keyCode == 123 {
                owner?.moveSelection(by: -1)
            } else if event.keyCode == 124 {
                owner?.moveSelection(by: 1)
            } else {
                super.keyDown(with: event)
            }
        }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            needsDisplay = true
        }

        override func draw(_ dirtyRect: NSRect) {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let radius: CGFloat = barStyle == .primaryTabs ? 8 : (barStyle == .secondaryRange ? 7.5 : 6)
            let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
            let path = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)

            if !isSelectedSegment && hovered {
                (isDark ? NSColor.white.withAlphaComponent(0.065) : NSColor.black.withAlphaComponent(0.042)).setFill()
                path.fill()
            }

            let fontSize: CGFloat = barStyle == .primaryTabs ? 12.5 : (barStyle == .secondaryRange ? 11.5 : 11)
            let weight: NSFont.Weight = isSelectedSegment ? .semibold : .medium
            let fg: NSColor
            if isSelectedSegment {
                switch barStyle {
                case .primaryTabs:
                    fg = .labelColor
                case .secondaryRange, .compactToggle:
                    fg = Design.menuSegmentAccent
                }
            } else {
                fg = hovered ? .labelColor : Design.secondary
            }

            let pStyle = NSMutableParagraphStyle()
            pStyle.alignment = .center
            pStyle.lineBreakMode = .byTruncatingTail
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: fontSize, weight: weight),
                .foregroundColor: fg,
                .paragraphStyle: pStyle
            ]
            let sz = (title as NSString).size(withAttributes: attrs)
            let drawRect = NSRect(x: 2, y: (bounds.height - sz.height) / 2, width: max(0, bounds.width - 4), height: sz.height)
            (title as NSString).draw(in: drawRect, withAttributes: attrs)

            if window?.firstResponder === self {
                Design.blue.setStroke()
                path.lineWidth = 1.5
                path.stroke()
            }
        }
    }

    init(items: [String], style: Style = .primaryTabs, selected: Int = 0, accessibilityLabel: String) {
        self.items = items
        self.style = style
        let initial = max(0, min(items.count - 1, selected))
        self.selectedIndex = initial
        self.slidePosition = CGFloat(initial)
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        let barHeight: CGFloat = style == .primaryTabs ? 32 : (style == .secondaryRange ? 28 : 24)
        heightAnchor.constraint(equalToConstant: barHeight).isActive = true

        let stack = NSStackView()
        stack.orientation = .horizontal
        stack.distribution = style == .compactToggle ? .fillProportionally : .fillEqually
        stack.spacing = 3
        for (idx, item) in items.enumerated() {
            let btn = SegmentItemButton(title: item, index: idx, style: style, owner: self, action: #selector(segmentPressed(_:)))
            btn.isSelectedSegment = (idx == self.selectedIndex)
            btn.setAccessibilityValue(idx == self.selectedIndex ? 1 : 0)
            if style == .compactToggle {
                btn.translatesAutoresizingMaskIntoConstraints = false
                let titleWidth = (item as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 11.5, weight: .medium)]).width
                btn.widthAnchor.constraint(greaterThanOrEqualToConstant: max(48, ceil(titleWidth) + 14)).isActive = true
            }
            buttons.append(btn)
            stack.addArrangedSubview(btn)
            btn.heightAnchor.constraint(equalToConstant: barHeight - 6).isActive = true
        }
        addSubview(stack)
        pin(stack, to: self, inset: 3)
        setAccessibilityElement(false)
        setAccessibilityRole(.tabGroup)
        setAccessibilityLabel(accessibilityLabel)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func accessibilityChildren() -> [Any]? {
        buttons
    }

    override func layout() {
        super.layout()
        needsDisplay = true
    }

    deinit { slideMotion.cancel() }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { slideMotion.cancel() }
    }

    func setSelected(_ index: Int) {
        let clamped = max(0, min(items.count - 1, index))
        selectedIndex = clamped
        for (idx, btn) in buttons.enumerated() {
            btn.isSelectedSegment = (idx == clamped)
            btn.setAccessibilityValue(idx == clamped ? 1 : 0)
        }
        let target = CGFloat(clamped)
        slideMotion.animate(in: self, from: slidePosition, to: target, curve: .spring, threshold: 0.01) { [weak self] pos in
            self?.slidePosition = pos
            self?.needsDisplay = true
        }
    }

    @objc private func segmentPressed(_ sender: SegmentItemButton) {
        guard sender.index != selectedIndex else { return }
        setSelected(sender.index)
        onSelect?(sender.index)
    }

    func moveSelection(by delta: Int) {
        guard !buttons.isEmpty else { return }
        let next = max(0, min(buttons.count - 1, selectedIndex + delta))
        let targetBtn = buttons[next]
        window?.makeFirstResponder(targetBtn)
        if next != selectedIndex {
            setSelected(next)
            onSelect?(next)
        }
    }

    private func interpolatedThumbRect() -> NSRect {
        guard !buttons.isEmpty else { return .zero }
        let lowIdx = max(0, min(buttons.count - 1, Int(floor(slidePosition))))
        let highIdx = max(0, min(buttons.count - 1, Int(ceil(slidePosition))))
        let frac = max(0, min(1, slidePosition - CGFloat(lowIdx)))
        let r1 = convert(buttons[lowIdx].bounds, from: buttons[lowIdx])
        let r2 = convert(buttons[highIdx].bounds, from: buttons[highIdx])
        if r1.width <= 1 {
            let inset: CGFloat = 3
            let spacing: CGFloat = 3
            let count = CGFloat(max(1, items.count))
            let totalW = max(0, bounds.width - inset * 2 - spacing * (count - 1))
            let itemW = totalW / count
            let x = inset + slidePosition * (itemW + spacing)
            return NSRect(x: x, y: inset, width: itemW, height: max(0, bounds.height - inset * 2))
        }
        return NSRect(
            x: r1.origin.x + (r2.origin.x - r1.origin.x) * frac,
            y: r1.origin.y + (r2.origin.y - r1.origin.y) * frac,
            width: r1.width + (r2.width - r1.width) * frac,
            height: r1.height + (r2.height - r1.height) * frac
        )
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        // Only primaryTabs uses a recessed glass track; secondaryRange & compactToggle float cleanly as frameless filter chips.
        if style == .primaryTabs {
            let radius: CGFloat = 10
            let trackRect = bounds.insetBy(dx: 0.5, dy: 0.5)
            let path = NSBezierPath(roundedRect: trackRect, xRadius: radius, yRadius: radius)
            let bg = isDark ? NSColor.white.withAlphaComponent(0.06) : NSColor.black.withAlphaComponent(0.048)
            bg.setFill()
            path.fill()
            (isDark ? NSColor.white.withAlphaComponent(0.06) : NSColor.black.withAlphaComponent(0.04)).setStroke()
            path.lineWidth = 0.65
            path.stroke()
        }

        let thumbRect = interpolatedThumbRect().insetBy(dx: 0.5, dy: 0.5)
        guard thumbRect.width > 1 && thumbRect.height > 1 else { return }
        let thumbRadius: CGFloat = style == .primaryTabs ? 8 : (style == .secondaryRange ? 7.5 : 6)
        let thumbPath = NSBezierPath(roundedRect: thumbRect, xRadius: thumbRadius, yRadius: thumbRadius)

        switch style {
        case .primaryTabs:
            NSGraphicsContext.saveGraphicsState()
            let thumbShadow = NSShadow()
            thumbShadow.shadowColor = isDark
                ? NSColor.black.withAlphaComponent(0.36)
                : NSColor(srgbRed: 0.05, green: 0.08, blue: 0.18, alpha: 0.11)
            thumbShadow.shadowOffset = NSSize(width: 0, height: -1.0)
            thumbShadow.shadowBlurRadius = 3.5
            thumbShadow.set()

            let fill = isDark ? NSColor.white.withAlphaComponent(0.14) : NSColor.white.withAlphaComponent(0.94)
            fill.setFill()
            thumbPath.fill()
            NSGraphicsContext.restoreGraphicsState()

            (isDark ? NSColor.white.withAlphaComponent(0.14) : NSColor.black.withAlphaComponent(0.055)).setStroke()
            thumbPath.lineWidth = 0.75
            thumbPath.stroke()

            Design.drawSpecularBevel(in: thumbRect, cornerRadius: thumbRadius, isDark: isDark)
        case .secondaryRange:
            let fill = isDark
                ? Design.blue.withAlphaComponent(0.22)
                : Design.blue.withAlphaComponent(0.105)
            fill.setFill()
            thumbPath.fill()
            let stroke = isDark
                ? Design.activeBlue.withAlphaComponent(0.36)
                : Design.blue.withAlphaComponent(0.22)
            stroke.setStroke()
            thumbPath.lineWidth = 0.75
            thumbPath.stroke()
            Design.drawSpecularBevel(in: thumbRect, cornerRadius: thumbRadius, isDark: isDark)
        case .compactToggle:
            Design.blue.withAlphaComponent(isDark ? 0.22 : 0.11).setFill()
            thumbPath.fill()
        }
    }
}

final class MenuMetricTileView: NSView {
    override var allowsVibrancy: Bool { false }
    let metricKey: String
    let iconView: NSImageView
    let titleLabel: NSTextField
    let statusBadge: PillBadge
    let valueLabel: NSTextField

    init(key: String, title: String) {
        self.metricKey = key
        self.titleLabel = text(title, size: 11.5, weight: .medium, color: Design.secondary)
        self.statusBadge = pillBadge("", color: accessibleWarningColor())
        self.valueLabel = text("—", size: 20, weight: .bold, color: Design.text)

        let iconName: String
        switch key {
        case "tokens":
            iconName = "sparkles"
        case "requests":
            iconName = "paperplane.fill"
        case "cost":
            iconName = "dollarsign.circle.fill"
        case "cache":
            iconName = "bolt.badge.clock.fill"
        default:
            iconName = "chart.xyaxis.line"
        }
        let iconTint = NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.white.withAlphaComponent(0.58)
                : NSColor.labelColor.withAlphaComponent(0.50)
        }
        let iv = NSImageView()
        iv.image = NSImage(systemSymbolName: iconName, accessibilityDescription: nil)
        iv.contentTintColor = iconTint
        iv.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold)
        iv.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            iv.widthAnchor.constraint(equalToConstant: 13),
            iv.heightAnchor.constraint(equalToConstant: 13)
        ])
        iv.setAccessibilityElement(false)
        self.iconView = iv

        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 55).isActive = true

        valueLabel.font = .monospacedDigitSystemFont(ofSize: 20, weight: .bold)
        valueLabel.lineBreakMode = .byTruncatingTail
        valueLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        statusBadge.label.font = .systemFont(ofSize: 9.5, weight: .semibold)
        statusBadge.isHidden = true
        statusBadge.setContentHuggingPriority(.required, for: .horizontal)
        statusBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        statusBadge.setAccessibilityElement(false)

        let topRow = horizontal([titleLabel, flexibleSpace(), statusBadge], spacing: 4.5)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        let stack = vertical([topRow, valueLabel], spacing: 3.5)
        stack.alignment = .leading
        fillWidth(topRow, in: stack)
        fillWidth(valueLabel, in: stack)
        addSubview(stack)
        stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor)
        ])
        titleLabel.setAccessibilityElement(false)
        valueLabel.setAccessibilityElement(false)
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        refreshAccessibility()
    }
    required init?(coder: NSCoder) { fatalError() }

    func setValueText(
        _ text: String,
        warning: Bool = false,
        badgeText: String? = nil,
        badgeTint: NSColor = accessibleWarningColor()
    ) {
        if valueLabel.stringValue != text {
            valueLabel.stringValue = text
        }
        valueLabel.textColor = warning ? accessibleWarningColor() : Design.text
        let cleanBadge = (badgeText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        statusBadge.isHidden = cleanBadge.isEmpty
        if !cleanBadge.isEmpty {
            if statusBadge.title != cleanBadge {
                statusBadge.title = cleanBadge
            }
            statusBadge.tint = badgeTint
        }
        refreshAccessibility()
    }

    func refreshAccessibility() {
        let sep = L10n.shared.isEnglish ? ", " : "，"
        let badgePart = (!statusBadge.isHidden && !statusBadge.title.isEmpty) ? " · \(statusBadge.title)" : ""
        setAccessibilityLabel("\(titleLabel.stringValue)\(badgePart)\(sep)\(valueLabel.stringValue)")
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = NSBezierPath(roundedRect: rect, xRadius: 11.5, yRadius: 11.5)
        Design.popoverCardBackground.setFill()
        path.fill()
        Design.popoverCardBorder.setStroke()
        path.lineWidth = 0.75
        path.stroke()
        Design.drawSpecularBevel(in: bounds, cornerRadius: 11.5, isDark: isDark)
    }
}

