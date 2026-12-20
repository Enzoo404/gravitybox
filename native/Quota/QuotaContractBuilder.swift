import Cocoa

extension QuotaPresentation {
    static func groupWindow(_ raw: [String: Any]) -> GroupWindow {
        let id = text(raw["id"])
        let period = text(raw["period"]).isEmpty ? (id.isEmpty ? "unspecified" : id) : text(raw["period"])
        let label = text(raw["label"])
        let knownFlag = boolValue(raw["known"]) ?? false
        let remaining = fraction(raw["remaining"])
        let stale = boolValue(raw["stale"]) ?? false
        let countdown = text(raw["resetCountdown"])
        let resetTime = text(raw["resetTime"])
        let observed = number(raw["observedAt"])
        let source = text(raw["source"])
        let validKnown = knownFlag && remaining != nil
        return GroupWindow(
            id: id.isEmpty ? period : id,
            period: period,
            label: label,
            known: validKnown,
            remaining: validKnown ? remaining : nil,
            stale: stale,
            resetCountdown: countdown,
            resetTime: resetTime.isEmpty ? nil : resetTime,
            observedAt: observed,
            source: source,
            unknownReason: validKnown ? "" : L10n.t("quota.unknown_reason.api_no_value", fallback: "接口未返回可用数值")
        )
    }

    static func quotaGroup(_ raw: [String: Any]) -> QuotaGroup? {
        let key = text(raw["key"])
        let rawDisplay = text(raw["displayName"])
        guard !key.isEmpty || !rawDisplay.isEmpty else { return nil }
        let resolvedKey = key.isEmpty ? rawDisplay.lowercased() : key
        let displayName: String
        if !rawDisplay.isEmpty {
            displayName = (resolvedKey == "gemini" || resolvedKey == "claude") ? rawDisplay : ModelDisplayName.name(rawDisplay)
        } else if resolvedKey == "gemini" {
            displayName = "Gemini"
        } else if resolvedKey == "claude" {
            displayName = "Claude/GPT"
        } else if resolvedKey == "argon" {
            displayName = ModelDisplayName.name("gemini-4-argon")
        } else if resolvedKey == "carbon" {
            displayName = ModelDisplayName.name("gemini-4-carbon")
        } else {
            displayName = ModelDisplayName.name(resolvedKey)
        }
        let rawSummary = text(raw["summaryLabel"])
        let summaryLabel = rawSummary.isEmpty ? shortSummaryLabel(key: resolvedKey, displayName: displayName) : rawSummary
        let isStandalone = boolValue(raw["isStandalone"]) ?? (resolvedKey != "gemini" && resolvedKey != "claude")
        if isStandalone && (isOrchestratorMetaModel(id: resolvedKey, displayName: displayName) || isOrchestratorMetaModel(id: key, displayName: rawDisplay)) {
            return nil
        }
        let availability = text(raw["availability"]).isEmpty ? "available" : text(raw["availability"])
        let quotaState = text(raw["quotaState"]).isEmpty ? "not_reported" : text(raw["quotaState"])
        let rawBrands = raw["brands"] as? [String] ?? []
        let brands = normalizeBrands(rawBrands, fallbackTitle: displayName, key: resolvedKey)
        let rawWindows = (raw["windows"] as? [[String: Any]]) ?? []
        let windows = rawWindows.map { groupWindow($0) }
        return QuotaGroup(
            key: resolvedKey,
            displayName: displayName,
            description: text(raw["description"]),
            summaryLabel: summaryLabel,
            brands: brands,
            isStandalone: isStandalone,
            availability: availability,
            quotaState: quotaState,
            windows: windows,
            message: text(raw["message"])
        )
    }

    static func argon(_ raw: [String: Any]?, defaultKey: String = "argon", defaultModelName: String = ModelDisplayName.name("gemini-4-argon")) -> Argon? {
        guard let raw else { return nil }
        let key = text(raw["key"]).isEmpty ? defaultKey : text(raw["key"])
        let rawDisplay = !text(raw["displayName"]).isEmpty ? text(raw["displayName"]) : text(raw["modelName"])
        let resolvedName: String
        if !rawDisplay.isEmpty {
            resolvedName = ModelDisplayName.name(rawDisplay)
        } else if key == "argon" {
            resolvedName = ModelDisplayName.name("gemini-4-argon")
        } else if key == "carbon" {
            resolvedName = ModelDisplayName.name("gemini-4-carbon")
        } else {
            resolvedName = ModelDisplayName.name(defaultModelName)
        }
        let availability = text(raw["availability"]).isEmpty ? "unknown" : text(raw["availability"])
        let remaining = fraction(raw["remaining"])
        let state = text(raw["quotaState"]).isEmpty ? (remaining != nil ? "known" : "not_reported") : text(raw["quotaState"])
        let resetTime = text(raw["resetTime"])
        return Argon(key: key, modelName: resolvedName, availability: availability, quotaState: state,
                     period: raw["period"] as? String, remaining: remaining,
                     resetCountdown: text(raw["resetCountdown"]),
                     resetTime: resetTime.isEmpty ? nil : resetTime,
                     message: text(raw["message"]),
                     observedAt: number(raw["observedAt"]), source: raw["source"] as? String,
                     mode: text(raw["mode"]), pooledInFamily: text(raw["pooledInFamily"]))
    }

    static func familyWindow(_ familyWindows: [String: Any]?, family: String, key: String, label: String) -> Window? {
        guard let familyWindows = dict(familyWindows?[family]) else { return nil }
        return window(familyWindows[key], unknownReason: L10n.t("quota.unknown_reason.window_missing", ["label": label]))
    }

    static func makeGroupWindow(id: String, period: String, label: String, window: Window?) -> GroupWindow {
        GroupWindow(
            id: id,
            period: period,
            label: label,
            known: window?.known == true,
            remaining: window?.percentage.map { Double($0) / 100.0 },
            stale: window?.stale == true,
            resetCountdown: window?.resetCountdown ?? "",
            resetTime: window?.resetTime,
            observedAt: window?.observedAt,
            source: window?.source ?? "",
            unknownReason: window?.unknownReason ?? ""
        )
    }

    static func makeCoreGroup(key: String, displayName: String, brands: [String], primary: PrimaryWindow, weekly: Window?) -> QuotaGroup {
        let isModelPrimary = primary.window != nil && primary.label == L10n.t("quota.model_quota", fallback: "模型配额")
        let firstWindow = makeGroupWindow(
            id: isModelPrimary ? "model" : "5h",
            period: isModelPrimary ? "unspecified" : "5h",
            label: primary.label,
            window: primary.window
        )
        let weeklyWindow = makeGroupWindow(
            id: "weekly",
            period: "weekly",
            label: L10n.t("common.period.weekly", fallback: "每周"),
            window: weekly
        )
        let windows = [firstWindow, weeklyWindow]
        let hasKnown = windows.contains { $0.percentage != nil }
        let allStale = hasKnown && windows.filter { $0.percentage != nil }.allSatisfy { $0.stale }
        return QuotaGroup(
            key: key,
            displayName: displayName,
            summaryLabel: displayName,
            brands: brands,
            isStandalone: false,
            availability: hasKnown ? "available" : "unknown",
            quotaState: allStale ? "stale" : (hasKnown ? "known" : "not_reported"),
            windows: windows,
            message: ""
        )
    }

    static func makeStandaloneGroup(from item: Argon) -> QuotaGroup {
        let period = item.period ?? "unspecified"
        let win = GroupWindow(
            id: period == "unspecified" ? "model" : period,
            period: period,
            label: item.periodLabel.isEmpty ? L10n.t("quota.model_quota", fallback: "模型配额") : item.periodLabel,
            known: item.percentage != nil,
            remaining: item.remaining,
            stale: item.stale,
            resetCountdown: item.resetCountdown,
            resetTime: item.resetTime,
            observedAt: item.observedAt,
            source: item.source ?? "",
            unknownReason: item.message
        )
        return QuotaGroup(
            key: item.key,
            displayName: item.modelName,
            summaryLabel: shortSummaryLabel(key: item.key, displayName: item.modelName),
            brands: inferredBrands(for: "\(item.key) \(item.modelName)"),
            isStandalone: true,
            availability: item.availability,
            quotaState: item.quotaState,
            windows: [win],
            message: item.message
        )
    }

    /// Parses top-level contract fields, falling back to legacy percent fields without inventing
    /// windows. Legacy sentinel `以周限额为准` explicitly means the 5-hour window was not returned.
    static func contract(_ raw: [String: Any]) -> Contract {
        var result = Contract()
        let rawStandbyMode = text(dict(raw["standbyRefreshStatus"])?["mode"])
        let activeRemoteIds = (raw["activeRemoteEnvIds"] as? [String]) ?? []
        let sourceEnvId = text(raw["quotaSourceEnvironmentId"])
        let hasRemoteSource = !activeRemoteIds.isEmpty || (!sourceEnvId.isEmpty && sourceEnvId != "local")
        let standbyMode: String? = (rawStandbyMode.isEmpty || hasRemoteSource) ? nil : rawStandbyMode
        result.standbyMode = standbyMode
        let nested = dict(raw["quota"])
        let quotaGroupsRaw = (raw["quotaGroups"] as? [[String: Any]]) ?? nested.flatMap { $0["quotaGroups"] as? [[String: Any]] }
        let familyWindows = dict(raw["familyWindows"]) ?? nested.flatMap { dict($0["familyWindows"]) }
        let modelQuota = dict(raw["familyModelQuota"]) ?? nested.flatMap { dict($0["familyModelQuota"]) }
        let argonRaw = dict(raw["argonStatus"]) ?? nested.flatMap { dict($0["argonStatus"]) }
        let carbonRaw = dict(raw["carbonStatus"]) ?? nested.flatMap { dict($0["carbonStatus"]) }
        let standaloneRaw = (raw["standaloneModels"] as? [[String: Any]]) ?? nested.flatMap { $0["standaloneModels"] as? [[String: Any]] }
        if let quotaGroupsRaw {
            result.quotaGroups = quotaGroupsRaw.compactMap { quotaGroup($0) }
        }
        result.hasContract = !result.quotaGroups.isEmpty || familyWindows != nil || argonRaw != nil || carbonRaw != nil || modelQuota != nil
        result.geminiModel = window(modelQuota?["gemini"], unknownReason: L10n.t("quota.unknown_reason.model_missing"))
        result.claudeModel = window(modelQuota?["claude"], unknownReason: L10n.t("quota.unknown_reason.model_missing"))
        result.quotaWarnings = (raw["quotaWarnings"] as? [String]) ?? nested.flatMap { $0["quotaWarnings"] as? [String] } ?? []
        result.quotaWarningCodes = (raw["quotaWarningCodes"] as? [String]) ?? nested.flatMap { $0["quotaWarningCodes"] as? [String] } ?? []
        let refreshState = dict(raw["refreshState"]) ?? nested.flatMap { dict($0["refreshState"]) }
        if let refreshState {
            result.refreshComplete = boolValue(refreshState["complete"])
            let errText = text(refreshState["error"])
            result.refreshMessage = errText.isEmpty ? text(refreshState["message"]) : errText
        }

        if let familyWindows, result.hasContract {
            result.gemini5h = familyWindow(familyWindows, family: "gemini", key: "fiveHour", label: L10n.t("quota.family.gemini_5h"))
            result.geminiWeekly = familyWindow(familyWindows, family: "gemini", key: "weekly", label: L10n.t("quota.family.gemini_weekly"))
            result.claude5h = familyWindow(familyWindows, family: "claude", key: "fiveHour", label: L10n.t("quota.family.claude_5h"))
            result.claudeWeekly = familyWindow(familyWindows, family: "claude", key: "weekly", label: L10n.t("quota.family.claude_weekly"))
        }
        let rawModels = (raw["models"] as? [[String: Any]]) ?? (nested?["models"] as? [[String: Any]]) ?? []
        if let argonRaw {
            result.argon = argon(argonRaw, defaultKey: "argon", defaultModelName: ModelDisplayName.name("gemini-4-argon"))
        } else if !result.hasContract {
            let argonModels = rawModels.filter { m in
                let rawName = m["name"] as? String ?? (m["model_id"] as? String ?? "")
                let rawDisplay = m["display_name"] as? String ?? ""
                if isOrchestratorMetaModel(id: rawName, displayName: rawDisplay) { return false }
                let name = rawName.lowercased()
                let display = rawDisplay.lowercased()
                return (m["is_argon"] as? Bool == true) || name.contains("argon") || display.contains("argon")
            }
            let allArgonDisabled = !argonModels.isEmpty && argonModels.allSatisfy { m in
                let name = (m["name"] as? String ?? (m["model_id"] as? String ?? "")).lowercased()
                return (m["disabled"] as? Bool == true) || name.contains("disabled")
            }
            // Legacy fallback. `argonWeeklyRemaining` never proves a weekly period, so it is shown
            // as an unspecified-period value instead of fabricating "每周".
            let legacyArgon = (raw["argonWeeklyRemaining"] as? Int)
            if allArgonDisabled {
                result.argon = Argon(key: "argon", modelName: ModelDisplayName.name("gemini-4-argon"), availability: "disabled", quotaState: "not_reported", period: nil,
                                     remaining: nil, resetCountdown: "",
                                     message: L10n.t("quota.argon.no_permission"),
                                     observedAt: nil, source: "legacy")
            } else if let legacyArgon {
                result.argon = Argon(key: "argon", modelName: ModelDisplayName.name("gemini-4-argon"), availability: "unknown", quotaState: "known", period: "unspecified",
                                     remaining: Double(max(0, min(100, legacyArgon))) / 100.0,
                                     resetCountdown: text(raw["argonWeeklyResetCountdown"]),
                                     message: L10n.t("quota.argon.legacy_unspecified"),
                                     observedAt: nil, source: "legacy")
            }
        }

        if let carbonRaw {
            result.carbon = argon(carbonRaw, defaultKey: "carbon", defaultModelName: ModelDisplayName.name("gemini-4-carbon"))
        } else if !result.hasContract {
            let carbonModels = rawModels.filter { m in
                let rawName = m["name"] as? String ?? (m["model_id"] as? String ?? "")
                let rawDisplay = m["display_name"] as? String ?? ""
                if isOrchestratorMetaModel(id: rawName, displayName: rawDisplay) { return false }
                let name = rawName.lowercased()
                let display = rawDisplay.lowercased()
                return (m["is_carbon"] as? Bool == true) || name.contains("carbon") || display.contains("carbon")
            }
            let allCarbonDisabled = !carbonModels.isEmpty && carbonModels.allSatisfy { m in
                let name = (m["name"] as? String ?? (m["model_id"] as? String ?? "")).lowercased()
                return (m["disabled"] as? Bool == true) || name.contains("disabled")
            }
            let legacyCarbon = (raw["carbonWeeklyRemaining"] as? Int)
            if allCarbonDisabled {
                result.carbon = Argon(key: "carbon", modelName: ModelDisplayName.name("gemini-4-carbon"), availability: "disabled", quotaState: "not_reported", period: nil,
                                      remaining: nil, resetCountdown: "",
                                      message: L10n.t("quota.carbon.no_permission"),
                                      observedAt: nil, source: "legacy")
            } else if let legacyCarbon {
                result.carbon = Argon(key: "carbon", modelName: ModelDisplayName.name("gemini-4-carbon"), availability: "unknown", quotaState: "known", period: "unspecified",
                                      remaining: Double(max(0, min(100, legacyCarbon))) / 100.0,
                                      resetCountdown: text(raw["carbonWeeklyResetCountdown"]),
                                      message: L10n.t("quota.carbon.legacy_unspecified", ["pct": legacyCarbon]),
                                      observedAt: nil, source: "legacy")
            } else if let enabledCarbon = carbonModels.first(where: { ($0["disabled"] as? Bool) != true }) {
                let ownPct = (enabledCarbon["own_percentage"] as? Int) ?? ((enabledCarbon["percentage_known"] as? Bool == true) ? (enabledCarbon["percentage"] as? Int) : nil)
                let cd = text(enabledCarbon["reset_countdown"])
                if let ownPct {
                    result.carbon = Argon(key: "carbon", modelName: ModelDisplayName.name("gemini-4-carbon"), availability: "available", quotaState: "known", period: "unspecified",
                                          remaining: Double(max(0, min(100, ownPct))) / 100.0,
                                          resetCountdown: cd,
                                          message: L10n.t("quota.carbon.available_unspecified", ["pct": ownPct]),
                                          observedAt: nil, source: "legacy")
                } else {
                    result.carbon = Argon(key: "carbon", modelName: ModelDisplayName.name("gemini-4-carbon"), availability: "available", quotaState: "not_reported", period: nil,
                                          remaining: nil, resetCountdown: "",
                                          message: L10n.t("quota.carbon.available_no_value"),
                                          observedAt: nil, source: "legacy")
                }
            }
        }

        if let standaloneRaw, !standaloneRaw.isEmpty {
            result.standaloneModels = standaloneRaw.compactMap { item in
                let k = text(item["key"]).isEmpty ? "other" : text(item["key"])
                let rawDisplay = !text(item["displayName"]).isEmpty ? text(item["displayName"]) : text(item["modelName"])
                let name = rawDisplay.isEmpty ? k : rawDisplay
                if isOrchestratorMetaModel(id: k, displayName: name) {
                    return nil
                }
                guard let parsed = argon(item, defaultKey: k, defaultModelName: name),
                      !isOrchestratorMetaModel(id: parsed.key, displayName: parsed.modelName) else {
                    return nil
                }
                return parsed
            }
            if let firstArgon = result.standaloneModels.first(where: { $0.key == "argon" }) {
                result.argon = firstArgon
            }
            if let firstCarbon = result.standaloneModels.first(where: { $0.key == "carbon" }) {
                result.carbon = firstCarbon
            }
        } else {
            var list: [Argon] = []
            if let a = result.argon, !isOrchestratorMetaModel(id: a.key, displayName: a.modelName) { list.append(a) }
            if let c = result.carbon, !isOrchestratorMetaModel(id: c.key, displayName: c.modelName) { list.append(c) }
            result.standaloneModels = list
        }

        if !result.hasContract {
            let g5Countdown = text(raw["geminiFiveHourResetCountdown"])
            let gWeekCountdown = text(raw["geminiWeeklyResetCountdown"])
            let g5Raw = (raw["geminiFiveHourRemaining"] as? Int) ?? (raw["fiveHourRemaining"] as? Int)
            let gWeekRaw = (raw["geminiWeeklyRemaining"] as? Int) ?? (raw["weeklyRemaining"] as? Int)
            let c5Raw = raw["claudeFiveHourRemaining"] as? Int
            let cWeekRaw = raw["claudeWeeklyRemaining"] as? Int
            let fiveHourMode = (raw["geminiFiveHourPeriodMode"] as? String ?? "").lowercased()
            let sentinel = fiveHourMode == "weekly_only"
                || g5Countdown.contains("以周限额为准")
                || g5Countdown.localizedCaseInsensitiveContains("weekly limit")
            if sentinel {
                result.gemini5h = Window(percentage: nil, known: false, stale: false, resetCountdown: "",
                                         observedAt: nil, source: "legacy",
                                         unknownReason: L10n.t("quota.unknown_reason.weekly_only", fallback: "仅返回每周窗口，5 小时窗口未返回"))
            } else if let g5Raw {
                let cd = g5Countdown.isEmpty && gWeekRaw == nil ? text(raw["geminiResetCountdown"]) : g5Countdown
                result.gemini5h = fallbackWindow(percentValue: g5Raw, countdown: cd, unknownReason: L10n.t("quota.unknown_reason.5h_missing", fallback: "接口未返回 5 小时窗口"))
            }
            if let gWeekRaw {
                let cd = gWeekCountdown.isEmpty && g5Raw == nil ? text(raw["geminiResetCountdown"]) : gWeekCountdown
                result.geminiWeekly = fallbackWindow(percentValue: gWeekRaw, countdown: cd, unknownReason: L10n.t("quota.unknown_reason.weekly_missing", fallback: "接口未返回每周窗口"))
            }
            if let c5Raw {
                result.claude5h = fallbackWindow(percentValue: c5Raw, countdown: text(raw["claudeFiveHourResetCountdown"]),
                                                unknownReason: L10n.t("quota.unknown_reason.claude_5h_missing", fallback: "接口未返回 Claude/GPT 5 小时窗口"))
            }
            if let cWeekRaw {
                let cd = text(raw["claudeWeeklyResetCountdown"]).isEmpty && c5Raw == nil
                    ? text(raw["claudeResetCountdown"]) : text(raw["claudeWeeklyResetCountdown"])
                result.claudeWeekly = fallbackWindow(percentValue: cWeekRaw, countdown: cd, unknownReason: L10n.t("quota.unknown_reason.claude_weekly_missing", fallback: "接口未返回 Claude/GPT 每周窗口"))
            }
        }

        // Backfill Window / Argon fields when a payload supplies quotaGroups without legacy familyWindows
        if !result.quotaGroups.isEmpty {
            if let gGroup = result.quotaGroups.first(where: { $0.key.lowercased() == "gemini" }) {
                if result.gemini5h == nil, let w5 = gGroup.windows.first(where: { $0.period == "5h" || $0.period == "fiveHour" || $0.id == "5h" || $0.id == "fiveHour" || $0.id == "five_hour" }) {
                    result.gemini5h = w5.asWindow()
                }
                if result.geminiWeekly == nil, let ww = gGroup.windows.first(where: { $0.period == "weekly" || $0.id == "weekly" }) {
                    result.geminiWeekly = ww.asWindow()
                }
                if result.geminiModel == nil, let wm = gGroup.windows.first(where: { $0.period == "unspecified" || $0.id == "model" || $0.id == "model_quota" }) {
                    result.geminiModel = wm.asWindow()
                }
            }
            if let cGroup = result.quotaGroups.first(where: { let k = $0.key.lowercased(); return k == "claude" || k == "claude_gpt" }) {
                if result.claude5h == nil, let w5 = cGroup.windows.first(where: { $0.period == "5h" || $0.period == "fiveHour" || $0.id == "5h" || $0.id == "fiveHour" || $0.id == "five_hour" }) {
                    result.claude5h = w5.asWindow()
                }
                if result.claudeWeekly == nil, let ww = cGroup.windows.first(where: { $0.period == "weekly" || $0.id == "weekly" }) {
                    result.claudeWeekly = ww.asWindow()
                }
                if result.claudeModel == nil, let wm = cGroup.windows.first(where: { $0.period == "unspecified" || $0.id == "model" || $0.id == "model_quota" }) {
                    result.claudeModel = wm.asWindow()
                }
            }
            if result.standaloneModels.isEmpty {
                let standalone = result.quotaGroups.filter { $0.isStandalone }.map { grp -> Argon in
                    let w = grp.primaryWindow ?? grp.windows.first
                    return Argon(
                        key: grp.key,
                        modelName: grp.displayName,
                        availability: grp.availability,
                        quotaState: grp.quotaState,
                        period: w?.period,
                        remaining: w?.remaining,
                        resetCountdown: w?.resetCountdown ?? "",
                        resetTime: w?.resetTime,
                        message: grp.message,
                        observedAt: w?.observedAt,
                        source: w?.source,
                        mode: "standalone",
                        pooledInFamily: ""
                    )
                }
                result.standaloneModels = standalone
                if result.argon == nil { result.argon = standalone.first(where: { $0.key == "argon" }) }
                if result.carbon == nil { result.carbon = standalone.first(where: { $0.key == "carbon" }) }
            }
        } else {
            let inferredThirdParty = inferredThirdPartyIdentity(from: rawModels) ?? ("Claude/GPT", ["claude", "openai"])
            var groups: [QuotaGroup] = [
                makeCoreGroup(key: "gemini", displayName: "Gemini", brands: ["gemini"], primary: result.geminiPrimary, weekly: result.geminiWeekly),
                makeCoreGroup(key: "claude", displayName: inferredThirdParty.displayName, brands: inferredThirdParty.brands, primary: result.claudePrimary, weekly: result.claudeWeekly)
            ]
            var seenStandaloneKeys = Set<String>()
            var candidates = result.standaloneModels
            if let a = result.argon, !candidates.contains(where: { $0.key == a.key }) { candidates.insert(a, at: 0) }
            if let c = result.carbon, !candidates.contains(where: { $0.key == c.key }) { candidates.append(c) }
            for item in candidates {
                let k = item.key.lowercased()
                guard !k.isEmpty,
                      !seenStandaloneKeys.contains(k),
                      item.isDisplayableStandalone,
                      !isOrchestratorMetaModel(id: item.key, displayName: item.modelName) else { continue }
                seenStandaloneKeys.insert(k)
                groups.append(makeStandaloneGroup(from: item))
            }
            result.synthesizedGroups = groups
        }
        if let standbyMode {
            result.gemini5h?.standbyMode = standbyMode
            result.geminiWeekly?.standbyMode = standbyMode
            result.claude5h?.standbyMode = standbyMode
            result.claudeWeekly?.standbyMode = standbyMode
            result.geminiModel?.standbyMode = standbyMode
            result.claudeModel?.standbyMode = standbyMode
            for idx in result.quotaGroups.indices {
                result.quotaGroups[idx].standbyMode = standbyMode
                for wIdx in result.quotaGroups[idx].windows.indices {
                    result.quotaGroups[idx].windows[wIdx].standbyMode = standbyMode
                }
            }
            for idx in result.synthesizedGroups.indices {
                result.synthesizedGroups[idx].standbyMode = standbyMode
                for wIdx in result.synthesizedGroups[idx].windows.indices {
                    result.synthesizedGroups[idx].windows[wIdx].standbyMode = standbyMode
                }
            }
        }
        return result
    }

    // MARK: - Shared display helpers

    /// Menu line: still uses the "Gemini 5小时 X% · 每周 Y%" shell so existing menu layout stays,
    /// but unknown/stale windows are labelled instead of fabricated.
    static func menuQuotaText(_ raw: [String: Any]) -> String {
        let contract = contract(raw)
        let unknownTxt = L10n.t("common.unknown", fallback: "未知")
        func part(_ name: String, _ window: Window?) -> String {
            guard let window else { return "\(name) \(unknownTxt)" }
            if let percentage = window.percentage {
                return "\(name) \(percentage)%" + (window.stale ? " · \(staleResetText)" : "")
            }
            return "\(name) \(unknownTxt)"
        }
        let weeklyShort = L10n.t("quota.short.weekly", fallback: "每周")
        var line = L10n.t("quota.menu_line.prefix", [
            "primary": part(contract.geminiPrimary.label, contract.geminiPrimary.window),
            "weekly": part(weeklyShort, contract.geminiWeekly)
        ], fallback: "Gemini " + part(contract.geminiPrimary.label, contract.geminiPrimary.window) + " · " + part(weeklyShort, contract.geminiWeekly))
        if contract.quotaWarnings.isEmpty && contract.refreshComplete == false {
            line += L10n.t("quota.menu_line.partial", fallback: " · 部分刷新")
        }
        return line
    }

    static func menuAccountSummary(_ raw: [String:Any]) -> String {
        let value = contract(raw)
        let unknownTxt = L10n.t("common.unknown", fallback: "未知")
        let staleTxt = L10n.t("quota.stale", fallback: "已过期")
        let exhaustedTxt = L10n.t("quota.exhausted", fallback: "已耗尽")
        let fiveHourLabel = L10n.t("common.period.5h", fallback: "5 小时")
        let now = Date()
        var lines: [String] = []
        for group in value.displayGroups {
            let name = group.summaryLabel.isEmpty ? group.displayName : group.summaryLabel
            if !group.isStandalone {
                guard let win = group.windows.first(where: { $0.percentage != nil }) else {
                    lines.append("\(name) \(unknownTxt)")
                    continue
                }
                if win.effectiveStale(at: now) {
                    lines.append("\(name) \(staleTxt)")
                    continue
                }
                guard let pct = win.percentage else {
                    lines.append("\(name) \(unknownTxt)")
                    continue
                }
                let locLabel = win.localizedLabel
                let periodShort = locLabel == fiveHourLabel
                    ? L10n.t("quota.short.5h", fallback: "5小时")
                    : locLabel.replacingOccurrences(of: " ", with: "")
                lines.append("\(name) \(periodShort) \(pct == 0 ? exhaustedTxt : "\(pct)%")")
            } else if let win = group.primaryWindow, let pct = win.percentage {
                if win.effectiveStale(at: now) {
                    lines.append("\(name) \(staleTxt)")
                } else {
                    lines.append("\(name) \(pct == 0 ? exhaustedTxt : "\(pct)%")")
                }
            }
        }
        return lines.joined(separator: "\n")
    }
}
