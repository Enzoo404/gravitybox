import Cocoa

extension QuotaPresentation {
    struct MonitoredScopeChoice: Equatable {
        var title: String
        var key: String
        var isSeparator: Bool = false

        static var separator: MonitoredScopeChoice {
            MonitoredScopeChoice(title: "", key: "", isSeparator: true)
        }
    }

    struct ActiveScopeProfile {
        var isUltra: Bool
        var isPro: Bool
        var isFree: Bool
        var standalones: [QuotaGroup]
        var geminiStandalones: [QuotaGroup]
        var geminiAvailable: Bool
        var claudeAvailable: Bool

        var hasStandalonePool: Bool { !standalones.isEmpty }
        var hasGeminiStandalonePool: Bool { !geminiStandalones.isEmpty }
        var hasOnlyArgonStandalone: Bool {
            geminiStandalones.count == 1 && geminiStandalones[0].key.lowercased() == "argon"
        }
    }

    static func activeScopeProfile(_ activeAccount: [String: Any]?) -> ActiveScopeProfile {
        let tierRaw = (
            (activeAccount?["subscription_tier"] as? String)
                ?? (activeAccount?["activeTier"] as? String)
                ?? (dict(activeAccount?["quota"])?["subscription_tier"] as? String)
                ?? ""
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedTier = AccountIdentity.normalizeTier(tierRaw)
        let isUltra = normalizedTier == "ULTRA" || normalizedTier == "MAX" || normalizedTier == "ENTERPRISE"
        let isPro = normalizedTier == "PRO" || normalizedTier == "TEAM" || normalizedTier == "PLUS"
        let isFree = normalizedTier == "FREE"

        guard let activeAccount else {
            return ActiveScopeProfile(
                isUltra: false,
                isPro: false,
                isFree: false,
                standalones: [],
                geminiStandalones: [],
                geminiAvailable: true,
                claudeAvailable: true
            )
        }

        let parsed = contract(activeAccount)
        let standalones = parsed.standaloneGroups.filter { $0.availability != "disabled" }
        let geminiStandalones = standalones.filter {
            $0.brands.contains("gemini") || inferredBrands(for: "\($0.key) \($0.displayName)").contains("gemini")
        }
        let core = parsed.coreGroups
        let geminiAvailable = core.isEmpty || core.contains { $0.key.lowercased() == "gemini" && $0.availability != "disabled" }
        let claudeAvailable = core.isEmpty || core.contains {
            let k = $0.key.lowercased()
            return (k == "claude" || k == "claude_gpt") && $0.availability != "disabled"
        }

        return ActiveScopeProfile(
            isUltra: isUltra,
            isPro: isPro,
            isFree: isFree,
            standalones: standalones,
            geminiStandalones: geminiStandalones,
            geminiAvailable: geminiAvailable,
            claudeAvailable: claudeAvailable
        )
    }

    static func normalizeMonitoredAlias(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        switch lower {
        case "", "all", "全部可用模型", "all available models", "全部主力模型", "all core models":
            return "all"
        case "gemini_all", "all gemini models", "gemini 全系模型", "gemini 全系（含 argon）", "all gemini (incl. argon)":
            return "gemini_all"
        case "gemini", "gemini（基础池）", "gemini (base pool)":
            return "gemini"
        case "claude", "3p", "claude/gpt", "gpt":
            return "claude"
        case "argon", "gemini argon", "gemini 4 argon", "gemini-4-argon":
            return "argon"
        case "carbon", "gemini carbon", "gemini 4 carbon", "gemini-4-carbon":
            return "carbon"
        default:
            return trimmed
        }
    }

    static func monitoredScopeChoices(for activeAccount: [String: Any]?) -> [MonitoredScopeChoice] {
        let profile = activeScopeProfile(activeAccount)
        var choices: [MonitoredScopeChoice] = []

        let allTitle = profile.hasStandalonePool
            ? L10n.t("accounts.smart_switch.monitored.all_core", fallback: "全部主力模型")
            : L10n.t("accounts.smart_switch.monitored.all_available", fallback: "全部可用模型")
        choices.append(MonitoredScopeChoice(title: allTitle, key: "all"))

        if profile.hasGeminiStandalonePool {
            let geminiAllTitle = profile.hasOnlyArgonStandalone
                ? L10n.t("accounts.smart_switch.monitored.gemini_all_argon", fallback: "Gemini 全系（含 Argon）")
                : L10n.t("accounts.smart_switch.monitored.gemini_all", fallback: "Gemini 全系模型")
            choices.append(MonitoredScopeChoice(title: geminiAllTitle, key: "gemini_all"))
        }

        choices.append(.separator)

        if profile.geminiAvailable {
            let geminiTitle = profile.hasGeminiStandalonePool
                ? L10n.t("accounts.smart_switch.monitored.gemini_base", fallback: "Gemini（基础池）")
                : "Gemini"
            choices.append(MonitoredScopeChoice(title: geminiTitle, key: "gemini"))
        }
        if profile.claudeAvailable {
            choices.append(MonitoredScopeChoice(title: thirdPartyPoolTitle(for: activeAccount), key: "claude"))
        }

        var seenKeys = Set(choices.filter { !$0.isSeparator }.map { $0.key.lowercased() })
        var seenTitles = Set(choices.filter { !$0.isSeparator }.map { $0.title.lowercased() })
        for group in profile.standalones {
            let displayTitle = (!group.displayName.isEmpty ? group.displayName : group.key).trimmingCharacters(in: .whitespacesAndNewlines)
            let rawKey = (!group.key.isEmpty ? group.key : displayTitle).trimmingCharacters(in: .whitespacesAndNewlines)
            let keyLower = rawKey.lowercased()
            let titleLower = displayTitle.lowercased()
            guard !keyLower.isEmpty, !seenKeys.contains(keyLower), !seenTitles.contains(titleLower) else { continue }
            seenKeys.insert(keyLower)
            seenTitles.insert(titleLower)
            choices.append(MonitoredScopeChoice(title: displayTitle, key: rawKey))
        }
        return choices
    }

    static func effectiveMonitoredModelKey(_ raw: String, activeAccount: [String: Any]?) -> String {
        let normalized = normalizeMonitoredAlias(raw)
        let normLower = normalized.lowercased()
        let choices = monitoredScopeChoices(for: activeAccount).filter { !$0.isSeparator }

        if let matched = choices.first(where: { $0.key.lowercased() == normLower || $0.title.lowercased() == normLower }) {
            return matched.key
        }
        if let matchedByCodename = choices.first(where: {
            let k = $0.key.lowercased()
            let t = $0.title.lowercased()
            return k == "gemini-4-\(normLower)" || normLower == "gemini-4-\(k)" || t == "gemini 4 \(normLower)"
        }) {
            return matchedByCodename.key
        }

        if normLower == "gemini_all" || inferredBrands(for: normLower).contains("gemini") {
            if let activeAccount {
                let parsed = contract(activeAccount)
                if normLower == "argon", parsed.argon?.mode == "unified", parsed.argon?.pooledInFamily == "claude",
                   choices.contains(where: { $0.key == "claude" }) {
                    return "claude"
                }
                if normLower == "carbon", parsed.carbon?.mode == "unified", parsed.carbon?.pooledInFamily == "claude",
                   choices.contains(where: { $0.key == "claude" }) {
                    return "claude"
                }
            }
            if choices.contains(where: { $0.key == "gemini" }) {
                return "gemini"
            }
        }

        if (normLower.contains("claude") || normLower.contains("gpt") || normLower.contains("openai") || normLower.contains("anthropic")),
           choices.contains(where: { $0.key == "claude" }) {
            return "claude"
        }

        return choices.first?.key ?? "all"
    }

    static func concisePooledGeminiLabel(from displayName: String) -> String? {
        let cleaned = ModelDisplayName.name(displayName)
            .replacingOccurrences(of: "\\s+(?:Trial|Preview|Exp)$", with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".;,")))
        guard !cleaned.isEmpty else { return nil }
        guard !isOrchestratorMetaModel(id: cleaned, displayName: cleaned) else { return nil }
        let ns = cleaned as NSString
        if let match = geminiVersionedNameRegex?.firstMatch(in: cleaned, range: NSRange(location: 0, length: ns.length)) {
            let tail = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            let tokens = tail.lowercased().split(separator: " ").map(String.init)
            if tokens.isEmpty || tokens.allSatisfy({ genericGeminiTierTokens.contains($0) }) {
                return nil
            }
            return tail
        }
        let lower = cleaned.lowercased()
        if lower == "gemini" || genericGeminiTierTokens.contains(lower) {
            return nil
        }
        return cleaned
    }

    static func extractGroupMemberLabels(from description: String) -> [String] {
        let trimmed = description.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let regex = groupMemberListRegex else { return [] }
        let ns = trimmed as NSString
        guard let match = regex.firstMatch(in: trimmed, range: NSRange(location: 0, length: ns.length)),
              match.numberOfRanges > 1 else { return [] }
        let rawList = ns.substring(with: match.range(at: 1))
            .replacingOccurrences(of: "\\.\\s+.*$", with: "", options: .regularExpression)
            .replacingOccurrences(of: "\\.+$", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawList.isEmpty else { return [] }
        return rawList
            .replacingOccurrences(of: "，", with: ",")
            .replacingOccurrences(of: "、", with: ",")
            .replacingOccurrences(of: ";", with: ",")
            .split(separator: ",")
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    static func pooledUltraGeminiModelNames(_ activeAccount: [String: Any]?) -> [String] {
        guard let activeAccount else { return ["Argon", "Carbon"] }
        let parsed = contract(activeAccount)
        let standaloneKeys = Set(parsed.standaloneGroups.map { $0.key.lowercased() })
        let standaloneNames = Set(parsed.standaloneGroups.map { $0.displayName.lowercased() })
        func isStandaloneCandidate(_ label: String) -> Bool {
            let lower = label.lowercased()
            return standaloneKeys.contains(lower)
                || standaloneKeys.contains("gemini-4-\(lower)")
                || standaloneNames.contains(lower)
                || standaloneNames.contains("gemini 4 \(lower)")
        }

        // 1. Prefer official Gemini QuotaSummaryGroup.description (e.g. "Models within this group: Gemini 4 Neon, ...")
        if let geminiDesc = parsed.displayGroups.first(where: { $0.key.lowercased() == "gemini" })?.description,
           !geminiDesc.isEmpty {
            let rawItems = extractGroupMemberLabels(from: geminiDesc)
            var names: [String] = []
            var seen = Set<String>()
            for item in rawItems {
                guard let label = concisePooledGeminiLabel(from: item) else { continue }
                let lower = label.lowercased()
                guard !isStandaloneCandidate(label), !seen.contains(lower) else { continue }
                seen.insert(lower)
                names.append(label)
            }
            if !names.isEmpty { return names }
        }

        // 2. Fall back to visible non-orchestrator models belonging to the Gemini group
        let nested = dict(activeAccount["quota"])
        let rawModels = (activeAccount["models"] as? [[String: Any]]) ?? (nested?["models"] as? [[String: Any]]) ?? []
        var names: [String] = []
        var seen = Set<String>()
        for m in rawModels {
            let rawId = (m["model_id"] as? String ?? (m["name"] as? String ?? "")).trimmingCharacters(in: .whitespacesAndNewlines)
            let displayName = (m["display_name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if isOrchestratorMetaModel(id: rawId, displayName: displayName) { continue }
            let isDisabled = (m["disabled"] as? Bool == true) || rawId.lowercased().contains("disabled")
            let isInternal = (m["is_internal"] as? Bool == true) || (m["isInternal"] as? Bool == true)
            let isDeprecated = (m["deprecated"] as? Bool == true)
            let isCarried = ((m["quota_source"] as? String) ?? "").lowercased() == "carried"
            if isDisabled || isInternal || isDeprecated || isCarried { continue }

            let family = ((m["family"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if family == "claude" || family == "openai" || family == "3p" { continue }
            if !family.isEmpty && standaloneKeys.contains(family) { continue }
            if family.isEmpty || family == "other" {
                let lowerId = rawId.lowercased()
                let lowerDisplay = displayName.lowercased()
                let isGemini = inferredBrands(for: "\(rawId) \(displayName)").contains("gemini")
                    || lowerId.hasPrefix("gemini")
                    || lowerDisplay.contains("gemini")
                if !isGemini { continue }
            }

            let candidateName = !displayName.isEmpty ? displayName : ModelDisplayName.name(ModelUsageFold.baseModelKey(for: rawId))
            guard let label = concisePooledGeminiLabel(from: candidateName) else { continue }
            let lower = label.lowercased()
            guard !isStandaloneCandidate(label), !seen.contains(lower) else { continue }
            seen.insert(lower)
            names.append(label)
        }
        return names
    }

    static func formatJoinedModelList(_ names: [String]) -> String {
        guard names.count > 2, let last = names.last else {
            return L10n.shared.isEnglish ? names.joined(separator: " and ") : names.joined(separator: " 与 ")
        }
        if L10n.shared.isEnglish {
            return names.dropLast().joined(separator: ", ") + ", and " + last
        }
        return names.dropLast().joined(separator: "、") + " 与 " + last
    }

    static func monitoredScopeSubtitle(for selectedKey: String, activeAccount: [String: Any]?) -> String {
        let profile = activeScopeProfile(activeAccount)
        let effective = effectiveMonitoredModelKey(selectedKey, activeAccount: activeAccount)
        let thirdParty = thirdPartyPoolTitle(for: activeAccount)
        switch effective.lowercased() {
        case "all":
            if profile.hasStandalonePool {
                if profile.hasOnlyArgonStandalone || profile.isPro {
                    return L10n.t("policy.row.monitored.sub.pro_all", ["pool": thirdParty], fallback: "监测 Gemini 与 \(thirdParty) 主力池，不受 Argon 独立周限额影响")
                }
                return L10n.t("policy.row.monitored.sub.dyn_all", fallback: "监测核心主力配额池，不受独立子模型单项限额影响")
            }
            if profile.isUltra {
                let pooledNames = pooledUltraGeminiModelNames(activeAccount)
                if pooledNames.isEmpty {
                    return L10n.t("policy.row.monitored.sub.ultra_all_generic", ["pool": thirdParty], fallback: "同时监测当前 Ultra 账号的 Gemini 与 \(thirdParty) 配额池")
                }
                if pooledNames == ["Argon", "Carbon"] {
                    return L10n.t("policy.row.monitored.sub.ultra_all", ["pool": thirdParty], fallback: "同时监测 Gemini（已含 Argon / Carbon）与 \(thirdParty) 配额池")
                }
                let joined = pooledNames.joined(separator: " / ")
                return L10n.t("policy.row.monitored.sub.ultra_all_models", ["models": joined, "pool": thirdParty], fallback: "同时监测 Gemini（已含 \(joined)）与 \(thirdParty) 配额池")
            }
            if profile.isFree {
                return L10n.t("policy.row.monitored.sub.free_all", ["pool": thirdParty], fallback: "同时监测当前免费账号可用的基础 Gemini 与 \(thirdParty) 配额池")
            }
            return L10n.t("policy.row.monitored.sub.generic_all", ["pool": thirdParty], fallback: "同时监测当前账号可用的 Gemini 与 \(thirdParty) 配额池")
        case "gemini_all":
            if profile.hasOnlyArgonStandalone || (profile.isPro && profile.geminiStandalones.contains(where: { $0.key.lowercased() == "argon" })) {
                return L10n.t("policy.row.monitored.sub.pro_gemini_all", fallback: "同时盯住基础 Gemini 与独立 Argon 周配额，任一偏低即提示切换")
            }
            return L10n.t("policy.row.monitored.sub.dyn_gemini_all", fallback: "同时盯住基础 Gemini 与独立 Gemini 子模型配额，任一偏低即提示切换")
        case "gemini":
            if profile.hasGeminiStandalonePool {
                if profile.hasOnlyArgonStandalone || profile.isPro {
                    return L10n.t("policy.row.monitored.sub.pro_gemini_base", fallback: "仅监测基础 Gemini 共享池，Pro 套餐下不含独立计费的 Argon")
                }
                return L10n.t("policy.row.monitored.sub.dyn_gemini_base", fallback: "仅监测基础 Gemini 共享池，不含独立计费的子模型配额")
            }
            if profile.isUltra {
                let pooledNames = pooledUltraGeminiModelNames(activeAccount)
                if pooledNames.isEmpty {
                    return L10n.t("policy.row.monitored.sub.ultra_gemini_generic", fallback: "仅监测当前 Ultra 账号的 Gemini 共享配额池")
                }
                if pooledNames == ["Argon", "Carbon"] {
                    return L10n.t("policy.row.monitored.sub.ultra_gemini", fallback: "Ultra 套餐已将 Argon 与 Carbon 并入此共享池，一并监测")
                }
                let joined = formatJoinedModelList(pooledNames)
                return L10n.t("policy.row.monitored.sub.ultra_gemini_models", ["models": joined], fallback: "Ultra 套餐已将 \(joined) 并入此共享池，一并监测")
            }
            if profile.isFree {
                return L10n.t("policy.row.monitored.sub.free_gemini", fallback: "仅监测免费套餐可用的基础 Gemini 配额池")
            }
            return L10n.t("policy.row.monitored.sub.generic_gemini", fallback: "仅监测当前账号的 Gemini 共享配额池")
        case "claude":
            return L10n.t("policy.row.monitored.sub.claude", ["pool": thirdParty], fallback: "仅监测 \(thirdParty) 模型共享配额池")
        case "argon":
            let argonTitle = monitoredModelDisplayName(effective, activeAccount: activeAccount, accounts: activeAccount.map { [$0] } ?? [])
            if profile.isPro {
                return L10n.t("policy.row.monitored.sub.pro_argon", fallback: "仅监测 Pro 套餐独立的 \(argonTitle) 每周配额")
            }
            return L10n.t("policy.row.monitored.sub.standalone", ["model": argonTitle], fallback: "仅监测当前账号独立的 \(argonTitle) 配额池")
        default:
            let modelTitle = monitoredModelDisplayName(effective, activeAccount: activeAccount, accounts: activeAccount.map { [$0] } ?? [])
            return L10n.t("policy.row.monitored.sub.standalone", ["model": modelTitle], fallback: "仅监测当前账号独立的 \(modelTitle) 配额池")
        }
    }

    static func monitoredModelDisplayName(_ raw: String, activeAccount: [String: Any]?, accounts: [[String: Any]] = []) -> String {
        if let activeAccount {
            let effective = effectiveMonitoredModelKey(raw, activeAccount: activeAccount)
            let choices = monitoredScopeChoices(for: activeAccount).filter { !$0.isSeparator }
            if let matched = choices.first(where: { $0.key.lowercased() == effective.lowercased() }) {
                return matched.title
            }
            return monitoredModelDisplayName(effective, accounts: accounts)
        }
        return monitoredModelDisplayName(raw, accounts: accounts)
    }

    static func monitoredModelDisplayName(_ raw: String, accounts: [[String: Any]]) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        switch trimmed.lowercased() {
        case "", "all":
            return L10n.t("accounts.smart_switch.monitored.all_available", fallback: "全部可用模型")
        case "gemini_all":
            return L10n.t("accounts.smart_switch.monitored.gemini_all", fallback: "Gemini 全系模型")
        case "gemini":
            return "Gemini"
        case "claude", "3p", "claude/gpt", "gpt":
            for acc in accounts {
                let resolved = thirdPartyPoolTitle(for: acc)
                if !resolved.isEmpty { return resolved }
            }
            return "Claude/GPT"
        case "argon", "gemini argon", "gemini 4 argon":
            return ModelDisplayName.name("gemini-4-argon")
        case "carbon", "gemini carbon", "gemini 4 carbon":
            return ModelDisplayName.name("gemini-4-carbon")
        default:
            let lower = trimmed.lowercased()
            for acc in accounts {
                if let matched = contract(acc).standaloneGroups.first(where: {
                    $0.key.lowercased() == lower || $0.displayName.lowercased() == lower
                }) {
                    return matched.displayName
                }
            }
            return ModelDisplayName.name(trimmed)
        }
    }

    private static let warningPrefixRegex = try? NSRegularExpression(pattern: #"^[A-Z0-9_]+(?::[A-Za-z0-9_.-]+)*:\s*"#)

    static func stripWarningPrefix(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if let range = trimmed.range(of: ": ") {
            return String(trimmed[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let regex = warningPrefixRegex,
           let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
           let matchRange = Range(match.range, in: trimmed) {
            return String(trimmed[matchRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return trimmed
    }

    static func warningSummary(_ contract: Contract, excluding: [String] = [], suppressCarriedGroups: Bool = false) -> String {
        let normalizedExcluding = excluding.map { stripWarningPrefix($0) }.filter { !$0.isEmpty }
        let excludeSet = Set(normalizedExcluding)
        let argonMsg = (contract.argon?.message ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let carbonMsg = (contract.carbon?.message ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let argonCleaned = stripWarningPrefix(argonMsg)
        let carbonCleaned = stripWarningPrefix(carbonMsg)
        if !contract.quotaWarnings.isEmpty {
            var seen = Set<String>()
            var messages: [String] = []
            for rawWarning in contract.quotaWarnings {
                let warning = rawWarning.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !warning.isEmpty else { continue }
                if suppressCarriedGroups && (warning == "CARRIED_GROUPS" || warning.hasPrefix("CARRIED_GROUPS:")) {
                    continue
                }
                // Argon / Carbon already carry this explanation beside their own quota bars.
                if warning.hasPrefix("ARGON_") || warning.hasPrefix("CARBON_")
                    || (!argonMsg.isEmpty && warning == argonMsg)
                    || (!carbonMsg.isEmpty && warning == carbonMsg) {
                    continue
                }
                let cleaned = stripWarningPrefix(warning)
                guard !cleaned.isEmpty else { continue }
                if (!argonMsg.isEmpty && (cleaned == argonMsg || cleaned == argonCleaned))
                    || (!carbonMsg.isEmpty && (cleaned == carbonMsg || cleaned == carbonCleaned)) {
                    continue
                }
                if excludeSet.contains(cleaned) || !seen.insert(cleaned).inserted { continue }
                messages.append(cleaned)
            }
            if !messages.isEmpty {
                let sep = L10n.shared.isEnglish ? "; " : "；"
                let more = messages.count > 2 ? L10n.t("quota.warning.more_suffix", ["count": messages.count - 2], fallback: "；另有 \(messages.count - 2) 项配额提示") : ""
                return messages.prefix(2).joined(separator: sep) + more
            }
            if !normalizedExcluding.isEmpty || suppressCarriedGroups { return "" }
        }
        if contract.refreshComplete == false { return L10n.t("quota.warning.partial_refresh", fallback: "本轮配额刷新部分完成；未返回的窗口等待下次刷新。") }
        return ""
    }

    static func fingerprint(_ raw: [String: Any]) -> String {
        let nested = dict(raw["quota"])
        var fields = ["quotaGroups", "familyWindows", "familyModelQuota", "argonStatus", "carbonStatus", "standaloneModels", "refreshState", "quotaWarnings", "subscription_tier", "standbyRefreshStatus"].reduce(into: [String: Any]()) {
            if let value = raw[$1] { $0[$1] = value }
        }
        if fields["quotaGroups"] == nil, let qGroups = nested?["quotaGroups"] {
            fields["quotaGroups"] = qGroups
        }
        guard let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
              let value = String(data: data, encoding: .utf8) else { return "" }
        return value
    }
}
