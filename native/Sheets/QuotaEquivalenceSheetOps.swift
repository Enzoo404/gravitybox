import Cocoa

extension QuotaEquivalenceSheetController {

    func popoverDidClose(_ notification: Notification) {
        guard let closed = notification.object as? NSPopover, closed === rulesPopover else { return }
        lastClosedAnchor = lastPopoverAnchor
        lastClosedAt = CACurrentMediaTime()
        rulesPopover = nil
        activeRulesSection = nil
        lastPopoverAnchor = nil
        infoButton.contentTintColor = nil
    }

    func makeRulesPopoverContentView(highlight: RulesSection?) -> NSView {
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

    func rebuildGrid() {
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

    func makeEmptyStateCard() -> DesignCardBox {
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

    func makeSymbolPrefixedNumber(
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

    func makePoolCard(for option: UsageQuotaCycleOption) -> DesignCardBox {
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
            retryBtn.isEnabled = app?.reachable ?? false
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

    func statusBadge(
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

    func guardHints(for status: QuotaEquivalenceCalculator.Status) -> (title: String, desc: String) {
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

    @objc func infoButtonClicked(_ sender: NSView) {
        toggleRulesPopover(highlight: nil, relativeTo: sender)
    }

    @objc func badgeButtonClicked(_ sender: QuotaEstBadgeButton) {
        toggleRulesPopover(highlight: sender.section, relativeTo: sender)
    }

    func syncReachabilityState() {
        guard !isClosed, let app else { return }
        let reachable = app.reachable
        let changed = reachable != wasReachable
        let becameReachable = reachable && !wasReachable
        wasReachable = reachable
        refreshQuotaBtn.isEnabled = !quotaRefreshInFlight && reachable
        let hasLedgerError = estimatesById.values.contains {
            if case .ledgerError = $0.status { return true }
            return false
        }
        if becameReachable && loadingOptionIds.isEmpty && hasLedgerError {
            beginLoading()
        } else if changed && hasLedgerError {
            rebuildGrid()
            syncPreferredHeight()
        }
    }

    @objc func retryLedgerClicked(_ sender: QuotaEstInspectLinkButton) {
        guard !isClosed, app?.reachable == true else { return }
        dismissRulesPopover()
        beginLoading()
    }

    @objc func inspectCycleWindowClicked(_ sender: QuotaEstWindowLinkButton) {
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
