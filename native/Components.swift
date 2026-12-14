import Cocoa
import QuartzCore

private final class CopyTextMenuItem: NSMenuItem {
    weak var label: NSTextField?
    var rawValue: String?
    init(label: NSTextField, value: String?, title: String) {
        self.label = label; self.rawValue = value
        super.init(title: title, action: #selector(copyText), keyEquivalent: "")
        target = self
    }
    required init(coder: NSCoder) { fatalError() }
    @objc func copyText() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(rawValue ?? label?.stringValue ?? "", forType: .string)
    }
}
func enableTextCopy(_ label: NSTextField, value: String? = nil, title: String? = nil) {
    let resolvedTitle = title ?? L10n.t("common.copy_full_content", fallback: "复制完整内容")
    if let existingMenu = label.menu,
       existingMenu.items.count == 1,
       let existingItem = existingMenu.items.first as? CopyTextMenuItem {
        existingItem.label = label
        existingItem.rawValue = value
        if existingItem.title != resolvedTitle {
            existingItem.title = resolvedTitle
        }
        return
    }
    let menu = NSMenu()
    menu.addItem(CopyTextMenuItem(label: label, value: value, title: resolvedTitle))
    label.menu = menu
}

func text(_ value: String, size: CGFloat = 13, weight: NSFont.Weight = .regular, color: NSColor = .labelColor, wrap: Bool = false) -> NSTextField {
    let label = wrap ? NSTextField(wrappingLabelWithString: value) : NSTextField(labelWithString: value)
    label.font = .systemFont(ofSize: size, weight: weight); label.textColor = color
    if wrap {
        label.maximumNumberOfLines = 0
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    }
    return label
}
func vertical(_ views: [NSView], spacing: CGFloat = 12) -> NSStackView {
    let stack = NSStackView(views: views); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = spacing
    return stack
}
func horizontal(_ views: [NSView], spacing: CGFloat = 10) -> NSStackView {
    let stack = NSStackView(views: views); stack.orientation = .horizontal; stack.alignment = .centerY; stack.spacing = spacing
    return stack
}
func flexibleSpace() -> NSView {
    let view = NSView(); view.setContentHuggingPriority(.defaultLow, for: .horizontal); return view
}
func pin(_ view: NSView, to parent: NSView, inset: CGFloat = 0) {
    view.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([view.leadingAnchor.constraint(equalTo: parent.leadingAnchor, constant: inset), view.trailingAnchor.constraint(equalTo: parent.trailingAnchor, constant: -inset), view.topAnchor.constraint(equalTo: parent.topAnchor, constant: inset), view.bottomAnchor.constraint(equalTo: parent.bottomAnchor, constant: -inset)])
}
func fillWidth(_ view: NSView, in stack: NSStackView) { view.translatesAutoresizingMaskIntoConstraints = false; view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
func symbol(_ name: String, size: CGFloat = 22, color: NSColor = .controlAccentColor) -> NSImageView {
    let view = NSImageView(image: NSImage(systemSymbolName: name, accessibilityDescription: nil) ?? NSImage(systemSymbolName: "square", accessibilityDescription: nil) ?? NSImage())
    view.setAccessibilityElement(false)
    view.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: size, weight: .regular); view.contentTintColor = color
    view.translatesAutoresizingMaskIntoConstraints = false; view.widthAnchor.constraint(equalToConstant: size + 4).isActive = true; view.heightAnchor.constraint(equalToConstant: size + 4).isActive = true
    return view
}
func button(_ title: String, target: AnyObject?, action: Selector) -> NSButton {
    let view = DesignButton(title: title, target: target, action: action)
    view.bezelStyle = .rounded; view.isBordered = false; view.font = .systemFont(ofSize: 12, weight: .medium)
    return view
}
func makePrivacyEyeButton(target: AnyObject?, action: Selector, symbolSize: CGFloat = 13.5, buttonSize: CGFloat = 24) -> DesignButton {
    let btn = DesignButton(title: "", target: target, action: action)
    btn.bezelStyle = .rounded
    btn.isBordered = false
    btn.isQuietAccessory = true
    btn.hidesQuietHoverBackground = true
    btn.preferredIconButtonSize = buttonSize
    btn.imagePosition = .imageOnly
    btn.controlSize = .small
    btn.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
        btn.widthAnchor.constraint(equalToConstant: buttonSize),
        btn.heightAnchor.constraint(equalToConstant: buttonSize)
    ])
    applyPrivacyEyeButtonState(btn, masked: AccountIdentity.isPrivacyMaskEnabled, symbolSize: symbolSize)
    return btn
}
func applyPrivacyEyeButtonState(_ btn: NSButton, masked: Bool, symbolSize: CGFloat = 13.5, includeShortcutHint: Bool = true, animated: Bool = false) {
    let previousVal = btn.accessibilityValue() as? Int
    let nextVal = masked ? 1 : 0
    let initialized = previousVal != nil
    let stateChanged = initialized && previousVal != nextVal
    let hasRealSymbol = (btn.image?.size.width ?? 0) > 2 && (btn.image?.size.height ?? 0) > 2
    if !initialized || stateChanged || !hasRealSymbol {
        let symbolName = masked ? "eye.slash" : "eye"
        let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: symbolSize, weight: .medium))
        img?.isTemplate = true
        if let designBtn = btn as? DesignButton {
            designBtn.setImage(img, animated: animated && stateChanged && hasRealSymbol)
        } else {
            btn.image = img
        }
    }
    btn.contentTintColor = nil
    btn.needsDisplay = true
    let actionTitle = masked
        ? L10n.t("accounts.privacy.show", fallback: "显示账号信息")
        : L10n.t("accounts.privacy.hide", fallback: "隐藏账号信息")
    btn.toolTip = nil
    btn.setAccessibilityLabel(actionTitle)
    btn.setAccessibilityHelp(includeShortcutHint ? "\(actionTitle) (⇧⌘M)" : actionTitle)
    btn.setAccessibilityValue(nextVal)
}
func applyPrivacyFadeTransition(to views: [NSView], duration: CFTimeInterval = 0.14) {
    for view in views where !view.isHidden && Design.shouldAnimate(in: view) {
        view.wantsLayer = true
        let transition = CATransition()
        transition.type = .fade
        transition.duration = duration
        transition.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        view.layer?.add(transition, forKey: "gb-privacy-fade")
    }
}
class DesignCardBox: NSBox {
    var enablesHoverHighlight: Bool = false {
        didSet {
            if enablesHoverHighlight { updateTrackingAreas() }
        }
    }
    private var hoverTrackingArea: NSTrackingArea?
    private let hoverMotion = DesignMotion()
    private var hoverProgress: CGFloat = 0

    deinit {
        hoverMotion.cancel()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = hoverTrackingArea { removeTrackingArea(area); hoverTrackingArea = nil }
        guard enablesHoverHighlight else { return }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        hoverTrackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) {
        guard enablesHoverHighlight else { return }
        hoverMotion.animate(in: self, from: hoverProgress, to: 1.0, curve: .hover) { [weak self] val in
            self?.hoverProgress = val
            self?.needsDisplay = true
        }
    }

    override func mouseExited(with event: NSEvent) {
        guard enablesHoverHighlight else { return }
        hoverMotion.animate(in: self, from: hoverProgress, to: 0.0, curve: .hover) { [weak self] val in
            self?.hoverProgress = val
            self?.needsDisplay = true
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if Design.isInPopover(self) {
            shadow = nil
        }
        if window == nil {
            hoverMotion.cancel()
            hoverProgress = 0
        }
    }
    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if enablesHoverHighlight && hoverProgress > 0.005 {
            let hoverRect = bounds.insetBy(dx: 0.5, dy: 0.5)
            let hoverPath = NSBezierPath(roundedRect: hoverRect, xRadius: cornerRadius, yRadius: cornerRadius)
            (isDark ? NSColor.white.withAlphaComponent(0.028 * hoverProgress) : NSColor.black.withAlphaComponent(0.016 * hoverProgress)).setFill()
            hoverPath.fill()
            Design.blue.withAlphaComponent((isDark ? 0.22 : 0.16) * hoverProgress).setStroke()
            hoverPath.lineWidth = 0.75
            hoverPath.stroke()
        }
        Design.drawCardTopSheen(in: bounds, cornerRadius: cornerRadius, isDark: isDark)
    }
}

final class SheetWindow: NSWindow {
    var onCancelOperation: (() -> Void)?
    override func cancelOperation(_ sender: Any?) {
        if let onCancelOperation {
            onCancelOperation()
        } else {
            super.cancelOperation(sender)
        }
    }
}

final class SheetVisualEffectView: NSVisualEffectView {
    private var displayOptionsObserver: NSObjectProtocol?

    override init(frame frameRect: NSRect = .zero) {
        super.init(frame: frameRect)
        // Match WindowGlassCanvasView's translucent sidebar material so sheets inherit the same wallpaper-reactive Liquid Glass tone.
        material = .sidebar
        blendingMode = .behindWindow
        state = .active
        wantsLayer = true
        layer?.cornerRadius = Design.Radius.shell
        layer?.masksToBounds = true
        displayOptionsObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            func markSubtreeNeedsDisplay(_ view: NSView) {
                view.needsDisplay = true
                for sub in view.subviews {
                    markSubtreeNeedsDisplay(sub)
                }
            }
            markSubtreeNeedsDisplay(self)
        }
    }
    required init?(coder: NSCoder) { fatalError() }
    deinit {
        if let displayOptionsObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(displayOptionsObserver)
        }
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let r = Design.Radius.shell
        let path = NSBezierPath(roundedRect: bounds, xRadius: r, yRadius: r)
        if Design.shouldReduceTransparency {
            Design.background.withAlphaComponent(0.97).setFill()
        } else {
            (isDark
                ? NSColor(srgbRed: 0.085, green: 0.095, blue: 0.120, alpha: 0.44)
                : NSColor(srgbRed: 0.965, green: 0.975, blue: 0.992, alpha: 0.56)).setFill()
        }
        path.fill()
        let borderRect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let borderPath = NSBezierPath(roundedRect: borderRect, xRadius: max(1, r - 0.5), yRadius: max(1, r - 0.5))
        (isDark ? NSColor.white.withAlphaComponent(0.14) : NSColor.black.withAlphaComponent(0.085)).setStroke()
        borderPath.lineWidth = 0.75
        borderPath.stroke()
        Design.drawSpecularBevel(in: bounds, cornerRadius: r, isDark: isDark)
    }
}

/// 弹窗内部通用柔和羽化滚动容器（基于固定坐标系 `scrollView.layer`，杜绝硬裁切与滚动漂移）。
final class SheetFeatheredScrollView: NSScrollView {
    private let scrollEdgeFeather: ScrollEdgeFeatherMask
    private var boundsObserver: NSObjectProtocol?

    init(topFadeHeight: CGFloat = 14.0, bottomFadeHeight: CGFloat = 16.0, rampDistance: CGFloat = 12.0) {
        self.scrollEdgeFeather = ScrollEdgeFeatherMask(
            topFadeHeight: topFadeHeight,
            bottomFadeHeight: bottomFadeHeight,
            rampDistance: rampDistance,
            attachTarget: .scrollView
        )
        super.init(frame: .zero)
        wantsLayer = true
        drawsBackground = false
        hasVerticalScroller = true
        hasHorizontalScroller = false
        autohidesScrollers = true
        borderType = .noBorder
        automaticallyAdjustsContentInsets = false
        contentView.wantsLayer = true
        contentView.postsBoundsChangedNotifications = true
        boundsObserver = NotificationCenter.default.addObserver(
            forName: NSView.boundsDidChangeNotification,
            object: contentView,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.scrollEdgeFeather.update(for: self)
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        if let boundsObserver {
            NotificationCenter.default.removeObserver(boundsObserver)
        }
    }

    func refreshScrollEdgeFeather() {
        scrollEdgeFeather.update(for: self)
    }

    override func reflectScrolledClipView(_ cView: NSClipView) {
        super.reflectScrolledClipView(cView)
        scrollEdgeFeather.update(for: self)
    }

    override func layout() {
        super.layout()
        scrollEdgeFeather.update(for: self)
    }

    override func tile() {
        super.tile()
        scrollEdgeFeather.update(for: self)
    }
}

final class PillSelectionView: NSView {
    override var allowsVibrancy: Bool { false }
    private let motion = DesignMotion()
    private var currentTargetRect: NSRect = .zero

    override init(frame frameRect: NSRect = .zero) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = Design.Radius.navItem
    }
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        motion.cancel()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            motion.cancel()
        }
    }

    func slide(to targetRect: NSRect, in view: NSView?) {
        guard targetRect != currentTargetRect else { return }
        currentTargetRect = targetRect
        guard Design.shouldAnimate(in: view), frame != .zero, frame != targetRect else {
            frame = targetRect
            needsDisplay = true
            return
        }
        let startY = frame.origin.y
        let startH = frame.height
        let targetY = targetRect.origin.y
        let targetH = targetRect.height
        motion.animate(in: view, from: 0.0, to: 1.0, curve: .spring, threshold: 0.01) { [weak self] p in
            guard let self else { return }
            let y = startY + (targetY - startY) * p
            let h = startH + (targetH - startH) * p
            self.frame = NSRect(x: targetRect.origin.x, y: y, width: targetRect.width, height: h)
            self.needsDisplay = true
        } completion: { [weak self] in
            self?.frame = targetRect
            self?.needsDisplay = true
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let rect = bounds.insetBy(dx: 0.5, dy: 1.0)
        let r = Design.Radius.navItem
        let path = NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r)
        Design.blue.withAlphaComponent(isDark ? 0.24 : 0.16).setFill()
        path.fill()
        Design.blue.withAlphaComponent(isDark ? 0.28 : 0.22).setStroke()
        path.lineWidth = 0.5
        path.stroke()
        Design.drawCardTopSheen(in: rect, cornerRadius: r, isDark: isDark)
    }
}

func group(_ rows: [NSView], inset: CGFloat = 17, spacing: CGFloat = 0) -> NSBox {
    let box = DesignCardBox(); box.boxType = .custom; box.cornerRadius = Design.Radius.medium; box.borderWidth = 0.5
    box.borderColor = Design.border; box.fillColor = Design.card; box.contentViewMargins = .zero
    box.shadow = Design.cardShadow()
    let stack = vertical(rows, spacing: spacing); box.addSubview(stack); pin(stack, to: box, inset: inset)
    for row in rows { fillWidth(row, in: stack) }
    return box
}
func groupStack(_ box: NSBox) -> NSStackView? {
    (box.subviews.first as? NSStackView) ?? (box.contentView?.subviews.first as? NSStackView)
}
final class DesignDividerView: NSView {
    let orientation: NSUserInterfaceLayoutOrientation
    override var isOpaque: Bool { false }
    override var allowsVibrancy: Bool { false }
    override var intrinsicContentSize: NSSize {
        orientation == .vertical
            ? NSSize(width: 1, height: NSView.noIntrinsicMetric)
            : NSSize(width: NSView.noIntrinsicMetric, height: 1)
    }
    init(orientation: NSUserInterfaceLayoutOrientation = .horizontal) {
        self.orientation = orientation
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        if orientation == .vertical {
            widthAnchor.constraint(equalToConstant: 1).isActive = true
        } else {
            heightAnchor.constraint(equalToConstant: 1).isActive = true
        }
        setAccessibilityElement(false)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        designHairline(lightAlpha: 0.06, darkAlpha: 0.07).setFill()
        bounds.fill()
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

func divider() -> NSView {
    DesignDividerView(orientation: .horizontal)
}
func verticalDivider() -> NSView {
    DesignDividerView(orientation: .vertical)
}
func pageHeader(title: String, titleAccessory: NSView? = nil, actions: NSView? = nil) -> NSView {
    let titleLabel = text(title, size: 22, weight: .bold)
    titleLabel.identifier = NSUserInterfaceItemIdentifier("page-title")
    titleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
    titleLabel.setContentCompressionResistancePriority(.required, for: .vertical)
    let leadingView: NSView
    if let titleAccessory {
        titleAccessory.setContentHuggingPriority(.required, for: .horizontal)
        titleAccessory.setContentCompressionResistancePriority(.required, for: .horizontal)
        let titleGroup = horizontal([titleLabel, titleAccessory], spacing: 6)
        titleGroup.alignment = .centerY
        titleGroup.detachesHiddenViews = true
        leadingView = titleGroup
    } else {
        leadingView = titleLabel
    }
    guard let actions else { return leadingView }
    actions.setContentHuggingPriority(.required, for: .horizontal)
    actions.setContentCompressionResistancePriority(.required, for: .horizontal)
    let row = horizontal([leadingView, flexibleSpace(), actions])
    row.alignment = .centerY
    return row
}
func pageStack(title: String, titleAccessory: NSView? = nil, actions: NSView? = nil) -> NSStackView {
    vertical([pageHeader(title: title, titleAccessory: titleAccessory, actions: actions)], spacing: 20)
}
func fixedPage(_ stack: NSStackView) -> NSView {
    let container = NSView()
    container.addSubview(stack)
    stack.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
        stack.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 24),
        stack.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -24),
        stack.topAnchor.constraint(equalTo: container.topAnchor, constant: 20),
        stack.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -20)
    ])
    for child in stack.arrangedSubviews { fillWidth(child, in: stack) }
    return container
}
final class TopAlignedDocument: NSView { override var isFlipped: Bool { true } }

/// Apple-style Soft Scroll Edge feather mask for NSScrollView.
/// Uses view geometry (`hostView.isFlipped`) rather than `CALayer.isGeometryFlipped` (which AppKit leaves `false` on flipped NSClipView backing layers),
/// and applies smooth cubic ease-out stops so top/bottom edges fade organically across the entire scroll range.
