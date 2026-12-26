import Cocoa

final class UpdateLinkButton: NSButton {
    var hoverTracking: NSTrackingArea?
    var hovered = false {
        didSet {
            if oldValue != hovered { updateAppearance() }
        }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    init(title: String, target: AnyObject?, action: Selector) {
        super.init(frame: .zero)
        self.target = target
        self.action = action
        isBordered = false
        bezelStyle = .inline
        focusRingType = .default
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        setAccessibilityElement(true)
        setAccessibilityRole(.link)
        self.title = title
        setAccessibilityLabel(title)
        updateAppearance()
    }

    required init?(coder: NSCoder) { fatalError() }

    override var title: String {
        didSet {
            setAccessibilityLabel(title)
            updateAppearance()
        }
    }

    func updateAppearance() {
        let color = hovered ? Design.dynamicAlpha(Design.blue, 0.78, 0.78) : Design.blue
        var attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 12, weight: .medium),
            .foregroundColor: color,
        ]
        if hovered {
            attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
        }
        attributedTitle = NSAttributedString(string: title, attributes: attrs)
        invalidateIntrinsicContentSize()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateAppearance()
        needsDisplay = true
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverTracking { removeTrackingArea(hoverTracking) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        hoverTracking = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }
}

final class UpdateProgressBar: NSView {
    var progress: CGFloat = 0 {
        didSet {
            let clamped = max(0, min(1, progress))
            if clamped != progress {
                progress = clamped
                return
            }
            if abs(oldValue - clamped) > 0.001 { needsDisplay = true }
        }
    }
    var indeterminate: Bool = false {
        didSet {
            if oldValue != indeterminate {
                syncIndeterminateAnimation()
                needsDisplay = true
            }
        }
    }
    var indeterminatePhase: CGFloat = 0
    var animationTimer: Timer?
    private var motionObserver: NSObjectProtocol?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        motionObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.syncIndeterminateAnimation()
            self?.needsDisplay = true
        }
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        animationTimer?.invalidate()
        animationTimer = nil
        if let motionObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(motionObserver)
        }
    }

    override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: 7) }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        syncIndeterminateAnimation()
    }

    func syncIndeterminateAnimation() {
        #if NATIVE_UI_TEST
        animationTimer?.invalidate()
        animationTimer = nil
        return
        #else
        if indeterminate && window != nil && Design.shouldAnimate(in: self) {
            guard animationTimer == nil else { return }
            let timer = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
                guard let self else { return }
                self.indeterminatePhase += 0.028
                if self.indeterminatePhase > 1.0 {
                    self.indeterminatePhase -= 1.0
                }
                self.needsDisplay = true
            }
            RunLoop.main.add(timer, forMode: .common)
            animationTimer = timer
        } else {
            animationTimer?.invalidate()
            animationTimer = nil
        }
        #endif
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let rect = bounds
        guard rect.width > 2, rect.height > 1 else { return }
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let radius = rect.height / 2
        let trackPath = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
        let trackColor = isDark
            ? NSColor.white.withAlphaComponent(0.12)
            : NSColor.black.withAlphaComponent(0.09)
        trackColor.setFill()
        trackPath.fill()

        NSGraphicsContext.saveGraphicsState()
        trackPath.addClip()
        if indeterminate {
            let segmentWidth = max(rect.height * 2, rect.width * 0.34)
            let travel = rect.width + segmentWidth
            let offsetX = Design.shouldAnimate(in: self)
                ? (rect.minX - segmentWidth + travel * indeterminatePhase)
                : (rect.minX + (rect.width - segmentWidth) * 0.5)
            let fillRect = NSRect(x: offsetX, y: rect.minY, width: segmentWidth, height: rect.height)
            let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius)
            Design.blue.setFill()
            fillPath.fill()
        } else {
            let fillW = progress > 0 ? max(rect.height, rect.width * progress) : 0
            if fillW > 0 {
                let fillRect = NSRect(x: rect.minX, y: rect.minY, width: min(rect.width, fillW), height: rect.height)
                let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius)
                Design.blue.setFill()
                fillPath.fill()
            }
        }
        NSGraphicsContext.restoreGraphicsState()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

final class UpdateNotesDocumentView: NSView {
    override var isFlipped: Bool { true }
}

final class UpdateBulletDotView: NSView {
    override var isOpaque: Bool { false }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.tertiaryLabelColor.setFill()
        NSBezierPath(ovalIn: bounds).fill()
    }
}


