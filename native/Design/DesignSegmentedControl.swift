import Cocoa
final class DesignSegmentedControl: NSControl {
    override var allowsVibrancy: Bool { false }
    private(set) var labels: [String]
    private var segmentButtons: [SegmentButton] = []
    private let segmentStack = NSStackView()
    private var _selectedSegment: Int = 0
    var allowsNoSelection: Bool = false
    private var slidePosition: CGFloat = 0
    private var targetSlidePosition: CGFloat = 0
    private var isSlideAnimating = false
    private let slideMotion = DesignMotion()
    private let compact: Bool
    private let equalWidthSegments: Bool
    private let maxSegmentWidth: CGFloat?
    private let segmentHorizontalPadding: CGFloat?
    private let minSegmentWidth: CGFloat?

    var segmentCount: Int { segmentButtons.count }

    func setLabel(_ label: String, forSegment segment: Int) {
        guard segmentButtons.indices.contains(segment) else { return }
        labels[segment] = label
        let btn = segmentButtons[segment]
        btn.title = label
        btn.setAccessibilityLabel(label)
        btn.updateWidthConstraints(maxWidth: maxSegmentWidth, horizontalPadding: segmentHorizontalPadding, minWidth: minSegmentWidth)
        btn.needsDisplay = true
        invalidateIntrinsicContentSize()
        needsLayout = true
        needsDisplay = true
    }

    func updateSegments(labels newLabels: [String], tooltips: [String?]? = nil, selectedIndex: Int, animated: Bool = false) {
        let clamped = newLabels.isEmpty ? 0 : max(0, min(newLabels.count - 1, selectedIndex))
        if newLabels == labels {
            for (idx, btn) in segmentButtons.enumerated() {
                btn.toolTip = (tooltips?.indices.contains(idx) == true) ? tooltips?[idx] : nil
            }
            if _selectedSegment != clamped || Int(round(slidePosition)) != clamped {
                setSelected(clamped, animated: animated && Design.shouldAnimate(in: self))
            }
            return
        }
        labels = newLabels
        rebuildSegments(tooltips: tooltips, selectedIndex: clamped)
    }

    var selectedSegment: Int {
        get { _selectedSegment }
        set { setSelected(newValue, animated: Design.shouldAnimate(in: self)) }
    }

    final class SegmentButton: NSButton {
        override func becomeFirstResponder() -> Bool { let result = super.becomeFirstResponder(); needsDisplay = true; return result }
        override func resignFirstResponder() -> Bool { let result = super.resignFirstResponder(); needsDisplay = true; return result }
        override var allowsVibrancy: Bool { false }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        let index: Int
        let compact: Bool
        weak var owner: DesignSegmentedControl?
        var isSelectedSegment = false { didSet { if oldValue != isSelectedSegment { needsDisplay = true } } }
        private var hoverTracking: NSTrackingArea?
        var hovered = false { didSet { if oldValue != hovered { needsDisplay = true } } }
        private var minWidthConstraint: NSLayoutConstraint?
        private var maxWidthConstraint: NSLayoutConstraint?
        private var customHorizontalPadding: CGFloat?
        private var customMinWidth: CGFloat?

        var preferredSegmentWidth: CGFloat {
            let fontSize: CGFloat = compact ? 11.5 : 12
            let hPad: CGFloat = customHorizontalPadding ?? (compact ? 18 : 22)
            let minW: CGFloat = customMinWidth ?? (compact ? 44 : 54)
            let textW = ceil((title as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: fontSize, weight: .semibold)]).width) + hPad
            let bounded = max(minW, textW)
            if let maxW = maxWidthConstraint?.constant {
                return min(maxW, bounded)
            }
            return bounded
        }

        init(title: String, index: Int, compact: Bool, maxWidth: CGFloat?, horizontalPadding: CGFloat? = nil, minWidth: CGFloat? = nil, owner: DesignSegmentedControl, action: Selector) {
            self.index = index
            self.compact = compact
            self.customHorizontalPadding = horizontalPadding
            self.customMinWidth = minWidth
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
            translatesAutoresizingMaskIntoConstraints = false
            let widthConstraint = widthAnchor.constraint(greaterThanOrEqualToConstant: minWidth ?? 44)
            widthConstraint.isActive = true
            self.minWidthConstraint = widthConstraint
            if let maxWidth {
                let maxC = widthAnchor.constraint(lessThanOrEqualToConstant: maxWidth)
                maxC.isActive = true
                self.maxWidthConstraint = maxC
            }
            updateWidthConstraints(maxWidth: maxWidth, horizontalPadding: horizontalPadding, minWidth: minWidth)
        }
        required init?(coder: NSCoder) { fatalError() }

        func updateWidthConstraints(maxWidth: CGFloat?, horizontalPadding: CGFloat? = nil, minWidth: CGFloat? = nil) {
            if let horizontalPadding { self.customHorizontalPadding = horizontalPadding }
            if let minWidth { self.customMinWidth = minWidth }
            let fontSize: CGFloat = compact ? 11.5 : 12
            let hPad: CGFloat = self.customHorizontalPadding ?? (compact ? 18 : 22)
            let minW: CGFloat = self.customMinWidth ?? (compact ? 44 : 54)
            let w = ceil((title as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: fontSize, weight: .semibold)]).width) + hPad
            let resolvedMin = max(minW, w)
            minWidthConstraint?.constant = maxWidth.map { min($0, resolvedMin) } ?? resolvedMin
            if let maxWidth {
                maxWidthConstraint?.constant = maxWidth
            }
            invalidateIntrinsicContentSize()
        }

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

        override func draw(_ dirtyRect: NSRect) {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let cornerR: CGFloat = compact ? 5.5 : 6
            let rect = bounds.insetBy(dx: 1, dy: 1)
            if window?.firstResponder === self { Design.blue.setStroke(); let ring = NSBezierPath(roundedRect: rect, xRadius: cornerR, yRadius: cornerR); ring.lineWidth = 2; ring.stroke() }
            let path = NSBezierPath(roundedRect: rect, xRadius: cornerR, yRadius: cornerR)
            if !isSelectedSegment && hovered {
                (isDark ? NSColor.white.withAlphaComponent(0.055) : NSColor.black.withAlphaComponent(0.035)).setFill()
                path.fill()
            }
            let fontSize: CGFloat = compact ? 11.5 : 12
            let weight: NSFont.Weight = isSelectedSegment ? .semibold : .medium
            let fg: NSColor = isSelectedSegment ? .labelColor : (hovered ? .labelColor : Design.secondary)
            let pStyle = NSMutableParagraphStyle()
            pStyle.alignment = .center
            pStyle.lineBreakMode = .byTruncatingTail
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: fontSize, weight: weight),
                .foregroundColor: fg,
                .paragraphStyle: pStyle
            ]
            let sz = (title as NSString).size(withAttributes: attrs)
            let hInset: CGFloat = compact ? 6 : 4
            let drawRect = NSRect(x: hInset, y: (bounds.height - sz.height) / 2, width: max(0, bounds.width - hInset * 2), height: sz.height)
            (title as NSString).draw(in: drawRect, withAttributes: attrs)
        }
    }

    init(
        labels: [String],
        trackingMode: NSSegmentedControl.SwitchTracking = .selectOne,
        target: AnyObject? = nil,
        action: Selector? = nil,
        compact: Bool = false,
        equalWidthSegments: Bool = true,
        maxSegmentWidth: CGFloat? = nil,
        segmentHorizontalPadding: CGFloat? = nil,
        minSegmentWidth: CGFloat? = nil
    ) {
        _ = trackingMode // Retained for NSSegmentedControl drop-in compatibility; single-selection is fixed.
        self.labels = labels
        self.compact = compact
        self.equalWidthSegments = equalWidthSegments
        self.maxSegmentWidth = maxSegmentWidth
        self.segmentHorizontalPadding = segmentHorizontalPadding
        self.minSegmentWidth = minSegmentWidth
        super.init(frame: .zero)
        self.target = target
        self.action = action
        focusRingType = .none
        translatesAutoresizingMaskIntoConstraints = false
        segmentStack.orientation = .horizontal
        segmentStack.distribution = equalWidthSegments ? .fillEqually : .fill
        segmentStack.spacing = 2
        addSubview(segmentStack)
        segmentStack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            segmentStack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 3),
            segmentStack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -3),
            segmentStack.topAnchor.constraint(equalTo: topAnchor, constant: 3),
            segmentStack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -3)
        ])
        rebuildSegments(tooltips: nil, selectedIndex: 0)
        setAccessibilityElement(false)
        setAccessibilityRole(.tabGroup)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func accessibilityChildren() -> [Any]? {
        segmentButtons
    }

    private func rebuildSegments(tooltips: [String?]?, selectedIndex: Int) {
        slideMotion.cancel()
        isSlideAnimating = false
        segmentStack.arrangedSubviews.forEach {
            segmentStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        segmentButtons.removeAll()
        let clamped = labels.isEmpty ? 0 : max(0, min(labels.count - 1, selectedIndex))
        _selectedSegment = clamped
        slidePosition = CGFloat(clamped)
        targetSlidePosition = slidePosition
        let btnHeight: CGFloat = compact ? 18 : 22
        for (idx, item) in labels.enumerated() {
            let btn = SegmentButton(title: item, index: idx, compact: compact, maxWidth: maxSegmentWidth, horizontalPadding: segmentHorizontalPadding, minWidth: minSegmentWidth, owner: self, action: #selector(segmentClicked(_:)))
            btn.isSelectedSegment = (idx == clamped)
            btn.setAccessibilityValue(idx == clamped ? 1 : 0)
            if let tooltips, tooltips.indices.contains(idx) {
                btn.toolTip = tooltips[idx]
            }
            if !equalWidthSegments {
                btn.setContentHuggingPriority(.required, for: .horizontal)
                btn.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
            }
            segmentButtons.append(btn)
            segmentStack.addArrangedSubview(btn)
            btn.heightAnchor.constraint(equalToConstant: btnHeight).isActive = true
        }
        invalidateIntrinsicContentSize()
        needsLayout = true
        needsDisplay = true
    }

    override var intrinsicContentSize: NSSize {
        let totalH: CGFloat = compact ? 24 : 28
        let totalW: CGFloat
        if equalWidthSegments, let maxBtnW = segmentButtons.map(\.preferredSegmentWidth).max() {
            totalW = 6 + maxBtnW * CGFloat(segmentButtons.count) + CGFloat(max(0, segmentButtons.count - 1)) * 2
        } else {
            totalW = segmentButtons.reduce(CGFloat(6)) { acc, b in
                acc + b.preferredSegmentWidth
            } + CGFloat(max(0, segmentButtons.count - 1)) * 2
        }
        return NSSize(width: totalW, height: totalH)
    }

    private func setSelected(_ index: Int, animated: Bool) {
        guard !labels.isEmpty else { return }
        if allowsNoSelection && index < 0 {
            _selectedSegment = -1
            slideMotion.cancel()
            isSlideAnimating = false
            for btn in segmentButtons {
                btn.isSelectedSegment = false
                btn.setAccessibilityValue(0)
            }
            needsDisplay = true
            return
        }
        let wasDeselected = _selectedSegment < 0
        let clamped = max(0, min(labels.count - 1, index))
        let targetPos = CGFloat(clamped)
        if !wasDeselected && _selectedSegment == clamped && isSlideAnimating && abs(targetSlidePosition - targetPos) < 0.001 {
            return
        }
        _selectedSegment = clamped
        for (idx, btn) in segmentButtons.enumerated() {
            btn.isSelectedSegment = (idx == clamped)
            btn.setAccessibilityValue(idx == clamped ? 1 : 0)
        }
        targetSlidePosition = targetPos
        if animated && !wasDeselected && abs(targetPos - slidePosition) > 0.01 {
            isSlideAnimating = true
            // 使用单调无越界过冲的 .sweep (260ms cubic-out) 曲线，确保 2 段与多段控件及首尾边界拥有完全一致的丝滑胶囊滑行手感。
            slideMotion.animate(in: self, from: slidePosition, to: targetPos, curve: .sweep, threshold: 0.01, apply: { [weak self] pos in
                self?.slidePosition = pos
                self?.needsDisplay = true
            }, completion: { [weak self] in
                guard let self else { return }
                self.isSlideAnimating = false
                self.slidePosition = targetPos
                self.needsDisplay = true
            })
        } else {
            slideMotion.cancel()
            isSlideAnimating = false
            slidePosition = targetPos
            needsDisplay = true
        }
    }

    @objc private func segmentClicked(_ sender: SegmentButton) {
        setSelected(sender.index, animated: Design.shouldAnimate(in: self))
        if let action {
            NSApp.sendAction(action, to: target, from: self)
        }
    }

    func moveSelection(by delta: Int) {
        guard isEnabled, !segmentButtons.isEmpty else { return }
        let next = max(0, min(segmentButtons.count - 1, _selectedSegment + delta))
        let targetBtn = segmentButtons[next]
        window?.makeFirstResponder(targetBtn)
        if next != _selectedSegment {
            setSelected(next, animated: Design.shouldAnimate(in: self))
            if let action {
                NSApp.sendAction(action, to: target, from: self)
            }
        }
    }

    override func layout() {
        super.layout()
        needsDisplay = true
    }

    private func interpolatedThumbRect() -> NSRect {
        guard !segmentButtons.isEmpty else { return .zero }
        let lowIdx = max(0, min(segmentButtons.count - 1, Int(floor(slidePosition))))
        let highIdx = max(0, min(segmentButtons.count - 1, Int(ceil(slidePosition))))
        let frac = max(0, min(1, slidePosition - CGFloat(lowIdx)))
        let r1 = convert(segmentButtons[lowIdx].bounds, from: segmentButtons[lowIdx])
        let r2 = convert(segmentButtons[highIdx].bounds, from: segmentButtons[highIdx])
        if r1.width <= 1 {
            let inset: CGFloat = 3
            let spacing: CGFloat = 2
            let count = CGFloat(max(1, labels.count))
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

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let outerRadius: CGFloat = compact ? 7.5 : 8
        let thumbRadius: CGFloat = compact ? 5.5 : 6
        let outerRect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let outerPath = NSBezierPath(roundedRect: outerRect, xRadius: outerRadius, yRadius: outerRadius)
        (isDark ? NSColor.white.withAlphaComponent(0.05) : NSColor.black.withAlphaComponent(0.058)).setFill()
        outerPath.fill()
        (isDark ? NSColor.white.withAlphaComponent(0.07) : NSColor.black.withAlphaComponent(0.075)).setStroke()
        outerPath.lineWidth = 0.5
        outerPath.stroke()

        if _selectedSegment < 0 { return }
        let thumbRect = interpolatedThumbRect().insetBy(dx: 0.5, dy: 0.5)
        guard thumbRect.width > 1 && thumbRect.height > 1 else { return }
        let thumbPath = NSBezierPath(roundedRect: thumbRect, xRadius: thumbRadius, yRadius: thumbRadius)

        NSGraphicsContext.saveGraphicsState()
        let thumbShadow = NSShadow()
        thumbShadow.shadowColor = isDark
            ? NSColor.black.withAlphaComponent(0.38)
            : NSColor.black.withAlphaComponent(0.14)
        thumbShadow.shadowOffset = NSSize(width: 0, height: -1.0)
        thumbShadow.shadowBlurRadius = 2.5
        thumbShadow.set()

        let fill = isDark ? NSColor.white.withAlphaComponent(0.14) : NSColor.white.withAlphaComponent(0.99)
        fill.setFill()
        thumbPath.fill()
        NSGraphicsContext.restoreGraphicsState()

        (isDark ? NSColor.white.withAlphaComponent(0.16) : NSColor.black.withAlphaComponent(0.12)).setStroke()
        thumbPath.lineWidth = 0.6
        thumbPath.stroke()
        Design.drawSpecularBevel(in: thumbRect, cornerRadius: thumbRadius, isDark: isDark)
    }

    deinit {
        slideMotion.cancel()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            slideMotion.cancel()
            isSlideAnimating = false
            if _selectedSegment >= 0 {
                slidePosition = CGFloat(_selectedSegment)
                targetSlidePosition = slidePosition
            }
        }
    }
}

// Custom macOS pill switch that preserves active blue tint when enabled even when the window is unfocused/inactive.
