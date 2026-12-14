import Cocoa

struct UsageQuotaCycleOption: Equatable {
    let id: String
    let window: String // "5h" | "weekly"
    let familyKey: String // "all" | "gemini" | "claude" | ...
    let familyTitle: String
    let menuTitle: String
    let buttonShortTitle: String
    let trendTitle: String
    let subtitle: String
    let metaText: String
    let rangeSummaryText: String
    let countdownText: String
    let startSec: Int?
    let endExclusiveSec: Int?
    let resetTimeIso: String?
    let isAvailable: Bool
    let targetAccountId: String?
    let remainingPct: Int?
    let isStale: Bool
    let isExpired: Bool
    let isIdle: Bool
    let includedSubfamilies: [String]
    let excludedSubfamilies: [String]

    init(
        id: String,
        window: String,
        familyKey: String,
        familyTitle: String,
        menuTitle: String,
        buttonShortTitle: String,
        trendTitle: String,
        subtitle: String,
        metaText: String,
        rangeSummaryText: String,
        countdownText: String,
        startSec: Int?,
        endExclusiveSec: Int?,
        resetTimeIso: String?,
        isAvailable: Bool,
        targetAccountId: String?,
        remainingPct: Int? = nil,
        isStale: Bool = false,
        isExpired: Bool = false,
        isIdle: Bool = false,
        includedSubfamilies: [String] = [],
        excludedSubfamilies: [String] = []
    ) {
        self.id = id
        self.window = window
        self.familyKey = familyKey
        self.familyTitle = familyTitle
        self.menuTitle = menuTitle
        self.buttonShortTitle = buttonShortTitle
        self.trendTitle = trendTitle
        self.subtitle = subtitle
        self.metaText = metaText
        self.rangeSummaryText = rangeSummaryText
        self.countdownText = countdownText
        self.startSec = startSec
        self.endExclusiveSec = endExclusiveSec
        self.resetTimeIso = resetTimeIso
        self.isAvailable = isAvailable
        self.targetAccountId = targetAccountId
        self.remainingPct = remainingPct
        self.isStale = isStale
        self.isExpired = isExpired
        self.isIdle = isIdle
        self.includedSubfamilies = includedSubfamilies
        self.excludedSubfamilies = excludedSubfamilies
    }
}


enum UsageQuotaCycleCatalog {
    private static let fiveHourDurationSec = 5 * 3600
    private static let weeklyDurationSec = 7 * 86_400

    private static let dateTimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "MM-dd HH:mm"
        return f
    }()

    private static let timeOnlyFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "HH:mm"
        return f
    }()

    private static let monthDayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "MM-dd"
        return f
    }()

    private struct RawCandidate {
        let familyKey: String
        let familyDisplay: String
        let familyShort: String
        let windowKind: String // "5h" | "weekly"
        let percentage: Int?
        let known: Bool
        let stale: Bool
        let resetDate: Date?
        let resetTimeIso: String?
        let isOverdue: Bool
        let includedSubfamilies: [String]
        let excludedSubfamilies: [String]
    }

    private static func slugifyPoolKey(_ raw: String) -> String {
        let lowered = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var out = ""
        var prevDash = false
        for scalar in lowered.unicodeScalars {
            let isAlnum = (scalar.value >= 97 && scalar.value <= 122) || (scalar.value >= 48 && scalar.value <= 57)
            if isAlnum {
                out.unicodeScalars.append(scalar)
                prevDash = false
            } else if !prevDash && !out.isEmpty {
                out.append("-")
                prevDash = true
            }
        }
        return out.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }

    private static func normalizedFamilyNames(
        key: String,
        rawTitle: String,
        isStandalone: Bool = false
    ) -> (key: String, display: String, short: String) {
        let lowKey = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let lowTitle = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !isStandalone {
            if lowKey == "gemini" || (lowTitle.contains("gemini") && !lowTitle.contains("argon") && !lowTitle.contains("carbon")) {
                return ("gemini", "Gemini", "Gemini")
            }
            if lowKey == "claude" || lowKey == "claude_gpt" || lowTitle.contains("claude") || lowTitle.contains("gpt") {
                let cleaned = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                let display: String
                if cleaned.isEmpty {
                    display = "Claude/GPT"
                } else if lowTitle.contains("claude") && (lowTitle.contains("gpt") || lowTitle.contains("openai")) {
                    display = "Claude/GPT"
                } else if lowTitle.contains("claude") {
                    display = "Claude"
                } else if lowTitle.contains("gpt") || lowTitle.contains("openai") {
                    display = "GPT"
                } else {
                    display = cleaned
                }
                return ("claude", display, display == "GPT" ? "GPT" : "Claude")
            }
        } else {
            let cleaned = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            if lowKey == "gemini" {
                return ("gemini", cleaned.isEmpty ? "Gemini" : cleaned, "Gemini")
            }
            if lowKey == "claude" || lowKey == "claude_gpt" {
                return ("claude", cleaned.isEmpty ? "Claude/GPT" : cleaned, "Claude")
            }
        }
        let cleaned = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = cleaned.isEmpty ? key.trimmingCharacters(in: .whitespacesAndNewlines) : cleaned
        let resolvedKey: String
        if !lowKey.isEmpty {
            resolvedKey = lowKey
        } else {
            let slug = slugifyPoolKey(label)
            resolvedKey = slug.isEmpty ? label.lowercased() : slug
        }
        let short = label.count > 10 ? String(label.prefix(10)) : label
        return (resolvedKey, label, short)
    }

    private static func extractCandidates(from contract: QuotaPresentation.Contract, now: Date) -> [RawCandidate] {
        var result: [RawCandidate] = []
        var seen = Set<String>()

        var standaloneKeys: [String] = []
        for group in contract.displayGroups where group.isStandalone {
            let names = normalizedFamilyNames(key: group.key, rawTitle: group.displayName, isStandalone: true)
            if !names.key.isEmpty && !standaloneKeys.contains(names.key) {
                standaloneKeys.append(names.key)
            }
        }

        var includedByCorePool: [String: [String]] = ["gemini": [], "claude": []]
        if let argon = contract.argon, argon.mode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "unified" {
            let pooled = argon.pooledInFamily.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if pooled == "gemini" || pooled == "claude" {
                includedByCorePool[pooled, default: []].append("argon")
            }
        }
        if let carbon = contract.carbon, carbon.mode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "unified" {
            let pooled = carbon.pooledInFamily.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if pooled == "gemini" || pooled == "claude" {
                includedByCorePool[pooled, default: []].append("carbon")
            }
        }

        func appendCandidate(
            groupKey: String,
            groupTitle: String,
            isStandalone: Bool,
            windowKind: String,
            percentage: Int?,
            known: Bool,
            stale: Bool,
            resetDate: Date?,
            resetTimeIso: String?,
            isOverdue: Bool
        ) {
            let names = normalizedFamilyNames(key: groupKey, rawTitle: groupTitle, isStandalone: isStandalone)
            let dedupKey = "\(names.key)|\(windowKind)"
            guard !seen.contains(dedupKey) else { return }
            seen.insert(dedupKey)
            let included = !isStandalone ? (includedByCorePool[names.key] ?? []) : []
            let excluded: [String]
            if !isStandalone {
                excluded = standaloneKeys.filter { !included.contains($0) }
            } else {
                // P1-1: Exclude more-specific sibling standalone pools (e.g. `gemini-4-novel-plus` from `gemini-4-novel`).
                excluded = standaloneKeys.filter { $0 != names.key && ($0.count > names.key.count || $0.contains(names.key)) }
            }
            result.append(RawCandidate(
                familyKey: names.key,
                familyDisplay: names.display,
                familyShort: names.short,
                windowKind: windowKind,
                percentage: percentage,
                known: known,
                stale: stale,
                resetDate: resetDate,
                resetTimeIso: resetTimeIso,
                isOverdue: isOverdue,
                includedSubfamilies: included,
                excludedSubfamilies: excluded
            ))
        }

        if !contract.displayGroups.isEmpty {
            for group in contract.displayGroups {
                for win in group.windows {
                    let normPeriod = win.period.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    let kind: String?
                    if normPeriod == "5h" || normPeriod == "fivehour" || normPeriod == "five_hour" {
                        kind = "5h"
                    } else if normPeriod == "weekly" || normPeriod == "week" {
                        kind = "weekly"
                    } else {
                        kind = nil
                    }
                    guard let kind else { continue }
                    appendCandidate(
                        groupKey: group.key,
                        groupTitle: group.displayName,
                        isStandalone: group.isStandalone,
                        windowKind: kind,
                        percentage: win.percentage,
                        known: win.known,
                        stale: win.effectiveStale(at: now),
                        resetDate: win.resetDate,
                        resetTimeIso: win.resetTime,
                        isOverdue: win.isResetOverdue(at: now)
                    )
                }
            }
        } else {
            let fallbackPairs: [(String, String, String, QuotaPresentation.Window?)] = [
                ("gemini", "Gemini", "5h", contract.gemini5h),
                ("claude", "Claude/GPT", "5h", contract.claude5h),
                ("gemini", "Gemini", "weekly", contract.geminiWeekly),
                ("claude", "Claude/GPT", "weekly", contract.claudeWeekly)
            ]
            for (gKey, gTitle, kind, win) in fallbackPairs {
                guard let win else { continue }
                appendCandidate(
                    groupKey: gKey,
                    groupTitle: gTitle,
                    isStandalone: false,
                    windowKind: kind,
                    percentage: win.percentage,
                    known: win.known,
                    stale: win.stale || (win.resetDate.map { $0 <= now } ?? false),
                    resetDate: win.resetDate,
                    resetTimeIso: win.resetTime,
                    isOverdue: win.isResetOverdue(at: now)
                )
            }
        }

        return result
    }

    static func formatExactRange(startSec: Int, endExclusiveSec: Int) -> String {
        let start = Date(timeIntervalSince1970: TimeInterval(startSec))
        let end = Date(timeIntervalSince1970: TimeInterval(endExclusiveSec))
        return "\(dateTimeFormatter.string(from: start)) → \(dateTimeFormatter.string(from: end))"
    }

    static func buildOptions(
        contract: QuotaPresentation.Contract?,
        targetAccountId: String?,
        now: Date = Date(),
        separateFamilies: Bool = false
    ) -> [UsageQuotaCycleOption] {
        guard let contract else {
            return [
                unavailableOption(window: "5h", expired: false, targetAccountId: targetAccountId),
                unavailableOption(window: "weekly", expired: false, targetAccountId: targetAccountId)
            ]
        }
        let candidates = extractCandidates(from: contract, now: now)
        var options: [UsageQuotaCycleOption] = []
        options.append(contentsOf: buildWindowOptions(
            window: "5h",
            durationSec: fiveHourDurationSec,
            candidates: candidates,
            targetAccountId: targetAccountId,
            now: now,
            separateFamilies: separateFamilies
        ))
        options.append(contentsOf: buildWindowOptions(
            window: "weekly",
            durationSec: weeklyDurationSec,
            candidates: candidates,
            targetAccountId: targetAccountId,
            now: now,
            separateFamilies: separateFamilies
        ))
        return options
    }

    private static func buildWindowOptions(
        window: String,
        durationSec: Int,
        candidates: [RawCandidate],
        targetAccountId: String?,
        now: Date,
        separateFamilies: Bool
    ) -> [UsageQuotaCycleOption] {
        let matching = candidates.filter { $0.windowKind == window }
        let nowSec = now.timeIntervalSince1970

        var available: [(RawCandidate, Date, Int, Int)] = []
        var idle: [RawCandidate] = []
        var expiredItems: [RawCandidate] = []
        var unavailableItems: [RawCandidate] = []
        var hasExpired = false

        for item in matching {
            if let resetDate = item.resetDate {
                let endSec = Int(round(resetDate.timeIntervalSince1970))
                let startSec = endSec - durationSec
                if resetDate > now && !item.isOverdue && Double(startSec) <= nowSec + 180 {
                    available.append((item, resetDate, startSec, endSec))
                } else {
                    hasExpired = true
                    expiredItems.append(item)
                }
            } else if item.isOverdue {
                hasExpired = true
                expiredItems.append(item)
            } else if item.known && item.percentage == 100 {
                idle.append(item)
            } else {
                unavailableItems.append(item)
            }
        }

        if available.isEmpty {
            if !idle.isEmpty && !separateFamilies {
                let is5h = window == "5h"
                let anyStale = idle.contains(where: \.stale)
                return [UsageQuotaCycleOption(
                    id: "idle:\(window)",
                    window: window,
                    familyKey: "all",
                    familyTitle: "",
                    menuTitle: L10n.t(is5h ? "usage.custom.cycle.5h_full" : "usage.custom.cycle.weekly_full"),
                    buttonShortTitle: L10n.t(is5h ? "usage.custom.cycle.5h" : "usage.custom.cycle.weekly"),
                    trendTitle: L10n.t(is5h ? "usage.custom.cycle.5h_full" : "usage.custom.cycle.weekly_full"),
                    subtitle: L10n.t("usage.custom.cycle.idle_hint"),
                    metaText: L10n.t("usage.custom.cycle.idle_badge"),
                    rangeSummaryText: "",
                    countdownText: "",
                    startSec: nil,
                    endExclusiveSec: nil,
                    resetTimeIso: nil,
                    isAvailable: false,
                    targetAccountId: targetAccountId,
                    remainingPct: 100,
                    isStale: anyStale,
                    isExpired: false,
                    isIdle: true
                )]
            }
            if !separateFamilies || matching.isEmpty {
                return [unavailableOption(window: window, expired: hasExpired, targetAccountId: targetAccountId)]
            }
        }

        let minEnd = available.map(\.3).min() ?? 0
        let maxEnd = available.map(\.3).max() ?? 0
        let allSynchronized = !separateFamilies
            && !available.isEmpty
            && (maxEnd - minEnd <= 60)
            && idle.isEmpty
            && expiredItems.isEmpty
            && unavailableItems.isEmpty

        if allSynchronized, let first = available.first {
            let is5h = window == "5h"
            let startDate = Date(timeIntervalSince1970: TimeInterval(first.2))
            let endDate = Date(timeIntervalSince1970: TimeInterval(first.3))
            let countdown = QuotaPresentation.formatLocalCountdown(to: first.1, now: now)
            let meta = is5h
                ? "\(timeOnlyFormatter.string(from: startDate))–\(timeOnlyFormatter.string(from: endDate))"
                : "\(monthDayFormatter.string(from: startDate))–\(monthDayFormatter.string(from: endDate))"
            let lowestPct = available.compactMap(\.0.percentage).min().map { max(0, min(100, $0)) }
            let anyStale = available.contains(where: { $0.0.stale })
            let subtitle = lowestPct.map {
                L10n.t("usage.custom.cycle.remaining_hint", ["pct": $0, "countdown": countdown])
            } ?? countdown
            return [UsageQuotaCycleOption(
                id: "merged:\(window)",
                window: window,
                familyKey: "all",
                familyTitle: "",
                menuTitle: L10n.t(is5h ? "usage.custom.cycle.5h_full" : "usage.custom.cycle.weekly_full"),
                buttonShortTitle: L10n.t(is5h ? "usage.custom.cycle.5h" : "usage.custom.cycle.weekly"),
                trendTitle: L10n.t(is5h ? "usage.custom.cycle.5h_full" : "usage.custom.cycle.weekly_full"),
                subtitle: subtitle,
                metaText: meta,
                rangeSummaryText: formatExactRange(startSec: first.2, endExclusiveSec: first.3),
                countdownText: countdown,
                startSec: first.2,
                endExclusiveSec: first.3,
                resetTimeIso: first.0.resetTimeIso,
                isAvailable: true,
                targetAccountId: targetAccountId,
                remainingPct: lowestPct,
                isStale: anyStale,
                isExpired: false,
                isIdle: false
            )]
        }

        var rows: [UsageQuotaCycleOption] = []
        let is5h = window == "5h"
        for (item, resetDate, startSec, endSec) in available {
            let startDate = Date(timeIntervalSince1970: TimeInterval(startSec))
            let endDate = Date(timeIntervalSince1970: TimeInterval(endSec))
            let countdown = QuotaPresentation.formatLocalCountdown(to: resetDate, now: now)
            let meta = is5h
                ? "\(timeOnlyFormatter.string(from: startDate))–\(timeOnlyFormatter.string(from: endDate))"
                : "\(monthDayFormatter.string(from: startDate))–\(monthDayFormatter.string(from: endDate))"
            let clampedPct = item.percentage.map { max(0, min(100, $0)) }
            let subtitle = clampedPct.map {
                L10n.t("usage.custom.cycle.remaining_hint", ["pct": $0, "countdown": countdown])
            } ?? countdown
            let menuTitle = L10n.t(
                is5h ? "usage.custom.cycle.family_5h" : "usage.custom.cycle.family_weekly",
                ["family": item.familyDisplay]
            )
            let btnTitle = L10n.t(
                is5h ? "usage.custom.cycle.family_5h_short" : "usage.custom.cycle.family_weekly_short",
                ["family": item.familyShort]
            )
            let baseFull = L10n.t(is5h ? "usage.custom.cycle.5h_full" : "usage.custom.cycle.weekly_full")
            rows.append(UsageQuotaCycleOption(
                id: "\(item.familyKey):\(window)",
                window: window,
                familyKey: item.familyKey,
                familyTitle: item.familyDisplay,
                menuTitle: menuTitle,
                buttonShortTitle: btnTitle,
                trendTitle: "\(item.familyDisplay) · \(baseFull)",
                subtitle: subtitle,
                metaText: meta,
                rangeSummaryText: formatExactRange(startSec: startSec, endExclusiveSec: endSec),
                countdownText: countdown,
                startSec: startSec,
                endExclusiveSec: endSec,
                resetTimeIso: item.resetTimeIso,
                isAvailable: true,
                targetAccountId: targetAccountId,
                remainingPct: clampedPct,
                isStale: item.stale,
                isExpired: false,
                isIdle: false,
                includedSubfamilies: item.includedSubfamilies,
                excludedSubfamilies: item.excludedSubfamilies
            ))
        }
        for item in idle {
            let menuTitle = L10n.t(
                is5h ? "usage.custom.cycle.family_5h" : "usage.custom.cycle.family_weekly",
                ["family": item.familyDisplay]
            )
            let btnTitle = L10n.t(
                is5h ? "usage.custom.cycle.family_5h_short" : "usage.custom.cycle.family_weekly_short",
                ["family": item.familyShort]
            )
            rows.append(UsageQuotaCycleOption(
                id: "idle:\(item.familyKey):\(window)",
                window: window,
                familyKey: item.familyKey,
                familyTitle: item.familyDisplay,
                menuTitle: menuTitle,
                buttonShortTitle: btnTitle,
                trendTitle: menuTitle,
                subtitle: L10n.t("usage.custom.cycle.idle_hint"),
                metaText: L10n.t("usage.custom.cycle.idle_badge"),
                rangeSummaryText: "",
                countdownText: "",
                startSec: nil,
                endExclusiveSec: nil,
                resetTimeIso: nil,
                isAvailable: false,
                targetAccountId: targetAccountId,
                remainingPct: 100,
                isStale: item.stale,
                isExpired: false,
                isIdle: true,
                includedSubfamilies: item.includedSubfamilies,
                excludedSubfamilies: item.excludedSubfamilies
            ))
        }
        for item in expiredItems {
            let menuTitle = L10n.t(
                is5h ? "usage.custom.cycle.family_5h" : "usage.custom.cycle.family_weekly",
                ["family": item.familyDisplay]
            )
            let btnTitle = L10n.t(
                is5h ? "usage.custom.cycle.family_5h_short" : "usage.custom.cycle.family_weekly_short",
                ["family": item.familyShort]
            )
            rows.append(UsageQuotaCycleOption(
                id: "expired:\(item.familyKey):\(window)",
                window: window,
                familyKey: item.familyKey,
                familyTitle: item.familyDisplay,
                menuTitle: menuTitle,
                buttonShortTitle: btnTitle,
                trendTitle: menuTitle,
                subtitle: L10n.t("usage.custom.cycle.expired_hint"),
                metaText: L10n.t("usage.custom.cycle.expired_badge"),
                rangeSummaryText: "",
                countdownText: "",
                startSec: nil,
                endExclusiveSec: nil,
                resetTimeIso: item.resetTimeIso,
                isAvailable: false,
                targetAccountId: targetAccountId,
                remainingPct: item.percentage.map { max(0, min(100, $0)) },
                isStale: true,
                isExpired: true,
                isIdle: false,
                includedSubfamilies: item.includedSubfamilies,
                excludedSubfamilies: item.excludedSubfamilies
            ))
        }
        for item in unavailableItems {
            let menuTitle = L10n.t(
                is5h ? "usage.custom.cycle.family_5h" : "usage.custom.cycle.family_weekly",
                ["family": item.familyDisplay]
            )
            let btnTitle = L10n.t(
                is5h ? "usage.custom.cycle.family_5h_short" : "usage.custom.cycle.family_weekly_short",
                ["family": item.familyShort]
            )
            rows.append(UsageQuotaCycleOption(
                id: "unavailable:\(item.familyKey):\(window)",
                window: window,
                familyKey: item.familyKey,
                familyTitle: item.familyDisplay,
                menuTitle: menuTitle,
                buttonShortTitle: btnTitle,
                trendTitle: menuTitle,
                subtitle: L10n.t("usage.custom.cycle.unavailable_hint"),
                metaText: L10n.t("usage.custom.cycle.unavailable_badge"),
                rangeSummaryText: "",
                countdownText: "",
                startSec: nil,
                endExclusiveSec: nil,
                resetTimeIso: nil,
                isAvailable: false,
                targetAccountId: targetAccountId,
                remainingPct: item.percentage.map { max(0, min(100, $0)) },
                isStale: item.stale,
                isExpired: false,
                isIdle: false,
                includedSubfamilies: item.includedSubfamilies,
                excludedSubfamilies: item.excludedSubfamilies
            ))
        }
        return rows
    }

    private static func unavailableOption(window: String, expired: Bool, targetAccountId: String?) -> UsageQuotaCycleOption {
        let is5h = window == "5h"
        return UsageQuotaCycleOption(
            id: "\(expired ? "expired" : "unavailable"):\(window)",
            window: window,
            familyKey: "all",
            familyTitle: "",
            menuTitle: L10n.t(is5h ? "usage.custom.cycle.5h_full" : "usage.custom.cycle.weekly_full"),
            buttonShortTitle: L10n.t(is5h ? "usage.custom.cycle.5h" : "usage.custom.cycle.weekly"),
            trendTitle: L10n.t(is5h ? "usage.custom.cycle.5h_full" : "usage.custom.cycle.weekly_full"),
            subtitle: L10n.t(expired ? "usage.custom.cycle.expired_hint" : "usage.custom.cycle.unavailable_hint"),
            metaText: L10n.t(expired ? "usage.custom.cycle.expired_badge" : "usage.custom.cycle.unavailable_badge"),
            rangeSummaryText: "",
            countdownText: "",
            startSec: nil,
            endExclusiveSec: nil,
            resetTimeIso: nil,
            isAvailable: false,
            targetAccountId: targetAccountId,
            remainingPct: nil,
            isStale: false,
            isExpired: expired,
            isIdle: false
        )
    }
}
