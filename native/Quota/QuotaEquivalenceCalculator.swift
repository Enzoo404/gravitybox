import Cocoa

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
