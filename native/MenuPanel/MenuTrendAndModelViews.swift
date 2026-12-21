import Cocoa
final class MenuTrendChartView: NSView {
    override var allowsVibrancy: Bool { false }
    enum Dimension: String {
        case tokens = "tokens"
        case requests = "requests"
    }

    struct Bucket: Equatable {
        let label: String
        let tooltipLabel: String
        let value: Int
        let isFuture: Bool
    }

    var dimension: Dimension = .tokens {
        didSet {
            if oldValue != dimension {
                setAccessibilityLabel(dimension == .tokens ? L10n.t("menu_panel.chart.tokens_a11y", fallback: "菜单栏 Token 用量趋势图") : L10n.t("menu_panel.chart.requests_a11y", fallback: "菜单栏请求数趋势图"))
                needsDisplay = true
            }
        }
    }
    private var revealProgress: CGFloat = 1.0
    private let revealMotion = DesignMotion()
    private let hoverMotion = DesignMotion()
    private var animatedHoverX: CGFloat? = nil
    var onHoverBucket: ((Bucket?) -> Void)?
    private var hoverTrackingArea: NSTrackingArea?
    private var hoveredIndex: Int? = nil {
        didSet { if oldValue != hoveredIndex { needsDisplay = true } }
    }
    var buckets: [Bucket] = [] {
        didSet {
            guard oldValue != buckets else { return }
            hoveredIndex = nil
            animatedHoverX = nil
            hoverMotion.cancel()
            startRevealAnimation()
        }
    }

    override init(frame frameRect: NSRect = .zero) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 86).isActive = true
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
        setAccessibilityLabel(L10n.t("menu_panel.chart.tokens_a11y", fallback: "菜单栏 Token 用量趋势图"))
    }
    required init?(coder: NSCoder) { fatalError() }
    deinit {
        revealMotion.cancel()
        hoverMotion.cancel()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    func resetHoverState() {
        hoverMotion.cancel()
        animatedHoverX = nil
        if hoveredIndex != nil {
            hoveredIndex = nil
            toolTip = nil
            onHoverBucket?(nil)
        }
    }

    func stopAnimation() {
        revealMotion.cancel()
        revealProgress = 1.0
        alphaValue = 1.0
        resetHoverState()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { stopAnimation() }
    }

    private func startRevealAnimation() {
        revealMotion.cancel()
        guard Design.shouldAnimate(in: self), buckets.contains(where: { $0.value > 0 && !$0.isFuture }) else {
            revealProgress = 1.0
            alphaValue = 1.0
            needsDisplay = true
            return
        }
        revealProgress = 0.0
        alphaValue = 1.0
        revealMotion.animate(in: self, from: 0.0, to: 1.0, curve: .sweep, threshold: 0.01) { [weak self] val in
            self?.revealProgress = val
            self?.needsDisplay = true
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = hoverTrackingArea { removeTrackingArea(area) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        hoverTrackingArea = area
        addTrackingArea(area)
    }

    private let leftGutter: CGFloat = 42
    private let rightPad: CGFloat = 6

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        guard bounds.contains(pt), !buckets.isEmpty,
              buckets.contains(where: { !$0.isFuture && $0.value > 0 }) else {
            resetHoverState()
            return
        }
        let usableWidth = max(40, bounds.width - leftGutter - rightPad)
        let slotWidth = usableWidth / CGFloat(buckets.count)
        let idx = Int(floor((pt.x - leftGutter) / slotWidth))
        if buckets.indices.contains(idx) {
            let targetX = leftGutter + (CGFloat(idx) + 0.5) * slotWidth
            if hoveredIndex != idx {
                if let currentX = animatedHoverX, Design.shouldAnimate(in: self) {
                    hoverMotion.animate(in: self, from: currentX, to: targetX, curve: .hover, threshold: 0.5) { [weak self] val in
                        self?.animatedHoverX = val
                        self?.needsDisplay = true
                    }
                } else {
                    hoverMotion.cancel()
                    animatedHoverX = targetX
                }
                hoveredIndex = idx
            } else if animatedHoverX == nil {
                animatedHoverX = targetX
            }
            let item = buckets[idx]
            toolTip = nil
            onHoverBucket?(item)
        } else {
            resetHoverState()
        }
    }

    override func mouseExited(with event: NSEvent) {
        resetHoverState()
    }

    private func formatAxisValue(_ value: Int) -> String {
        if dimension == .tokens {
            return InterfaceText.formatCompactTokens(value, formatSmallWithLocale: true)
        }
        return value >= 1000 ? String(format: "%.1fK", locale: Locale(identifier: "en_US_POSIX"), Double(value) / 1000.0) : "\(value)"
    }

    override func draw(_ dirtyRect: NSRect) {
        let chartBottom: CGFloat = 20
        let chartTop: CGFloat = bounds.height - 6
        let chartHeight = max(20, chartTop - chartBottom)
        let usableWidth = max(40, bounds.width - leftGutter - rightPad)
        let axisAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .regular),
            .foregroundColor: Design.secondary
        ]

        let peakVal = buckets.filter { !$0.isFuture }.map(\.value).max() ?? 0
        guard !buckets.isEmpty, peakVal > 0 else {
            let emptyStr = (buckets.isEmpty ? L10n.t("component.chart.no_sessions", fallback: "暂无该时段会话记录") : L10n.t("component.chart.no_distribution", fallback: "当前时段暂无消耗分布")) as NSString
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 11.5),
                .foregroundColor: Design.secondary
            ]
            let sz = emptyStr.size(withAttributes: attrs)
            emptyStr.draw(at: NSPoint(x: (bounds.width - sz.width) / 2, y: (bounds.height - sz.height) / 2), withAttributes: attrs)
            return
        }

        let baseLine = NSBezierPath()
        baseLine.move(to: NSPoint(x: leftGutter, y: chartBottom))
        baseLine.line(to: NSPoint(x: bounds.width - rightPad, y: chartBottom))
        designHairline(lightAlpha: 0.22, darkAlpha: 0.22).setStroke()
        baseLine.lineWidth = 1
        baseLine.stroke()

        let peakText = formatAxisValue(peakVal) as NSString
        let peakSize = peakText.size(withAttributes: axisAttrs)
        peakText.draw(at: NSPoint(x: max(2, leftGutter - 6 - peakSize.width), y: chartTop - peakSize.height), withAttributes: axisAttrs)

        let zeroText = "0" as NSString
        let zeroSize = zeroText.size(withAttributes: axisAttrs)
        zeroText.draw(at: NSPoint(x: max(2, leftGutter - 6 - zeroSize.width), y: chartBottom - zeroSize.height / 2), withAttributes: axisAttrs)

        let peakLine = NSBezierPath()
        peakLine.move(to: NSPoint(x: leftGutter, y: chartTop))
        peakLine.line(to: NSPoint(x: bounds.width - rightPad, y: chartTop))
        peakLine.setLineDash([3, 4], count: 2, phase: 0)
        designHairline().setStroke()
        peakLine.lineWidth = 0.8
        peakLine.stroke()

        let count = buckets.count
        let slotWidth = usableWidth / CGFloat(count)
        let barWidth = min(18, max(3.5, slotWidth * 0.64))
        let effectiveStep: Int = count > 20 ? 6 : (count > 10 ? 3 : (count > 6 ? 2 : 1))
        var lastDrawnRight: CGFloat = -999.0
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let baseSlotFill = NSColor.labelColor.withAlphaComponent(isDark ? 0.12 : 0.08)
        let cursorFill = NSColor.labelColor.withAlphaComponent(isDark ? 0.065 : 0.045)
        let normalGrad = NSGradient(starting: Design.blue.withAlphaComponent(0.72), ending: Design.blue)
        let hoverGrad = NSGradient(starting: Design.blue.withAlphaComponent(0.90), ending: Design.blue)

        for (idx, bucket) in buckets.enumerated() {
            let cx = leftGutter + (CGFloat(idx) + 0.5) * slotWidth
            let isHovered = (hoveredIndex == idx)

            // 0 柱位浅灰基槽
            if !bucket.isFuture {
                let baseH: CGFloat = 2.5
                let baseRect = NSRect(x: cx - barWidth / 2, y: chartBottom, width: barWidth, height: baseH)
                let basePath = NSBezierPath(roundedRect: baseRect, xRadius: min(1.25, barWidth / 2), yRadius: min(1.25, barWidth / 2))
                baseSlotFill.setFill()
                basePath.fill()
            }

            // 悬停即时跟随微光光标
            if isHovered && !bucket.isFuture {
                let cursorCenterX = animatedHoverX ?? cx
                let cursorRect = NSRect(x: cursorCenterX - slotWidth * 0.44, y: chartBottom, width: slotWidth * 0.88, height: chartHeight)
                let cursorPath = NSBezierPath(roundedRect: cursorRect, xRadius: 4, yRadius: 4)
                cursorFill.setFill()
                cursorPath.fill()
            }

            if !bucket.isFuture && bucket.value > 0 {
                let ratio = max(0.06, min(1.0, CGFloat(bucket.value) / CGFloat(peakVal))) * revealProgress
                let bh = max(3.0, chartHeight * ratio)
                let bx = cx - barWidth / 2
                let by = chartBottom
                let r = min(2.5, min(barWidth / 2, bh / 2))
                let barPath = NSBezierPath()
                barPath.move(to: NSPoint(x: bx, y: by))
                barPath.line(to: NSPoint(x: bx, y: by + bh - r))
                barPath.appendArc(withCenter: NSPoint(x: bx + r, y: by + bh - r), radius: r, startAngle: 180, endAngle: 90, clockwise: true)
                barPath.line(to: NSPoint(x: bx + barWidth - r, y: by + bh))
                barPath.appendArc(withCenter: NSPoint(x: bx + barWidth - r, y: by + bh - r), radius: r, startAngle: 90, endAngle: 0, clockwise: true)
                barPath.line(to: NSPoint(x: bx + barWidth, y: by))
                barPath.close()

                (isHovered ? hoverGrad : normalGrad)?.draw(in: barPath, angle: 90)
            }

            let isStepMatch = (idx % effectiveStep == 0)
            let isLast = (idx == count - 1)
            let isNearLast = (count - 1 - idx < effectiveStep / 2)
            if (isStepMatch && !isNearLast) || (isLast && !isStepMatch) {
                let ns = bucket.label as NSString
                let sz = ns.size(withAttributes: axisAttrs)
                let drawX = max(2, min(bounds.width - sz.width - 2, cx - sz.width / 2))
                if drawX >= lastDrawnRight + 6 {
                    ns.draw(at: NSPoint(x: drawX, y: 2), withAttributes: axisAttrs)
                    lastDrawnRight = drawX + sz.width
                }
            }
        }

        // 柱体即时跟随数据胶囊
        if let hIdx = hoveredIndex, buckets.indices.contains(hIdx) {
            let b = buckets[hIdx]
            let cx = animatedHoverX ?? (leftGutter + (CGFloat(hIdx) + 0.5) * slotWidth)
            let ratio = peakVal > 0 ? max(0.06, min(1.0, CGFloat(b.value) / CGFloat(peakVal))) : 0
            let barH = (!b.isFuture && b.value > 0) ? chartHeight * ratio : 0
            let capStr: NSString
            if b.isFuture {
                capStr = L10n.t("menu_panel.chart.future", fallback: "未到达") as NSString
            } else if dimension == .tokens {
                capStr = InterfaceText.formatCompactTokens(b.value, formatSmallWithLocale: true) as NSString
            } else {
                capStr = InterfaceText.formatInteger(b.value) as NSString
            }
            let capAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .semibold),
                .foregroundColor: NSColor.white
            ]
            let capSize = capStr.size(withAttributes: capAttrs)
            let capW = capSize.width + 12
            let capH: CGFloat = 18
            let minX = leftGutter
            let maxX = max(minX, bounds.width - rightPad - capW)
            let capX = max(minX, min(maxX, cx - capW / 2))
            let capY = min(chartTop - capH, max(chartBottom + barH + 4, chartBottom + 10))
            let capRect = NSRect(x: capX, y: capY, width: capW, height: capH)
            let capPath = NSBezierPath(roundedRect: capRect, xRadius: capH / 2, yRadius: capH / 2)
            Design.chartTooltipFill.setFill()
            capPath.fill()
            Design.chartTooltipBorder.setStroke()
            capPath.lineWidth = 0.5
            capPath.stroke()
            capStr.draw(at: NSPoint(x: capX + (capW - capSize.width) / 2, y: capY + (capH - capSize.height) / 2), withAttributes: capAttrs)
        }
    }
}

final class MenuPlainClickButton: NSButton {
    var focusRingCornerRadius: CGFloat = 6
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        title = ""
        bezelStyle = .inline
        isBordered = false
        focusRingType = .exterior
        refusesFirstResponder = false
        wantsLayer = true
    }
    required init?(coder: NSCoder) { fatalError() }
    override var focusRingMaskBounds: NSRect { bounds }
    override func drawFocusRingMask() {
        NSBezierPath(roundedRect: bounds, xRadius: focusRingCornerRadius, yRadius: focusRingCornerRadius).fill()
    }
    override func draw(_ dirtyRect: NSRect) {
        // Custom container row handles its own background; suppress NSButtonCell's default highlight flash.
    }
}

final class MenuCircularFocusButton: NSButton {
    private var hoverTrackingArea: NSTrackingArea?
    private var isHovered = false {
        didSet {
            if oldValue != isHovered { needsDisplay = true }
        }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        title = ""
        bezelStyle = .inline
        isBordered = false
        focusRingType = .exterior
        setButtonType(.momentaryChange)
        refusesFirstResponder = false
    }
    required init?(coder: NSCoder) { fatalError() }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = hoverTrackingArea { removeTrackingArea(area) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        hoverTrackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { isHovered = false }
    }

    override func draw(_ dirtyRect: NSRect) {
        if isHovered && isEnabled {
            let circleRect = bounds.insetBy(dx: 0.75, dy: 0.75)
            let path = NSBezierPath(ovalIn: circleRect)
            Design.blue.withAlphaComponent(0.14).setFill()
            path.fill()
            Design.blue.withAlphaComponent(0.42).setStroke()
            path.lineWidth = 1.0
            path.stroke()
        }
        super.draw(dirtyRect)
    }

    override var focusRingMaskBounds: NSRect { bounds }
    override func drawFocusRingMask() {
        NSBezierPath(ovalIn: bounds).fill()
    }
}

/// 采用原生 .overlay 悬浮半透明滚动条、绝不挤占内容区宽度，并自带顶部/底部 Soft Scroll Edge 柔和渐隐的滚动容器。
final class MenuSilentScrollView: NSScrollView {
    private let scrollEdgeFeather = ScrollEdgeFeatherMask(
        topFadeHeight: 18.0,
        bottomFadeHeight: 16.0,
        rampDistance: 14.0,
        attachTarget: .scrollView
    )
    private var boundsObserver: NSObjectProtocol?

    var currentTopFeatherStrength: CGFloat { scrollEdgeFeather.lastTopStrength }
    var currentBottomFeatherStrength: CGFloat { scrollEdgeFeather.lastBottomStrength }

    func refreshScrollEdgeFeather() {
        scrollEdgeFeather.update(for: self)
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        hasVerticalScroller = true
        hasHorizontalScroller = false
        autohidesScrollers = true
        scrollerStyle = .overlay
        drawsBackground = false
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

    override var scrollerStyle: NSScroller.Style {
        get { .overlay }
        set { super.scrollerStyle = .overlay }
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
        contentView.frame = bounds
        #if NATIVE_UI_TEST
        verticalScroller?.frame = .zero
        horizontalScroller?.frame = .zero
        #endif
        scrollEdgeFeather.update(for: self)
    }
}

final class MenuModelUsageItemView: NSView {
    let rawModel: String
    let iconView: NSImageView = {
        let view = NSImageView(
            image: NSImage(systemSymbolName: "hexagon", accessibilityDescription: nil)
                ?? NSImage(systemSymbolName: "square", accessibilityDescription: nil)
                ?? NSImage()
        )
        view.setAccessibilityElement(false)
        view.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 11, weight: .regular)
        view.contentTintColor = Design.secondary
        view.imageScaling = .scaleProportionallyDown
        view.translatesAutoresizingMaskIntoConstraints = false
        return view
    }()
    let nameLabel: NSTextField
    let statusBadge: PillBadge
    let tokensLabel: NSTextField
    let shareBar = MenuMeterBar()

    init(
        model: String,
        rawModelKey: String? = nil,
        tokensText: String,
        shareFraction: CGFloat,
        badgeText: String = "",
        badgeTint: NSColor = accessibleWarningColor()
    ) {
        let resolvedRawKey = (rawModelKey?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? model
        self.rawModel = resolvedRawKey
        let display = model
        self.nameLabel = text(display, size: 12, weight: .semibold, color: .labelColor, wrap: true)
        self.statusBadge = pillBadge(badgeText, color: badgeTint)
        self.tokensLabel = text(tokensText, size: 12, weight: .semibold, color: .labelColor)
        super.init(frame: .zero)

        nameLabel.maximumNumberOfLines = 2
        nameLabel.lineBreakMode = .byWordWrapping
        nameLabel.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        nameLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        nameLabel.setAccessibilityHelp((display != resolvedRawKey) ? resolvedRawKey : nil)
        statusBadge.label.font = .systemFont(ofSize: 9.5, weight: .semibold)
        let cleanBadge = badgeText.trimmingCharacters(in: .whitespacesAndNewlines)
        statusBadge.isHidden = cleanBadge.isEmpty
        statusBadge.setContentHuggingPriority(.required, for: .horizontal)
        statusBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        statusBadge.setAccessibilityElement(false)
        tokensLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        tokensLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        if let brand = ModelIcons.brands(for: resolvedRawKey).first, let image = ModelIcons.image(brand) {
            iconView.image = image
            iconView.contentTintColor = ModelIcons.tintColor(for: image)
        }
        iconView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            iconView.widthAnchor.constraint(equalToConstant: 14),
            iconView.heightAnchor.constraint(equalToConstant: 14)
        ])

        shareBar.tint = Design.blue
        shareBar.fraction = max(0.02, min(1.0, shareFraction))
        shareBar.heightAnchor.constraint(equalToConstant: 4.5).isActive = true

        let topRow = horizontal([iconView, nameLabel, statusBadge, flexibleSpace(), tokensLabel], spacing: 6)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        let stack = vertical([topRow, shareBar], spacing: 4)
        fillWidth(topRow, in: stack)
        fillWidth(shareBar, in: stack)
        addSubview(stack)
        pin(stack, to: self, inset: 2)

        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel(Self.accessibilityText(display: display, tokensText: tokensText, badgeText: cleanBadge))
    }
    required init?(coder: NSCoder) { fatalError() }

    private static func accessibilityText(display: String, tokensText: String, badgeText: String = "") -> String {
        let base = L10n.shared.isEnglish ? "\(display), \(tokensText) Tokens" : "\(display)，\(tokensText) Token"
        return badgeText.isEmpty ? base : "\(base) · \(badgeText)"
    }

    func update(
        displayName: String? = nil,
        tokensText: String,
        shareFraction: CGFloat,
        badgeText: String = "",
        badgeTint: NSColor = accessibleWarningColor()
    ) {
        let nextDisplay = displayName ?? nameLabel.stringValue
        let cleanBadge = badgeText.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayChanged = nameLabel.stringValue != nextDisplay
        let tokensChanged = tokensLabel.stringValue != tokensText
        let badgeWasHidden = statusBadge.isHidden
        let badgeTitleBefore = statusBadge.title
        if displayChanged {
            nameLabel.stringValue = nextDisplay
            nameLabel.setAccessibilityHelp((nextDisplay != rawModel) ? rawModel : nil)
        }
        if tokensChanged {
            tokensLabel.stringValue = tokensText
        }
        statusBadge.isHidden = cleanBadge.isEmpty
        if !cleanBadge.isEmpty {
            if statusBadge.title != cleanBadge { statusBadge.title = cleanBadge }
            statusBadge.tint = badgeTint
        }
        let badgeChanged = badgeWasHidden != statusBadge.isHidden || badgeTitleBefore != statusBadge.title
        if displayChanged || tokensChanged || badgeChanged {
            setAccessibilityLabel(Self.accessibilityText(display: nextDisplay, tokensText: tokensText, badgeText: cleanBadge))
        }
        shareBar.fraction = max(0.02, min(1.0, shareFraction))
    }
}

typealias MenuModelUsageRow = MenuModelUsageItemView


extension SshHostTagBadge {
    /// 兼容属性：返回徽章当前展示的主机标签文本。
    var title: String { label.stringValue }
}

