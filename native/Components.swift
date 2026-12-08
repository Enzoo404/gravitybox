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
final class ScrollEdgeFeatherMask {
    enum AttachTarget {
        /// Attach to the scroll view's own non-scrolling bounds (`origin == .zero`). Ideal when the scroll view has no internal sticky header (e.g. menu panel).
        case scrollView
        /// Attach to `scrollView.contentView` so sibling overlays such as `StickyHeaderScrollView.headerHost` stay 100% crisp.
        case clipView
    }

    private let maskLayer = CAGradientLayer()
    private let topFadeHeight: CGFloat
    private let bottomFadeHeight: CGFloat
    private let rampDistance: CGFloat
    private let attachTarget: AttachTarget
    private(set) var lastTopStrength: CGFloat = 0
    private(set) var lastBottomStrength: CGFloat = 0

    init(
        topFadeHeight: CGFloat = 22.0,
        bottomFadeHeight: CGFloat = 16.0,
        rampDistance: CGFloat = 16.0,
        attachTarget: AttachTarget = .clipView
    ) {
        self.topFadeHeight = topFadeHeight
        self.bottomFadeHeight = bottomFadeHeight
        self.rampDistance = max(1.0, rampDistance)
        self.attachTarget = attachTarget
        maskLayer.actions = [
            "bounds": NSNull(),
            "position": NSNull(),
            "frame": NSNull(),
            "colors": NSNull(),
            "locations": NSNull(),
            "startPoint": NSNull(),
            "endPoint": NSNull(),
            "contentsScale": NSNull()
        ]
    }

    private static func smoothstep(_ t: CGFloat) -> CGFloat {
        let x = max(0, min(1, t))
        return x * x * (3.0 - 2.0 * x)
    }

    func update(for scrollView: NSScrollView) {
        let clipView = scrollView.contentView
        let clipBounds = clipView.bounds
        let hostView: NSView = (attachTarget == .scrollView) ? scrollView : clipView
        let hostBounds = hostView.bounds

        guard clipBounds.width > 2, clipBounds.height > 4, hostBounds.width > 2, hostBounds.height > 4,
              let docView = scrollView.documentView else {
            lastTopStrength = 0
            lastBottomStrength = 0
            if hostView.layer?.mask === maskLayer {
                hostView.layer?.mask = nil
            }
            return
        }

        let docHeight = docView.frame.height
        let isDocFlipped = docView.isFlipped
        let topDistance: CGFloat
        let bottomDistance: CGFloat
        if isDocFlipped {
            topDistance = max(0, clipBounds.origin.y + scrollView.contentInsets.top)
            bottomDistance = max(0, docHeight - (clipBounds.origin.y + clipBounds.height - scrollView.contentInsets.bottom))
        } else {
            topDistance = max(0, docHeight - (clipBounds.origin.y + clipBounds.height - scrollView.contentInsets.top))
            bottomDistance = max(0, clipBounds.origin.y + scrollView.contentInsets.bottom)
        }

        let topStrength: CGFloat = (topFadeHeight > 0 && topDistance > 0.5)
            ? Self.smoothstep(topDistance / rampDistance)
            : 0.0
        let bottomStrength: CGFloat = (bottomFadeHeight > 0 && bottomDistance > 0.5)
            ? Self.smoothstep(bottomDistance / rampDistance)
            : 0.0
        lastTopStrength = topStrength
        lastBottomStrength = bottomStrength

        if topStrength <= 0.005 && bottomStrength <= 0.005 {
            if hostView.layer?.mask === maskLayer {
                hostView.layer?.mask = nil
            }
            return
        }

        if !hostView.wantsLayer {
            hostView.wantsLayer = true
        }
        guard let hostLayer = hostView.layer else { return }

        let h = hostBounds.height
        let topFrac = topStrength > 0.005 ? min(0.28, topFadeHeight / h) : 0.0
        let bottomFrac = bottomStrength > 0.005 ? min(0.20, bottomFadeHeight / h) : 0.0
        // Critical: AppKit NSClipView is flipped in view space while its NSViewBackingLayer reports isGeometryFlipped == false.
        // Empirically verified on Retina macOS: `hostView.isFlipped` governs the visual top->bottom direction of `layer.mask`.
        let visualFlipped = hostView.isFlipped
        let scale = hostView.window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0

        func topAlpha(_ ease: CGFloat) -> CGColor {
            NSColor.black.withAlphaComponent(1.0 - topStrength * (1.0 - ease)).cgColor
        }
        func botAlpha(_ ease: CGFloat) -> CGColor {
            NSColor.black.withAlphaComponent(1.0 - bottomStrength * (1.0 - ease)).cgColor
        }

        let tStop1 = topFrac * 0.22
        let tStop2 = topFrac * 0.48
        let tStop3 = topFrac * 0.76
        let bStart = max(topFrac, 1.0 - bottomFrac)
        let bSpan = 1.0 - bStart
        let bStop1 = bStart + bSpan * 0.24
        let bStop2 = bStart + bSpan * 0.52
        let bStop3 = bStart + bSpan * 0.78

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        maskLayer.contentsScale = scale
        maskLayer.frame = (attachTarget == .scrollView) ? CGRect(origin: .zero, size: hostBounds.size) : hostBounds
        maskLayer.startPoint = CGPoint(x: 0.5, y: visualFlipped ? 0.0 : 1.0)
        maskLayer.endPoint = CGPoint(x: 0.5, y: visualFlipped ? 1.0 : 0.0)
        maskLayer.colors = [
            topAlpha(0.0),
            topAlpha(0.14),
            topAlpha(0.46),
            topAlpha(0.80),
            NSColor.black.cgColor,
            NSColor.black.cgColor,
            botAlpha(0.80),
            botAlpha(0.46),
            botAlpha(0.14),
            botAlpha(0.0)
        ]
        maskLayer.locations = [
            NSNumber(value: 0.0),
            NSNumber(value: Double(tStop1)),
            NSNumber(value: Double(tStop2)),
            NSNumber(value: Double(tStop3)),
            NSNumber(value: Double(topFrac)),
            NSNumber(value: Double(bStart)),
            NSNumber(value: Double(bStop1)),
            NSNumber(value: Double(bStop2)),
            NSNumber(value: Double(bStop3)),
            NSNumber(value: 1.0)
        ]
        if hostLayer.mask !== maskLayer {
            hostLayer.mask = maskLayer
        }
        CATransaction.commit()
    }
}

final class StickyHeaderScrollView: NSScrollView {
    let headerHost = NSView()
    let headerDivider = DesignDividerView()
    let subHeaderView: NSView?
    var onViewportHeightChanged: ((CGFloat) -> Void)?
    var onDidLayout: (() -> Void)?
    private var lastReportedViewportHeight: CGFloat = -1
    private var boundsObserver: NSObjectProtocol?
    private var isHeaderElevated = false
    private let scrollEdgeFeather = ScrollEdgeFeatherMask(
        topFadeHeight: 28.0,
        bottomFadeHeight: 18.0,
        rampDistance: 20.0,
        attachTarget: .clipView
    )

    var resolvedHeaderHeight: CGFloat {
        if let subHeaderView, !subHeaderView.isHidden {
            return 86
        }
        return 52
    }

    var currentTopFeatherStrength: CGFloat { scrollEdgeFeather.lastTopStrength }
    var currentBottomFeatherStrength: CGFloat { scrollEdgeFeather.lastBottomStrength }

    init(headerView: NSView, subHeaderView: NSView? = nil) {
        self.subHeaderView = subHeaderView
        super.init(frame: .zero)
        drawsBackground = false
        hasVerticalScroller = true
        autohidesScrollers = true
        automaticallyAdjustsContentInsets = false
        contentInsets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 0)
        wantsLayer = true
        contentView.wantsLayer = true

        headerHost.wantsLayer = true
        headerHost.layer?.masksToBounds = true
        headerView.translatesAutoresizingMaskIntoConstraints = false
        headerDivider.translatesAutoresizingMaskIntoConstraints = false
        headerDivider.wantsLayer = true
        headerDivider.alphaValue = 0
        headerDivider.isHidden = true
        headerHost.addSubview(headerView)
        if let subHeaderView {
            subHeaderView.translatesAutoresizingMaskIntoConstraints = false
            headerHost.addSubview(subHeaderView)
        }
        headerHost.addSubview(headerDivider)
        var constraints: [NSLayoutConstraint] = [
            headerView.leadingAnchor.constraint(equalTo: headerHost.leadingAnchor, constant: 24),
            headerView.trailingAnchor.constraint(equalTo: headerHost.trailingAnchor, constant: -24),
            headerView.topAnchor.constraint(equalTo: headerHost.topAnchor, constant: 13),
            headerDivider.leadingAnchor.constraint(equalTo: headerHost.leadingAnchor, constant: 24),
            headerDivider.trailingAnchor.constraint(equalTo: headerHost.trailingAnchor, constant: -24),
            headerDivider.bottomAnchor.constraint(equalTo: headerHost.bottomAnchor),
            headerDivider.heightAnchor.constraint(equalToConstant: 1)
        ]
        if let subHeaderView {
            constraints.append(contentsOf: [
                headerView.heightAnchor.constraint(equalToConstant: 34),
                subHeaderView.leadingAnchor.constraint(equalTo: headerHost.leadingAnchor, constant: 24),
                subHeaderView.trailingAnchor.constraint(equalTo: headerHost.trailingAnchor, constant: -24),
                subHeaderView.topAnchor.constraint(equalTo: headerView.bottomAnchor, constant: 6)
            ])
        } else {
            constraints.append(headerView.bottomAnchor.constraint(equalTo: headerHost.bottomAnchor, constant: -5))
        }
        NSLayoutConstraint.activate(constraints)
        addSubview(headerHost)

        contentView.postsBoundsChangedNotifications = true
        boundsObserver = NotificationCenter.default.addObserver(
            forName: NSView.boundsDidChangeNotification,
            object: contentView,
            queue: .main
        ) { [weak self] _ in
            self?.syncScrollEdgeState()
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        if let boundsObserver {
            NotificationCenter.default.removeObserver(boundsObserver)
        }
    }

    private func syncScrollEdgeState() {
        let scrolled = contentView.bounds.origin.y > 2.0
        if isHeaderElevated != scrolled {
            isHeaderElevated = scrolled
            // Keep divider invisible visually (pure Soft Scroll Edge replaces hard guillotine line without introducing tinted bands),
            // while preserving isHidden state for scroll-elevation contracts.
            headerDivider.alphaValue = 0
            headerDivider.isHidden = !scrolled
        }
        scrollEdgeFeather.update(for: self)
    }

    override func reflectScrolledClipView(_ cView: NSClipView) {
        super.reflectScrolledClipView(cView)
        syncScrollEdgeState()
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        tile()
    }

    override func layout() {
        let headerH = resolvedHeaderHeight
        let expectedH = max(0, bounds.height - headerH)
        if abs(headerHost.frame.width - bounds.width) > 0.5
            || abs(headerHost.frame.height - headerH) > 0.5
            || abs(contentView.frame.origin.y - headerH) > 0.5
            || abs(contentView.frame.height - expectedH) > 0.5 {
            tile()
        }
        super.layout()
        syncScrollEdgeState()
        onDidLayout?()
    }

    func refreshHeaderHeight() {
        tile()
        headerHost.needsLayout = true
        needsLayout = true
    }

    override func tile() {
        super.tile()
        let headerH = resolvedHeaderHeight
        headerHost.frame = NSRect(x: 0, y: 0, width: bounds.width, height: headerH)
        var clipFrame = contentView.frame
        clipFrame.origin.y = headerH
        clipFrame.size.height = max(0, bounds.height - headerH)
        contentView.frame = clipFrame
        if let vScroller = verticalScroller {
            var sFrame = vScroller.frame
            sFrame.origin.y = headerH
            sFrame.size.height = max(0, bounds.height - headerH)
            vScroller.frame = sFrame
        }
        syncScrollEdgeState()
        if abs(clipFrame.size.height - lastReportedViewportHeight) > 0.5 {
            lastReportedViewportHeight = clipFrame.size.height
            onViewportHeightChanged?(clipFrame.size.height)
        }
    }
}

private func containsSubview(withIdentifier target: String, in root: NSView) -> Bool {
    if root.identifier?.rawValue == target { return true }
    return root.subviews.contains { containsSubview(withIdentifier: target, in: $0) }
}

func scrollPage(_ stack: NSStackView, stickySubHeader: NSView? = nil) -> NSView {
    if let first = stack.arrangedSubviews.first,
       containsSubview(withIdentifier: "page-title", in: first) {
        stack.removeArrangedSubview(first)
        first.removeFromSuperview()
        let scroll = StickyHeaderScrollView(headerView: first, subHeaderView: stickySubHeader)
        let document = TopAlignedDocument()
        document.translatesAutoresizingMaskIntoConstraints = false
        scroll.documentView = document
        document.addSubview(stack)
        stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            document.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
            stack.leadingAnchor.constraint(equalTo: document.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: document.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: document.topAnchor, constant: 4),
            stack.bottomAnchor.constraint(equalTo: document.bottomAnchor, constant: -16)
        ])
        for view in stack.arrangedSubviews { fillWidth(view, in: stack) }
        return scroll
    }

    let scroll = NSScrollView()
    scroll.drawsBackground = false
    scroll.hasVerticalScroller = true
    scroll.autohidesScrollers = true
    scroll.automaticallyAdjustsContentInsets = false
    scroll.contentInsets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 0)
    let document = TopAlignedDocument()
    document.translatesAutoresizingMaskIntoConstraints = false
    scroll.documentView = document
    document.addSubview(stack)
    stack.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
        document.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
        stack.leadingAnchor.constraint(equalTo: document.leadingAnchor, constant: 24),
        stack.trailingAnchor.constraint(equalTo: document.trailingAnchor, constant: -24),
        stack.topAnchor.constraint(equalTo: document.topAnchor, constant: 20),
        stack.bottomAnchor.constraint(equalTo: document.bottomAnchor, constant: -20)
    ])
    for view in stack.arrangedSubviews { fillWidth(view, in: stack) }
    return scroll
}
/// Overview adaptively expands across Ultra / Pro / Free quota row counts to fill the scroll viewport cleanly while keeping middle KPI cards poised and steady across tiers.
func dashboardScrollPage(_ stack: NSStackView, hero: NSView, metrics: [NSView], bento: NSView) -> NSView {
    stack.distribution = .fill
    stack.detachesHiddenViews = true
    let scroll = scrollPage(stack) as! NSScrollView
    if let document = scroll.documentView {
        let minViewport = document.heightAnchor.constraint(greaterThanOrEqualTo: scroll.contentView.heightAnchor)
        minViewport.priority = .required
        let fitViewport = document.heightAnchor.constraint(equalTo: scroll.contentView.heightAnchor)
        fitViewport.priority = NSLayoutConstraint.Priority(490)
        NSLayoutConstraint.activate([minViewport, fitViewport])
    }
    for metric in metrics {
        metric.heightAnchor.constraint(greaterThanOrEqualToConstant: 96).isActive = true
        let maxMetricH = metric.heightAnchor.constraint(lessThanOrEqualToConstant: 148)
        maxMetricH.priority = NSLayoutConstraint.Priority(485)
        maxMetricH.isActive = true
        metric.setContentHuggingPriority(NSLayoutConstraint.Priority(230), for: .vertical)
    }
    if let firstMetric = metrics.first {
        let viewportMetricRatio = firstMetric.heightAnchor.constraint(equalTo: scroll.contentView.heightAnchor, multiplier: 0.21)
        viewportMetricRatio.priority = NSLayoutConstraint.Priority(470)
        viewportMetricRatio.isActive = true
    }
    let _ = (hero, bento)
    return scroll
}

// MARK: - Safe Numeric Extraction Helper
func intVal(_ dict: [String: Any], _ key: String, fallback: Int = 0) -> Int {
    if let n = dict[key] as? NSNumber { return n.intValue }
    if let i = dict[key] as? Int { return i }
    if let d = dict[key] as? Double { return Int(d) }
    return fallback
}
func doubleVal(_ dict: [String: Any], _ key: String, fallback: Double = 0.0) -> Double {
    if let n = dict[key] as? NSNumber { return n.doubleValue }
    if let d = dict[key] as? Double { return d }
    if let i = dict[key] as? Int { return Double(i) }
    return fallback
}

// MARK: - Apple HIG Sidebar Row View (Eliminates black selection box in offscreen/inactive states)

func metricValue() -> NSTextField {
    let label = text("—"); label.font = .monospacedDigitSystemFont(ofSize: 21, weight: .bold); label.lineBreakMode = .byTruncatingTail
    label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal); return label
}

final class SurfaceView: NSView {
    override var isOpaque: Bool { true }
    override func draw(_ rect: NSRect) { Design.background.setFill(); rect.fill() }
}

final class EmptyStateView: NSView {
    let iconView: NSImageView
    let titleLabel: NSTextField
    let subtitleLabel: NSTextField
    let actionButton: NSButton?

    init(icon: String, title: String, subtitle: String, buttonTitle: String? = nil, target: AnyObject? = nil, action: Selector? = nil) {
        iconView = NSImageView()
        iconView.image = NSImage(systemSymbolName: icon, accessibilityDescription: nil)
        iconView.contentTintColor = .secondaryLabelColor
        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            iconView.widthAnchor.constraint(equalToConstant: 40),
            iconView.heightAnchor.constraint(equalToConstant: 40)
        ])

        titleLabel = text(title, size: 14, weight: .semibold, color: .labelColor)
        titleLabel.alignment = .center

        subtitleLabel = text(subtitle, size: 12, weight: .regular, color: Design.secondary, wrap: true)
        subtitleLabel.alignment = .center
        subtitleLabel.maximumNumberOfLines = 3

        var views: [NSView] = [iconView, titleLabel]
        if let btnTitle = buttonTitle, let act = action {
            let btn = button(btnTitle, target: target, action: act)
            btn.bezelStyle = .rounded
            btn.controlSize = .regular
            views.append(btn)
            actionButton = btn
        } else {
            actionButton = nil
        }

        super.init(frame: .zero)
        let stack = vertical(views, spacing: 10)
        stack.alignment = .centerX
        addSubview(stack)
        stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -20),
            heightAnchor.constraint(greaterThanOrEqualToConstant: 160)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }
}

final class TableScrollView: NSScrollView {
    var tableStyle: NSTableView.Style = .fullWidth
    private var fittedWidth: CGFloat = -1
    private let scrollEdgeFeather = ScrollEdgeFeatherMask(
        topFadeHeight: 14.0,
        bottomFadeHeight: 18.0,
        rampDistance: 12.0,
        attachTarget: .scrollView
    )
    private var featherBoundsObserver: NSObjectProtocol?
    // G02/F16: 深浅色下统一表格网格线为低对比语义色；表格高度贴合真实行数，避免把空白区域
    // 画成一条条“空记录”分隔线（深色下的可见度远高于浅色，形成深浅不一致）。
    private static let gridLineColor = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.035)
            : NSColor.black.withAlphaComponent(0.10)
    }
    private var originalGridMasks: [ObjectIdentifier: NSTableView.GridLineStyle] = [:]

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        contentView.wantsLayer = true
        contentView.postsBoundsChangedNotifications = true
        featherBoundsObserver = NotificationCenter.default.addObserver(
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
        if let featherBoundsObserver {
            NotificationCenter.default.removeObserver(featherBoundsObserver)
        }
    }

    override func reflectScrolledClipView(_ cView: NSClipView) {
        super.reflectScrolledClipView(cView)
        scrollEdgeFeather.update(for: self)
    }

    override func tile() { super.tile(); fitColumns(); updateEmptyRowGrid(); scrollEdgeFeather.update(for: self) }
    override func layout() { super.layout(); fitColumns(); updateEmptyRowGrid(); scrollEdgeFeather.update(for: self) }
    // G02/F16: NSTableView 在 scroll view 内会把自己的 frame 拉伸到视口高度，并在空白行也画网格线；
    // 数据不足以填满视口时隐藏网格线（与浅色“无行分隔线”一致），填满视口时恢复，
    // 并用自适应低对比色统一深浅色的可见度。
    private func updateEmptyRowGrid() {
        guard let table = documentView as? NSTableView else { return }
        let key = ObjectIdentifier(table)
        if !table.gridStyleMask.isEmpty { originalGridMasks[key] = table.gridStyleMask }
        let rows = table.numberOfRows
        let contentHeight: CGFloat = rows > 0 ? table.rect(ofRow: rows - 1).maxY : 0
        let fillsViewport = contentHeight >= contentView.bounds.height - 1
        let desired: NSTableView.GridLineStyle = fillsViewport ? (originalGridMasks[key] ?? []) : []
        if table.gridStyleMask != desired { table.gridStyleMask = desired }
        if !desired.isEmpty { table.gridColor = Self.gridLineColor }
    }
    private func fitColumns() {
        guard let table = documentView as? NSTableView, !table.tableColumns.isEmpty else { return }
        if table.style != tableStyle { table.style = tableStyle }
        let width = max(contentView.bounds.width, table.tableColumns.reduce(0) { $0 + $1.minWidth } + CGFloat(table.tableColumns.count) * table.intercellSpacing.width)
        guard abs(width - fittedWidth) > 0.5 || abs(table.frame.width - width) > 0.5 else { return }; fittedWidth = width
        let columns = table.tableColumns, weights = table.tableColumns.map { $0.width }, total = table.tableColumns.reduce(0) { $0 + $1.width }
        let gutters = CGFloat(columns.count) * table.intercellSpacing.width
        let minimum = columns.reduce(0) { $0 + $1.minWidth }, extra = max(0, width - minimum - gutters)
        table.columnAutoresizingStyle = .noColumnAutoresizing
        for (index,column) in columns.enumerated() { column.width = column.minWidth + extra * (total > 0 ? weights[index] / total : 1 / CGFloat(columns.count)) }
        table.setFrameSize(NSSize(width: width, height: table.frame.height))
    }
}

extension Design {
    /// Calm low-saturation purple matching Windows `--icon-purple`, avoiding collision with indigo.
    static let purple = Design.color(0x7B56D8, 0xA88BFF)
}

func insightsCardTone(for cardId: String) -> NSColor {
    switch cardId {
    case "compute_value", "dev_profile":
        return Design.GlassIconTone.emerald.color
    case "model_mix":
        return Design.GlassIconTone.indigo.color
    case "cache_hit":
        return Design.GlassIconTone.teal.color
    case "token_velocity":
        return Design.GlassIconTone.amber.color
    case "session_depth":
        return Design.purple
    case "coding_rhythm", "quota_value":
        return Design.GlassIconTone.blue.color
    default:
        return Design.GlassIconTone.blue.color
    }
}

func looksLikeEmailHandle(_ text: String) -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.contains("@") else { return false }
    return trimmed.range(of: #"[^\s@]+@[^\s@]+\.[^\s@]+"#, options: .regularExpression) != nil
}

