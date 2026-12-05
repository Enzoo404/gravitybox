import Cocoa

/// 纯逻辑配额满额等效估算引擎：根据当前配额池消耗比例与本机/SSH 账本按池反推 100% 满额等效 API 价值与 Token。
enum QuotaEquivalenceCalculator {
    enum Status: Equatable {
        case ready
        case stale
        case idle
        case unavailable
        case lowSample(usedPct: Int)
        case noLedger(usedPct: Int)
        case ledgerError(usedPct: Int)
    }

    struct PoolEstimate: Equatable {
        let option: UsageQuotaCycleOption
        let status: Status
        let usedPct: Int
        let remainingPct: Int
        let poolTokens: Int
        let poolInputTokens: Int
        let poolCacheReadTokens: Int
        let poolUsd: Double
        let impliedFullTokens: Int
        let impliedFullUsd: Double?
        let cacheRatePct: Int?
        let isRough: Bool
        let isPartialPricing: Bool
        let isUnpriced: Bool
    }

    private static let openAIReasoningRegex = try? NSRegularExpression(
        pattern: "(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])",
        options: [.caseInsensitive]
    )
    private static let orchestratorMetaRegex = try? NSRegularExpression(
        pattern: "(?:^|[^a-z0-9])(orchestrator|coordinator)(?:$|[^a-z0-9])",
        options: [.caseInsensitive]
    )
    private static let geminiVersionedCodenameRegex = try? NSRegularExpression(
        pattern: "^gemini[-_\\s]*[0-9]+(?:\\.[0-9]+)?[-_\\s]+([a-z0-9][a-z0-9-]*)$",
        options: [.caseInsensitive]
    )
    private static let genericGeminiTierTokens: Set<String> = [
        "pro", "flash", "ultra", "nano", "lite", "default", "exp", "preview", "trial",
        "high", "low", "medium", "minimal", "max", "thinking"
    ]

    private static func compactAlnum(_ raw: String) -> String {
        String(raw.unicodeScalars.filter {
            ($0.value >= 97 && $0.value <= 122) || ($0.value >= 48 && $0.value <= 57)
        })
    }

    private static func matchesWordBoundedToken(_ token: String, in haystack: String) -> Bool {
        let escaped = NSRegularExpression.escapedPattern(for: token)
        guard let re = try? NSRegularExpression(
            pattern: "(?:^|[^a-z0-9])\(escaped)(?:$|[^a-z0-9])",
            options: [.caseInsensitive]
        ) else {
            return haystack.contains(token)
        }
        let range = NSRange(haystack.startIndex..<haystack.endIndex, in: haystack)
        return re.firstMatch(in: haystack, range: range) != nil
    }

    private static func matchesStandalonePoolToken(
        poolKey: String,
        haystack: String,
        compactHaystack: String
    ) -> Bool {
        let fk = poolKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !fk.isEmpty else { return false }
        if matchesWordBoundedToken(fk, in: haystack) { return true }
        let spacedFk = fk.replacingOccurrences(of: "-", with: " ").replacingOccurrences(of: "_", with: " ")
        if spacedFk != fk && matchesWordBoundedToken(spacedFk, in: haystack) { return true }
        if let regex = geminiVersionedCodenameRegex {
            let nsRange = NSRange(fk.startIndex..<fk.endIndex, in: fk)
            if let match = regex.firstMatch(in: fk, range: nsRange),
               match.numberOfRanges > 1,
               let codeRange = Range(match.range(at: 1), in: fk) {
                let codename = String(fk[codeRange]).trimmingCharacters(in: .whitespacesAndNewlines)
                let codenameTokens = codename
                    .split { $0 == "-" || $0.isWhitespace }
                    .map(String.init)
                    .filter { !$0.isEmpty }
                if codename.count >= 3
                    && !codenameTokens.isEmpty
                    && !codenameTokens.allSatisfy({ genericGeminiTierTokens.contains($0) }) {
                    if matchesWordBoundedToken(codename, in: haystack) { return true }
                    let spacedCode = codename.replacingOccurrences(of: "-", with: " ")
                    if spacedCode != codename && matchesWordBoundedToken(spacedCode, in: haystack) {
                        return true
                    }
                }
            }
        }
        let compactFk = compactAlnum(fk)
        if compactFk.count >= 3 && compactHaystack == compactFk { return true }
        return false
    }

    static func modelMatchesPool(
        familyKey: String,
        model: String,
        modelId: String = "",
        includedSubfamilies: [String] = [],
        excludedSubfamilies: [String] = []
    ) -> Bool {
        let hay = "\(model) \(modelId)".lowercased()
        guard !hay.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        if let orchRe = orchestratorMetaRegex {
            let nsRange = NSRange(hay.startIndex..<hay.endIndex, in: hay)
            if orchRe.firstMatch(in: hay, range: nsRange) != nil {
                return false
            }
        }

        let key = familyKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if key.isEmpty || key == "all" {
            return true
        }

        let compactHay = compactAlnum(hay)
        for sub in excludedSubfamilies {
            if matchesStandalonePoolToken(poolKey: sub, haystack: hay, compactHaystack: compactHay) {
                return false
            }
        }
        for sub in includedSubfamilies {
            if matchesStandalonePoolToken(poolKey: sub, haystack: hay, compactHaystack: compactHay) {
                return true
            }
        }

        if key == "gemini" {
            return hay.contains("gemini")
                && !hay.contains("argon")
                && !hay.contains("carbon")
                && !hay.contains("claude")
                && !hay.contains("gpt")
                && !hay.contains("openai")
        }
        if key == "claude" {
            if hay.contains("claude")
                || hay.contains("sonnet")
                || hay.contains("opus")
                || hay.contains("haiku")
                || hay.contains("gpt")
                || hay.contains("openai") {
                return true
            }
            if let regex = openAIReasoningRegex {
                let nsRange = NSRange(hay.startIndex..<hay.endIndex, in: hay)
                return regex.firstMatch(in: hay, range: nsRange) != nil
            }
            return hay.contains("o1") || hay.contains("o3") || hay.contains("o4")
        }
        return matchesStandalonePoolToken(poolKey: key, haystack: hay, compactHaystack: compactHay)
    }

    static func needsLedgerQuery(for option: UsageQuotaCycleOption) -> Bool {
        guard option.isAvailable,
              !option.isStale,
              !option.isExpired,
              !option.isIdle,
              let rem = option.remainingPct,
              rem <= 95,
              let s = option.startSec,
              let e = option.endExclusiveSec,
              e > s else {
            return false
        }
        return true
    }

    static func evaluate(
        option: UsageQuotaCycleOption,
        models: [[String: Any]],
        ledgerFailed: Bool = false,
        forceUnavailable: Bool = false
    ) -> PoolEstimate {
        if forceUnavailable {
            return PoolEstimate(
                option: option,
                status: .unavailable,
                usedPct: 0,
                remainingPct: 0,
                poolTokens: 0,
                poolInputTokens: 0,
                poolCacheReadTokens: 0,
                poolUsd: 0,
                impliedFullTokens: 0,
                impliedFullUsd: nil,
                cacheRatePct: nil,
                isRough: false,
                isPartialPricing: false,
                isUnpriced: false
            )
        }
        if option.isStale || option.isExpired {
            let rem = max(0, min(100, option.remainingPct ?? 0))
            let used = option.remainingPct.map { max(0, min(100, 100 - max(0, min(100, $0)))) } ?? 0
            return PoolEstimate(
                option: option,
                status: .stale,
                usedPct: used,
                remainingPct: rem,
                poolTokens: 0,
                poolInputTokens: 0,
                poolCacheReadTokens: 0,
                poolUsd: 0,
                impliedFullTokens: 0,
                impliedFullUsd: nil,
                cacheRatePct: nil,
                isRough: false,
                isPartialPricing: false,
                isUnpriced: false
            )
        }

        if option.isIdle || (option.remainingPct ?? -1) >= 100 {
            return PoolEstimate(
                option: option,
                status: .idle,
                usedPct: 0,
                remainingPct: 100,
                poolTokens: 0,
                poolInputTokens: 0,
                poolCacheReadTokens: 0,
                poolUsd: 0,
                impliedFullTokens: 0,
                impliedFullUsd: nil,
                cacheRatePct: nil,
                isRough: false,
                isPartialPricing: false,
                isUnpriced: false
            )
        }

        guard option.isAvailable,
              let s = option.startSec,
              let e = option.endExclusiveSec,
              e > s,
              let rawRemaining = option.remainingPct else {
            return PoolEstimate(
                option: option,
                status: .unavailable,
                usedPct: 0,
                remainingPct: 0,
                poolTokens: 0,
                poolInputTokens: 0,
                poolCacheReadTokens: 0,
                poolUsd: 0,
                impliedFullTokens: 0,
                impliedFullUsd: nil,
                cacheRatePct: nil,
                isRough: false,
                isPartialPricing: false,
                isUnpriced: false
            )
        }

        let remainingPct = max(0, min(100, rawRemaining))
        let usedPct = max(0, min(100, 100 - remainingPct))
        if usedPct < 5 {
            return PoolEstimate(
                option: option,
                status: .lowSample(usedPct: usedPct),
                usedPct: usedPct,
                remainingPct: remainingPct,
                poolTokens: 0,
                poolInputTokens: 0,
                poolCacheReadTokens: 0,
                poolUsd: 0,
                impliedFullTokens: 0,
                impliedFullUsd: nil,
                cacheRatePct: nil,
                isRough: false,
                isPartialPricing: false,
                isUnpriced: false
            )
        }

        if ledgerFailed {
            return PoolEstimate(
                option: option,
                status: .ledgerError(usedPct: usedPct),
                usedPct: usedPct,
                remainingPct: remainingPct,
                poolTokens: 0,
                poolInputTokens: 0,
                poolCacheReadTokens: 0,
                poolUsd: 0,
                impliedFullTokens: 0,
                impliedFullUsd: nil,
                cacheRatePct: nil,
                isRough: false,
                isPartialPricing: false,
                isUnpriced: false
            )
        }

        var poolTokens = 0
        var poolInputTokens = 0
        var poolCacheReadTokens = 0
        var poolCacheWriteTokens = 0
        var poolEstimatedUsd = 0.0
        var unpricedTokensTotal = 0
        var anyPriced = false
        var anyUnpriced = false

        for row in models {
            let modelName = (row["model"] as? String) ?? ""
            let modelId = (row["modelId"] as? String)
                ?? (row["model_id"] as? String)
                ?? (row["pricingKey"] as? String)
                ?? ""
            guard modelMatchesPool(
                familyKey: option.familyKey,
                model: modelName,
                modelId: modelId,
                includedSubfamilies: option.includedSubfamilies,
                excludedSubfamilies: option.excludedSubfamilies
            ) else {
                continue
            }

            let tokens = max(0, intVal(row, "totalTokens", fallback: intVal(row, "total_tokens")))
            let inputTokens = max(
                0,
                intVal(row, "promptTokens", fallback: intVal(row, "input_tokens", fallback: intVal(row, "inputTokens")))
            )
            let cacheReadTokens = max(
                0,
                intVal(
                    row,
                    "cachedTokens",
                    fallback: intVal(
                        row,
                        "cached_tokens",
                        fallback: intVal(row, "cacheReadTokens", fallback: intVal(row, "cache_read_tokens"))
                    )
                )
            )
            let cacheWriteTokens = max(
                0,
                intVal(row, "cacheWriteTokens", fallback: intVal(row, "cache_write_tokens"))
            )
            let usd = max(0.0, doubleVal(row, "estimatedUsd", fallback: doubleVal(row, "estimated_usd")))
            let unpricedTokens = max(0, intVal(row, "unpricedTokens", fallback: intVal(row, "unpriced_tokens")))

            if tokens <= 0 && usd <= 0 { continue }

            poolTokens += tokens
            poolInputTokens += inputTokens
            poolCacheReadTokens += cacheReadTokens
            poolCacheWriteTokens += cacheWriteTokens
            poolEstimatedUsd += usd

            let pricedFlag = row["priced"] as? Bool
            let partiallyPriced = (row["partiallyPriced"] as? Bool == true)
                || (row["partially_priced"] as? Bool == true)
            let pricingStatus = ((row["pricingStatus"] as? String) ?? (row["pricing_status"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()

            let isPartialRow = partiallyPriced || pricingStatus == "partial"
            let isExplicitUnpriced = pricedFlag == false || pricingStatus == "unpriced"
            let isRowPriced = pricedFlag ?? (!isExplicitUnpriced && (usd > 0 || (unpricedTokens == 0 && tokens > 0)))

            if isPartialRow {
                anyPriced = true
                anyUnpriced = true
                unpricedTokensTotal += unpricedTokens
            } else if isRowPriced && !isExplicitUnpriced {
                anyPriced = true
                if unpricedTokens > 0 {
                    anyUnpriced = true
                    unpricedTokensTotal += unpricedTokens
                }
            } else {
                anyUnpriced = true
                unpricedTokensTotal += unpricedTokens > 0 ? unpricedTokens : tokens
            }
        }

        guard poolTokens > 0 else {
            return PoolEstimate(
                option: option,
                status: .noLedger(usedPct: usedPct),
                usedPct: usedPct,
                remainingPct: remainingPct,
                poolTokens: 0,
                poolInputTokens: 0,
                poolCacheReadTokens: 0,
                poolUsd: 0,
                impliedFullTokens: 0,
                impliedFullUsd: nil,
                cacheRatePct: nil,
                isRough: false,
                isPartialPricing: false,
                isUnpriced: false
            )
        }

        let ratio = Double(usedPct) / 100.0
        let impliedFullTokens = Int(round(Double(poolTokens) / ratio))
        let isUnpriced = !anyPriced && poolEstimatedUsd <= 0
        let isPartialPricing = !isUnpriced && (anyUnpriced || unpricedTokensTotal > 0)
        let impliedFullUsd: Double? = isUnpriced ? nil : (poolEstimatedUsd / ratio)
        let cacheDenom = poolInputTokens + poolCacheReadTokens + poolCacheWriteTokens
        let cacheRatePct: Int? = cacheDenom > 0
            ? max(0, min(100, Int(round(Double(poolCacheReadTokens) * 100.0 / Double(cacheDenom)))))
            : nil
        let isRough = usedPct < 15

        return PoolEstimate(
            option: option,
            status: .ready,
            usedPct: usedPct,
            remainingPct: remainingPct,
            poolTokens: poolTokens,
            poolInputTokens: poolInputTokens,
            poolCacheReadTokens: poolCacheReadTokens,
            poolUsd: poolEstimatedUsd,
            impliedFullTokens: impliedFullTokens,
            impliedFullUsd: impliedFullUsd,
            cacheRatePct: cacheRatePct,
            isRough: isRough,
            isPartialPricing: isPartialPricing,
            isUnpriced: isUnpriced
        )
    }
}

private final class QuotaEstProgressTrack: NSView {
    override var allowsVibrancy: Bool { false }
    var progress: CGFloat = 0 { didSet { needsDisplay = true } }
    var fillTint: NSColor = Design.blue { didSet { needsDisplay = true } }

    override init(frame frameRect: NSRect = .zero) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 4).isActive = true
        setContentHuggingPriority(.defaultLow, for: .horizontal)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 1, bounds.height > 0 else { return }
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let radius = bounds.height / 2
        let trackPath = NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius)
        (isDark ? NSColor.white.withAlphaComponent(0.11) : NSColor.black.withAlphaComponent(0.075)).setFill()
        trackPath.fill()

        let clamped = max(0, min(1, progress))
        guard clamped > 0.001 else { return }
        let fillW = max(bounds.height, bounds.width * clamped)
        let fillRect = NSRect(x: 0, y: 0, width: min(bounds.width, fillW), height: bounds.height)
        let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius)
        fillTint.setFill()
        fillPath.fill()
    }
}

private final class QuotaEstWindowLinkButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    let cycleOption: UsageQuotaCycleOption
    private let labelFont = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)
    private let padH: CGFloat = 5
    private let padV: CGFloat = 2
    private let chevronGap: CGFloat = 4
    private let chevronBoxWidth: CGFloat = 8
    private var trackingArea: NSTrackingArea?
    private var hovered = false {
        didSet {
            if oldValue != hovered { needsDisplay = true }
        }
    }

    init(title: String, option: UsageQuotaCycleOption, target: AnyObject?, action: Selector) {
        self.cycleOption = option
        super.init(frame: .zero)
        self.target = target
        self.action = action
        self.title = title
        isBordered = false
        bezelStyle = .inline
        focusRingType = .default
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(L10n.t("usage.quota_est.view_cycle"))
        identifier = NSUserInterfaceItemIdentifier("quota-est-inspect-\(option.id)")
    }

    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: NSSize {
        if title.isEmpty {
            return NSSize(width: padH * 2 + chevronBoxWidth, height: 20)
        }
        let sz = (title as NSString).size(withAttributes: [.font: labelFont])
        return NSSize(
            width: ceil(sz.width) + chevronGap + chevronBoxWidth + padH * 2,
            height: max(20, ceil(sz.height) + padV * 2)
        )
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if hovered {
            let bgPath = NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6)
            (isDark ? NSColor.white.withAlphaComponent(0.08) : NSColor.black.withAlphaComponent(0.055)).setFill()
            bgPath.fill()
        }

        let midY = bounds.height / 2
        let textColor = hovered ? Design.activeBlue : Design.secondary
        let chevColor = hovered ? Design.activeBlue : NSColor.tertiaryLabelColor

        var cursorX = padH
        if !title.isEmpty {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: labelFont,
                .foregroundColor: textColor
            ]
            let sz = (title as NSString).size(withAttributes: attrs)
            let textRect = NSRect(
                x: cursorX,
                y: round(midY - sz.height / 2),
                width: ceil(sz.width),
                height: ceil(sz.height)
            )
            (title as NSString).draw(in: textRect, withAttributes: attrs)
            cursorX = textRect.maxX + chevronGap
        }

        let chevCfg = NSImage.SymbolConfiguration(pointSize: 9.0, weight: .semibold)
            .applying(NSImage.SymbolConfiguration(paletteColors: [chevColor]))
        if let chevImg = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?
            .withSymbolConfiguration(chevCfg) {
            let cSz = chevImg.size
            let shiftX: CGFloat = hovered ? 1.5 : 0
            let cRect = NSRect(
                x: cursorX + max(0, (chevronBoxWidth - cSz.width) / 2) + shiftX,
                y: round(midY - cSz.height / 2),
                width: cSz.width,
                height: cSz.height
            )
            chevImg.draw(in: cRect)
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { hovered = false }
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }
}

private final class QuotaEstInspectLinkButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    let cycleOption: UsageQuotaCycleOption
    private let labelFont = NSFont.systemFont(ofSize: 11, weight: .medium)
    private let chevronGap: CGFloat = 2.5
    private let chevronBoxWidth: CGFloat = 7
    private var trackingArea: NSTrackingArea?
    private var hovered = false {
        didSet {
            if oldValue != hovered { needsDisplay = true }
        }
    }

    init(title: String, option: UsageQuotaCycleOption, target: AnyObject?, action: Selector) {
        self.cycleOption = option
        super.init(frame: .zero)
        self.target = target
        self.action = action
        self.title = title
        isBordered = false
        bezelStyle = .inline
        focusRingType = .none
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(title)
    }

    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: NSSize {
        let sz = (title as NSString).size(withAttributes: [.font: labelFont])
        return NSSize(width: ceil(sz.width) + chevronGap + chevronBoxWidth, height: max(15, ceil(sz.height)))
    }

    override func draw(_ dirtyRect: NSRect) {
        let color = hovered ? Design.activeBlue.withAlphaComponent(0.78) : Design.activeBlue
        var attrs: [NSAttributedString.Key: Any] = [
            .font: labelFont,
            .foregroundColor: color
        ]
        if hovered {
            attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
        }
        let textSize = (title as NSString).size(withAttributes: attrs)
        let midY = bounds.height / 2
        let textRect = NSRect(
            x: 0,
            y: round(midY - textSize.height / 2),
            width: ceil(textSize.width),
            height: ceil(textSize.height)
        )
        (title as NSString).draw(in: textRect, withAttributes: attrs)

        let chevCfg = NSImage.SymbolConfiguration(pointSize: 8.5, weight: .semibold)
            .applying(NSImage.SymbolConfiguration(paletteColors: [color]))
        if let chevImg = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?.withSymbolConfiguration(chevCfg) {
            let cSz = chevImg.size
            let shiftX: CGFloat = hovered ? 1.0 : 0
            let cRect = NSRect(
                x: textRect.maxX + chevronGap + max(0, (chevronBoxWidth - cSz.width) / 2) + shiftX,
                y: round(midY - cSz.height / 2),
                width: cSz.width,
                height: cSz.height
            )
            chevImg.draw(in: cRect)
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { hovered = false }
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }
}

private final class QuotaEstBadgeButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    let section: QuotaEquivalenceSheetController.RulesSection
    private let badgeTint: NSColor
    private let labelFont = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
    private var trackingArea: NSTrackingArea?
    private var hovered = false {
        didSet {
            if oldValue != hovered { needsDisplay = true }
        }
    }

    init(
        title: String,
        color: NSColor,
        section: QuotaEquivalenceSheetController.RulesSection,
        target: AnyObject?,
        action: Selector
    ) {
        self.badgeTint = color
        self.section = section
        super.init(frame: .zero)
        self.target = target
        self.action = action
        self.title = title
        isBordered = false
        bezelStyle = .inline
        focusRingType = .none
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 18).isActive = true
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(title)
    }

    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: NSSize {
        let sz = (title as NSString).size(withAttributes: [.font: labelFont])
        return NSSize(width: ceil(sz.width) + 14, height: 18)
    }

    override func draw(_ dirtyRect: NSRect) {
        let radius: CGFloat = 5.5
        let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua

        let textColor: NSColor
        if PillBadge.isNeutralOrInactiveTint(badgeTint, in: effectiveAppearance) {
            if hovered {
                Design.inactivePill.withAlphaComponent(isDark ? 0.22 : 0.14).setFill()
            } else {
                Design.inactivePillFill.setFill()
            }
            path.fill()
            Design.inactivePillBorder.setStroke()
            path.lineWidth = 0.75
            path.stroke()
            textColor = Design.inactivePill
        } else {
            let display = readablePillTint(badgeTint)
            let fillAlpha: CGFloat = (isDark ? 0.18 : 0.12) + (hovered ? 0.05 : 0)
            let strokeAlpha: CGFloat = (isDark ? 0.34 : 0.24) + (hovered ? 0.08 : 0)
            display.withAlphaComponent(fillAlpha).setFill()
            path.fill()
            display.withAlphaComponent(strokeAlpha).setStroke()
            path.lineWidth = 0.75
            path.stroke()
            textColor = display
        }

        let attrs: [NSAttributedString.Key: Any] = [
            .font: labelFont,
            .foregroundColor: textColor
        ]
        let sz = (title as NSString).size(withAttributes: attrs)
        let textRect = NSRect(
            x: round((bounds.width - sz.width) / 2),
            y: round((bounds.height - sz.height) / 2),
            width: ceil(sz.width),
            height: ceil(sz.height)
        )
        (title as NSString).draw(in: textRect, withAttributes: attrs)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { hovered = false }
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }
}

private final class QuotaEstRulesSectionView: NSView {
    let isHighlighted: Bool

    init(isHighlighted: Bool) {
        self.isHighlighted = isHighlighted
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard isHighlighted else { return }
        let bgPath = NSBezierPath(roundedRect: bounds, xRadius: 7, yRadius: 7)
        Design.dynamicAlpha(Design.blue, 0.08, 0.14).setFill()
        bgPath.fill()

        let barRect = NSRect(x: 0, y: 6, width: 2.5, height: max(4, bounds.height - 12))
        let barPath = NSBezierPath(roundedRect: barRect, xRadius: 1.25, yRadius: 1.25)
        Design.blue.withAlphaComponent(0.78).setFill()
        barPath.fill()
    }
}

/// 2×2 双轨平衡布局官方额度估算弹窗（只读账本聚合，打开不触发任何后台配额请求）。
final class QuotaEquivalenceSheetController: NSObject, NSWindowDelegate, NSPopoverDelegate {
    enum RulesSection: Equatable {
        case formula
        case tiers
        case cache
    }

    static let sheetWidth: CGFloat = 640

    private weak var app: Assistant?
    let sheet = SheetWindow(
        contentRect: NSRect(x: 0, y: 0, width: QuotaEquivalenceSheetController.sheetWidth, height: 472),
        styleMask: [.titled],
        backing: .buffered,
        defer: false
    )

    private(set) var cycleOptions: [UsageQuotaCycleOption]
    private(set) var targetAccountId: String?
    private(set) var accountDisplayName: String
    private(set) var accountEmail: String
    private(set) var subscriptionTier: String?
    private(set) var estimatesById: [String: QuotaEquivalenceCalculator.PoolEstimate] = [:]
    private(set) var loadingOptionIds = Set<String>()
    private(set) var rulesPopover: NSPopover?
    private(set) var activeRulesSection: RulesSection?
    private weak var lastPopoverAnchor: NSView?
    private weak var lastClosedAnchor: NSView?
    private var lastClosedAt: TimeInterval = 0

    var onInspectCycle: ((UsageQuotaCycleOption) -> Void)?
    var onRequestRefreshQuota: (() -> Void)?
    var onRebuildForLocaleChange: (() -> [UsageQuotaCycleOption]?)?
    var onDismiss: (() -> Void)?

    let titleLabel = text(L10n.t("usage.quota_est.title"), size: 16, weight: .semibold, color: Design.primary, wrap: false)
    let subtitleLabel = text("", size: 11, weight: .regular, color: Design.secondary, wrap: false)
    let tierBadge = TierBadge("", scale: .compact)
    let infoButton = DesignButton(title: "", target: nil, action: #selector(infoButtonClicked(_:)))
    let errorBannerBox = DesignCardBox()
    let errorBannerLabel = text("", size: 11, weight: .medium, color: accessibleWarningColor(), wrap: true)
    let gridScroll = SheetFeatheredScrollView(topFadeHeight: 12.0, bottomFadeHeight: 16.0, rampDistance: 12.0)
    private let gridDoc = TopAlignedDocument()
    let gridStack = NSStackView()
    let footnoteLabel = text(L10n.t("usage.quota_est.footnote"), size: 11, weight: .regular, color: Design.secondary, wrap: true)
    let refreshQuotaBtn = DesignButton(title: L10n.t("usage.quota_est.refresh_quota"), target: nil, action: #selector(requestRefreshQuota))
    let doneBtn = button(L10n.t("pricing_sheet.done", fallback: "完成"), target: nil, action: #selector(closeSheet))

    private(set) var quotaRefreshErrorMessage: String?
    private var preferredMaxHeight: CGFloat = 720
    private var gridScrollHeightConstraint: NSLayoutConstraint?
    private var loadGeneration: Int = 0
    private var quotaRefreshInFlight = false
    private var privacyObserver: NSObjectProtocol?
    private var languageObserver: NSObjectProtocol?
    private var isClosed = false

    private static let amberAccent = Design.color(0xD97706, 0xF59E0B)
    private static let neutralTrackTint = Design.dynamicAlpha(Design.secondary, 0.44, 0.40)
    private static let mutedCardSurface = Design.subcard
    private static let mutedCardBorder = Design.dynamicAlpha(Design.primary, 0.068, 0.065)

    init(
        app: Assistant,
        cycleOptions: [UsageQuotaCycleOption],
        targetAccountId: String?,
        accountDisplayName: String,
        accountEmail: String,
        subscriptionTier: String?,
        onInspectCycle: ((UsageQuotaCycleOption) -> Void)? = nil,
        onRequestRefreshQuota: (() -> Void)? = nil,
        onRebuildForLocaleChange: (() -> [UsageQuotaCycleOption]?)? = nil
    ) {
        self.app = app
        self.cycleOptions = cycleOptions
        self.targetAccountId = targetAccountId
        self.accountDisplayName = accountDisplayName
        self.accountEmail = accountEmail
        self.subscriptionTier = subscriptionTier
        self.onInspectCycle = onInspectCycle
        self.onRequestRefreshQuota = onRequestRefreshQuota
        self.onRebuildForLocaleChange = onRebuildForLocaleChange
        super.init()

        sheet.title = L10n.t("usage.quota_est.title")
        sheet.isReleasedWhenClosed = false
        sheet.backgroundColor = .clear
        sheet.isOpaque = false
        sheet.delegate = self
        sheet.onCancelOperation = { [weak self] in
            guard let self else { return }
            if self.rulesPopover != nil {
                self.dismissRulesPopover(restoreFocus: true)
                return
            }
            self.closeSheet()
        }
        sheet.minSize = NSSize(width: Self.sheetWidth, height: 300)
        sheet.maxSize = NSSize(width: Self.sheetWidth, height: 760)
        sheet.contentMinSize = NSSize(width: Self.sheetWidth, height: 300)
        sheet.contentMaxSize = NSSize(width: Self.sheetWidth, height: 760)

        let surface = SheetVisualEffectView()
        sheet.contentView = surface

        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentHuggingPriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        subtitleLabel.lineBreakMode = .byTruncatingMiddle
        subtitleLabel.maximumNumberOfLines = 1
        subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let titleRow = horizontal([titleLabel, tierBadge], spacing: 7)
        titleRow.alignment = .centerY
        titleRow.detachesHiddenViews = true
        titleRow.setHuggingPriority(.required, for: .horizontal)
        titleRow.setContentHuggingPriority(.required, for: .horizontal)

        let headerLeftCol = vertical([titleRow, subtitleLabel], spacing: 3)
        headerLeftCol.alignment = .leading
        headerLeftCol.setContentHuggingPriority(.defaultLow, for: .horizontal)
        headerLeftCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        headerLeftCol.setContentHuggingPriority(.required, for: .vertical)
        headerLeftCol.setContentCompressionResistancePriority(.required, for: .vertical)
        fillWidth(subtitleLabel, in: headerLeftCol)

        infoButton.target = self
        infoButton.isQuietAccessory = true
        infoButton.preferredIconButtonSize = 24
        infoButton.controlSize = .small
        infoButton.imagePosition = .imageOnly
        let infoImg = NSImage(systemSymbolName: "info.circle", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 14, weight: .regular))
        infoImg?.isTemplate = true
        infoButton.image = infoImg
        infoButton.identifier = NSUserInterfaceItemIdentifier("quota-est-info-btn")
        infoButton.setAccessibilityLabel(L10n.t("usage.quota_est.info_a11y"))
        infoButton.setContentHuggingPriority(.required, for: .horizontal)
        infoButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        let headerRow = horizontal([headerLeftCol, flexibleSpace(), infoButton], spacing: 12)
        headerRow.alignment = .top
        headerRow.setContentHuggingPriority(.required, for: .vertical)
        headerRow.setContentCompressionResistancePriority(.required, for: .vertical)

        gridStack.orientation = .vertical
        gridStack.alignment = .leading
        gridStack.spacing = 10
        gridStack.detachesHiddenViews = true
        gridStack.translatesAutoresizingMaskIntoConstraints = false
        gridStack.setContentHuggingPriority(.required, for: .vertical)
        gridStack.setContentCompressionResistancePriority(.required, for: .vertical)
        gridStack.identifier = NSUserInterfaceItemIdentifier("quota-est-grid")

        gridScroll.drawsBackground = false
        gridScroll.borderType = .noBorder
        gridScroll.hasVerticalScroller = true
        gridScroll.hasHorizontalScroller = false
        gridScroll.autohidesScrollers = true
        gridScroll.automaticallyAdjustsContentInsets = false
        gridScroll.translatesAutoresizingMaskIntoConstraints = false
        gridScroll.identifier = NSUserInterfaceItemIdentifier("quota-est-scroll")
        gridDoc.frame = NSRect(x: 0, y: 0, width: max(200, Self.sheetWidth - 48), height: 240)
        gridDoc.translatesAutoresizingMaskIntoConstraints = true
        gridDoc.autoresizingMask = [.width]
        gridDoc.addSubview(gridStack)
        NSLayoutConstraint.activate([
            gridStack.leadingAnchor.constraint(equalTo: gridDoc.leadingAnchor),
            gridStack.trailingAnchor.constraint(equalTo: gridDoc.trailingAnchor),
            gridStack.topAnchor.constraint(equalTo: gridDoc.topAnchor)
        ])
        gridScroll.documentView = gridDoc
        gridScroll.setContentHuggingPriority(.defaultLow, for: .vertical)
        gridScroll.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        let scrollHeight = gridScroll.heightAnchor.constraint(equalToConstant: 240)
        scrollHeight.priority = NSLayoutConstraint.Priority(950)
        scrollHeight.isActive = true
        self.gridScrollHeightConstraint = scrollHeight

        footnoteLabel.maximumNumberOfLines = 3
        footnoteLabel.lineBreakMode = .byWordWrapping
        footnoteLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        footnoteLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        footnoteLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        refreshQuotaBtn.target = self
        refreshQuotaBtn.identifier = NSUserInterfaceItemIdentifier("quota-est-refresh-btn")
        refreshQuotaBtn.setContentHuggingPriority(.required, for: .horizontal)
        refreshQuotaBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        doneBtn.target = self
        doneBtn.bezelColor = Design.blue
        doneBtn.keyEquivalent = "\r"
        doneBtn.identifier = NSUserInterfaceItemIdentifier("quota-est-done-btn")
        doneBtn.setContentHuggingPriority(.required, for: .horizontal)
        doneBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        let buttonGroup = horizontal([refreshQuotaBtn, doneBtn], spacing: 8)
        buttonGroup.alignment = .centerY
        buttonGroup.setHuggingPriority(.required, for: .horizontal)
        buttonGroup.setHuggingPriority(.required, for: .vertical)
        buttonGroup.setContentHuggingPriority(.required, for: .horizontal)
        buttonGroup.setContentCompressionResistancePriority(.required, for: .horizontal)

        let footerSpacer = flexibleSpace()
        footerSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let footerRow = horizontal([footnoteLabel, footerSpacer, buttonGroup], spacing: 14)
        footerRow.alignment = .centerY
        footerRow.setContentHuggingPriority(.required, for: .vertical)
        footerRow.setContentCompressionResistancePriority(.required, for: .vertical)

        let flexGap = NSView()
        flexGap.translatesAutoresizingMaskIntoConstraints = false
        flexGap.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .vertical)
        flexGap.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .vertical)
        let collapseFlexGap = flexGap.heightAnchor.constraint(equalToConstant: 0)
        collapseFlexGap.priority = NSLayoutConstraint.Priority(210)
        collapseFlexGap.isActive = true

        let errIcon = symbol("exclamationmark.triangle.fill", size: 11.5, color: accessibleWarningColor())
        errIcon.setContentHuggingPriority(.required, for: .horizontal)
        errIcon.setContentCompressionResistancePriority(.required, for: .horizontal)
        errorBannerLabel.maximumNumberOfLines = 2
        errorBannerLabel.lineBreakMode = .byWordWrapping
        errorBannerLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let errRow = horizontal([errIcon, errorBannerLabel], spacing: 7)
        errRow.alignment = .centerY
        errorBannerBox.boxType = .custom
        errorBannerBox.cornerRadius = 8
        errorBannerBox.borderWidth = 0.75
        errorBannerBox.borderColor = Design.dynamicAlpha(Self.amberAccent, 0.28, 0.36)
        errorBannerBox.fillColor = Design.dynamicAlpha(Self.amberAccent, 0.08, 0.14)
        errorBannerBox.enablesHoverHighlight = false
        errorBannerBox.contentViewMargins = .zero
        errorBannerBox.identifier = NSUserInterfaceItemIdentifier("quota-est-error-banner")
        errorBannerBox.addSubview(errRow)
        errRow.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            errRow.leadingAnchor.constraint(equalTo: errorBannerBox.leadingAnchor, constant: 10),
            errRow.trailingAnchor.constraint(equalTo: errorBannerBox.trailingAnchor, constant: -10),
            errRow.topAnchor.constraint(equalTo: errorBannerBox.topAnchor, constant: 7),
            errRow.bottomAnchor.constraint(equalTo: errorBannerBox.bottomAnchor, constant: -7)
        ])
        errorBannerBox.isHidden = true

        let footerSep = divider()
        let root = vertical([headerRow, errorBannerBox, gridScroll, flexGap, footerSep, footerRow], spacing: 12)
        root.detachesHiddenViews = true
        root.setCustomSpacing(10, after: errorBannerBox)
        root.setCustomSpacing(0, after: gridScroll)
        root.setCustomSpacing(12, after: flexGap)
        root.setCustomSpacing(11, after: footerSep)
        for child in root.arrangedSubviews { fillWidth(child, in: root) }

        let content = fixedPage(root)
        surface.addSubview(content)
        pin(content, to: surface)
        Design.applyControls(surface)

        syncHeaderChrome()
        rebuildGrid()
        registerObservers()
    }

    private func registerObservers() {
        if privacyObserver == nil {
            privacyObserver = NotificationCenter.default.addObserver(
                forName: Assistant.privacyMaskDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.syncPrivacyMaskUI(animated: true)
            }
        }
        if languageObserver == nil {
            languageObserver = NotificationCenter.default.addObserver(
                forName: L10n.didChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.syncLocalizedChrome()
            }
        }
    }

    private func unregisterObservers() {
        if let privacyObserver {
            NotificationCenter.default.removeObserver(privacyObserver)
            self.privacyObserver = nil
        }
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
            self.languageObserver = nil
        }
    }

    deinit {
        unregisterObservers()
    }

    func show(in parent: NSWindow, onDismiss: (() -> Void)? = nil) {
        guard let app else { return }
        isClosed = false
        registerObservers()
        self.onDismiss = onDismiss
        let parentContentHeight = parent.contentLayoutRect.height > 100
            ? parent.contentLayoutRect.height
            : parent.frame.height
        preferredMaxHeight = min(720, max(420, floor(parentContentHeight) - 28))
        syncHeaderChrome()
        beginLoading()
        syncPreferredHeight(maxHeight: preferredMaxHeight)
        gridScroll.contentView.scroll(to: .zero)
        gridScroll.reflectScrolledClipView(gridScroll.contentView)
        if sheet.sheetParent == nil {
            app.presentRetainedSheet(controller: self, sheet: sheet, in: parent) { [weak self] _ in
                guard let self else { return }
                self.isClosed = true
                self.unregisterObservers()
                self.dismissRulesPopover()
                let cb = self.onDismiss
                self.onDismiss = nil
                cb?()
            }
        }
        sheet.makeFirstResponder(nil)
    }

    func reload(
        cycleOptions: [UsageQuotaCycleOption],
        targetAccountId: String?,
        accountDisplayName: String,
        accountEmail: String,
        subscriptionTier: String?
    ) {
        guard !isClosed else { return }
        dismissRulesPopover()
        self.cycleOptions = cycleOptions
        self.targetAccountId = targetAccountId
        self.accountDisplayName = accountDisplayName
        self.accountEmail = accountEmail
        self.subscriptionTier = subscriptionTier
        syncHeaderChrome()
        beginLoading()
    }

    func setQuotaRefreshing(_ refreshing: Bool) {
        guard !isClosed else { return }
        quotaRefreshInFlight = refreshing
        if refreshing {
            setQuotaRefreshError(nil)
        }
        refreshQuotaBtn.isEnabled = !refreshing && (app?.reachable ?? false)
    }

    func setQuotaRefreshError(_ error: String?) {
        guard !isClosed else { return }
        let trimmed = (error ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        quotaRefreshErrorMessage = trimmed.isEmpty ? nil : trimmed
        syncErrorBanner()
        syncPreferredHeight()
    }

    private func syncErrorBanner() {
        guard !isClosed, let rawErr = quotaRefreshErrorMessage, !rawErr.isEmpty else {
            errorBannerLabel.stringValue = ""
            errorBannerBox.isHidden = true
            return
        }
        let safeErr = app?.maskSensitiveText(rawErr)
            ?? AccountIdentity.maskEmailsInText(rawErr, knownEmails: [], masked: AccountIdentity.isPrivacyMaskEnabled)
        errorBannerLabel.stringValue = L10n.t("usage.quota_est.quota_refresh_failed", ["error": safeErr])
        errorBannerLabel.textColor = accessibleWarningColor()
        errorBannerBox.isHidden = false
    }

    func syncPrivacyMaskUI(animated: Bool = false) {
        guard !isClosed, app != nil else { return }
        if animated {
            applyPrivacyFadeTransition(to: [subtitleLabel])
        }
        syncHeaderChrome()
        syncErrorBanner()
    }

    func syncPreferredHeight(maxHeight: CGFloat? = nil) {
        guard let surface = sheet.contentView else { return }
        if let maxHeight {
            preferredMaxHeight = max(300, min(760, maxHeight))
        }
        let ceiling = preferredMaxHeight
        gridScrollHeightConstraint?.constant = 0
        surface.layoutSubtreeIfNeeded()
        let chromeHeight = ceil(surface.fittingSize.height)
        let targetGridWidth = max(200, gridScroll.contentView.bounds.width > 1 ? gridScroll.contentView.bounds.width : (Self.sheetWidth - 48))
        gridDoc.frame = NSRect(x: 0, y: 0, width: targetGridWidth, height: max(120, gridDoc.frame.height))
        gridDoc.layoutSubtreeIfNeeded()
        let desiredGridHeight = max(120, ceil(gridStack.fittingSize.height))
        let availableGridHeight = max(120, ceiling - chromeHeight)
        let scrollH = min(desiredGridHeight, availableGridHeight)
        gridScrollHeightConstraint?.constant = scrollH
        gridDoc.frame = NSRect(x: 0, y: 0, width: targetGridWidth, height: max(desiredGridHeight, scrollH))
        surface.layoutSubtreeIfNeeded()
        let fit = surface.fittingSize
        let targetH = max(300, min(ceiling, ceil(fit.height)))
        sheet.setContentSize(NSSize(width: Self.sheetWidth, height: targetH))
        surface.layoutSubtreeIfNeeded()
        let finalGridWidth = max(200, gridScroll.contentView.bounds.width > 1 ? gridScroll.contentView.bounds.width : targetGridWidth)
        let finalDocHeight = max(desiredGridHeight, scrollH)
        if abs(gridDoc.frame.width - finalGridWidth) > 0.5 || abs(gridDoc.frame.height - finalDocHeight) > 0.5 {
            gridDoc.frame = NSRect(x: 0, y: 0, width: finalGridWidth, height: finalDocHeight)
            gridDoc.layoutSubtreeIfNeeded()
        }
    }

    /// 供测试或离线预览直接注入已计算好的池估算结果。
    func applyEvaluatedModelsByRange(_ modelsByRange: [String: [[String: Any]]], failedRangeKeys: Set<String> = []) {
        loadGeneration &+= 1
        loadingOptionIds.removeAll()
        estimatesById.removeAll()
        for opt in cycleOptions {
            if let s = opt.startSec, let e = opt.endExclusiveSec, e > s {
                let key = "\(s):\(e)"
                let failed = failedRangeKeys.contains(key)
                estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(
                    option: opt,
                    models: failed ? [] : (modelsByRange[key] ?? []),
                    ledgerFailed: failed
                )
            } else {
                estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(option: opt, models: [])
            }
        }
        rebuildGrid()
        syncPreferredHeight()
    }

    func beginLoading() {
        guard !isClosed, let app else { return }
        loadGeneration &+= 1
        let gen = loadGeneration
        estimatesById.removeAll()
        loadingOptionIds.removeAll()

        var rangeBuckets: [String: (startSec: Int, endExclusiveSec: Int, accountId: String, options: [UsageQuotaCycleOption])] = [:]
        var orderedRangeKeys: [String] = []

        for opt in cycleOptions {
            if QuotaEquivalenceCalculator.needsLedgerQuery(for: opt),
               let s = opt.startSec,
               let e = opt.endExclusiveSec,
               e > s {
                let rawAcc = (opt.targetAccountId ?? targetAccountId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if rawAcc.isEmpty && app.cachedAccounts.count > 1 {
                    estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(
                        option: opt,
                        models: [],
                        forceUnavailable: true
                    )
                    continue
                }
                let accId = rawAcc.isEmpty ? "all" : rawAcc
                let key = "\(s):\(e):\(accId)"
                loadingOptionIds.insert(opt.id)
                if var bucket = rangeBuckets[key] {
                    bucket.options.append(opt)
                    rangeBuckets[key] = bucket
                } else {
                    rangeBuckets[key] = (s, e, accId, [opt])
                    orderedRangeKeys.append(key)
                }
            } else {
                estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(option: opt, models: [])
            }
        }

        rebuildGrid()
        syncPreferredHeight()

        guard !orderedRangeKeys.isEmpty else { return }

        var remaining = orderedRangeKeys.count
        var modelsByKey: [String: [[String: Any]]] = [:]

        for key in orderedRangeKeys {
            guard let bucket = rangeBuckets[key] else { continue }
            var req: [String: Any] = [
                "command": "usage_summary",
                "period": "custom",
                "startSec": bucket.startSec,
                "endExclusiveSec": bucket.endExclusiveSec,
                "customStartSec": bucket.startSec,
                "customEndExclusiveSec": bucket.endExclusiveSec,
                "environmentId": "all",
                "accountId": bucket.accountId
            ]
            if bucket.accountId == "all" {
                req["accountId"] = "all"
            }
            app.bridge.send(req) { [weak self] result in
                let finishOnMain = {
                    guard let self, !self.isClosed, self.loadGeneration == gen else { return }
                    let models: [[String: Any]]
                    let ledgerFailed: Bool
                    if case .success(let payload) = result {
                        models = (payload["byModel"] as? [[String: Any]])
                            ?? (payload["models"] as? [[String: Any]])
                            ?? []
                        ledgerFailed = false
                    } else {
                        models = []
                        ledgerFailed = true
                    }
                    modelsByKey[key] = models
                    for opt in bucket.options {
                        self.loadingOptionIds.remove(opt.id)
                        self.estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(
                            option: opt,
                            models: models,
                            ledgerFailed: ledgerFailed
                        )
                    }
                    remaining -= 1
                    if remaining <= 0 || self.loadingOptionIds.isEmpty {
                        self.rebuildGrid()
                        self.syncPreferredHeight()
                    }
                }
                if Thread.isMainThread {
                    finishOnMain()
                } else {
                    DispatchQueue.main.async(execute: finishOnMain)
                }
            }
        }
    }

    private func syncHeaderChrome() {
        guard !isClosed, let app else { return }
        let masked = AccountIdentity.isPrivacyMaskEnabled

        let normalizedTier = AccountIdentity.normalizeTier(subscriptionTier)
        if normalizedTier.isEmpty {
            tierBadge.isHidden = true
        } else {
            tierBadge.title = normalizedTier
            tierBadge.isHidden = false
        }

        let targetText = AccountIdentity.displayTarget(
            name: accountDisplayName,
            email: accountEmail,
            masked: masked,
            isEnglish: L10n.shared.isEnglish
        )
        let accountLabel = targetText.isEmpty ? L10n.t("usage.quota_est.no_account") : targetText
        subtitleLabel.stringValue = "\(accountLabel) · \(L10n.t("usage.quota_est.scope_note"))"
        refreshQuotaBtn.isEnabled = !quotaRefreshInFlight && app.reachable
    }

    private func localizedPoolTitle(for option: UsageQuotaCycleOption) -> String {
        let is5h = (option.window == "5h")
        if !option.familyTitle.isEmpty {
            return L10n.t(
                is5h ? "usage.quota_est.card_title_5h" : "usage.quota_est.card_title_weekly",
                ["family": option.familyTitle]
            )
        }
        if !option.familyKey.isEmpty && option.familyKey != "all" {
            return L10n.t(
                is5h ? "usage.quota_est.card_title_5h" : "usage.quota_est.card_title_weekly",
                ["family": option.familyKey]
            )
        }
        return L10n.t(is5h ? "usage.custom.cycle.5h" : "usage.custom.cycle.weekly")
    }

    private func localizedInactiveMetaText(for option: UsageQuotaCycleOption, status: QuotaEquivalenceCalculator.Status) -> String {
        if option.isExpired {
            return L10n.t("usage.custom.cycle.expired_badge")
        }
        if status == .idle || option.isIdle {
            return L10n.t("usage.custom.cycle.idle_badge")
        }
        if status == .unavailable || (!option.isAvailable && !option.isIdle && !option.isExpired) {
            return L10n.t("usage.custom.cycle.unavailable_badge")
        }
        return option.metaText.isEmpty ? L10n.t("usage.quota_est.badge.unavailable") : option.metaText
    }

    private func syncLocalizedChrome() {
        guard !isClosed, app != nil else { return }
        dismissRulesPopover()
        let localizedTitle = L10n.t("usage.quota_est.title")
        sheet.title = localizedTitle
        titleLabel.stringValue = localizedTitle
        infoButton.setAccessibilityLabel(L10n.t("usage.quota_est.info_a11y"))
        footnoteLabel.stringValue = L10n.t("usage.quota_est.footnote")
        refreshQuotaBtn.title = L10n.t("usage.quota_est.refresh_quota")
        refreshQuotaBtn.setAccessibilityLabel(refreshQuotaBtn.title)
        refreshQuotaBtn.invalidateIntrinsicContentSize()
        doneBtn.title = L10n.t("pricing_sheet.done", fallback: "完成")
        doneBtn.setAccessibilityLabel(doneBtn.title)
        doneBtn.invalidateIntrinsicContentSize()
        if let rebuilt = onRebuildForLocaleChange?(), rebuilt.count == cycleOptions.count {
            let previousEstimates = estimatesById
            var remappedEstimates: [String: QuotaEquivalenceCalculator.PoolEstimate] = [:]
            for newOpt in rebuilt {
                if let prev = previousEstimates[newOpt.id] {
                    remappedEstimates[newOpt.id] = QuotaEquivalenceCalculator.PoolEstimate(
                        option: newOpt,
                        status: prev.status,
                        usedPct: prev.usedPct,
                        remainingPct: prev.remainingPct,
                        poolTokens: prev.poolTokens,
                        poolInputTokens: prev.poolInputTokens,
                        poolCacheReadTokens: prev.poolCacheReadTokens,
                        poolUsd: prev.poolUsd,
                        impliedFullTokens: prev.impliedFullTokens,
                        impliedFullUsd: prev.impliedFullUsd,
                        cacheRatePct: prev.cacheRatePct,
                        isRough: prev.isRough,
                        isPartialPricing: prev.isPartialPricing,
                        isUnpriced: prev.isUnpriced
                    )
                }
            }
            cycleOptions = rebuilt
            estimatesById = remappedEstimates
        }
        syncHeaderChrome()
        syncErrorBanner()
        rebuildGrid()
        syncPreferredHeight()
    }

    // MARK: - Rules Explanation Popover
    func openRulesPopover(highlight: RulesSection? = nil, relativeTo anchor: NSView? = nil) {
        guard !isClosed else { return }
        let targetAnchor = anchor ?? infoButton
        dismissRulesPopover()

        let contentView = makeRulesPopoverContentView(highlight: highlight)
        Design.applyControls(contentView)
        contentView.layoutSubtreeIfNeeded()

        let vc = NSViewController()
        vc.view = contentView

        let pop = NSPopover()
        pop.contentViewController = vc
        pop.behavior = .transient
        pop.animates = Design.shouldAnimate(in: targetAnchor)
        pop.delegate = self

        rulesPopover = pop
        activeRulesSection = highlight
        lastPopoverAnchor = targetAnchor
        infoButton.contentTintColor = Design.blue

        #if NATIVE_UI_TEST
        let allowPopoverDisplay = !Assistant.headlessOffscreenUI
        #else
        let allowPopoverDisplay = true
        #endif
        if allowPopoverDisplay,
           let hostWindow = targetAnchor.window,
           hostWindow.isVisible,
           targetAnchor.bounds.width > 0,
           targetAnchor.bounds.height > 0 {
            pop.show(relativeTo: targetAnchor.bounds, of: targetAnchor, preferredEdge: .maxY)
        }
    }

    func dismissRulesPopover(restoreFocus: Bool = false) {
        let existing = rulesPopover
        let anchorToRestore = lastPopoverAnchor
        rulesPopover = nil
        activeRulesSection = nil
        lastPopoverAnchor = nil
        lastClosedAnchor = nil
        lastClosedAt = 0
        infoButton.contentTintColor = nil
        if let existing, existing.isShown {
            existing.performClose(nil)
        }
        if restoreFocus, let anchor = anchorToRestore, let win = anchor.window {
            win.makeFirstResponder(anchor)
        }
    }

    func popoverDidClose(_ notification: Notification) {
        guard let closed = notification.object as? NSPopover, closed === rulesPopover else { return }
        lastClosedAnchor = lastPopoverAnchor
        lastClosedAt = CACurrentMediaTime()
        rulesPopover = nil
        activeRulesSection = nil
        lastPopoverAnchor = nil
        infoButton.contentTintColor = nil
    }

    private func makeRulesPopoverContentView(highlight: RulesSection?) -> NSView {
        func makePaddedRow(_ child: NSView, inset: CGFloat = 8) -> NSView {
            let wrap = NSView()
            wrap.translatesAutoresizingMaskIntoConstraints = false
            child.translatesAutoresizingMaskIntoConstraints = false
            wrap.addSubview(child)
            NSLayoutConstraint.activate([
                child.leadingAnchor.constraint(equalTo: wrap.leadingAnchor, constant: inset),
                child.trailingAnchor.constraint(equalTo: wrap.trailingAnchor, constant: -inset),
                child.topAnchor.constraint(equalTo: wrap.topAnchor),
                child.bottomAnchor.constraint(equalTo: wrap.bottomAnchor)
            ])
            return wrap
        }

        func makeRulesParagraphLabel(_ value: String) -> NSTextField {
            let lbl = NSTextField(wrappingLabelWithString: value)
            lbl.isSelectable = false
            lbl.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
            lbl.textColor = Design.secondary
            lbl.maximumNumberOfLines = 0
            lbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            let style = NSMutableParagraphStyle()
            style.lineSpacing = 2.5
            style.lineBreakMode = .byWordWrapping
            lbl.attributedStringValue = NSAttributedString(string: value, attributes: [
                .font: NSFont.systemFont(ofSize: 11.5, weight: .regular),
                .foregroundColor: Design.secondary,
                .paragraphStyle: style
            ])
            return lbl
        }

        let headerIcon = symbol("info.circle", size: 13, color: Design.blue)
        headerIcon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 13, weight: .medium)
        headerIcon.setContentHuggingPriority(.required, for: .horizontal)
        headerIcon.setContentCompressionResistancePriority(.required, for: .horizontal)

        let headerLbl = text(L10n.t("usage.quota_est.rules.title"), size: 13, weight: .semibold, color: Design.primary, wrap: false)
        headerLbl.isSelectable = false
        headerLbl.setContentHuggingPriority(.defaultLow, for: .horizontal)
        headerLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let headerRow = horizontal([headerIcon, headerLbl], spacing: 6)
        headerRow.alignment = .centerY
        let headerWrap = makePaddedRow(headerRow)

        func makeSectionView(section: RulesSection, title: String, contentViews: [NSView]) -> NSView {
            let titleLbl = text(title, size: 12, weight: .semibold, color: Design.primary, wrap: true)
            titleLbl.isSelectable = false
            let stack = vertical([titleLbl] + contentViews, spacing: 5)
            stack.alignment = .leading
            for v in stack.arrangedSubviews { fillWidth(v, in: stack) }

            let box = QuotaEstRulesSectionView(isHighlighted: highlight == section)
            box.addSubview(stack)
            stack.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                stack.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 8),
                stack.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -8),
                stack.topAnchor.constraint(equalTo: box.topAnchor, constant: 6),
                stack.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -6)
            ])
            return box
        }

        let formulaBody = makeRulesParagraphLabel(L10n.t("usage.quota_est.rules.formula_body"))
        let formulaBox = makeSectionView(
            section: .formula,
            title: L10n.t("usage.quota_est.rules.formula_title"),
            contentViews: [formulaBody]
        )

        let tierSpecs: [(String, String)] = [
            ("0%", L10n.t("usage.quota_est.rules.tier_idle")),
            ("1%–4%", L10n.t("usage.quota_est.rules.tier_low")),
            ("≥ 5%", L10n.t("usage.quota_est.rules.tier_standard"))
        ]
        let stateColWidth: CGFloat = L10n.shared.isEnglish ? 72 : 54
        var tierRows: [NSView] = []
        for (idx, (pct, desc)) in tierSpecs.enumerated() {
            let pctLbl = text(pct, size: 11.5, weight: .semibold, color: Design.primary, wrap: false)
            pctLbl.isSelectable = false
            pctLbl.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
            pctLbl.identifier = NSUserInterfaceItemIdentifier("quota-est-rules-pct-\(idx)")
            pctLbl.setContentHuggingPriority(.required, for: .horizontal)
            pctLbl.setContentCompressionResistancePriority(.required, for: .horizontal)
            pctLbl.translatesAutoresizingMaskIntoConstraints = false
            pctLbl.widthAnchor.constraint(equalToConstant: 52).isActive = true

            let stateName: String
            let detailText: String
            if let sepRange = desc.range(of: " — ") {
                stateName = String(desc[..<sepRange.lowerBound])
                detailText = String(desc[sepRange.upperBound...])
            } else {
                stateName = ""
                detailText = desc
            }

            let stateLbl = text(stateName, size: 11.5, weight: .medium, color: Design.primary, wrap: false)
            stateLbl.isSelectable = false
            stateLbl.identifier = NSUserInterfaceItemIdentifier("quota-est-rules-state-\(idx)")
            stateLbl.setContentHuggingPriority(.required, for: .horizontal)
            stateLbl.setContentCompressionResistancePriority(.required, for: .horizontal)
            stateLbl.translatesAutoresizingMaskIntoConstraints = false
            stateLbl.widthAnchor.constraint(equalToConstant: stateColWidth).isActive = true

            let descLbl = NSTextField(wrappingLabelWithString: "")
            descLbl.isSelectable = false
            descLbl.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
            descLbl.textColor = Design.secondary
            descLbl.maximumNumberOfLines = 0
            descLbl.identifier = NSUserInterfaceItemIdentifier("quota-est-rules-detail-\(idx)")
            descLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            let tierStyle = NSMutableParagraphStyle()
            tierStyle.lineSpacing = 2.0
            tierStyle.lineBreakMode = .byWordWrapping
            descLbl.attributedStringValue = NSAttributedString(string: detailText, attributes: [
                .font: NSFont.systemFont(ofSize: 11.5, weight: .regular),
                .foregroundColor: Design.secondary,
                .paragraphStyle: tierStyle
            ])

            let row = horizontal([pctLbl, stateLbl, descLbl], spacing: 8)
            row.alignment = .firstBaseline
            tierRows.append(row)
        }
        let tiersStack = vertical(tierRows, spacing: 5.5)
        tiersStack.alignment = .leading
        for r in tierRows { fillWidth(r, in: tiersStack) }
        let tiersBox = makeSectionView(
            section: .tiers,
            title: L10n.t("usage.quota_est.rules.tiers_title"),
            contentViews: [tiersStack]
        )

        let cacheBody = makeRulesParagraphLabel(L10n.t("usage.quota_est.rules.cache_body"))
        let cacheBox = makeSectionView(
            section: .cache,
            title: L10n.t("usage.quota_est.rules.cache_title"),
            contentViews: [cacheBody]
        )

        let sep0 = makePaddedRow(divider())
        let sep1 = makePaddedRow(divider())
        let sep2 = makePaddedRow(divider())

        let root = vertical([headerWrap, sep0, formulaBox, sep1, tiersBox, sep2, cacheBox], spacing: 8)
        root.alignment = .leading
        for child in root.arrangedSubviews { fillWidth(child, in: root) }

        let container = NSView()
        container.translatesAutoresizingMaskIntoConstraints = false
        container.widthAnchor.constraint(equalToConstant: 388).isActive = true
        container.addSubview(root)
        root.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            root.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 10),
            root.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -10),
            root.topAnchor.constraint(equalTo: container.topAnchor, constant: 14),
            root.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -14)
        ])
        return container
    }

    private func rebuildGrid() {
        for sub in gridStack.arrangedSubviews {
            gridStack.removeArrangedSubview(sub)
            sub.removeFromSuperview()
        }

        guard !cycleOptions.isEmpty else {
            let emptyCard = makeEmptyStateCard()
            gridStack.addArrangedSubview(emptyCard)
            fillWidth(emptyCard, in: gridStack)
            return
        }

        if cycleOptions.count == 1 {
            let single = makePoolCard(for: cycleOptions[0])
            gridStack.addArrangedSubview(single)
            fillWidth(single, in: gridStack)
            return
        }

        var idx = 0
        while idx < cycleOptions.count {
            let leftCard = makePoolCard(for: cycleOptions[idx])
            let rightView: NSView
            if idx + 1 < cycleOptions.count {
                rightView = makePoolCard(for: cycleOptions[idx + 1])
            } else {
                let placeholder = NSView()
                placeholder.translatesAutoresizingMaskIntoConstraints = false
                rightView = placeholder
            }
            let row = horizontal([leftCard, rightView], spacing: 10)
            row.distribution = .fillEqually
            row.alignment = .top
            row.setContentHuggingPriority(.required, for: .vertical)
            row.setContentCompressionResistancePriority(.required, for: .vertical)
            leftCard.heightAnchor.constraint(equalTo: rightView.heightAnchor).isActive = true
            gridStack.addArrangedSubview(row)
            fillWidth(row, in: gridStack)
            idx += 2
        }
    }

    private func makeEmptyStateCard() -> DesignCardBox {
        let box = DesignCardBox()
        box.boxType = .custom
        box.cornerRadius = Design.Radius.card
        box.borderWidth = 0.5
        box.borderColor = Design.border
        box.fillColor = Self.mutedCardSurface
        box.enablesHoverHighlight = false
        box.contentViewMargins = .zero
        box.translatesAutoresizingMaskIntoConstraints = false

        let msg = text(L10n.t("usage.quota_est.empty"), size: 12, weight: .regular, color: Design.secondary, wrap: true)
        msg.alignment = .center
        box.addSubview(msg)
        msg.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            box.heightAnchor.constraint(greaterThanOrEqualToConstant: 120),
            msg.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 24),
            msg.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -24),
            msg.centerYAnchor.constraint(equalTo: box.centerYAnchor)
        ])
        return box
    }

    private func makeSymbolPrefixedNumber(
        symbol: String,
        symbolSize: CGFloat,
        symbolGapKern: CGFloat,
        number: String,
        numberSize: CGFloat,
        numberWeight: NSFont.Weight,
        numberKern: CGFloat = 0
    ) -> NSAttributedString {
        let result = NSMutableAttributedString()
        result.append(NSAttributedString(string: symbol, attributes: [
            .font: NSFont.systemFont(ofSize: symbolSize, weight: .regular),
            .foregroundColor: Design.secondary,
            .kern: symbolGapKern
        ]))
        result.append(NSAttributedString(string: number, attributes: [
            .font: NSFont.monospacedDigitSystemFont(ofSize: numberSize, weight: numberWeight),
            .foregroundColor: Design.primary,
            .kern: numberKern
        ]))
        return result
    }

    private func makePoolCard(for option: UsageQuotaCycleOption) -> DesignCardBox {
        let isLoading = loadingOptionIds.contains(option.id)
        let estimate = estimatesById[option.id] ?? QuotaEquivalenceCalculator.evaluate(option: option, models: [])

        let card = DesignCardBox()
        card.boxType = .custom
        card.cornerRadius = Design.Radius.card
        card.borderWidth = 0.5
        card.enablesHoverHighlight = false
        card.contentViewMargins = .zero
        card.translatesAutoresizingMaskIntoConstraints = false
        card.identifier = NSUserInterfaceItemIdentifier("quota-est-card-\(option.id)")

        let isLedgerError: Bool
        if case .ledgerError = estimate.status { isLedgerError = true } else { isLedgerError = false }
        let isCautionStatus = !isLoading
            && ((estimate.status == .ready && (estimate.isPartialPricing || estimate.isUnpriced))
                || isLedgerError
                || estimate.status == .stale)
        let isReadySurface = !isLoading && estimate.status == .ready
        let canInspect = !isLoading && !isLedgerError && option.isAvailable

        if isReadySurface {
            card.fillColor = Design.card
            card.borderColor = Design.border
            card.shadow = Design.cardShadow()
        } else {
            card.fillColor = Self.mutedCardSurface
            card.borderColor = Self.mutedCardBorder
            card.shadow = nil
        }

        let cardTitleString = localizedPoolTitle(for: option)

        // Layer 1: Single-line Header (Clean pool title + status badge or clickable window+chevron button)
        let poolTitle = text(cardTitleString, size: 13.5, weight: .semibold, color: Design.primary, wrap: false)
        poolTitle.lineBreakMode = .byTruncatingTail
        poolTitle.maximumNumberOfLines = 1
        poolTitle.setContentHuggingPriority(.defaultLow, for: .horizontal)
        poolTitle.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let headerSpacer = NSView()
        headerSpacer.translatesAutoresizingMaskIntoConstraints = false
        headerSpacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        headerSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)

        var headerItems: [NSView] = [poolTitle, headerSpacer]
        let badgeSpec = statusBadge(for: estimate, isLoading: isLoading)
        if let badgeSpec {
            let badgeBtn = QuotaEstBadgeButton(
                title: badgeSpec.title,
                color: badgeSpec.color,
                section: badgeSpec.section,
                target: self,
                action: #selector(badgeButtonClicked(_:))
            )
            headerItems.append(badgeBtn)
            if canInspect {
                let chevBtn = QuotaEstWindowLinkButton(
                    title: "",
                    option: option,
                    target: self,
                    action: #selector(inspectCycleWindowClicked(_:))
                )
                headerItems.append(chevBtn)
            }
        } else if canInspect {
            let windowLabel = (!option.metaText.isEmpty && estimate.status != .idle) ? option.metaText : ""
            let windowBtn = QuotaEstWindowLinkButton(
                title: windowLabel,
                option: option,
                target: self,
                action: #selector(inspectCycleWindowClicked(_:))
            )
            headerItems.append(windowBtn)
        } else if !option.metaText.isEmpty && estimate.status != .idle {
            let winLbl = text(option.metaText, size: 11, weight: .regular, color: Design.secondary, wrap: false)
            winLbl.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
            winLbl.setContentHuggingPriority(.required, for: .horizontal)
            winLbl.setContentCompressionResistancePriority(.required, for: .horizontal)
            headerItems.append(winLbl)
        }

        let headerTopRow = horizontal(headerItems, spacing: 6)
        headerTopRow.alignment = .centerY
        headerTopRow.heightAnchor.constraint(greaterThanOrEqualToConstant: 19).isActive = true

        // Layer 2: Single Hero Metric + Compact Subline (aligned left across ready & quiet states)
        let middleHost = NSView()
        middleHost.translatesAutoresizingMaskIntoConstraints = false
        middleHost.setContentHuggingPriority(NSLayoutConstraint.Priority(200), for: .vertical)
        middleHost.setContentCompressionResistancePriority(.required, for: .vertical)
        middleHost.heightAnchor.constraint(greaterThanOrEqualToConstant: 46).isActive = true
        let middlePrefH = middleHost.heightAnchor.constraint(equalToConstant: 46)
        middlePrefH.priority = NSLayoutConstraint.Priority(240)
        middlePrefH.isActive = true

        let heroField = NSTextField(labelWithString: "")
        heroField.lineBreakMode = .byTruncatingTail
        heroField.maximumNumberOfLines = 1
        heroField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        heroField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let sublineField = text("", size: 11.5, weight: .regular, color: Design.secondary, wrap: false)
        sublineField.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
        sublineField.lineBreakMode = .byTruncatingTail
        sublineField.maximumNumberOfLines = 1
        sublineField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        sublineField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        if isLoading {
            heroField.attributedStringValue = NSAttributedString(string: "—", attributes: [
                .font: NSFont.systemFont(ofSize: 24, weight: .light),
                .foregroundColor: NSColor.tertiaryLabelColor
            ])
            sublineField.stringValue = L10n.t("usage.quota_est.loading")
        } else if estimate.status == .ready {
            let tokStr = InterfaceText.formatCompactTokens(estimate.impliedFullTokens, formatSmallWithLocale: false)
            if let fullUsd = estimate.impliedFullUsd {
                let prefix = estimate.isPartialPricing ? "≥" : "≈"
                let fullFormatted = "\(prefix) \(InterfaceText.formatUsd(fullUsd))"
                let displayUsd = fullUsd >= 1_000
                    ? InterfaceText.formatCompactUsd(fullUsd)
                    : InterfaceText.formatUsd(fullUsd)
                heroField.attributedStringValue = makeSymbolPrefixedNumber(
                    symbol: prefix,
                    symbolSize: 15,
                    symbolGapKern: 2.5,
                    number: displayUsd,
                    numberSize: 24,
                    numberWeight: .semibold,
                    numberKern: -0.4
                )
                heroField.setAccessibilityValue(fullFormatted)

                if let cachePct = estimate.cacheRatePct {
                    sublineField.stringValue = "≈ \(tokStr) tokens · \(L10n.t("usage.quota_est.cache_rate", ["pct": cachePct]))"
                } else {
                    sublineField.stringValue = "≈ \(tokStr) tokens"
                }
            } else {
                let tokHero = NSMutableAttributedString(attributedString: makeSymbolPrefixedNumber(
                    symbol: "≈",
                    symbolSize: 15,
                    symbolGapKern: 2.5,
                    number: tokStr,
                    numberSize: 24,
                    numberWeight: .semibold,
                    numberKern: -0.4
                ))
                tokHero.append(NSAttributedString(string: " tokens", attributes: [
                    .font: NSFont.systemFont(ofSize: 13, weight: .regular),
                    .foregroundColor: Design.secondary
                ]))
                heroField.attributedStringValue = tokHero
                heroField.setAccessibilityValue("≈ \(tokStr) tokens")

                if let cachePct = estimate.cacheRatePct {
                    sublineField.stringValue = "\(L10n.t("usage.quota_est.unpriced_value")) · \(L10n.t("usage.quota_est.cache_rate", ["pct": cachePct]))"
                } else {
                    sublineField.stringValue = L10n.t("usage.quota_est.unpriced_value")
                }
            }
        } else {
            let (_, guardDesc) = guardHints(for: estimate.status)
            heroField.attributedStringValue = NSAttributedString(string: "—", attributes: [
                .font: NSFont.systemFont(ofSize: 24, weight: .light),
                .foregroundColor: NSColor.tertiaryLabelColor
            ])
            sublineField.stringValue = guardDesc
            sublineField.lineBreakMode = .byWordWrapping
            sublineField.maximumNumberOfLines = 2
        }

        let heroStack = vertical([heroField, sublineField], spacing: 3)
        heroStack.alignment = .leading
        fillWidth(heroField, in: heroStack)
        fillWidth(sublineField, in: heroStack)
        middleHost.addSubview(heroStack)
        heroStack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            heroStack.leadingAnchor.constraint(equalTo: middleHost.leadingAnchor),
            heroStack.trailingAnchor.constraint(equalTo: middleHost.trailingAnchor),
            heroStack.centerYAnchor.constraint(equalTo: middleHost.centerYAnchor),
            heroStack.topAnchor.constraint(greaterThanOrEqualTo: middleHost.topAnchor),
            heroStack.bottomAnchor.constraint(lessThanOrEqualTo: middleHost.bottomAnchor)
        ])

        // Layer 3: Progress track + Unified Measured Footer (no inner card divider)
        let track = QuotaEstProgressTrack()
        let showUsedSummary: Bool
        switch estimate.status {
        case .ready, .lowSample, .noLedger, .ledgerError, .idle:
            showUsedSummary = true
        case .stale:
            showUsedSummary = (option.remainingPct != nil)
        case .unavailable:
            showUsedSummary = false
        }

        if isLoading {
            let rem = max(0, min(100, option.remainingPct ?? 100))
            let used = max(0, min(100, 100 - rem))
            track.progress = CGFloat(used) / 100.0
            track.fillTint = Design.blue
        } else if showUsedSummary {
            track.progress = CGFloat(estimate.usedPct) / 100.0
            if estimate.status == .ready && !isCautionStatus {
                track.fillTint = Design.blue
            } else if isCautionStatus {
                track.fillTint = Self.amberAccent
            } else {
                track.fillTint = Self.neutralTrackTint
            }
        } else {
            track.progress = 0
            track.fillTint = Self.neutralTrackTint
        }

        let leftMetaText: String
        let rightMetaText: String?
        if isLoading {
            let rem = max(0, min(100, option.remainingPct ?? 100))
            let used = max(0, min(100, 100 - rem))
            leftMetaText = L10n.t("usage.quota_est.used_only", ["used": used])
            rightMetaText = L10n.t("usage.quota_est.remaining_only", ["rem": rem])
        } else if estimate.status == .ready {
            let usedPart = L10n.t("usage.quota_est.used_only", ["used": estimate.usedPct])
            let spendPart: String
            if estimate.impliedFullUsd != nil {
                let prefix = estimate.isPartialPricing ? "≥ " : ""
                spendPart = "\(prefix)\(InterfaceText.formatUsd(estimate.poolUsd))"
            } else {
                spendPart = InterfaceText.formatCompactTokens(estimate.poolTokens, formatSmallWithLocale: false)
            }
            leftMetaText = "\(usedPart) · \(spendPart)"
            rightMetaText = L10n.t("usage.quota_est.remaining_only", ["rem": estimate.remainingPct])
        } else if showUsedSummary {
            leftMetaText = L10n.t("usage.quota_est.used_only", ["used": estimate.usedPct])
            rightMetaText = L10n.t("usage.quota_est.remaining_only", ["rem": estimate.remainingPct])
        } else {
            leftMetaText = localizedInactiveMetaText(for: option, status: estimate.status)
            rightMetaText = nil
        }

        let leftMetaLabel = text(leftMetaText, size: 11, weight: .regular, color: Design.secondary, wrap: false)
        leftMetaLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        leftMetaLabel.lineBreakMode = .byTruncatingTail
        leftMetaLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        leftMetaLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let measuredSpacer = NSView()
        measuredSpacer.translatesAutoresizingMaskIntoConstraints = false
        measuredSpacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        measuredSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)

        var measuredItems: [NSView] = [leftMetaLabel, measuredSpacer]
        if !isLoading && isLedgerError {
            let retryBtn = QuotaEstInspectLinkButton(
                title: L10n.t("usage.quota_est.retry_ledger"),
                option: option,
                target: self,
                action: #selector(retryLedgerClicked(_:))
            )
            measuredItems.append(retryBtn)
        } else if let rightMetaText, !rightMetaText.isEmpty {
            let rightMetaLabel = text(rightMetaText, size: 11, weight: .regular, color: Design.secondary, wrap: false)
            rightMetaLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
            rightMetaLabel.setContentHuggingPriority(.required, for: .horizontal)
            rightMetaLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
            measuredItems.append(rightMetaLabel)
        }

        let measuredRow = horizontal(measuredItems, spacing: 6)
        measuredRow.alignment = .centerY
        measuredRow.heightAnchor.constraint(greaterThanOrEqualToConstant: 15).isActive = true

        let measuredSection = vertical([track, measuredRow], spacing: 6)
        measuredSection.setContentHuggingPriority(.required, for: .vertical)
        measuredSection.setContentCompressionResistancePriority(.required, for: .vertical)
        fillWidth(track, in: measuredSection)
        fillWidth(measuredRow, in: measuredSection)

        let body = vertical([headerTopRow, middleHost, measuredSection], spacing: 10)
        body.setCustomSpacing(12, after: middleHost)
        for v in body.arrangedSubviews { fillWidth(v, in: body) }

        card.addSubview(body)
        body.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            body.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 15),
            body.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -15),
            body.topAnchor.constraint(equalTo: card.topAnchor, constant: 13),
            body.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -13)
        ])
        return card
    }

    private func statusBadge(
        for estimate: QuotaEquivalenceCalculator.PoolEstimate,
        isLoading: Bool
    ) -> (title: String, color: NSColor, section: RulesSection)? {
        if isLoading { return nil }
        switch estimate.status {
        case .ready:
            if estimate.isUnpriced {
                return (L10n.t("usage.quota_est.badge.unpriced"), accessibleWarningColor(), .formula)
            }
            if estimate.isPartialPricing {
                return (L10n.t("usage.quota_est.badge.partial"), accessibleWarningColor(), .formula)
            }
            return nil
        case .lowSample:
            return (L10n.t("usage.quota_est.badge.low"), Design.inactivePill, .tiers)
        case .idle:
            return (L10n.t("usage.quota_est.badge.idle"), Design.inactivePill, .tiers)
        case .stale:
            return (L10n.t("usage.quota_est.badge.stale"), accessibleWarningColor(), .tiers)
        case .unavailable:
            return (L10n.t("usage.quota_est.badge.unavailable"), Design.inactivePill, .formula)
        case .noLedger:
            return (L10n.t("usage.quota_est.badge.no_ledger"), Design.inactivePill, .formula)
        case .ledgerError:
            return (L10n.t("usage.quota_est.badge.ledger_error"), accessibleDangerColor(), .formula)
        }
    }

    private func guardHints(for status: QuotaEquivalenceCalculator.Status) -> (title: String, desc: String) {
        switch status {
        case .lowSample:
            return (L10n.t("usage.quota_est.hint_title.low"), L10n.t("usage.quota_est.hint.low"))
        case .idle:
            return (L10n.t("usage.quota_est.hint_title.idle"), L10n.t("usage.quota_est.hint.idle"))
        case .stale:
            return (L10n.t("usage.quota_est.hint_title.stale"), L10n.t("usage.quota_est.hint.stale"))
        case .unavailable:
            return (L10n.t("usage.quota_est.hint_title.unavailable"), L10n.t("usage.quota_est.hint.unavailable"))
        case .noLedger:
            return (L10n.t("usage.quota_est.hint_title.no_ledger"), L10n.t("usage.quota_est.hint.no_ledger"))
        case .ledgerError:
            return (L10n.t("usage.quota_est.hint_title.ledger_error"), L10n.t("usage.quota_est.hint.ledger_error"))
        case .ready:
            return ("", "")
        }
    }

    func toggleRulesPopover(highlight: RulesSection?, relativeTo sender: NSView) {
        if rulesPopover != nil && lastPopoverAnchor === sender {
            dismissRulesPopover()
            return
        }
        // AppKit `.transient` popovers close on mouseDown before the anchor button's mouseUp action fires;
        // suppress immediate reopen when the user clicked the same trigger button to collapse it.
        if lastClosedAnchor === sender && (CACurrentMediaTime() - lastClosedAt) < 0.25 {
            lastClosedAnchor = nil
            lastClosedAt = 0
            return
        }
        openRulesPopover(highlight: highlight, relativeTo: sender)
    }

    @objc private func infoButtonClicked(_ sender: NSView) {
        toggleRulesPopover(highlight: nil, relativeTo: sender)
    }

    @objc private func badgeButtonClicked(_ sender: QuotaEstBadgeButton) {
        toggleRulesPopover(highlight: sender.section, relativeTo: sender)
    }

    @objc private func retryLedgerClicked(_ sender: QuotaEstInspectLinkButton) {
        dismissRulesPopover()
        beginLoading()
    }

    @objc private func inspectCycleWindowClicked(_ sender: QuotaEstWindowLinkButton) {
        let opt = sender.cycleOption
        closeSheet()
        onInspectCycle?(opt)
    }

    @objc func requestRefreshQuota() {
        guard !isClosed, !quotaRefreshInFlight, let app, app.reachable else { return }
        dismissRulesPopover()
        onRequestRefreshQuota?()
    }

    @objc func closeSheet() {
        isClosed = true
        unregisterObservers()
        dismissRulesPopover()
        loadGeneration &+= 1
        loadingOptionIds.removeAll()
        sheet.sheetParent?.endSheet(sheet)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        closeSheet()
        return false
    }
}
