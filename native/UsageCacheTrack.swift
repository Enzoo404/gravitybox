import Cocoa

final class UsageCacheTrack: NSView {
    private(set) var percent: Double?
    private var displayedPercent: Double = 0
    private let motion = DesignMotion()
    private let trackHeight: CGFloat = 7

    init() {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: trackHeight).isActive = true
        setAccessibilityElement(true)
        setAccessibilityRole(.progressIndicator)
        setAccessibilityLabel(L10n.t("usage.section.cache_hit_rate"))
        setAccessibilityHelp(L10n.t("usage.cache.track_help"))
    }
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        motion.cancel()
    }

    func update(percent: Double) {
        let target = percent.isFinite ? max(0, min(100, percent)) : nil
        self.percent = target
        let current = target.map { String(format: "%.1f%%", locale: Locale(identifier: "en_US_POSIX"), $0) } ?? L10n.t("common.pending_refresh")
        setAccessibilityValue(target.map { NSNumber(value: $0) })
        setAccessibilityHelp(L10n.t("usage.cache.track_help_value", ["value": current]))
        let targetVal = target ?? 0
        motion.cancel()
        let startVal = displayedPercent
        guard Design.shouldAnimate(in: self), abs(targetVal - startVal) >= 0.2 else {
            displayedPercent = targetVal
            needsDisplay = true
            return
        }
        motion.animate(in: self, from: CGFloat(startVal), to: CGFloat(targetVal), curve: .sweep, threshold: 0.2) { [weak self] val in
            self?.displayedPercent = Double(val)
            self?.needsDisplay = true
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            motion.cancel()
            displayedPercent = percent ?? 0
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let trackY = (bounds.height - trackHeight) / 2
        let trackRect = NSRect(x: 0, y: trackY, width: bounds.width, height: trackHeight)
        let radius = trackHeight / 2
        let path = NSBezierPath(roundedRect: trackRect, xRadius: radius, yRadius: radius)
        Design.track.setFill()
        path.fill()

        if percent != nil && displayedPercent > 0 {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            NSGraphicsContext.saveGraphicsState()
            path.addClip()
            let fillW = bounds.width * CGFloat(displayedPercent) / 100
            let fillRect = NSRect(x: 0, y: trackRect.minY, width: fillW, height: trackHeight)
            let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius)
            if let grad = NSGradient(starting: Design.blue.withAlphaComponent(0.78), ending: Design.blue) {
                grad.draw(in: fillPath, angle: 0)
            } else {
                Design.blue.setFill()
                fillPath.fill()
            }
            let highlightRect = NSRect(x: 0, y: trackRect.minY + trackHeight * 0.52, width: fillW, height: trackHeight * 0.42)
            NSColor.white.withAlphaComponent(isDark ? 0.14 : 0.22).setFill()
            NSBezierPath(roundedRect: highlightRect, xRadius: radius, yRadius: radius).fill()
            NSGraphicsContext.restoreGraphicsState()
        }
    }
}
