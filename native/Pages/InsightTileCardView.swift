import Cocoa
import QuartzCore


// MARK: - Clickable Apple-Minimalist Insight Bento Tile Card (Appearance-Aware + Accessible + 120Hz Micro-Elevation + Skeleton)
final class InsightTileCardView: DesignCardBox {
    enum LayoutStyle {
        case spotlightProfile
        case standard
    }

    private enum BadgeAppearance {
        case neutral
        case subtleTint
        case warning
    }

    let cardId: String
    let layoutStyle: LayoutStyle
    private let tint: NSColor
    private var activeBadgeTint: NSColor
    private var badgeAppearance: BadgeAppearance = .neutral
    var onSelect: ((String) -> Void)?

    private let titleLabel = text("", size: 13.5, weight: .semibold)
    private let badgePill = NSView()
    private let badgeLabel = text("", size: 10.5, weight: .medium)
    private let chevronView = NSImageView()
    private let headlineLabel = text("—", size: 22.5, weight: .bold)
    private let unitLabel = text("", size: 11.5, weight: .medium)
    private let visualView = InsightCardVisualView()
    private let miniRadarView = InsightCardVisualView()
    private let summaryLabel = text("", size: 11.5, color: Design.secondary, wrap: false)
    private let contentStack: NSStackView

    private var trackingArea: NSTrackingArea?
    private let hoverMotion = DesignMotion()
    private let pressMotion = DesignMotion()
    private var hoverProgress: CGFloat = 0
    private var pressProgress: CGFloat = 0
    private var hovered = false
    private var pressed = false
    private(set) var isSkeleton = false

    override var acceptsFirstResponder: Bool { !isSkeleton }
    override var focusRingMaskBounds: NSRect { bounds }

    private static let semanticUnitCardIds: Set<String> = ["compute_value", "cache_hit"]

    init(cardId: String, tint: NSColor, layoutStyle: LayoutStyle = .standard) {
        self.cardId = cardId
        self.layoutStyle = layoutStyle
        self.tint = tint
        self.activeBadgeTint = tint

        let topRow = horizontal([titleLabel, flexibleSpace(), badgePill, chevronView], spacing: 6)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true
        topRow.heightAnchor.constraint(greaterThanOrEqualToConstant: 22).isActive = true

        let kpiRow = horizontal([headlineLabel, unitLabel, flexibleSpace()], spacing: 6)
        kpiRow.alignment = .lastBaseline
        kpiRow.detachesHiddenViews = true

        let bottomSpacer = NSView()
        bottomSpacer.translatesAutoresizingMaskIntoConstraints = false
        bottomSpacer.setContentHuggingPriority(.init(1), for: .vertical)
        bottomSpacer.setContentCompressionResistancePriority(.init(1), for: .vertical)

        if layoutStyle == .spotlightProfile {
            miniRadarView.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                miniRadarView.widthAnchor.constraint(equalToConstant: 56),
                miniRadarView.heightAnchor.constraint(equalToConstant: 56)
            ])
            visualView.translatesAutoresizingMaskIntoConstraints = false
            visualView.heightAnchor.constraint(equalToConstant: 22).isActive = true

            let rightDetail = vertical([kpiRow, visualView], spacing: 7)
            for child in rightDetail.arrangedSubviews { fillWidth(child, in: rightDetail) }
            let heroBody = horizontal([miniRadarView, rightDetail], spacing: 12)
            heroBody.alignment = .centerY
            rightDetail.setContentHuggingPriority(.defaultLow, for: .horizontal)

            self.contentStack = vertical([topRow, heroBody, bottomSpacer, summaryLabel], spacing: 10)
            self.contentStack.setCustomSpacing(10, after: topRow)
            self.contentStack.setCustomSpacing(0, after: heroBody)
            self.contentStack.setCustomSpacing(10, after: bottomSpacer)
        } else {
            visualView.translatesAutoresizingMaskIntoConstraints = false
            visualView.heightAnchor.constraint(equalToConstant: 32).isActive = true

            self.contentStack = vertical([topRow, kpiRow, visualView, bottomSpacer, summaryLabel], spacing: 10)
            self.contentStack.setCustomSpacing(10, after: topRow)
            self.contentStack.setCustomSpacing(10, after: kpiRow)
            self.contentStack.setCustomSpacing(0, after: visualView)
            self.contentStack.setCustomSpacing(10, after: bottomSpacer)
        }

        super.init(frame: .zero)
        boxType = .custom
        titlePosition = .noTitle
        cornerRadius = Design.Radius.card
        borderWidth = 0.5
        borderColor = Design.border
        fillColor = Design.card
        contentViewMargins = .zero
        shadow = Design.cardShadow()
        translatesAutoresizingMaskIntoConstraints = false
        wantsLayer = true
        setAccessibilityElement(true)
        setAccessibilityRole(.button)

        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        badgePill.wantsLayer = true
        badgePill.layer?.cornerRadius = 9.5
        badgePill.layer?.borderWidth = 0.5
        badgePill.translatesAutoresizingMaskIntoConstraints = false
        badgePill.widthAnchor.constraint(lessThanOrEqualToConstant: 136).isActive = true
        badgeLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .medium)
        badgeLabel.lineBreakMode = .byTruncatingTail
        badgeLabel.maximumNumberOfLines = 1
        badgeLabel.setContentHuggingPriority(.required, for: .horizontal)
        badgeLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        badgeLabel.translatesAutoresizingMaskIntoConstraints = false
        badgePill.addSubview(badgeLabel)
        NSLayoutConstraint.activate([
            badgeLabel.leadingAnchor.constraint(equalTo: badgePill.leadingAnchor, constant: 8),
            badgeLabel.trailingAnchor.constraint(equalTo: badgePill.trailingAnchor, constant: -8),
            badgeLabel.topAnchor.constraint(equalTo: badgePill.topAnchor, constant: 2.5),
            badgeLabel.bottomAnchor.constraint(equalTo: badgePill.bottomAnchor, constant: -2.5)
        ])
        badgePill.isHidden = true

        if let chev = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10, weight: .semibold)) {
            chev.isTemplate = true
            chevronView.image = chev
        }
        chevronView.wantsLayer = true
        chevronView.contentTintColor = Design.secondary.withAlphaComponent(0.55)
        chevronView.translatesAutoresizingMaskIntoConstraints = false
        chevronView.setContentHuggingPriority(.required, for: .horizontal)
        chevronView.setContentCompressionResistancePriority(.required, for: .horizontal)

        headlineLabel.font = cardId == "dev_profile"
            ? .systemFont(ofSize: 19.5, weight: .bold)
            : .monospacedDigitSystemFont(ofSize: 22.5, weight: .bold)
        headlineLabel.lineBreakMode = .byTruncatingTail
        headlineLabel.maximumNumberOfLines = 1
        headlineLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        unitLabel.font = Self.semanticUnitCardIds.contains(cardId)
            ? .monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
            : .monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        unitLabel.lineBreakMode = .byTruncatingTail
        unitLabel.maximumNumberOfLines = 1
        unitLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        summaryLabel.lineBreakMode = .byTruncatingTail
        summaryLabel.maximumNumberOfLines = 1
        summaryLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        summaryLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)

        heightAnchor.constraint(greaterThanOrEqualToConstant: 148).isActive = true

        contentStack.wantsLayer = true
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        for child in contentStack.arrangedSubviews { fillWidth(child, in: contentStack) }

        contentView?.addSubview(contentStack)
        if let cv = contentView {
            NSLayoutConstraint.activate([
                contentStack.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 16),
                contentStack.trailingAnchor.constraint(equalTo: cv.trailingAnchor, constant: -16),
                contentStack.topAnchor.constraint(equalTo: cv.topAnchor, constant: 14),
                contentStack.bottomAnchor.constraint(equalTo: cv.bottomAnchor, constant: -14)
            ])
        }
        refreshDynamicAppearanceColors()
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        hoverMotion.cancel()
        pressMotion.cancel()
    }

    func setSkeleton(_ skeleton: Bool, animated: Bool = true) {
        guard isSkeleton != skeleton else { return }
        isSkeleton = skeleton
        contentStack.isHidden = skeleton
        if skeleton {
            hovered = false
            pressed = false
            hoverMotion.cancel()
            pressMotion.cancel()
            hoverProgress = 0
            pressProgress = 0
            applyInteractiveVisualState()
        } else if animated && DesignMotion.defaultShouldAnimate(in: self) {
            let fade = CATransition()
            fade.type = .fade
            fade.duration = 0.16
            fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
            contentStack.layer?.add(fade, forKey: "gb-insight-reveal")
        }
        window?.invalidateCursorRects(for: self)
        needsDisplay = true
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
        let shouldScale = DesignMotion.defaultShouldAnimate(in: self) && !isSkeleton
        let scale: CGFloat = shouldScale ? (1.0 + 0.006 * hp - 0.014 * pp) : 1.0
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
            let baseOpacity: Float = isDark ? 0.24 : 0.075
            let hoverOpacityBoost: Float = isDark ? 0.14 : 0.065
            layer.shadowOpacity = baseOpacity + hoverOpacityBoost * Float(hp * (1.0 - 0.45 * pp))
            layer.shadowRadius = 7.0 + 5.0 * hp * (1.0 - 0.4 * pp)
            layer.shadowOffset = CGSize(width: 0, height: -(2.0 + 1.5 * hp * (1.0 - 0.4 * pp)))
        }
        let chevShift: CGFloat = shouldScale ? (2.0 * hp) : 0.0
        chevronView.layer?.transform = chevShift > 0.01
            ? CATransform3DMakeTranslation(chevShift, 0, 0)
            : CATransform3DIdentity
        CATransaction.commit()

        effectiveAppearance.performAsCurrentDrawingAppearance {
            borderWidth = 0.5
            if hp > 0.02 && !isSkeleton {
                let borderAlpha: CGFloat = (isDark ? 0.34 : 0.26) * hp
                borderColor = tint.withAlphaComponent(borderAlpha)
            } else {
                borderColor = Design.border
            }
            chevronView.contentTintColor = Design.secondary.withAlphaComponent(0.52 + 0.38 * hp)
        }
        needsDisplay = true
    }

    private func refreshDynamicAppearanceColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            switch badgeAppearance {
            case .warning:
                badgePill.layer?.backgroundColor = activeBadgeTint.withAlphaComponent(isDark ? 0.16 : 0.11).cgColor
                badgePill.layer?.borderColor = activeBadgeTint.withAlphaComponent(isDark ? 0.32 : 0.24).cgColor
                badgeLabel.textColor = activeBadgeTint
            case .subtleTint:
                badgePill.layer?.backgroundColor = activeBadgeTint.withAlphaComponent(isDark ? 0.13 : 0.09).cgColor
                badgePill.layer?.borderColor = activeBadgeTint.withAlphaComponent(isDark ? 0.24 : 0.18).cgColor
                badgeLabel.textColor = activeBadgeTint.withAlphaComponent(isDark ? 0.95 : 0.88)
            case .neutral:
                badgePill.layer?.backgroundColor = Design.subcard.cgColor
                badgePill.layer?.borderColor = Design.border.cgColor
                badgeLabel.textColor = Design.secondary
            }

            if Self.semanticUnitCardIds.contains(cardId) {
                unitLabel.textColor = tint.withAlphaComponent(isDark ? 0.92 : 0.86)
            } else {
                unitLabel.textColor = Design.secondary
            }
            fillColor = Design.card
        }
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

        if isSkeleton {
            let skelColor = isDark
                ? NSColor.white.withAlphaComponent(0.07)
                : NSColor.black.withAlphaComponent(0.055)
            skelColor.setFill()
            let insetX: CGFloat = 16
            let contentW = max(60, bounds.width - insetX * 2)
            // Top title + pill
            NSBezierPath(roundedRect: NSRect(x: insetX, y: bounds.height - 28, width: min(76, contentW * 0.34), height: 12), xRadius: 6, yRadius: 6).fill()
            NSBezierPath(roundedRect: NSRect(x: bounds.width - insetX - 50, y: bounds.height - 29, width: 42, height: 14), xRadius: 7, yRadius: 7).fill()
            // KPI / radar body
            if layoutStyle == .spotlightProfile {
                NSBezierPath(ovalIn: NSRect(x: insetX, y: bounds.height - 96, width: 52, height: 52)).fill()
                NSBezierPath(roundedRect: NSRect(x: insetX + 64, y: bounds.height - 64, width: min(124, contentW - 70), height: 18), xRadius: 6, yRadius: 6).fill()
                NSBezierPath(roundedRect: NSRect(x: insetX + 64, y: bounds.height - 90, width: min(96, contentW - 70), height: 16), xRadius: 8, yRadius: 8).fill()
            } else {
                NSBezierPath(roundedRect: NSRect(x: insetX, y: bounds.height - 64, width: min(108, contentW * 0.45), height: 20), xRadius: 6, yRadius: 6).fill()
                NSBezierPath(roundedRect: NSRect(x: insetX, y: 44, width: contentW, height: 10), xRadius: 5, yRadius: 5).fill()
            }
            // Single-line summary
            NSBezierPath(roundedRect: NSRect(x: insetX, y: 16, width: contentW * 0.68, height: 10), xRadius: 5, yRadius: 5).fill()
            return
        }

        if hoverProgress > 0.005 {
            let hoverRect = bounds.insetBy(dx: 0.5, dy: 0.5)
            let hoverPath = NSBezierPath(roundedRect: hoverRect, xRadius: cornerRadius, yRadius: cornerRadius)
            (isDark
                ? NSColor.white.withAlphaComponent(0.026 * hoverProgress)
                : NSColor.white.withAlphaComponent(0.22 * hoverProgress)).setFill()
            hoverPath.fill()
        }
    }

    override func drawFocusRingMask() {
        NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius).fill()
    }

    override func accessibilityPerformPress() -> Bool {
        guard !isSkeleton else { return false }
        onSelect?(cardId)
        return true
    }

    override func keyDown(with event: NSEvent) {
        if !isSkeleton && (event.keyCode == 36 || event.keyCode == 49) { // Return or Space
            onSelect?(cardId)
            return
        }
        super.keyDown(with: event)
    }

    func apply(card: [String: Any]) {
        let title = card["title"] as? String ?? cardId
        titleLabel.stringValue = title
        let data = card["data"] as? [String: Any] ?? [:]
        var headline = card["headline_value"] as? String ?? "—"
        if cardId == "model_mix",
           let topModels = data["top_models"] as? [[String: Any]],
           let firstShort = (topModels.first?["short_name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !firstShort.isEmpty {
            headline = firstShort
        }
        headlineLabel.stringValue = headline
        let unit = (card["headline_unit"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        unitLabel.stringValue = unit
        unitLabel.isHidden = unit.isEmpty
        let summary = card["summary_line"] as? String ?? ""
        summaryLabel.stringValue = summary

        var badgeText = (card["badge"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var badgeTone = tint
        var appearance: BadgeAppearance = .subtleTint

        if cardId == "session_depth" {
            let env = data["environment_share"] as? [String: Any] ?? [:]
            let sshPct = doubleVal(env, "ssh_share_pct")
            let hasSsh = (env["has_ssh"] as? Bool) == true && sshPct > 0.05
            if !hasSsh && badgeText.uppercased().contains("SSH") {
                badgeText = ""
            }
        } else if cardId == "quota_value" {
            let status = data["status"] as? String ?? "empty"
            if status != "ready" {
                badgeText = L10n.t("insights.ui.status.collecting", fallback: "积攒样本中")
                badgeTone = Design.GlassIconTone.amber.color
                appearance = .warning
            }
            if (data["scope_ignores_env_filter"] as? Bool) == true {
                let allEnvBadge = L10n.t("insights.quota_value.scope_all_env_badge", fallback: "账号全环境")
                badgeText = badgeText.isEmpty ? allEnvBadge : "\(badgeText) · \(allEnvBadge)"
            }
        } else if cardId == "dev_profile" {
            let status = data["status"] as? String ?? "ready"
            if status == "calibrating" {
                badgeText = L10n.t("insights.ui.status.calibrating", fallback: "校准中")
                badgeTone = Design.GlassIconTone.amber.color
                appearance = .warning
            }
        }

        activeBadgeTint = badgeTone
        badgeAppearance = appearance
        badgeLabel.stringValue = badgeText
        badgePill.isHidden = badgeText.isEmpty
        refreshDynamicAppearanceColors()

        switch cardId {
        case "compute_value":
            let coverage = data["pricing_coverage"] as? String ?? ""
            let isUnpriced = (coverage == "unpriced" || coverage == "empty")
            if isUnpriced {
                visualView.mode = .empty
            } else {
                let hasExplicitGross = data["total_gross_usd"] != nil
                var grossUsd = doubleVal(data, "total_gross_usd")
                var netUsd = doubleVal(data, "total_usd")
                var savedUsd = doubleVal(data, "total_cache_saved_usd")
                // D12: Only fall back when legacy snapshot omits total_gross_usd; preserve explicit 0 and signed net+saved
                if !hasExplicitGross {
                    grossUsd = max(0.0, netUsd + savedUsd)
                    if grossUsd <= 0, let buckets = data["buckets"] as? [[String: Any]], !buckets.isEmpty {
                        let pricedBuckets = buckets.filter {
                            let status = $0["pricing_status"] as? String ?? ""
                            return status != "unpriced" && status != "empty"
                        }
                        netUsd = pricedBuckets.reduce(0.0) { $0 + doubleVal($1, "usd") }
                        savedUsd = pricedBuckets.reduce(0.0) { $0 + doubleVal($1, "cache_saved_usd") }
                        grossUsd = max(0.0, netUsd + savedUsd)
                    }
                }
                visualView.mode = grossUsd <= 0
                    ? .empty
                    : .compressionBar(grossUsd: grossUsd, netUsd: netUsd, savedUsd: savedUsd, unpriced: false)
            }

        case "model_mix":
            let models = data["top_models"] as? [[String: Any]] ?? []
            // Unified 5-color sequence synced with Windows (indigo, emerald, purple, blue, teal)
            let palette: [NSColor] = [
                Design.GlassIconTone.indigo.color,
                Design.GlassIconTone.emerald.color,
                Design.purple,
                Design.GlassIconTone.blue.color,
                Design.GlassIconTone.teal.color
            ]
            let segs = models.prefix(5).enumerated().map { idx, m -> (Double, NSColor) in
                return (doubleVal(m, "share_pct"), palette[idx % palette.count])
            }
            visualView.mode = segs.isEmpty ? .empty : .segmentedMix(segments: segs)

        case "cache_hit":
            var hitRate = doubleVal(data, "overall_hit_rate_pct")
            if hitRate <= 0 {
                if let hl = card["headline_value"] as? String {
                    let cleaned = hl.replacingOccurrences(of: "%", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if let parsed = Double(cleaned), parsed > 0 { hitRate = parsed }
                }
                if hitRate <= 0, let pts = (card["sparkline"] as? [NSNumber])?.map(\.doubleValue), let last = pts.last, last > 0 {
                    hitRate = last
                }
            }
            let cachedShare = doubleVal(data, "cached_share_pct")
            let writeShare = doubleVal(data, "write_share_pct")
            let uncachedShare = doubleVal(data, "uncached_share_pct")
            let hasData = (card["has_data"] as? Bool) == true
            visualView.mode = hasData
                ? .promptBulletBar(
                    cachedPct: cachedShare > 0 ? cachedShare : hitRate,
                    writePct: writeShare,
                    uncachedPct: uncachedShare,
                    hitRatePct: hitRate
                )
                : .empty

        case "coding_rhythm":
            let hourly = (data["hourly_requests"] as? [NSNumber])?.map(\.doubleValue) ?? []
            var peakHr = (data["peak_hour"] as? NSNumber)?.intValue
            if peakHr == nil, let maxPair = hourly.enumerated().max(by: { $0.element < $1.element }), maxPair.element > 0 {
                peakHr = maxPair.offset
            }
            visualView.mode = hourly.isEmpty ? .empty : .hourlyPulse(values: hourly, peakHour: peakHr, tint: Design.GlassIconTone.blue.color)

        case "token_velocity":
            let rawPts = (card["sparkline"] as? [NSNumber])?.map(\.doubleValue) ?? []
            let pts = rawPts.filter { $0.isFinite && $0 > 0 }
            visualView.mode = pts.count >= 2 ? .smoothCurve(values: pts, tint: Design.GlassIconTone.amber.color, roughIndices: []) : .empty

        case "session_depth":
            let dist = data["distribution"] as? [[String: Any]] ?? []
            let colors: [NSColor] = [
                Design.purple.withAlphaComponent(0.28),
                Design.purple.withAlphaComponent(0.52),
                Design.purple.withAlphaComponent(0.76),
                Design.purple
            ]
            let segs = dist.enumerated().map { idx, d in (doubleVal(d, "share_pct"), colors[idx % colors.count]) }
            visualView.mode = segs.isEmpty ? .empty : .depthAndEnv(segments: segs)

        case "quota_value":
            let status = data["status"] as? String ?? "empty"
            if status == "ready",
               let series = data["series"] as? [[String: Any]],
               let primary = series.first,
               let pts = primary["points"] as? [[String: Any]], !pts.isEmpty {
                // E08: Filter null and severely partial (<50% priced) USD points; fall back to implied_full_tokens when unpriced
                let validUsdPts: [(Double, Bool)] = pts.compactMap { pt in
                    guard let n = pt["implied_full_usd"] as? NSNumber else { return nil }
                    let isPartial = (pt["is_partial_pricing"] as? Bool) == true
                    let pricedPct = doubleVal(pt, "priced_token_pct")
                    if isPartial && pricedPct < 50.0 { return nil }
                    let isRough = (pt["is_rough"] as? Bool) == true || isPartial
                    return (n.doubleValue, isRough)
                }
                if validUsdPts.count >= 2 {
                    let vals = validUsdPts.map(\.0)
                    var rough = Set<Int>()
                    for (idx, item) in validUsdPts.enumerated() where item.1 { rough.insert(idx) }
                    visualView.mode = .smoothCurve(values: vals, tint: Design.GlassIconTone.blue.color, roughIndices: rough)
                } else {
                    let validTokPts: [(Double, Bool)] = pts.compactMap { pt in
                        let tok = doubleVal(pt, "implied_full_tokens")
                        guard tok > 0 else { return nil }
                        return (tok, (pt["is_rough"] as? Bool) == true)
                    }
                    if validTokPts.count >= 2 {
                        let vals = validTokPts.map(\.0)
                        var rough = Set<Int>()
                        for (idx, item) in validTokPts.enumerated() where item.1 { rough.insert(idx) }
                        visualView.mode = .smoothCurve(values: vals, tint: Design.GlassIconTone.blue.color, roughIndices: rough)
                    } else {
                        let spark = ((card["sparkline"] as? [NSNumber]) ?? []).map(\.doubleValue).filter { $0 > 0 }
                        visualView.mode = spark.count >= 2
                            ? .smoothCurve(values: spark, tint: Design.GlassIconTone.blue.color, roughIndices: [])
                            : .empty
                    }
                }
            } else {
                let valid = intVal(data, "valid_cycle_count")
                visualView.mode = .samplingProgress(current: valid, target: 2, tint: Design.GlassIconTone.amber.color)
            }

        case "dev_profile":
            let status = data["status"] as? String ?? "ready"
            let calibrating = (status == "calibrating")
            let dims = data["dimensions"] as? [[String: Any]] ?? []
            let scores = dims.prefix(5).map { doubleVal($0, "score_pct") }
            miniRadarView.mode = .miniRadar(scores: scores, tint: Design.GlassIconTone.emerald.color, calibrating: calibrating)

            let modifiers = (data["modifiers"] as? [[String: Any]] ?? []).compactMap { $0["label"] as? String }
            let traits = data["traits"] as? [String] ?? []
            let pillItems = !modifiers.isEmpty ? modifiers : traits
            visualView.mode = pillItems.isEmpty
                ? .empty
                : .traitPills(traits: pillItems, tint: Design.GlassIconTone.emerald.color)

        default:
            let pts = (card["sparkline"] as? [NSNumber])?.map(\.doubleValue) ?? []
            visualView.mode = pts.count >= 2 ? .smoothCurve(values: pts, tint: tint, roughIndices: []) : .empty
        }

        if isSkeleton {
            setSkeleton(false, animated: true)
        }

        var a11yParts = ["\(title): \(headline)"]
        if !unit.isEmpty { a11yParts[0] += " \(unit)" }
        if !summary.isEmpty { a11yParts.append(summary) }
        setAccessibilityLabel(a11yParts.joined(separator: " · "))
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        if !isSkeleton {
            addCursorRect(bounds, cursor: .pointingHand)
        }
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

    override func mouseEntered(with event: NSEvent) {
        guard !isSkeleton else { return }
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
        guard !isSkeleton else { return }
        pressed = true
        pressMotion.animate(in: self, from: pressProgress, to: 1.0, curve: .press) { [weak self] val in
            guard let self else { return }
            self.pressProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func mouseUp(with event: NSEvent) {
        guard !isSkeleton else { return }
        let wasPressed = pressed
        pressed = false
        pressMotion.animate(in: self, from: pressProgress, to: 0.0, curve: .press) { [weak self] val in
            guard let self else { return }
            self.pressProgress = val
            self.applyInteractiveVisualState()
        }
        let pt = convert(event.locationInWindow, from: nil)
        if wasPressed && bounds.contains(pt) {
            onSelect?(cardId)
        }
    }
}
