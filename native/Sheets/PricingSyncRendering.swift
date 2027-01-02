import Cocoa

extension PricingSyncSheetController {
    static func groupUnpricedLiveModels(_ rawUnpriced: [[String: Any]]) -> [UnpricedModelGroup] {
        let parsed: [(key: String, displayName: String, disabled: Bool, variants: [String], hostOrder: Int?)] = rawUnpriced.compactMap { item in
            guard let rawKey = item["key"] as? String else { return nil }
            let key = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty else { return nil }
            let displayName = (item["displayName"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let disabled = item["disabled"] as? Bool == true
            let variants = (item["variants"] as? [String] ?? [])
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            let hostOrder = (item["hostOrder"] as? NSNumber)?.intValue
            return (key: key, displayName: displayName, disabled: disabled, variants: variants, hostOrder: hostOrder)
        }
        guard !parsed.isEmpty else { return [] }

        let thinkingRegex = try? NSRegularExpression(
            pattern: "^((?:gemini|claude|gpt|o[1-9]\\d*).+?)(?:-(?:tiered|extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|max|thinking))*-(extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|max|thinking)$",
            options: [.caseInsensitive]
        )
        let orchIdRegex = try? NSRegularExpression(
            pattern: "^gemini-pro-orchestrator-(?!g1(?:-|$)|default$|pro$)([a-z][a-z0-9]*)$",
            options: [.caseInsensitive]
        )
        let orchLabelRegex = try? NSRegularExpression(
            pattern: "^Orchestrator\\s*[（(]\\s*([^)）]+?)\\s*[)）]$",
            options: [.caseInsensitive]
        )
        let spaceOrchLabelRegex = try? NSRegularExpression(
            pattern: "^Orchestrator\\s+(.+?)$",
            options: [.caseInsensitive]
        )
        let trailingOrchLabelRegex = try? NSRegularExpression(
            pattern: "^(.+?)\\s*[（(]\\s*Orchestrator\\s*[）)]$",
            options: [.caseInsensitive]
        )

        func normalizedAliasToken(_ raw: String) -> String {
            raw.lowercased()
                .replacingOccurrences(of: "[^a-z0-9]+", with: "-", options: .regularExpression)
                .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        }

        // Collect non-orchestrator sibling bases so orchestrator rows only fold into an actually present sibling
        // (never fabricating a hardcoded "gemini-4-<codename>" key).
        var siblingBases: [(key: String, displayNorm: String)] = []
        for item in parsed {
            let lower = item.key.lowercased()
            let keyRange = NSRange(lower.startIndex..<lower.endIndex, in: lower)
            if orchIdRegex?.firstMatch(in: lower, range: keyRange) != nil { continue }
            let dispRange = NSRange(item.displayName.startIndex..<item.displayName.endIndex, in: item.displayName)
            if orchLabelRegex?.firstMatch(in: item.displayName, range: dispRange) != nil { continue }
            if spaceOrchLabelRegex?.firstMatch(in: item.displayName, range: dispRange) != nil { continue }
            if trailingOrchLabelRegex?.firstMatch(in: item.displayName, range: dispRange) != nil { continue }

            var baseKey = lower
            var baseDisp = item.displayName
            if let regex = thinkingRegex,
               let match = regex.firstMatch(in: lower, range: keyRange),
               let baseRange = Range(match.range(at: 1), in: lower) {
                baseKey = String(lower[baseRange])
                baseDisp = stripDisplayTierSuffix(item.displayName)
            }
            siblingBases.append((key: baseKey, displayNorm: normalizedAliasToken(baseDisp)))
        }

        let suffixLabels: [String: String] = [
            "minimal": "Minimal",
            "low": "Low",
            "medium": "Medium",
            "high": "High",
            "xhigh": "XHigh",
            "x-high": "XHigh",
            "xlow": "XLow",
            "x-low": "XLow",
            "extra": "Extra",
            "extra-high": "Extra High",
            "extrahigh": "Extra High",
            "extra-low": "Extra Low",
            "extralow": "Extra Low",
            "max": "Max",
            "thinking": "Thinking",
        ]

        struct Bucket {
            let key: String
            let firstIndex: Int
            var hostOrder: Int?
            var displayName: String
            var hasNonOrchName: Bool
            var disabled: Bool
            var variants: Set<String>
        }
        var order: [String] = []
        var buckets: [String: Bucket] = [:]

        for item in parsed {
            let lower = item.key.lowercased()
            var targetKey = item.key
            var resolvedDisplay = item.displayName
            var isOrch = false
            var collectedVariants = Set(item.variants)

            var orchCandidate: String? = nil
            var isOrchLabel = false
            if let regex = orchIdRegex {
                let range = NSRange(lower.startIndex..<lower.endIndex, in: lower)
                if let m = regex.firstMatch(in: lower, range: range), let r = Range(m.range(at: 1), in: lower) {
                    orchCandidate = String(lower[r])
                }
            }
            if let regex = orchLabelRegex {
                let range = NSRange(item.displayName.startIndex..<item.displayName.endIndex, in: item.displayName)
                if let m = regex.firstMatch(in: item.displayName, range: range), let r = Range(m.range(at: 1), in: item.displayName) {
                    isOrchLabel = true
                    if orchCandidate == nil {
                        let candidate = String(item.displayName[r]).trimmingCharacters(in: .whitespacesAndNewlines)
                        if !["pro", "flash", "default", "unknown", "g1"].contains(candidate.lowercased()) {
                            orchCandidate = candidate
                        }
                    }
                }
            }
            if orchCandidate == nil, let regex = spaceOrchLabelRegex {
                let range = NSRange(item.displayName.startIndex..<item.displayName.endIndex, in: item.displayName)
                if let m = regex.firstMatch(in: item.displayName, range: range), let r = Range(m.range(at: 1), in: item.displayName) {
                    isOrchLabel = true
                    let candidate = stripDisplayTierSuffix(String(item.displayName[r]))
                    if !candidate.isEmpty, !["pro", "flash", "default", "unknown", "g1"].contains(candidate.lowercased()) {
                        orchCandidate = candidate
                    }
                }
            }
            if orchCandidate == nil, let regex = trailingOrchLabelRegex {
                let range = NSRange(item.displayName.startIndex..<item.displayName.endIndex, in: item.displayName)
                if let m = regex.firstMatch(in: item.displayName, range: range), let r = Range(m.range(at: 1), in: item.displayName) {
                    isOrchLabel = true
                    let candidate = stripDisplayTierSuffix(String(item.displayName[r]))
                    if !candidate.isEmpty {
                        orchCandidate = candidate
                    }
                }
            }

            if let candidate = orchCandidate {
                let candLower = candidate.lowercased()
                let candNorm = normalizedAliasToken(candidate)
                let geminiCodenamePattern = "^gemini-(\\d+(?:\\.\\d+)?)-" + NSRegularExpression.escapedPattern(for: candLower) + "$"
                let geminiRegex = try? NSRegularExpression(pattern: geminiCodenamePattern, options: [.caseInsensitive])
                let matchedSibling = siblingBases.first { sib in
                    if sib.key == candNorm || (!sib.displayNorm.isEmpty && sib.displayNorm == candNorm) {
                        return true
                    }
                    if let geminiRegex {
                        let r = NSRange(sib.key.startIndex..<sib.key.endIndex, in: sib.key)
                        if geminiRegex.firstMatch(in: sib.key, range: r) != nil {
                            return true
                        }
                    }
                    return false
                }
                if let matchedSibling {
                    isOrch = true
                    collectedVariants.insert("Orchestrator")
                    targetKey = matchedSibling.key
                    if isOrchLabel {
                        resolvedDisplay = ""
                    }
                }
            } else if let regex = thinkingRegex {
                let range = NSRange(lower.startIndex..<lower.endIndex, in: lower)
                if let m = regex.firstMatch(in: lower, range: range),
                   let baseRange = Range(m.range(at: 1), in: lower),
                   let sufRange = Range(m.range(at: 2), in: lower) {
                    targetKey = String(lower[baseRange])
                    let rawSuf = String(lower[sufRange]).lowercased()
                    collectedVariants.insert(suffixLabels[rawSuf] ?? rawSuf)
                    resolvedDisplay = stripDisplayTierSuffix(item.displayName)
                }
            }

            if var existing = buckets[targetKey] {
                existing.disabled = existing.disabled && item.disabled
                existing.variants.formUnion(collectedVariants)
                if let ho = item.hostOrder {
                    existing.hostOrder = existing.hostOrder.map { min($0, ho) } ?? ho
                }
                if !isOrch && !resolvedDisplay.isEmpty && (!existing.hasNonOrchName || existing.displayName.isEmpty) {
                    existing.displayName = resolvedDisplay
                    existing.hasNonOrchName = true
                }
                buckets[targetKey] = existing
            } else {
                let idx = order.count
                order.append(targetKey)
                buckets[targetKey] = Bucket(
                    key: targetKey,
                    firstIndex: idx,
                    hostOrder: item.hostOrder,
                    displayName: resolvedDisplay,
                    hasNonOrchName: !isOrch && !resolvedDisplay.isEmpty,
                    disabled: item.disabled,
                    variants: collectedVariants
                )
            }
        }

        let orderedKeys = order.sorted { lhs, rhs in
            guard let bl = buckets[lhs], let br = buckets[rhs] else { return false }
            switch (bl.hostOrder, br.hostOrder) {
            case let (l?, r?):
                return l != r ? l < r : bl.firstIndex < br.firstIndex
            case (_?, nil):
                return true
            case (nil, _?):
                return false
            case (nil, nil):
                return bl.firstIndex < br.firstIndex
            }
        }

        return orderedKeys.compactMap { k in
            guard let b = buckets[k] else { return nil }
            let sortedVariants = b.variants.sorted { lhs, rhs in
                let lo = unpricedVariantOrder[lhs] ?? 99
                let ro = unpricedVariantOrder[rhs] ?? 99
                return lo != ro ? lo < ro : lhs.localizedStandardCompare(rhs) == .orderedAscending
            }
            let finalDisplay = b.displayName.isEmpty ? ModelDisplayName.name(b.key) : b.displayName
            return UnpricedModelGroup(
                key: b.key,
                displayName: finalDisplay.isEmpty ? b.key : finalDisplay,
                disabled: b.disabled,
                variants: sortedVariants
            )
        }
    }

    func renderPayload(_ payload: [String: Any], resetScroll: Bool) {
        lastPayload = payload
        let synced = payload["synced"] as? Bool == true
        let healedCount = payload["healedCount"] as? Int ?? 0
        let err = payload["error"] as? String
        let status = payload["status"] as? [String: Any] ?? [:]
        let feedVersion = (payload["version"] as? String) ?? (status["feedVersion"] as? String) ?? ""
        let prices = payload["prices"] as? [String: [String: Any]] ?? [:]
        let retiredPrices = payload["retiredPrices"] as? [String: [String: Any]] ?? [:]
        let pricingStatus = payload["pricingStatus"] as? [String: String] ?? [:]
        let modelCatalogState = payload["modelCatalogState"] as? [String: [String: Any]] ?? [:]
        let rawUnpriced = payload["unpricedLiveModels"] as? [[String: Any]] ?? []
        let groupedUnpriced = Self.groupUnpricedLiveModels(rawUnpriced)

        let activeCount = prices.count + groupedUnpriced.count
        let totalModels = activeCount > 0 ? activeCount : (status["modelCount"] as? Int ?? 0)
        let lastCheckMs: Double = (status["lastCheckAt"] as? NSNumber)?.doubleValue
            ?? (status["lastSyncAt"] as? NSNumber)?.doubleValue
            ?? 0

        let badgeTint: NSColor = synced ? Design.GlassIconTone.emerald.color : Design.GlassIconTone.amber.color
        statusIconBox.fillColor = NSColor(name: nil) { app in
            let isDark = app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            var resolved = badgeTint
            app.performAsCurrentDrawingAppearance {
                resolved = badgeTint.withAlphaComponent(isDark ? 0.16 : 0.10)
            }
            return resolved
        }
        statusIconBox.borderColor = NSColor(name: nil) { app in
            let isDark = app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            var resolved = badgeTint
            app.performAsCurrentDrawingAppearance {
                resolved = badgeTint.withAlphaComponent(isDark ? 0.28 : 0.18)
            }
            return resolved
        }
        if synced {
            statusIconView.image = NSImage(systemSymbolName: "dollarsign.arrow.circlepath", accessibilityDescription: nil)
            statusIconView.contentTintColor = Design.GlassIconTone.emerald.color
            titleLabel.stringValue = healedCount > 0 ? L10n.t("pricing_sheet.synced_healed") : L10n.t("pricing_sheet.synced")
            if healedCount > 0 {
                subtitleLabel.stringValue = L10n.t("pricing_sheet.healed_sub", ["count": healedCount])
                subtitleLabel.isHidden = false
            } else {
                subtitleLabel.stringValue = ""
                subtitleLabel.isHidden = true
            }
            summaryPill.tint = Design.blue
        } else {
            statusIconView.image = NSImage(systemSymbolName: "exclamationmark.triangle.fill", accessibilityDescription: nil)
            statusIconView.contentTintColor = accessibleWarningColor()
            titleLabel.stringValue = L10n.t("pricing_sheet.sync_incomplete")
            let safeErr = (err?.isEmpty == false)
                ? AccountIdentity.maskEmailsInText(err!, masked: AccountIdentity.isPrivacyMaskEnabled)
                : ""
            subtitleLabel.stringValue = !safeErr.isEmpty ? L10n.t("pricing_sheet.check_hint", ["error": safeErr]) : L10n.t("pricing_sheet.remote_unreachable")
            subtitleLabel.isHidden = false
            summaryPill.tint = accessibleWarningColor()
        }

        if lastCheckMs > 0 {
            let formatted = Self.checkTimeFormatter.string(from: Date(timeIntervalSince1970: lastCheckMs / 1000.0))
            let stateText = synced ? L10n.t("pricing_sheet.pill.synced_at", ["time": formatted]) : L10n.t("pricing_sheet.pill.checked_at", ["time": formatted])
            summaryPill.title = L10n.t("pricing_sheet.pill.count", ["state": stateText, "count": totalModels])
            summaryPill.isHidden = false
        } else if !feedVersion.isEmpty && feedVersion != "unknown" {
            summaryPill.title = L10n.t("pricing_sheet.pill.version_count", ["version": feedVersion, "count": totalModels])
            summaryPill.isHidden = false
        } else {
            summaryPill.title = L10n.t("pricing_sheet.pill.active_count", ["count": totalModels])
            summaryPill.isHidden = totalModels == 0
        }

        retiredWidthConstraint?.isActive = false
        retiredWidthConstraint = nil
        retiredToggleBtn = nil
        retiredListStack = nil
        retiredModelsCount = retiredPrices.count
        listStack.arrangedSubviews.forEach {
            listStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }

        var summaryLines: [String] = []

        if !groupedUnpriced.isEmpty {
            let bannerBox = DesignCardBox()
            bannerBox.boxType = .custom
            bannerBox.cornerRadius = 9
            bannerBox.borderWidth = 0.75
            bannerBox.borderColor = Design.dynamicAlpha(accessibleWarningColor(), 0.34)
            bannerBox.fillColor = Design.dynamicAlpha(accessibleWarningColor(), 0.08, 0.12)
            bannerBox.enablesHoverHighlight = false
            bannerBox.contentViewMargins = .zero

            let bannerIcon = symbol("tag.slash", size: 12.5, color: accessibleWarningColor())
            bannerIcon.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                bannerIcon.widthAnchor.constraint(equalToConstant: 14),
                bannerIcon.heightAnchor.constraint(equalToConstant: 14)
            ])
            let bannerLabel = text(
                L10n.t("pricing_sheet.unpriced_summary_banner", ["count": groupedUnpriced.count]),
                size: 11.5,
                weight: .medium,
                color: .labelColor,
                wrap: true
            )
            bannerLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            let bannerRow = horizontal([bannerIcon, bannerLabel], spacing: 8)
            bannerRow.alignment = .centerY
            bannerBox.addSubview(bannerRow)
            pin(bannerRow, to: bannerBox, inset: 9)
            listStack.addArrangedSubview(bannerBox)
            fillWidth(bannerBox, in: listStack)
        }

        for (groupIdx, group) in groupedUnpriced.enumerated() {
            if groupIdx > 0 {
                let sep = divider()
                listStack.addArrangedSubview(sep)
                fillWidth(sep, in: listStack)
            }
            let unpricedBadgeTitle = group.disabled
                ? L10n.t("pricing_sheet.availability.unpriced_locked")
                : L10n.t("pricing_sheet.availability.unpriced_live")
            var topViews = makeTitleViews(key: group.key, displayName: group.displayName)
            topViews.append(flexibleSpace())
            topViews.append(makeRigidBadge(unpricedBadgeTitle, color: accessibleWarningColor()))
            let topRow = horizontal(topViews, spacing: 8)
            topRow.alignment = .centerY

            var cardRows: [NSView] = [topRow]
            if !group.variants.isEmpty {
                let variantsLabel = text(
                    L10n.t("pricing_sheet.unpriced_variants", ["variants": group.variants.joined(separator: " · ")]),
                    size: 11,
                    color: Design.secondary,
                    wrap: true
                )
                cardRows.append(variantsLabel)
            }
            let cardBody = vertical(cardRows, spacing: 5)
            for r in cardBody.arrangedSubviews { fillWidth(r, in: cardBody) }
            let card = makeCardBox(body: cardBody)
            listStack.addArrangedSubview(card)
            fillWidth(card, in: listStack)
            let variantsSummary = group.variants.isEmpty ? "" : " (\(group.variants.joined(separator: ", ")))"
            summaryLines.append("\(group.key) [\(unpricedBadgeTitle)]\(variantsSummary)")
        }

        let currentPlanKeys = Self.sortCurrentPlanKeys(
            prices.keys.filter { (modelCatalogState[$0]?["availability"] as? String ?? "available") != "other_tier_only" },
            catalogState: modelCatalogState
        )
        let otherPlanKeys = Self.sortCurrentPlanKeys(
            prices.keys.filter { (modelCatalogState[$0]?["availability"] as? String) == "other_tier_only" },
            catalogState: modelCatalogState
        )

        let appendPriceSection: ([String], String?) -> Void = { keys, sectionTitle in
            guard !keys.isEmpty else { return }
            if let sectionTitle {
                let header = self.makeSectionHeader(sectionTitle, topSpacing: self.listStack.arrangedSubviews.isEmpty ? 0 : 4)
                self.listStack.addArrangedSubview(header)
                fillWidth(header, in: self.listStack)
            }
            for (idx, key) in keys.enumerated() {
                guard let entry = prices[key] else { continue }
                if idx > 0 {
                    let sep = divider()
                    self.listStack.addArrangedSubview(sep)
                    fillWidth(sep, in: self.listStack)
                }
                let meta = modelCatalogState[key]
                let availability = meta?["availability"] as? String ?? "available"
                let displayName = meta?["displayName"] as? String
                let avBadge: (title: String, color: NSColor)?
                switch availability {
                case "tier_locked":
                    avBadge = (L10n.t("pricing_sheet.availability.tier_locked"), accessibleWarningColor())
                case "other_tier_only":
                    let tiers = (meta?["availableInTiers"] as? [String] ?? [])
                        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .filter { !$0.isEmpty }
                    let title = tiers.isEmpty
                        ? L10n.t("pricing_sheet.availability.other_tier")
                        : L10n.t("pricing_sheet.availability.other_tier_named", ["tiers": tiers.joined(separator: "/")])
                    avBadge = (title, Design.inactivePill)
                default:
                    avBadge = nil
                }
                let built = self.buildPriceCard(
                    key: key,
                    entry: entry,
                    rawState: pricingStatus[key] ?? "historical",
                    displayName: displayName,
                    availabilityBadge: avBadge
                )
                self.listStack.addArrangedSubview(built.card)
                fillWidth(built.card, in: self.listStack)
                summaryLines.append(built.summaryLine)
            }
        }

        let activeTierLabel = currentPlanKeys.compactMap { (modelCatalogState[$0]?["activeTier"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty } ?? ""
        let showSectionHeaders = !otherPlanKeys.isEmpty || (!groupedUnpriced.isEmpty && !currentPlanKeys.isEmpty) || (!activeTierLabel.isEmpty && !currentPlanKeys.isEmpty)
        let currentSectionTitle = activeTierLabel.isEmpty
            ? L10n.t("pricing_sheet.section.current")
            : L10n.t("pricing_sheet.section.current_named", ["tier": activeTierLabel])
        appendPriceSection(currentPlanKeys, showSectionHeaders ? currentSectionTitle : nil)
        appendPriceSection(otherPlanKeys, !otherPlanKeys.isEmpty ? L10n.t("pricing_sheet.section.other_tier") : nil)

        var retiredSummary: [String] = []
        if !retiredPrices.isEmpty {
            if !groupedUnpriced.isEmpty || !currentPlanKeys.isEmpty || !otherPlanKeys.isEmpty {
                let sep = divider()
                listStack.addArrangedSubview(sep)
                fillWidth(sep, in: listStack)
            }
            let toggleBtn = RetiredToggleButton(
                title: retiredToggleTitle(count: retiredPrices.count),
                target: self,
                action: #selector(toggleRetiredSection)
            )
            retiredToggleBtn = toggleBtn
            listStack.addArrangedSubview(toggleBtn)
            fillWidth(toggleBtn, in: listStack)

            let retiredStack = NSStackView()
            retiredStack.orientation = .vertical
            retiredStack.alignment = .leading
            retiredStack.spacing = 7
            retiredStack.translatesAutoresizingMaskIntoConstraints = false
            retiredListStack = retiredStack

            let retiredBadgeTitle = L10n.t("pricing_sheet.availability.retired")
            for (rIdx, key) in retiredPrices.keys.sorted(by: { Self.compareFamilyAndVersion($0, $1) }).enumerated() {
                guard let entry = retiredPrices[key] else { continue }
                if rIdx > 0 {
                    let sep = divider()
                    retiredStack.addArrangedSubview(sep)
                    fillWidth(sep, in: retiredStack)
                }
                let displayName = modelCatalogState[key]?["displayName"] as? String
                let built = buildPriceCard(
                    key: key,
                    entry: entry,
                    rawState: pricingStatus[key] ?? "historical",
                    displayName: displayName,
                    availabilityBadge: (retiredBadgeTitle, Design.inactivePill),
                    isRetiredSection: true,
                    alpha: 0.88
                )
                retiredStack.addArrangedSubview(built.card)
                fillWidth(built.card, in: retiredStack)
                retiredSummary.append(built.summaryLine)
            }
            listStack.addArrangedSubview(retiredStack)
            syncRetiredSectionVisibility()
        }
        renderedRetiredSummaryLines = retiredSummary

        if groupedUnpriced.isEmpty && currentPlanKeys.isEmpty && otherPlanKeys.isEmpty && retiredPrices.isEmpty {
            let emptyLabel = text(L10n.t("pricing_sheet.empty"), size: 12, color: Design.secondary)
            listStack.addArrangedSubview(emptyLabel)
        }
        renderedSummaryLines = summaryLines
        syncAdaptiveScrollHeight()
        if resetScroll {
            listScroll.contentView.scroll(to: .zero)
            listScroll.reflectScrolledClipView(listScroll.contentView)
        }
    }

    @objc func openSourceURL(_ sender: SourceLinkButton) {
        NSWorkspace.shared.open(sender.sourceURL)
    }

    static func resolveReloadSyncedFlag(payload: [String: Any], previousPayload: [String: Any]?) -> Bool {
        if let explicit = payload["synced"] as? Bool {
            return explicit
        }
        if let status = payload["status"] as? [String: Any],
           let statusSynced = status["lastSyncSuccess"] as? Bool {
            return statusSynced
        }
        return previousPayload?["synced"] as? Bool ?? false
    }

    func syncReachabilityState() {
        guard !isClosed else { return }
        if !checking {
            recheckBtn.setBusy(false, available: app?.reachable ?? false)
        }
    }

    func reloadFromBackend() {
        guard !isClosed, !checking, let app, app.reachable else { return }
        requestGeneration &+= 1
        let token = requestGeneration
        app.bridge.send(["command": "api_pricing_get"]) { [weak self] result in
            guard let self, !self.isClosed, self.sheet.isVisible else { return }
            guard token == self.requestGeneration, !self.checking else { return }
            if case .success(var payload) = result {
                if payload["synced"] == nil {
                    payload["synced"] = Self.resolveReloadSyncedFlag(payload: payload, previousPayload: self.lastPayload)
                }
                self.apply(payload: payload)
            }
        }
    }

    static func failedRecheckPayload(
        from previous: [String: Any]?,
        error: String,
        nowMs: Double = Date().timeIntervalSince1970 * 1000.0
    ) -> [String: Any] {
        var payload = previous ?? [:]
        payload["synced"] = false
        payload["healed"] = 0
        payload["error"] = error
        var status = payload["status"] as? [String: Any] ?? [:]
        status["lastCheckAt"] = nowMs
        payload["status"] = status
        return payload
    }

    @objc func recheck() {
        guard !isClosed, !checking, let app, app.reachable else { return }
        checking = true
        requestGeneration &+= 1
        let token = requestGeneration
        recheckBtn.setBusy(true, available: true)
        let appRef = app
        app.bridge.send(["command": "pricing_sync_check"]) { [weak self, weak appRef] result in
            if case .success(let payload) = result, payload["synced"] as? Bool == true {
                appRef?.invalidateUsageReportCache()
                appRef?.overview?.fetch()
                appRef?.usagePage?.fetch(force: true)
            }
            guard let self else { return }
            guard token == self.requestGeneration else { return }
            self.checking = false
            self.recheckBtn.setBusy(false, available: self.app?.reachable ?? false)
            guard !self.isClosed else { return }
            if case .success(let payload) = result {
                self.apply(payload: payload)
            } else if case .failure(let err) = result {
                let failedPayload = Self.failedRecheckPayload(from: self.lastPayload, error: err.localizedDescription)
                self.lastPayload = failedPayload
                self.renderPayload(failedPayload, resetScroll: false)
                self.app?.showMessage(L10n.t("pricing_sheet.check_failed", ["error": err.localizedDescription]), error: true)
            }
        }
    }

    func show(in parent: NSWindow, payload: [String: Any], onDismiss: (() -> Void)? = nil) {
        guard let app else { return }
        isClosed = false
        checking = false
        requestGeneration &+= 1
        recheckBtn.setBusy(false, available: app.reachable)
        registerObservers()
        self.onDismiss = onDismiss
        retiredExpanded = false
        apply(payload: payload)
        if sheet.sheetParent == nil {
            app.presentRetainedSheet(controller: self, sheet: sheet, in: parent) { [weak self] _ in
                guard let self else { return }
                self.isClosed = true
                self.checking = false
                self.requestGeneration &+= 1
                self.recheckBtn.setBusy(false, available: self.app?.reachable ?? false)
                self.unregisterObservers()
                let cb = self.onDismiss
                self.onDismiss = nil
                cb?()
            }
        }
        sheet.makeFirstResponder(nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        closeSheet()
        return false
    }

    @objc func closeSheet() {
        isClosed = true
        checking = false
        requestGeneration &+= 1
        recheckBtn.setBusy(false, available: app?.reachable ?? false)
        unregisterObservers()
        sheet.sheetParent?.endSheet(sheet)
    }
}
