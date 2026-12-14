import Cocoa
import QuartzCore

// MARK: - QuotaBarView (三层分离配额组件：名称+百分比、细轨道进度条、重置倒计时)
final class QuotaBarView: NSView {
    final class TrackView: NSView {
        var percentage: Int = 0 {
            didSet {
                guard oldValue != percentage else { return }
                animateTo(CGFloat(percentage))
            }
        }
        private var displayedPercentage: CGFloat = 0
        private let motion = DesignMotion()
        var percentageKnown: Bool = true
        var staleData: Bool = false

        deinit { motion.cancel() }

        private func animateTo(_ target: CGFloat) {
            motion.cancel()
            guard Design.shouldAnimate(in: self) else {
                displayedPercentage = target
                needsDisplay = true
                return
            }
            let start = displayedPercentage
            if abs(target - start) < 0.5 {
                displayedPercentage = target
                needsDisplay = true
                return
            }
            motion.animate(in: self, from: start, to: target, curve: .sweep, threshold: 0.5) { [weak self] val in
                self?.displayedPercentage = val
                self?.needsDisplay = true
            }
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window == nil {
                motion.cancel()
                displayedPercentage = CGFloat(percentage)
            }
        }

        var healthyTint: NSColor = Design.blue

        override func draw(_ dirtyRect: NSRect) {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let radius: CGFloat = bounds.height / 2.0
            let trackRect = bounds.insetBy(dx: 0.5, dy: 0.5)
            let trackPath = NSBezierPath(roundedRect: trackRect, xRadius: radius, yRadius: radius)

            Design.track.setFill()
            trackPath.fill()

            NSColor(white: isDark ? 1.0 : 0.0, alpha: isDark ? 0.055 : 0.045).setStroke()
            trackPath.lineWidth = 0.5
            trackPath.stroke()

            // 填充长度对应剩余配额，低配额联动警示色/危急色；允许归零时由 DesignMotion 平滑过渡至空轨
            if percentageKnown && displayedPercentage > 0.001 {
                let rawFillW = min(bounds.width, bounds.width * displayedPercentage / 100.0)
                let fillW = percentage > 0 ? max(trackRect.height, rawFillW) : rawFillW
                if fillW > 0 {
                    let fillRect = NSRect(x: 0, y: 0, width: fillW, height: bounds.height)
                    NSGraphicsContext.current?.saveGraphicsState()
                    trackPath.addClip()
                    let baseColor: NSColor
                    if percentage <= 10 {
                        baseColor = accessibleDangerColor()
                    } else if percentage <= 30 {
                        baseColor = accessibleWarningColor()
                    } else {
                        baseColor = healthyTint
                    }
                    let startTint = staleData ? baseColor.withAlphaComponent(0.35) : baseColor.withAlphaComponent(0.78)
                    let endTint = staleData ? baseColor.withAlphaComponent(0.45) : baseColor
                    let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius)
                    if let grad = NSGradient(starting: startTint, ending: endTint) {
                        grad.draw(in: fillPath, angle: 0)
                    } else {
                        endTint.setFill()
                        fillPath.fill()
                    }
                    if !staleData {
                        let highlightRect = NSRect(x: 0, y: bounds.height * 0.52, width: fillW, height: bounds.height * 0.42)
                        NSColor.white.withAlphaComponent(isDark ? 0.14 : 0.22).setFill()
                        NSBezierPath(roundedRect: highlightRect, xRadius: radius, yRadius: radius).fill()
                    }
                    NSGraphicsContext.current?.restoreGraphicsState()
                }
            }
        }
    }

    let titleLabel = text("", size: 11, weight: .regular, color: .labelColor)
    let percentageLabel = NSTextField(labelWithString: "")
    let trackView = TrackView()
    let resetLabel = text("", size: 10, color: Design.secondary)
    let iconView = NSImageView()
    let secondaryIconView = NSImageView()

    enum ResetUrgency: Equatable {
        case auto
        case normal
        case soon
        case danger
    }

    private(set) var percentage: Int = 0
    private(set) var percentageKnown: Bool = true
    private(set) var staleData: Bool = false
    private var rawResetText: String = ""
    private var currentIconName: String = "hexagon"
    var resetUrgency: ResetUrgency = .auto {
        didSet {
            if oldValue != resetUrgency { applyColor() }
        }
    }
    var unknownPlaceholder: String = L10n.t("common.pending_refresh", fallback: "待刷新")

    private static func displayResetText(from normalized: String) -> String {
        guard !normalized.isEmpty else { return "" }
        if normalized.localizedCaseInsensitiveContains("reset overdue"),
           normalized.localizedCaseInsensitiveContains("stale data") {
            return "Stale · Overdue"
        }
        return normalized
    }

    private func applyResetTypography(for displayText: String) {
        let isCompactLong = displayText.count > 16 && (staleData || displayText.localizedCaseInsensitiveContains("overdue"))
        resetLabel.font = .monospacedDigitSystemFont(ofSize: isCompactLong ? 9.5 : 10, weight: staleData ? .medium : .regular)
        // 过期状态决定数字可信度，窄宽时优先保障「数据已过期 / Stale」完整展示不被截成单字
        resetLabel.setContentCompressionResistancePriority(
            NSLayoutConstraint.Priority(staleData ? 245 : 235),
            for: .horizontal
        )
    }

    private var leftStack: NSStackView!
    private var topRow: NSStackView!
    private var containerStack: NSStackView!

    // 百分比文字颜色：普通用主文字色；低配额变橙/红；未知为次级灰
    private var percentageTextColor: NSColor {
        if staleData { return accessibleWarningColor() }
        guard percentageKnown else { return Design.secondary }
        if percentage <= 10 {
            return accessibleDangerColor()
        } else if percentage <= 30 {
            return accessibleWarningColor()
        } else {
            return .labelColor
        }
    }

    // 重置倒计时颜色：优先采用显式语义枚举 ResetUrgency，auto 模式下回退匹配双语倒计时文案
    private var resetTextColor: NSColor {
        switch resetUrgency {
        case .danger:
            return Design.dangerText
        case .soon:
            return Design.warningText
        case .normal:
            return staleData ? Design.warningText : Design.secondary
        case .auto:
            let text = resetLabel.stringValue
            let isDanger = text.contains("已过") || text.contains("告急") || text.localizedCaseInsensitiveContains("overdue") || text.localizedCaseInsensitiveContains("exhausted") || text.localizedCaseInsensitiveContains("passed")
            if isDanger {
                return Design.dangerText
            }
            let isSoon = text.contains("即将重置") || text.localizedCaseInsensitiveContains("soon")
            if isSoon || staleData {
                return Design.warningText
            }
            return Design.secondary
        }
    }

    init(title: String = "", percentage: Int? = nil, resetText: String = "", icon: String = "hexagon", unknownPlaceholder: String? = nil, stale: Bool = false) {
        self.percentage = max(0, min(100, percentage ?? 0))
        self.percentageKnown = percentage != nil
        self.staleData = stale
        self.currentIconName = icon
        if let unknownPlaceholder = unknownPlaceholder {
            self.unknownPlaceholder = unknownPlaceholder
        } else {
            self.unknownPlaceholder = L10n.t("common.unknown", fallback: "未知")
        }
        trackView.percentage = self.percentage
        trackView.percentageKnown = self.percentageKnown
        trackView.staleData = self.staleData

        iconView.image = icon.isEmpty ? nil : NSImage(systemSymbolName: icon, accessibilityDescription: nil)
        iconView.contentTintColor = .secondaryLabelColor
        iconView.setContentHuggingPriority(.required, for: .horizontal)
        iconView.setContentCompressionResistancePriority(.required, for: .horizontal)
        iconView.isHidden = icon.isEmpty
        secondaryIconView.isHidden = true
        for image in [iconView,secondaryIconView] {
            image.translatesAutoresizingMaskIntoConstraints = false; image.imageScaling = .scaleProportionallyUpOrDown
            NSLayoutConstraint.activate([image.widthAnchor.constraint(equalToConstant:14),image.heightAnchor.constraint(equalToConstant:14)])
            image.setAccessibilityElement(false)
        }

        leftStack = horizontal([iconView, secondaryIconView, titleLabel], spacing: 4)
        let topSpacer = flexibleSpace()
        topRow = horizontal([leftStack, topSpacer, resetLabel, percentageLabel], spacing: 4)
        topRow.setCustomSpacing(2, after: leftStack)
        topRow.setCustomSpacing(2, after: topSpacer)
        topRow.alignment = .centerY

        containerStack = vertical([topRow, trackView], spacing: 4.5)
        containerStack.detachesHiddenViews = true
        containerStack.alignment = .leading

        super.init(frame: .zero)

        titleLabel.stringValue = title
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentHuggingPriority(NSLayoutConstraint.Priority(245), for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(240), for: .horizontal)

        let normalizedReset = InterfaceText.countdown(resetText)
        self.rawResetText = normalizedReset
        let shownReset = Self.displayResetText(from: normalizedReset)
        resetLabel.stringValue = shownReset
        resetLabel.alignment = .right
        resetLabel.lineBreakMode = .byTruncatingTail
        resetLabel.setContentHuggingPriority(NSLayoutConstraint.Priority(230), for: .horizontal)
        applyResetTypography(for: shownReset)
        resetLabel.isHidden = resetLabel.stringValue.isEmpty

        percentageLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        percentageLabel.alignment = .right
        percentageLabel.stringValue = percentageKnown ? "\(self.percentage)%" : self.unknownPlaceholder
        percentageLabel.setContentHuggingPriority(.required, for: .horizontal)
        percentageLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        percentageLabel.widthAnchor.constraint(greaterThanOrEqualToConstant: 36).isActive = true

        addSubview(containerStack)
        containerStack.translatesAutoresizingMaskIntoConstraints = false
        trackView.translatesAutoresizingMaskIntoConstraints = false

        let bottomTie = containerStack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2)
        bottomTie.priority = .defaultHigh
        NSLayoutConstraint.activate([
            containerStack.leadingAnchor.constraint(equalTo: leadingAnchor),
            containerStack.trailingAnchor.constraint(equalTo: trailingAnchor),
            containerStack.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            bottomTie,
            topRow.widthAnchor.constraint(equalTo: containerStack.widthAnchor),
            trackView.widthAnchor.constraint(equalTo: containerStack.widthAnchor),
            trackView.heightAnchor.constraint(equalToConstant: 8)
        ])

        applyModelIcon(fallback: icon)
        applyColor()
        updateAccessibility()
    }

    func useComfortableLayout() {
        containerStack.spacing = 5.5
        for constraint in trackView.constraints where constraint.firstAttribute == .height { constraint.constant = 8 }
        trackView.isHidden = false
        resetLabel.isHidden = resetLabel.stringValue.isEmpty
        let minH = heightAnchor.constraint(greaterThanOrEqualToConstant: 34)
        minH.priority = .defaultHigh
        minH.isActive = true
    }
    func useCompactLayout() {
        containerStack.spacing = 4.5
        for constraint in trackView.constraints where constraint.firstAttribute == .height { constraint.constant = 8 }
        trackView.isHidden = false
        resetLabel.isHidden = resetLabel.stringValue.isEmpty
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyColor()
        trackView.needsDisplay = true
    }

    private func applyColor() {
        titleLabel.textColor = .labelColor
        if ModelIcons.brands(for:titleLabel.stringValue).isEmpty { iconView.contentTintColor = .secondaryLabelColor }
        trackView.healthyTint = Design.blue
        percentageLabel.textColor = percentageTextColor
        resetLabel.textColor = resetTextColor
        trackView.needsDisplay = true
        needsDisplay = true
    }

    private func updateAccessibility() {
        var desc = titleLabel.stringValue.isEmpty ? L10n.t("component.quota.remaining", fallback: "剩余配额") : titleLabel.stringValue
        desc += percentageKnown ? L10n.t("component.quota.a11y_pct", ["pct": percentage], fallback: " 剩余 \(percentage)%") : " \(unknownPlaceholder)"
        if staleData { desc += L10n.t("component.quota.a11y_stale", fallback: " · 数据已过期") }
        let a11yReset = rawResetText.isEmpty ? resetLabel.stringValue : rawResetText
        if !a11yReset.isEmpty {
            desc += ", \(a11yReset)"
        }
        setAccessibilityElement(true)
        setAccessibilityRole(.progressIndicator)
        setAccessibilityLabel(desc)
        setAccessibilityHelp(L10n.t("component.quota.a11y_help", fallback: "显示剩余配额；轨道长度对应剩余百分比。"))
        if percentageKnown {
            setAccessibilityValue(NSNumber(value: percentage))
            setAccessibilityMinValue(NSNumber(value: 0))
            setAccessibilityMaxValue(NSNumber(value: 100))
        } else {
            setAccessibilityValue(nil)
        }
        titleLabel.setAccessibilityElement(false)
        percentageLabel.setAccessibilityElement(false)
        resetLabel.setAccessibilityElement(false)
        iconView.setAccessibilityElement(false)
    }

    private func applyModelIcon(fallback:String) {
        let brands=ModelIcons.brands(for:titleLabel.stringValue)
        if let first=brands.first,let image=ModelIcons.image(first) {
            iconView.image=image;iconView.isHidden=false;iconView.contentTintColor=ModelIcons.tintColor(for: image)
            if brands.count>1,let second=ModelIcons.image(brands[1]) { secondaryIconView.image=second;secondaryIconView.isHidden=false;secondaryIconView.contentTintColor=ModelIcons.tintColor(for: second) }
            else { secondaryIconView.isHidden=true }
        } else { iconView.image=fallback.isEmpty ? nil : NSImage(systemSymbolName:fallback,accessibilityDescription:nil);iconView.isHidden=fallback.isEmpty;secondaryIconView.isHidden=true }
    }

    func update(title: String? = nil, percentage: Int?, resetText: String = "", icon: String? = nil, unknownPlaceholder: String? = nil, stale: Bool = false, resetUrgency: ResetUrgency? = nil) {
        let nextTitle = title ?? titleLabel.stringValue
        let nextPlaceholder = unknownPlaceholder ?? self.unknownPlaceholder
        let nextPct = max(0, min(100, percentage ?? 0))
        let nextKnown = percentage != nil
        let normalizedReset = InterfaceText.countdown(resetText)
        let nextReset = Self.displayResetText(from: normalizedReset)
        let nextUrgency = resetUrgency ?? self.resetUrgency
        let titleChanged = titleLabel.stringValue != nextTitle
        let iconChanged = icon != nil && icon != self.currentIconName
        if !titleChanged
            && !iconChanged
            && self.unknownPlaceholder == nextPlaceholder
            && self.percentage == nextPct
            && self.percentageKnown == nextKnown
            && self.staleData == stale
            && self.resetUrgency == nextUrgency
            && self.rawResetText == normalizedReset
            && resetLabel.stringValue == nextReset {
            return
        }
        if self.resetUrgency != nextUrgency {
            self.resetUrgency = nextUrgency
        }
        if titleChanged {
            titleLabel.stringValue = nextTitle
        }
        if self.unknownPlaceholder != nextPlaceholder {
            self.unknownPlaceholder = nextPlaceholder
        }
        if titleChanged || iconChanged {
            if let icon {
                self.currentIconName = icon
                iconView.image = icon.isEmpty ? nil : NSImage(systemSymbolName: icon, accessibilityDescription: nil)
                iconView.isHidden = icon.isEmpty
            }
            applyModelIcon(fallback: icon ?? self.currentIconName)
        }
        self.percentage = nextPct
        self.percentageKnown = nextKnown
        self.staleData = stale
        self.rawResetText = normalizedReset
        trackView.percentage = self.percentage
        trackView.percentageKnown = self.percentageKnown
        trackView.staleData = self.staleData
        let nextPctText = percentageKnown ? "\(self.percentage)%" : self.unknownPlaceholder
        if percentageLabel.stringValue != nextPctText {
            percentageLabel.stringValue = nextPctText
        }
        if resetLabel.stringValue != nextReset {
            resetLabel.stringValue = nextReset
        }
        applyResetTypography(for: nextReset)
        trackView.isHidden = false
        let shouldHideReset = resetLabel.stringValue.isEmpty
        if resetLabel.isHidden != shouldHideReset {
            resetLabel.isHidden = shouldHideReset
            needsLayout = true
        }
        applyColor()
        updateAccessibility()
        trackView.needsDisplay = true
    }
}

func quotaBar(title: String = "", percentage: Int? = nil, resetText: String = "", icon: String = "hexagon", unknownPlaceholder: String? = nil, stale: Bool = false) -> QuotaBarView {
    QuotaBarView(title: title, percentage: percentage, resetText: resetText, icon: icon, unknownPlaceholder: unknownPlaceholder, stale: stale)
}

/// F12/G02: 图表与表格参考线的自适应低对比色。避免 `separatorColor` 在浅色下解析成白线不可见、
/// 在深色下却偏亮造成深浅不一致。
func designHairline() -> NSColor { designHairline(lightAlpha: 0.09, darkAlpha: 0.05) }
func designHairline(lightAlpha: CGFloat, darkAlpha: CGFloat) -> NSColor {
    NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(darkAlpha)
            : NSColor.black.withAlphaComponent(lightAlpha)
    }
}

// MARK: - UsageTrendChartView (CoreGraphics Bar Chart for Hourly/Daily Token Usage)
