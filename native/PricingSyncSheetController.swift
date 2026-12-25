import Cocoa

final class PricingSyncSheetController: NSObject, NSWindowDelegate {
    weak var app: Assistant?
    let sheet = SheetWindow(contentRect: NSRect(x: 0, y: 0, width: 648, height: 512), styleMask: [.titled], backing: .buffered, defer: false)
    let statusIconBox = GlassTintedIconBox()
    let statusIconView = NSImageView()
    let titleLabel = text(L10n.t("pricing_sheet.title"), size: 16, weight: .semibold, color: .labelColor)
    let subtitleLabel = text("", size: 11, color: Design.secondary, wrap: true)
    let summaryPill = pillBadge("", color: Design.blue)
    let historicalNoteLabel = text(L10n.t("pricing_sheet.note"), size: 11, color: Design.secondary, wrap: true)
    let listStack = NSStackView()
    let listScroll = SheetFeatheredScrollView(topFadeHeight: 14.0, bottomFadeHeight: 16.0, rampDistance: 12.0)
    let listCard = DesignCardBox()
    var scrollHeightConstraint: NSLayoutConstraint?
    let recheckBtn = InlineRefreshButton(L10n.t("pricing_sheet.recheck"), width: 96, target: nil, action: #selector(recheck))
    let closeBtn = button(L10n.t("pricing_sheet.done"), target: nil, action: #selector(closeSheet))
    var checking = false
    var onDismiss: (() -> Void)?
    var renderedSummaryLines: [String] = []
    var retiredExpanded = false
    var retiredToggleBtn: NSButton?
    var retiredListStack: NSStackView?
    var renderedRetiredSummaryLines: [String] = []
    var retiredModelsCount = 0
    var retiredWidthConstraint: NSLayoutConstraint?
    var lastPayload: [String: Any]?
    var languageObserver: NSObjectProtocol?
    var isClosed = false
    var requestGeneration: UInt64 = 0

    init(app: Assistant) {
        self.app = app
        super.init()
        sheet.title = L10n.t("pricing_sheet.title")
        sheet.isReleasedWhenClosed = false
        sheet.backgroundColor = .clear
        sheet.isOpaque = false
        sheet.delegate = self
        sheet.onCancelOperation = { [weak self] in self?.closeSheet() }

        let surface = SheetVisualEffectView()
        sheet.contentView = surface

        statusIconBox.boxType = .custom
        statusIconBox.cornerRadius = 8.5
        statusIconBox.borderWidth = 0.5
        statusIconBox.contentViewMargins = .zero
        statusIconBox.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            statusIconBox.widthAnchor.constraint(equalToConstant: 32),
            statusIconBox.heightAnchor.constraint(equalToConstant: 32)
        ])
        statusIconBox.setAccessibilityElement(false)
        statusIconView.translatesAutoresizingMaskIntoConstraints = false
        statusIconView.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
        statusIconBox.addSubview(statusIconView)
        NSLayoutConstraint.activate([
            statusIconView.centerXAnchor.constraint(equalTo: statusIconBox.centerXAnchor),
            statusIconView.centerYAnchor.constraint(equalTo: statusIconBox.centerYAnchor)
        ])

        subtitleLabel.isHidden = true
        let headerTextCol = vertical([titleLabel, subtitleLabel], spacing: 2)
        headerTextCol.detachesHiddenViews = true
        headerTextCol.setContentHuggingPriority(.required, for: .vertical)
        headerTextCol.setContentCompressionResistancePriority(.required, for: .vertical)
        headerTextCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        summaryPill.setContentHuggingPriority(.required, for: .horizontal)
        summaryPill.setContentCompressionResistancePriority(.required, for: .horizontal)

        let headerRow = horizontal([statusIconBox, headerTextCol, flexibleSpace(), summaryPill], spacing: 10)
        headerRow.alignment = .centerY

        listStack.orientation = .vertical
        listStack.alignment = .leading
        listStack.spacing = 7
        listStack.detachesHiddenViews = true
        listStack.translatesAutoresizingMaskIntoConstraints = false

        let docWrapper = TopAlignedDocument()
        docWrapper.translatesAutoresizingMaskIntoConstraints = false
        docWrapper.addSubview(listStack)
        NSLayoutConstraint.activate([
            listStack.leadingAnchor.constraint(equalTo: docWrapper.leadingAnchor),
            listStack.trailingAnchor.constraint(equalTo: docWrapper.trailingAnchor),
            listStack.topAnchor.constraint(equalTo: docWrapper.topAnchor),
            listStack.bottomAnchor.constraint(equalTo: docWrapper.bottomAnchor)
        ])

        listScroll.drawsBackground = false
        listScroll.hasVerticalScroller = true
        listScroll.autohidesScrollers = true
        listScroll.borderType = .noBorder
        listScroll.documentView = docWrapper
        listScroll.translatesAutoresizingMaskIntoConstraints = false
        let heightConstraint = listScroll.heightAnchor.constraint(equalToConstant: 240)
        heightConstraint.priority = NSLayoutConstraint.Priority(750)
        heightConstraint.isActive = true
        scrollHeightConstraint = heightConstraint
        listScroll.setContentHuggingPriority(.defaultLow, for: .vertical)
        listScroll.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        docWrapper.widthAnchor.constraint(equalTo: listScroll.contentView.widthAnchor).isActive = true

        listCard.boxType = .custom
        listCard.cornerRadius = Design.Radius.card
        listCard.borderWidth = 0.5
        listCard.borderColor = Design.border
        listCard.fillColor = Design.card
        listCard.contentViewMargins = .zero
        listCard.shadow = Design.cardShadow()
        listCard.translatesAutoresizingMaskIntoConstraints = false
        listCard.setContentHuggingPriority(.defaultLow, for: .vertical)
        listCard.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        listCard.addSubview(listScroll)
        pin(listScroll, to: listCard, inset: 10)

        recheckBtn.target = self
        closeBtn.target = self
        closeBtn.bezelColor = Design.blue
        closeBtn.keyEquivalent = "\r"

        let footerRow = horizontal([flexibleSpace(), recheckBtn, closeBtn], spacing: 8)
        footerRow.alignment = .centerY
        for rigid in [headerRow, historicalNoteLabel, footerRow] {
            rigid.setContentHuggingPriority(.required, for: .vertical)
            rigid.setContentCompressionResistancePriority(.required, for: .vertical)
        }

        let root = vertical([headerRow, listCard, historicalNoteLabel, divider(), footerRow], spacing: 12)
        for child in root.arrangedSubviews { fillWidth(child, in: root) }

        let content = fixedPage(root)
        surface.addSubview(content)
        pin(content, to: surface)
        Design.applyControls(surface)
        registerObservers()
    }

    deinit {
        unregisterObservers()
    }

    static let checkTimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.dateFormat = "MM-dd HH:mm"
        return f
    }()

    static let priceFormatter: NumberFormatter = {
        let f = NumberFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.numberStyle = .decimal
        f.minimumFractionDigits = 2
        f.maximumFractionDigits = 4
        f.usesGroupingSeparator = false
        return f
    }()

    func registerObservers() {
        guard languageObserver == nil else { return }
        languageObserver = NotificationCenter.default.addObserver(
            forName: L10n.didChangeNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            if Thread.isMainThread {
                self?.syncLocalizedChrome()
            } else {
                DispatchQueue.main.async { [weak self] in
                    self?.syncLocalizedChrome()
                }
            }
        }
    }

    func unregisterObservers() {
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
            self.languageObserver = nil
        }
    }

    func syncLocalizedChrome() {
        guard !isClosed, app != nil else { return }
        let localizedTitle = L10n.t("pricing_sheet.title")
        sheet.title = localizedTitle
        titleLabel.stringValue = localizedTitle
        historicalNoteLabel.stringValue = L10n.t("pricing_sheet.note")
        recheckBtn.title = L10n.t("pricing_sheet.recheck")
        recheckBtn.setAccessibilityLabel(recheckBtn.title)
        recheckBtn.invalidateIntrinsicContentSize()
        closeBtn.title = L10n.t("pricing_sheet.done")
        closeBtn.setAccessibilityLabel(closeBtn.title)
        closeBtn.invalidateIntrinsicContentSize()
        if let lastPayload {
            renderPayload(lastPayload, resetScroll: false)
        }
    }

    static func fmtRate(_ val: Double) -> String {
        let s = priceFormatter.string(from: NSNumber(value: val)) ?? String(format: "%.2f", locale: Locale(identifier: "en_US_POSIX"), val)
        return "$\(s)"
    }

    static func availabilityRank(_ raw: String?) -> Int {
        switch raw {
        case "tier_locked": return 1
        case "other_tier_only": return 2
        case "retired": return 3
        default: return 0
        }
    }

    static func hostOrder(for key: String, catalogState: [String: [String: Any]]) -> Int? {
        if let n = catalogState[key]?["hostOrder"] as? NSNumber {
            return n.intValue
        }
        return nil
    }

    static let modelVersionRegex = try? NSRegularExpression(
        pattern: "(?:gemini|gpt|opus|sonnet|haiku|claude(?:-[a-z]+)?)-(\\d+)(?:[.-](\\d+))?|^o(\\d+)(?:$|[-_])",
        options: [.caseInsensitive]
    )

    static func modelSortTuple(_ key: String) -> (brandRank: Int, major: Int, minor: Int, seriesRank: Int) {
        let lower = key.lowercased()
        let isOpenAI = lower.hasPrefix("gpt-") || lower.range(of: "^o[1-9](?:$|[-_])", options: .regularExpression) != nil
        let brandRank: Int
        if lower.hasPrefix("gemini-") {
            brandRank = 0
        } else if lower.hasPrefix("claude-") {
            brandRank = 1
        } else if isOpenAI {
            brandRank = 2
        } else {
            brandRank = 3
        }

        var major = 0
        var minor = 0
        if let regex = modelVersionRegex {
            let range = NSRange(lower.startIndex..<lower.endIndex, in: lower)
            if let m = regex.firstMatch(in: lower, range: range) {
                for g in [1, 3] {
                    if m.range(at: g).location != NSNotFound, let r = Range(m.range(at: g), in: lower), let v = Int(lower[r]) {
                        major = v
                        break
                    }
                }
                if m.range(at: 2).location != NSNotFound, let r = Range(m.range(at: 2), in: lower), let v = Int(lower[r]) {
                    minor = v
                }
            }
        }

        let seriesRank: Int
        if brandRank == 0 {
            if lower.contains("flash-lite") { seriesRank = 3 }
            else if lower.contains("flash") { seriesRank = 2 }
            else if lower.contains("pro") { seriesRank = 1 }
            else { seriesRank = 0 }
        } else if brandRank == 1 {
            if lower.contains("sonnet") { seriesRank = 1 }
            else if lower.contains("haiku") { seriesRank = 2 }
            else { seriesRank = 0 }
        } else if brandRank == 2 {
            if lower.contains("mini") || lower.contains("nano") || lower.contains("oss") { seriesRank = 1 }
            else { seriesRank = 0 }
        } else {
            seriesRank = 0
        }

        return (brandRank, major, minor, seriesRank)
    }

    static func compareFamilyAndVersion(_ lhs: String, _ rhs: String) -> Bool {
        let a = modelSortTuple(lhs)
        let b = modelSortTuple(rhs)
        if a.brandRank != b.brandRank { return a.brandRank < b.brandRank }
        if a.major != b.major { return a.major > b.major }
        if a.minor != b.minor { return a.minor > b.minor }
        if a.seriesRank != b.seriesRank { return a.seriesRank < b.seriesRank }
        return lhs.localizedStandardCompare(rhs) == .orderedAscending
    }

    static func sortCurrentPlanKeys(_ keys: [String], catalogState: [String: [String: Any]]) -> [String] {
        keys.sorted { lhs, rhs in
            let hoL = hostOrder(for: lhs, catalogState: catalogState)
            let hoR = hostOrder(for: rhs, catalogState: catalogState)
            if let l = hoL, let r = hoR {
                return l != r ? l < r : compareFamilyAndVersion(lhs, rhs)
            }
            if hoL != nil { return true }
            if hoR != nil { return false }
            let lr = availabilityRank(catalogState[lhs]?["availability"] as? String)
            let rr = availabilityRank(catalogState[rhs]?["availability"] as? String)
            if lr != rr { return lr < rr }
            return compareFamilyAndVersion(lhs, rhs)
        }
    }

    func makeRigidBadge(_ title: String, color: NSColor) -> PillBadge {
        let badge = pillBadge(title, color: color)
        badge.setContentHuggingPriority(.required, for: .horizontal)
        badge.setContentCompressionResistancePriority(.required, for: .horizontal)
        return badge
    }

    func makeSectionHeader(_ title: String, topSpacing: CGFloat) -> NSView {
        let lbl = text(title, size: 11, weight: .semibold, color: Design.secondary)
        lbl.setContentCompressionResistancePriority(.required, for: .horizontal)
        let box = NSView()
        box.translatesAutoresizingMaskIntoConstraints = false
        box.addSubview(lbl)
        lbl.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            lbl.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 2),
            lbl.trailingAnchor.constraint(lessThanOrEqualTo: box.trailingAnchor),
            lbl.topAnchor.constraint(equalTo: box.topAnchor, constant: topSpacing),
            lbl.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -1)
        ])
        return box
    }

    func makeTitleViews(key: String, displayName: String?) -> [NSView] {
        let trimmedName = (displayName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedName.isEmpty && trimmedName.lowercased() != key.lowercased() {
            let nameLbl = text(trimmedName, size: 13, weight: .semibold, color: .labelColor)
            nameLbl.lineBreakMode = .byTruncatingTail
            nameLbl.setContentHuggingPriority(.required, for: .horizontal)
            nameLbl.setContentCompressionResistancePriority(.required, for: .horizontal)

            let keyLbl = text(key, size: 11, color: Design.secondary)
            keyLbl.lineBreakMode = .byTruncatingMiddle
            keyLbl.setContentHuggingPriority(.defaultHigh, for: .horizontal)
            keyLbl.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
            return [nameLbl, keyLbl]
        }
        let modelTitle = text(key, size: 13, weight: .semibold, color: .labelColor)
        modelTitle.lineBreakMode = .byTruncatingMiddle
        modelTitle.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        modelTitle.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
        return [modelTitle]
    }

    func makeCardBox(body: NSView, alpha: CGFloat = 1.0) -> NSView {
        let row = NSView()
        row.identifier = NSUserInterfaceItemIdentifier("pricing-model-row")
        row.translatesAutoresizingMaskIntoConstraints = false
        row.alphaValue = alpha
        row.addSubview(body)
        body.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            body.leadingAnchor.constraint(equalTo: row.leadingAnchor, constant: 6),
            body.trailingAnchor.constraint(equalTo: row.trailingAnchor, constant: -6),
            body.topAnchor.constraint(equalTo: row.topAnchor, constant: 4),
            body.bottomAnchor.constraint(equalTo: row.bottomAnchor, constant: -4)
        ])
        return row
    }

    func buildPriceCard(
        key: String,
        entry: [String: Any],
        rawState: String,
        displayName: String?,
        availabilityBadge: (title: String, color: NSColor)?,
        isRetiredSection: Bool = false,
        alpha: CGFloat = 1.0
    ) -> (card: NSView, summaryLine: String) {
        let inputRate = doubleVal(entry, "input")
        let outputRate = doubleVal(entry, "output")
        let cachedRate = doubleVal(entry, "cached")
        let cacheWriteRate = entry["cacheWrite"] != nil ? doubleVal(entry, "cacheWrite") : nil
        let (stateTitle, stateTint): (String, NSColor) = switch rawState {
        case "confirmed": (L10n.t("pricing_sheet.state.confirmed"), Design.blue)
        case "user": (L10n.t("pricing_sheet.state.user"), .systemPurple)
        case "expired": (L10n.t("pricing_sheet.state.expired"), accessibleWarningColor())
        default: (L10n.t("pricing_sheet.state.historical"), Design.inactivePill)
        }

        // 每张卡片最多只保留 1 枚高信号胶囊：常规当前套餐可用模型（含已核对与参考估算）零胶囊降噪，参考估算统一放第二行元信息。
        let visualPill: (title: String, color: NSColor)?
        var showedHistoricalInline = false
        if isRetiredSection {
            if rawState == "user" || rawState == "expired" {
                visualPill = (stateTitle, stateTint)
            } else {
                visualPill = (availabilityBadge?.title ?? stateTitle, availabilityBadge?.color ?? stateTint)
            }
        } else if rawState == "user" || rawState == "expired" {
            visualPill = (stateTitle, stateTint)
        } else {
            visualPill = availabilityBadge
            showedHistoricalInline = (rawState == "historical")
        }

        let prov = entry["provenance"] as? [String: Any] ?? [:]
        let checkedAt = (prov["checkedAt"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let validUntil = (prov["validUntil"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let sourceUrl = (prov["sourceUrl"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        var dateParts: [String] = []
        if !checkedAt.isEmpty { dateParts.append(L10n.t("pricing_sheet.date.checked_at", ["date": checkedAt])) }
        if !validUntil.isEmpty {
            let shortDate = validUntil.count >= 10 ? String(validUntil.prefix(10)) : validUntil
            dateParts.append(L10n.t("pricing_sheet.date.valid_until", ["date": shortDate]))
        }
        let dateText = dateParts.joined(separator: " \u{00B7} ")

        var rowMetaParts: [String] = []
        if showedHistoricalInline {
            rowMetaParts.append(stateTitle)
        }
        rowMetaParts.append(contentsOf: dateParts)
        let rowMetaText = rowMetaParts.joined(separator: " \u{00B7} ")

        var topViews = makeTitleViews(key: key, displayName: displayName)
        topViews.append(flexibleSpace())
        if let pill = visualPill {
            topViews.append(makeRigidBadge(pill.title, color: pill.color))
        }

        let topRow = horizontal(topViews, spacing: 8)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        var rateParts = [
            L10n.t("pricing_sheet.rate.input", ["rate": Self.fmtRate(inputRate)]),
            L10n.t("pricing_sheet.rate.cache_read", ["rate": Self.fmtRate(cachedRate)]),
        ]
        if let cacheWriteRate {
            if cacheWriteRate > 0 {
                rateParts.append(L10n.t("pricing_sheet.rate.cache_write", ["rate": Self.fmtRate(cacheWriteRate)]))
            } else if cacheWriteRate == 0 {
                rateParts.append(L10n.t("pricing_sheet.rate.cache_write_free"))
            }
        }
        rateParts.append(L10n.t("pricing_sheet.rate.output", ["rate": Self.fmtRate(outputRate)]))
        let fullRateText = rateParts.joined(separator: " \u{00B7} ")
        let rateLabel = text(fullRateText, size: 11.5, weight: .medium, color: .labelColor)
        rateLabel.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        rateLabel.maximumNumberOfLines = 1
        rateLabel.lineBreakMode = .byTruncatingTail
        rateLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(720), for: .horizontal)

        var trailingMetaViews: [NSView] = []
        if !rowMetaText.isEmpty {
            let metaLbl = text(rowMetaText, size: 10.5, color: Design.secondary)
            metaLbl.lineBreakMode = .byTruncatingMiddle
            metaLbl.setContentHuggingPriority(.required, for: .horizontal)
            metaLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            trailingMetaViews.append(metaLbl)
        }
        if let url = URL(string: sourceUrl), url.scheme?.lowercased() == "https", url.host != nil {
            let linkBtn = SourceLinkButton(title: L10n.t("pricing_sheet.source_link"), sourceURL: url, target: self, action: #selector(openSourceURL(_:)))
            linkBtn.setContentHuggingPriority(.required, for: .horizontal)
            linkBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
            trailingMetaViews.append(linkBtn)
        }

        let bottomRow: NSView
        if !trailingMetaViews.isEmpty {
            let metaGroup = horizontal(trailingMetaViews, spacing: 8)
            metaGroup.alignment = .centerY
            if rateParts.count >= 4 && !rowMetaText.isEmpty {
                let metaRow = horizontal([flexibleSpace(), metaGroup], spacing: 8)
                metaRow.alignment = .centerY
                let stacked = vertical([rateLabel, metaRow], spacing: 4)
                fillWidth(rateLabel, in: stacked)
                fillWidth(metaRow, in: stacked)
                bottomRow = stacked
            } else {
                let row = horizontal([rateLabel, flexibleSpace(), metaGroup], spacing: 8)
                row.alignment = .centerY
                bottomRow = row
            }
        } else {
            bottomRow = rateLabel
        }

        var bodyRows: [NSView] = [topRow, bottomRow]
        var tierSummaryParts: [String] = []
        if let rawTiers = entry["contextTiers"] as? [[String: Any]], !rawTiers.isEmpty {
            for tier in rawTiers {
                let threshold = (tier["thresholdTokens"] as? NSNumber)?.intValue ?? 0
                guard threshold > 0 else { continue }
                let thresholdStr: String
                if threshold >= 1_000_000 && threshold % 1_000_000 == 0 {
                    thresholdStr = "\(threshold / 1_000_000)M"
                } else if threshold >= 1_000 && threshold % 1_000 == 0 {
                    thresholdStr = "\(threshold / 1_000)K"
                } else {
                    thresholdStr = "\(threshold)"
                }
                var tParts = [
                    L10n.t("pricing_sheet.rate.input", ["rate": Self.fmtRate(doubleVal(tier, "input"))]),
                    L10n.t("pricing_sheet.rate.cache_read", ["rate": Self.fmtRate(doubleVal(tier, "cached"))]),
                ]
                if tier["cacheWrite"] != nil {
                    let tCw = doubleVal(tier, "cacheWrite")
                    if tCw > 0 {
                        tParts.append(L10n.t("pricing_sheet.rate.cache_write", ["rate": Self.fmtRate(tCw)]))
                    } else if tCw == 0 {
                        tParts.append(L10n.t("pricing_sheet.rate.cache_write_free"))
                    }
                }
                tParts.append(L10n.t("pricing_sheet.rate.output", ["rate": Self.fmtRate(doubleVal(tier, "output"))]))
                let tierText = L10n.t("pricing_sheet.rate.context_tier", [
                    "threshold": thresholdStr,
                    "rates": tParts.joined(separator: " \u{00B7} "),
                ])
                let tierLabel = text(tierText, size: 10.5, color: Design.secondary, wrap: true)
                tierLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
                bodyRows.append(tierLabel)
                tierSummaryParts.append(tierText)
            }
        }

        let cardBody = vertical(bodyRows, spacing: 5)
        for r in cardBody.arrangedSubviews { fillWidth(r, in: cardBody) }
        let card = makeCardBox(body: cardBody, alpha: alpha)

        var summaryLine = "\(key) [\(stateTitle)] \u{00B7} \(rateParts.joined(separator: " \u{00B7} "))"
        if !tierSummaryParts.isEmpty { summaryLine += " \u{00B7} \(tierSummaryParts.joined(separator: " / "))" }
        if !dateText.isEmpty { summaryLine += " \u{00B7} \(dateText)" }
        if !sourceUrl.isEmpty { summaryLine += " \u{00B7} \(sourceUrl)" }
        if let av = availabilityBadge { summaryLine += " \u{00B7} [\(av.title)]" }
        return (card, summaryLine)
    }

    func retiredToggleTitle(count: Int) -> String {
        let key = retiredExpanded ? "pricing_sheet.retired.toggle_expanded" : "pricing_sheet.retired.toggle_collapsed"
        return L10n.t(key, ["count": count])
    }

    func syncRetiredSectionVisibility() {
        guard let retiredStack = retiredListStack, let toggleBtn = retiredToggleBtn else { return }
        retiredStack.isHidden = !retiredExpanded
        if retiredExpanded {
            if retiredWidthConstraint == nil || retiredWidthConstraint?.isActive == false {
                retiredWidthConstraint = retiredStack.widthAnchor.constraint(equalTo: listStack.widthAnchor)
                retiredWidthConstraint?.isActive = true
            }
        } else {
            retiredWidthConstraint?.isActive = false
            retiredWidthConstraint = nil
        }
        toggleBtn.title = retiredToggleTitle(count: retiredModelsCount)
    }

    func syncAdaptiveScrollHeight() {
        listScroll.documentView?.layoutSubtreeIfNeeded()
        let docHeight = listScroll.documentView?.fittingSize.height ?? listScroll.documentView?.bounds.height ?? 0
        let targetScrollH = min(360.0, max(88.0, ceil(docHeight)))
        scrollHeightConstraint?.constant = targetScrollH
        if let contentView = sheet.contentView {
            contentView.layoutSubtreeIfNeeded()
            let targetSheetH = min(560.0, max(280.0, ceil(contentView.fittingSize.height)))
            if abs(sheet.contentLayoutRect.height - targetSheetH) > 1.0 {
                sheet.setContentSize(NSSize(width: 648, height: targetSheetH))
            }
        }
    }

    @objc func toggleRetiredSection() {
        guard retiredListStack != nil, retiredToggleBtn != nil else { return }
        let savedOrigin = listScroll.contentView.bounds.origin
        retiredExpanded.toggle()
        syncRetiredSectionVisibility()
        syncAdaptiveScrollHeight()
        listScroll.layoutSubtreeIfNeeded()
        let docHeight = listScroll.documentView?.bounds.height ?? 0
        let clipHeight = listScroll.contentView.bounds.height
        let maxY = max(0, docHeight - clipHeight)
        let clampedY = min(max(0, savedOrigin.y), maxY)
        listScroll.contentView.scroll(to: NSPoint(x: savedOrigin.x, y: clampedY))
        listScroll.reflectScrolledClipView(listScroll.contentView)
    }

    func apply(payload: [String: Any]) {
        renderPayload(payload, resetScroll: true)
    }

    struct UnpricedModelGroup {
        let key: String
        let displayName: String
        let disabled: Bool
        let variants: [String]
    }

    static let unpricedVariantOrder: [String: Int] = [
        "Minimal": -1,
        "Low": 0,
        "Medium": 1,
        "High": 2,
        "XHigh": 3,
        "Extra": 4,
        "Extra High": 5,
        "Extra Low": 6,
        "Max": 7,
        "Thinking": 8,
        "Orchestrator": 9,
    ]

    static func stripDisplayTierSuffix(_ name: String) -> String {
        let patterns = [
            "\\s*[（(]\\s*(?:tiered|extra[\\s_-]*high|extra[\\s_-]*low|x[\\s_-]*high|x[\\s_-]*low|extrahigh|extralow|xhigh|xlow|extra|high|medium|low|minimal|max|thinking)\\s*[）)]\\s*$",
            "\\s+(?:tiered|extra[\\s_-]*high|extra[\\s_-]*low|x[\\s_-]*high|x[\\s_-]*low|extrahigh|extralow|xhigh|xlow|extra|high|medium|low|minimal|max|thinking)\\s*$"
        ]
        var current = name.trimmingCharacters(in: .whitespacesAndNewlines)
        for pattern in patterns {
            if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
                let range = NSRange(current.startIndex..<current.endIndex, in: current)
                current = regex.stringByReplacingMatches(in: current, range: range, withTemplate: "").trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return current
    }
}
