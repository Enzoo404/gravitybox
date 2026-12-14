import Cocoa
import UniformTypeIdentifiers


// MARK: - Appearance-Aware Dynamic Legend Dot, Swatch, Soft Pill & Takeaway Strip
final class InsightLegendDotView: NSView {
    let color: NSColor
    let hollow: Bool
    override var isOpaque: Bool { false }
    init(color: NSColor, hollow: Bool = false) {
        self.color = color
        self.hollow = hollow
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 7),
            heightAnchor.constraint(equalToConstant: 7)
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        if hollow {
            let inset = bounds.insetBy(dx: 0.9, dy: 0.9)
            let path = NSBezierPath(ovalIn: inset)
            Design.card.setFill()
            path.fill()
            color.setStroke()
            path.lineWidth = 1.6
            path.stroke()
        } else {
            color.setFill()
            NSBezierPath(ovalIn: bounds).fill()
        }
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}


final class InsightHeatmapSwatchView: NSView {
    let tint: NSColor
    let opacity: CGFloat
    override var isOpaque: Bool { false }
    init(tint: NSColor, opacity: CGFloat) {
        self.tint = tint
        self.opacity = opacity
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 9),
            heightAnchor.constraint(equalToConstant: 9)
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        let color = opacity <= 0.01 ? Design.track : tint.withAlphaComponent(opacity)
        color.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 2.2, yRadius: 2.2).fill()
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}


final class InsightDynamicPillView: NSView {
    var tintColor: NSColor = Design.blue {
        didSet { needsDisplay = true }
    }
    var fillAlpha: CGFloat = 0.12 {
        didSet { needsDisplay = true }
    }
    var cornerRadiusValue: CGFloat = 10 {
        didSet { needsDisplay = true }
    }
    override var isOpaque: Bool { false }
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        tintColor.withAlphaComponent(fillAlpha).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: cornerRadiusValue, yRadius: cornerRadiusValue).fill()
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}


final class InsightTakeawayDotView: NSView {
    private let accent: NSColor
    override var isOpaque: Bool { false }
    init(accent: NSColor) {
        self.accent = accent
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 5),
            heightAnchor.constraint(equalToConstant: 5)
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        accent.withAlphaComponent(isDark ? 0.74 : 0.68).setFill()
        NSBezierPath(ovalIn: bounds).fill()
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}


final class InsightKeyTakeawayStripView: NSView {
    private let accent: NSColor
    private let dotView: InsightTakeawayDotView
    private let textLabel = NSTextField(wrappingLabelWithString: "")

    override var isOpaque: Bool { false }

    init(accent: NSColor) {
        self.accent = accent
        self.dotView = InsightTakeawayDotView(accent: accent)
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        identifier = NSUserInterfaceItemIdentifier("insight-detail-takeaway-strip")

        dotView.setContentHuggingPriority(.required, for: .horizontal)
        dotView.setContentCompressionResistancePriority(.required, for: .horizontal)

        textLabel.maximumNumberOfLines = 2
        textLabel.lineBreakMode = .byTruncatingTail
        textLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        textLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let row = horizontal([dotView, textLabel], spacing: 7)
        row.alignment = .centerY
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 2),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -2),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    func configure(title: String, detail: String) {
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let d = detail.trimmingCharacters(in: .whitespacesAndNewlines)
        let line = !d.isEmpty ? d : t
        guard !line.isEmpty else {
            isHidden = true
            return
        }
        textLabel.attributedStringValue = NSAttributedString(string: line, attributes: [
            .font: NSFont.systemFont(ofSize: 12, weight: .regular),
            .foregroundColor: Design.secondary
        ])
        isHidden = false
    }

    override func draw(_ dirtyRect: NSRect) {
        // Frameless Apple Health/Stocks inline storyline: no inner capsule border or fill inside card
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}
