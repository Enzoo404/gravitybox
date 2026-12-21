import Cocoa
import WebKit
import UniformTypeIdentifiers


/// Appearance-aware 6-segment spoiler-free Story progress segment (supports smooth fillFraction).
final class StoryProgressSegmentButton: NSButton {
    enum SegmentState {
        case active
        case visited
        case upcoming
    }

    var segmentState: SegmentState = .upcoming {
        didSet {
            if oldValue != segmentState { needsDisplay = true }
        }
    }

    /// 0..1 fill progress for active segment during Story autoplay mode.
    var fillFraction: CGFloat = 1.0 {
        didSet {
            if abs(oldValue - fillFraction) > 0.005 { needsDisplay = true }
        }
    }

    override var isOpaque: Bool { false }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isBordered = false
        title = ""
        focusRingType = .default
        translatesAutoresizingMaskIntoConstraints = false
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let barHeight: CGFloat = min(4, bounds.height)
        let barRect = NSRect(x: 0, y: floor((bounds.height - barHeight) / 2), width: bounds.width, height: barHeight)
        let radius = barHeight / 2
        switch segmentState {
        case .active:
            Design.track.setFill()
            NSBezierPath(roundedRect: barRect, xRadius: radius, yRadius: radius).fill()
            let clamped = max(0, min(1, fillFraction))
            if clamped > 0 {
                Design.blue.setFill()
                let fillRect = NSRect(x: barRect.minX, y: barRect.minY, width: barRect.width * clamped, height: barRect.height)
                NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius).fill()
            }
        case .visited:
            Design.blue.withAlphaComponent(0.50).setFill()
            NSBezierPath(roundedRect: barRect, xRadius: radius, yRadius: radius).fill()
        case .upcoming:
            Design.track.setFill()
            NSBezierPath(roundedRect: barRect, xRadius: radius, yRadius: radius).fill()
        }
    }
}


/// 高可读性自适应磨砂底衬：抑制高透玻璃 Popover 浮在深色/浅色高饱和海报上时的背景透色干扰。
final class StylePopoverBackdropView: NSView {
    override var isOpaque: Bool { false }
    override var allowsVibrancy: Bool { false }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let reduceTransparency = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        let alpha: CGFloat = reduceTransparency ? 1.0 : 0.90
        let fill: NSColor = isDark
            ? NSColor(srgbRed: 0.135, green: 0.142, blue: 0.175, alpha: alpha)
            : NSColor(srgbRed: 0.972, green: 0.976, blue: 0.988, alpha: alpha)
        let cornerRadius: CGFloat
        if let parentRadius = superview?.layer?.cornerRadius, parentRadius > 0 {
            cornerRadius = parentRadius
        } else {
            let major = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
            cornerRadius = major >= 26 ? 20 : 12
        }
        let path = NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius)
        fill.setFill()
        path.fill()
    }
}


final class DynamicScopePillView: NSView {
    override var isOpaque: Bool { false }
    override func draw(_ dirtyRect: NSRect) {
        Design.subcard.setFill()
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 7.5, yRadius: 7.5)
        path.fill()
        Design.border.setStroke()
        path.lineWidth = 0.65
        path.stroke()
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}


/// 轻透磨砂圆形翻页按钮：位于海报外侧安全区，不遮挡海报任何文字，悬停时亮起。
final class FloatingCircleNavButton: NSButton {
    private var hovered = false {
        didSet {
            if oldValue != hovered {
                let targetAlpha: CGFloat = hovered ? 0.98 : 0.62
                if Design.shouldAnimate(in: self) {
                    animator().alphaValue = targetAlpha
                } else {
                    alphaValue = targetAlpha
                }
                needsDisplay = true
            }
        }
    }
    private var tracking: NSTrackingArea?

    override var isOpaque: Bool { false }

    init(symbolName: String, target: AnyObject?, action: Selector?) {
        super.init(frame: NSRect(x: 0, y: 0, width: 34, height: 34))
        self.target = target
        self.action = action
        isBordered = false
        title = ""
        focusRingType = .default
        wantsLayer = true
        alphaValue = 0.62
        translatesAutoresizingMaskIntoConstraints = false
        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)) {
            img.isTemplate = true
            image = img
        }
        imagePosition = .imageOnly
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 34),
            heightAnchor.constraint(equalToConstant: 34)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let bg = isDark
            ? NSColor(calibratedWhite: hovered ? 0.18 : 0.12, alpha: hovered ? 0.92 : 0.72)
            : NSColor(calibratedWhite: 1.0, alpha: hovered ? 0.96 : 0.80)
        let stroke = isDark
            ? NSColor(calibratedWhite: 1.0, alpha: 0.20)
            : NSColor(calibratedWhite: 0.0, alpha: 0.12)
        let path = NSBezierPath(ovalIn: bounds.insetBy(dx: 0.75, dy: 0.75))
        bg.setFill()
        path.fill()
        stroke.setStroke()
        path.lineWidth = 0.8
        path.stroke()
        contentTintColor = isDark ? .white : NSColor(calibratedWhite: 0.10, alpha: 1.0)
        super.draw(dirtyRect)
    }
}


/// 底部轻量悬浮 Toast（替代常驻底栏，平时零占位）。
final class FloatingGalleryToastView: NSView {
    private let label = text("", size: 12, weight: .semibold, color: .white)
    private var isErrorTone = false

    override var isOpaque: Bool { false }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        alphaValue = 0
        isHidden = true
        translatesAutoresizingMaskIntoConstraints = false

        label.lineBreakMode = .byTruncatingTail
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 7),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -7),
            widthAnchor.constraint(lessThanOrEqualToConstant: 420)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    func configure(message: String, isError: Bool) {
        isErrorTone = isError
        label.stringValue = message
        refreshColors()
        needsDisplay = true
    }

    private func refreshColors() {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if isErrorTone {
            label.textColor = .white
        } else {
            label.textColor = isDark ? NSColor(calibratedWhite: 0.08, alpha: 1) : .white
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshColors()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let bg: NSColor
        if isErrorTone {
            bg = NSColor(calibratedRed: 0.82, green: 0.18, blue: 0.18, alpha: 0.94)
        } else {
            bg = isDark
                ? NSColor(calibratedWhite: 0.96, alpha: 0.94)
                : NSColor(calibratedRed: 0.07, green: 0.09, blue: 0.14, alpha: 0.90)
        }
        let path = NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2)
        bg.setFill()
        path.fill()
    }
}


/// 主题自适应轻透加载遮罩（居中磨砂胶囊 + 轻柔半透明幕布，替代生硬深灰块）。
final class PosterLoadingOverlayView: NSView {
    private let pillView = NSVisualEffectView()
    let spinner = NSProgressIndicator()
    let label = text("", size: 12, weight: .semibold, color: Design.primary)

    override var isOpaque: Bool { false }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        wantsLayer = true
        layer?.cornerRadius = 14
        layer?.masksToBounds = true
        isHidden = true

        pillView.translatesAutoresizingMaskIntoConstraints = false
        pillView.material = .popover
        pillView.blendingMode = .withinWindow
        pillView.state = .active
        pillView.wantsLayer = true
        pillView.layer?.cornerRadius = 18
        pillView.layer?.masksToBounds = true
        pillView.layer?.borderWidth = 0.75

        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.translatesAutoresizingMaskIntoConstraints = false

        let stack = horizontal([spinner, label], spacing: 8)
        stack.alignment = .centerY
        stack.translatesAutoresizingMaskIntoConstraints = false
        pillView.addSubview(stack)
        addSubview(pillView)

        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: pillView.leadingAnchor, constant: 16),
            stack.trailingAnchor.constraint(equalTo: pillView.trailingAnchor, constant: -16),
            stack.topAnchor.constraint(equalTo: pillView.topAnchor, constant: 9),
            stack.bottomAnchor.constraint(equalTo: pillView.bottomAnchor, constant: -9),
            pillView.centerXAnchor.constraint(equalTo: centerXAnchor),
            pillView.centerYAnchor.constraint(equalTo: centerYAnchor)
        ])
        refreshAppearance()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private func refreshAppearance() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            layer?.backgroundColor = (isDark
                ? NSColor(calibratedWhite: 0.04, alpha: 0.34)
                : NSColor(calibratedWhite: 0.98, alpha: 0.42)).cgColor
            pillView.layer?.borderColor = (isDark
                ? NSColor(calibratedWhite: 1.0, alpha: 0.16)
                : NSColor(calibratedWhite: 0.0, alpha: 0.10)).cgColor
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshAppearance()
    }
}


/// 透明点击翻页区域（覆盖海报左右 22% 边缘，不阻挡内部控件）。
final class StageTapZoneView: NSView {
    var onTap: (() -> Void)?
    override func mouseUp(with event: NSEvent) {
        onTap?()
    }
}
