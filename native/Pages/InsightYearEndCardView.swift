import Cocoa
import QuartzCore


// MARK: - Apple-Minimalist Year-End Replay Invitation Card (Aurora Frosted Glass Gradient + Soft Pill CTA + 120Hz Elevation)
final class InsightYearEndCardView: DesignCardBox {
    var onOpen: (() -> Void)?
    var onDismiss: (() -> Void)?

    private let sparkleView = NSImageView()
    private let titleLabel = text("", size: 14, weight: .semibold)
    private let readyPill = NSView()
    private let readyLabel = text("", size: 10, weight: .semibold)
    private let subtitleLabel = text("", size: 11.5, color: Design.secondary, wrap: false)
    private let ctaPill = NSView()
    private let ctaLabel = text("", size: 11.5, weight: .semibold, color: Design.blue)
    private let ctaChevron = NSImageView()
    private let dismissButton = YearEndDismissButton()

    private var trackingArea: NSTrackingArea?
    private let hoverMotion = DesignMotion()
    private let pressMotion = DesignMotion()
    private var hoverProgress: CGFloat = 0
    private var pressProgress: CGFloat = 0
    private var hovered = false
    private var pressed = false

    override var acceptsFirstResponder: Bool { true }
    override var focusRingMaskBounds: NSRect { bounds }

    private final class YearEndDismissButton: NSButton {
        private var btnTrackingArea: NSTrackingArea?
        private var btnHovered = false {
            didSet {
                guard oldValue != btnHovered else { return }
                updateVisuals()
            }
        }

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            isBordered = false
            title = ""
            imagePosition = .imageOnly
            wantsLayer = true
            layer?.cornerRadius = 11
            if let sym = NSImage(systemSymbolName: "xmark", accessibilityDescription: nil)?
                .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold)) {
                sym.isTemplate = true
                image = sym
            }
            translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                widthAnchor.constraint(equalToConstant: 22),
                heightAnchor.constraint(equalToConstant: 22)
            ])
            updateVisuals()
        }

        required init?(coder: NSCoder) { fatalError() }

        func updateVisuals() {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                layer?.backgroundColor = btnHovered
                    ? (isDark ? NSColor.white.withAlphaComponent(0.12) : NSColor.black.withAlphaComponent(0.06)).cgColor
                    : NSColor.clear.cgColor
                contentTintColor = btnHovered
                    ? NSColor.labelColor.withAlphaComponent(0.84)
                    : Design.secondary.withAlphaComponent(0.62)
            }
        }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            updateVisuals()
        }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            if let btnTrackingArea { removeTrackingArea(btnTrackingArea) }
            let area = NSTrackingArea(
                rect: .zero,
                options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                owner: self
            )
            btnTrackingArea = area
            addTrackingArea(area)
        }

        override func mouseEntered(with event: NSEvent) { btnHovered = true }
        override func mouseExited(with event: NSEvent) { btnHovered = false }
    }

    init(year: Int) {
        super.init(frame: .zero)
        boxType = .custom
        titlePosition = .noTitle
        cornerRadius = Design.Radius.card
        borderWidth = 0.75
        borderColor = Design.border
        fillColor = Design.card
        contentViewMargins = .zero
        shadow = Design.cardShadow()
        enablesHoverHighlight = false
        translatesAutoresizingMaskIntoConstraints = false
        wantsLayer = true
        identifier = NSUserInterfaceItemIdentifier("insights-year-end-card")
        setAccessibilityElement(true)
        setAccessibilityRole(.button)

        let titleStr = L10n.t("insights.ui.year_end_card.title", ["year": "\(year)"], fallback: "\(year) 年度回顾")
        let badgeStr = L10n.t("insights.ui.year_end_card.badge", fallback: "已就绪")
        let subStr = L10n.t(
            "insights.ui.year_end_card.subtitle",
            fallback: "6 章本地编码记忆与年度长卷：年度算力、模型演进、编码节律与开发护照"
        )
        let ctaStr = L10n.t("insights.ui.year_end_card.cta", fallback: "开启回顾")
        let dismissStr = L10n.t("insights.ui.year_end_card.dismiss", fallback: "暂不提示")

        if let sparkImg = NSImage(systemSymbolName: "sparkles", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 13.5, weight: .semibold)) {
            sparkImg.isTemplate = true
            sparkleView.image = sparkImg
        }
        sparkleView.translatesAutoresizingMaskIntoConstraints = false
        sparkleView.setContentHuggingPriority(.required, for: .horizontal)
        sparkleView.setContentCompressionResistancePriority(.required, for: .horizontal)

        titleLabel.stringValue = titleStr
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        titleLabel.setContentHuggingPriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        readyPill.wantsLayer = true
        readyPill.layer?.cornerRadius = 8.5
        readyPill.layer?.borderWidth = 0.5
        readyPill.translatesAutoresizingMaskIntoConstraints = false
        readyLabel.stringValue = badgeStr
        readyLabel.maximumNumberOfLines = 1
        readyLabel.setContentHuggingPriority(.required, for: .horizontal)
        readyLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        readyLabel.translatesAutoresizingMaskIntoConstraints = false
        readyPill.addSubview(readyLabel)
        NSLayoutConstraint.activate([
            readyLabel.leadingAnchor.constraint(equalTo: readyPill.leadingAnchor, constant: 7),
            readyLabel.trailingAnchor.constraint(equalTo: readyPill.trailingAnchor, constant: -7),
            readyLabel.topAnchor.constraint(equalTo: readyPill.topAnchor, constant: 2),
            readyLabel.bottomAnchor.constraint(equalTo: readyPill.bottomAnchor, constant: -2)
        ])

        let titleRow = horizontal([sparkleView, titleLabel, readyPill, flexibleSpace()], spacing: 6)
        titleRow.alignment = .centerY

        subtitleLabel.stringValue = subStr
        subtitleLabel.lineBreakMode = .byTruncatingTail
        subtitleLabel.maximumNumberOfLines = 1
        subtitleLabel.setContentHuggingPriority(.init(1), for: .horizontal)
        subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let textCol = vertical([titleRow, subtitleLabel], spacing: 4)
        textCol.setContentHuggingPriority(.init(1), for: .horizontal)
        textCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        for child in textCol.arrangedSubviews { fillWidth(child, in: textCol) }

        ctaLabel.stringValue = ctaStr
        ctaLabel.setContentHuggingPriority(.required, for: .horizontal)
        ctaLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        if let chev = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold)) {
            chev.isTemplate = true
            ctaChevron.image = chev
        }
        ctaChevron.wantsLayer = true
        ctaChevron.translatesAutoresizingMaskIntoConstraints = false
        ctaChevron.setContentHuggingPriority(.required, for: .horizontal)
        ctaChevron.setContentCompressionResistancePriority(.required, for: .horizontal)

        let ctaGroup = horizontal([ctaLabel, ctaChevron], spacing: 4)
        ctaGroup.alignment = .centerY
        ctaGroup.translatesAutoresizingMaskIntoConstraints = false

        ctaPill.wantsLayer = true
        ctaPill.layer?.cornerRadius = 13
        ctaPill.layer?.borderWidth = 0.6
        ctaPill.translatesAutoresizingMaskIntoConstraints = false
        ctaPill.addSubview(ctaGroup)
        NSLayoutConstraint.activate([
            ctaGroup.leadingAnchor.constraint(equalTo: ctaPill.leadingAnchor, constant: 11),
            ctaGroup.trailingAnchor.constraint(equalTo: ctaPill.trailingAnchor, constant: -9),
            ctaGroup.topAnchor.constraint(equalTo: ctaPill.topAnchor, constant: 5),
            ctaGroup.bottomAnchor.constraint(equalTo: ctaPill.bottomAnchor, constant: -5)
        ])
        ctaPill.setContentHuggingPriority(.required, for: .horizontal)
        ctaPill.setContentCompressionResistancePriority(.required, for: .horizontal)

        dismissButton.target = self
        dismissButton.action = #selector(handleDismissClick)
        dismissButton.setAccessibilityLabel(dismissStr)

        let rightActions = horizontal([ctaPill, dismissButton], spacing: 8)
        rightActions.alignment = .centerY
        rightActions.translatesAutoresizingMaskIntoConstraints = false
        rightActions.setContentHuggingPriority(.required, for: .horizontal)
        rightActions.setContentCompressionResistancePriority(.required, for: .horizontal)

        textCol.translatesAutoresizingMaskIntoConstraints = false
        let container = NSView()
        container.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(textCol)
        container.addSubview(rightActions)
        contentView?.addSubview(container)
        if let cv = contentView {
            NSLayoutConstraint.activate([
                container.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 16),
                container.trailingAnchor.constraint(equalTo: cv.trailingAnchor, constant: -14),
                container.topAnchor.constraint(equalTo: cv.topAnchor, constant: 12),
                container.bottomAnchor.constraint(equalTo: cv.bottomAnchor, constant: -12),

                rightActions.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                rightActions.centerYAnchor.constraint(equalTo: container.centerYAnchor),

                textCol.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                textCol.trailingAnchor.constraint(equalTo: rightActions.leadingAnchor, constant: -14),
                textCol.topAnchor.constraint(equalTo: container.topAnchor),
                textCol.bottomAnchor.constraint(equalTo: container.bottomAnchor)
            ])
        }

        setAccessibilityLabel("\(titleStr) · \(subStr)")
        refreshDynamicAppearanceColors()
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        hoverMotion.cancel()
        pressMotion.cancel()
    }

    @objc private func handleDismissClick() {
        onDismiss?()
    }

    private func centerTransform(scale: CGFloat, translateY: CGFloat) -> CATransform3D {
        guard bounds.width > 1, bounds.height > 1 else { return CATransform3DIdentity }
        let cx = bounds.midX
        let cy = bounds.midY
        var t = CATransform3DIdentity
        t = CATransform3DTranslate(t, cx, cy + translateY, 0)
        t = CATransform3DScale(t, scale, scale, 1.0)
        t = CATransform3DTranslate(t, -cx, -cy, 0)
        return t
    }

    private func applyInteractiveVisualState() {
        let hp = max(0, min(1, hoverProgress))
        let pp = max(0, min(1, pressProgress))
        let shouldScale = DesignMotion.defaultShouldAnimate(in: self)
        let scale: CGFloat = shouldScale ? (1.0 + 0.005 * hp - 0.012 * pp) : 1.0
        let liftY: CGFloat = shouldScale ? (0.75 * hp - 0.5 * pp) : 0.0
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if abs(scale - 1.0) < 0.0001 && abs(liftY) < 0.01 {
            layer?.transform = CATransform3DIdentity
        } else {
            layer?.transform = centerTransform(scale: scale, translateY: liftY)
        }
        if let layer {
            let baseOpacity: Float = isDark ? 0.28 : 0.09
            let hoverOpacityBoost: Float = isDark ? 0.16 : 0.075
            layer.shadowOpacity = baseOpacity + hoverOpacityBoost * Float(hp * (1.0 - 0.45 * pp))
            layer.shadowRadius = 8.0 + 5.0 * hp * (1.0 - 0.4 * pp)
            layer.shadowOffset = CGSize(width: 0, height: -(2.0 + 1.5 * hp * (1.0 - 0.4 * pp)))
        }
        let chevShift: CGFloat = shouldScale ? (2.0 * hp) : 0.0
        ctaChevron.layer?.transform = chevShift > 0.01
            ? CATransform3DMakeTranslation(chevShift, 0, 0)
            : CATransform3DIdentity
        CATransaction.commit()

        effectiveAppearance.performAsCurrentDrawingAppearance {
            borderWidth = 0.75
            let baseBorderAlpha: CGFloat = isDark ? 0.36 : 0.24
            let hoverBorderBoost: CGFloat = isDark ? 0.22 : 0.18
            borderColor = Design.GlassIconTone.indigo.color.withAlphaComponent(baseBorderAlpha + hoverBorderBoost * hp)

            let pillBgAlpha: CGFloat = (isDark ? 0.20 : 0.12) + (isDark ? 0.08 : 0.06) * hp
            let pillBorderAlpha: CGFloat = (isDark ? 0.36 : 0.24) + (isDark ? 0.14 : 0.12) * hp
            ctaPill.layer?.backgroundColor = Design.blue.withAlphaComponent(pillBgAlpha).cgColor
            ctaPill.layer?.borderColor = Design.blue.withAlphaComponent(pillBorderAlpha).cgColor
            ctaLabel.textColor = Design.blue.withAlphaComponent(isDark ? 0.96 : 0.92)
            ctaChevron.contentTintColor = Design.blue.withAlphaComponent(0.78 + 0.22 * hp)
        }
        needsDisplay = true
    }

    private func refreshDynamicAppearanceColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            sparkleView.contentTintColor = Design.GlassIconTone.indigo.color.withAlphaComponent(isDark ? 0.96 : 0.90)
            readyPill.layer?.backgroundColor = Design.GlassIconTone.indigo.color.withAlphaComponent(isDark ? 0.20 : 0.11).cgColor
            readyPill.layer?.borderColor = Design.GlassIconTone.indigo.color.withAlphaComponent(isDark ? 0.36 : 0.22).cgColor
            readyLabel.textColor = Design.GlassIconTone.indigo.color.withAlphaComponent(isDark ? 0.98 : 0.90)
            fillColor = Design.card
        }
        dismissButton.updateVisuals()
        applyInteractiveVisualState()
    }

    override func layout() {
        super.layout()
        if hoverProgress > 0.001 || pressProgress > 0.001 {
            applyInteractiveVisualState()
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hoverMotion.cancel()
            pressMotion.cancel()
            hovered = false
            pressed = false
            hoverProgress = 0
            pressProgress = 0
            applyInteractiveVisualState()
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshDynamicAppearanceColors()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let clipPath = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: cornerRadius, yRadius: cornerRadius)

        NSGraphicsContext.saveGraphicsState()
        clipPath.addClip()

        // Aurora frosted glass tri-tone gradient: unmistakable focal presence in both light & dark mode while staying native
        let leftBlue = Design.blue.withAlphaComponent(isDark ? 0.15 : 0.075)
        let midIndigo = Design.GlassIconTone.indigo.color.withAlphaComponent(isDark ? 0.21 : 0.11)
        let rightSky = Design.GlassIconTone.teal.color.withAlphaComponent(isDark ? 0.16 : 0.085)
        if let aurora = NSGradient(colorsAndLocations:
            (leftBlue, 0.0),
            (midIndigo, 0.56),
            (rightSky, 1.0)
        ) {
            aurora.draw(in: bounds, angle: -12)
        }

        // Subtle luminous top sheen for Apple glass depth
        let sheenRect = NSRect(x: 0, y: bounds.height * 0.52, width: bounds.width, height: bounds.height * 0.48)
        if let topSheen = NSGradient(
            starting: NSColor.white.withAlphaComponent(isDark ? 0.055 : 0.24),
            ending: NSColor.white.withAlphaComponent(0.0)
        ) {
            topSheen.draw(in: sheenRect, angle: 270)
        }

        if hoverProgress > 0.005 {
            (isDark
                ? NSColor.white.withAlphaComponent(0.035 * hoverProgress)
                : NSColor.white.withAlphaComponent(0.18 * hoverProgress)).setFill()
            clipPath.fill()
        }
        NSGraphicsContext.restoreGraphicsState()
    }

    override func drawFocusRingMask() {
        NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius).fill()
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self
        )
        trackingArea = area
        addTrackingArea(area)
    }

    private func isPointInDismissButton(_ windowPoint: NSPoint) -> Bool {
        let localPt = dismissButton.convert(windowPoint, from: nil)
        return dismissButton.bounds.insetBy(dx: -3, dy: -3).contains(localPt)
    }

    override func mouseEntered(with event: NSEvent) {
        hovered = true
        hoverMotion.animate(in: self, from: hoverProgress, to: 1.0, curve: .hover) { [weak self] val in
            guard let self else { return }
            self.hoverProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        if pressed {
            pressed = false
            pressMotion.animate(in: self, from: pressProgress, to: 0.0, curve: .press) { [weak self] val in
                guard let self else { return }
                self.pressProgress = val
                self.applyInteractiveVisualState()
            }
        }
        hoverMotion.animate(in: self, from: hoverProgress, to: 0.0, curve: .hover) { [weak self] val in
            guard let self else { return }
            self.hoverProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func mouseDown(with event: NSEvent) {
        if isPointInDismissButton(event.locationInWindow) {
            super.mouseDown(with: event)
            return
        }
        pressed = true
        pressMotion.animate(in: self, from: pressProgress, to: 1.0, curve: .press) { [weak self] val in
            guard let self else { return }
            self.pressProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func mouseUp(with event: NSEvent) {
        let wasPressed = pressed
        if pressed {
            pressed = false
            pressMotion.animate(in: self, from: pressProgress, to: 0.0, curve: .press) { [weak self] val in
                guard let self else { return }
                self.pressProgress = val
                self.applyInteractiveVisualState()
            }
        }
        if isPointInDismissButton(event.locationInWindow) { return }
        let pt = convert(event.locationInWindow, from: nil)
        if wasPressed && bounds.contains(pt) {
            onOpen?()
        }
    }

    override func accessibilityPerformPress() -> Bool {
        onOpen?()
        return true
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 36 || event.keyCode == 49 {
            onOpen?()
            return
        }
        super.keyDown(with: event)
    }
}
