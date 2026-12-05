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

/// 紧凑的双行选项行，用于「自定义 ▾」弹出卡片左侧列表（官方配额周期 + 日历快捷范围）。
final class UsageCustomPopoverRow: NSControl {
    override var allowsVibrancy: Bool { false }
    override var acceptsFirstResponder: Bool { isEnabled }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private let titleLabel = text("", size: 12, weight: .medium, color: Design.primary, wrap: false)
    private let subtitleLabel = text("", size: 10, weight: .regular, color: Design.secondary, wrap: false)
    private let metaLabel = text("", size: 10.5, weight: .regular, color: Design.secondary, wrap: false)

    private let isSecondaryPreset: Bool
    var isSelectedOption: Bool = false { didSet { updateStyle() } }
    private var hovered: Bool = false { didSet { if oldValue != hovered { needsDisplay = true } } }
    private var isKeyboardFocused: Bool = false { didSet { if oldValue != isKeyboardFocused { needsDisplay = true } } }
    private var trackingArea: NSTrackingArea?
    var onActivate: (() -> Void)?
    var onDismiss: (() -> Void)?

    init(
        title: String,
        subtitle: String? = nil,
        meta: String? = nil,
        enabled: Bool = true,
        selected: Bool = false,
        secondaryPreset: Bool = false,
        accessibilityDetail: String? = nil
    ) {
        self.isSecondaryPreset = secondaryPreset
        super.init(frame: .zero)
        self.isEnabled = enabled
        self.isSelectedOption = selected
        translatesAutoresizingMaskIntoConstraints = false

        titleLabel.stringValue = title
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        subtitleLabel.stringValue = subtitle ?? ""
        subtitleLabel.lineBreakMode = .byTruncatingTail
        subtitleLabel.isHidden = (subtitle ?? "").isEmpty
        subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        metaLabel.stringValue = meta ?? ""
        metaLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        metaLabel.alignment = .right
        metaLabel.isHidden = (meta ?? "").isEmpty
        metaLabel.setContentHuggingPriority(.required, for: .horizontal)
        metaLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        let topSpacer = flexibleSpace()
        topSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let topRow = horizontal([titleLabel, topSpacer, metaLabel], spacing: 6)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        let contentStack = vertical([topRow, subtitleLabel], spacing: 2)
        contentStack.alignment = .leading
        contentStack.detachesHiddenViews = true
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        fillWidth(topRow, in: contentStack)
        fillWidth(subtitleLabel, in: contentStack)
        addSubview(contentStack)
        NSLayoutConstraint.activate([
            contentStack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
            contentStack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
            contentStack.topAnchor.constraint(equalTo: topAnchor, constant: (subtitle ?? "").isEmpty ? 5 : 4.5),
            contentStack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: (subtitle ?? "").isEmpty ? -5 : -4.5)
        ])

        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        let a11yParts = [title, meta, subtitle ?? accessibilityDetail].compactMap { s -> String? in
            guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
            return t
        }
        setAccessibilityLabel(a11yParts.joined(separator: ", "))
        setAccessibilityEnabled(enabled)
        updateStyle()
    }

    required init?(coder: NSCoder) { fatalError() }

    private func updateStyle() {
        let alpha: CGFloat = isEnabled ? 1.0 : 0.45
        alphaValue = alpha
        setAccessibilityEnabled(isEnabled)
        setAccessibilityValue(isSelectedOption ? NSNumber(value: 1) : NSNumber(value: 0))
        if isSelectedOption && isEnabled {
            titleLabel.font = .systemFont(ofSize: 12, weight: .semibold)
            titleLabel.textColor = Design.activeBlue
            subtitleLabel.textColor = Design.activeBlue.withAlphaComponent(0.90)
            metaLabel.textColor = Design.activeBlue.withAlphaComponent(0.92)
        } else {
            titleLabel.font = .systemFont(ofSize: 12, weight: isSecondaryPreset ? .regular : .medium)
            titleLabel.textColor = Design.primary
            subtitleLabel.textColor = Design.secondary
            metaLabel.textColor = Design.secondary
        }
        needsDisplay = true
    }

    override func becomeFirstResponder() -> Bool {
        guard isEnabled else { return false }
        isKeyboardFocused = true
        return true
    }

    override func resignFirstResponder() -> Bool {
        isKeyboardFocused = false
        return true
    }

    override func accessibilityPerformPress() -> Bool {
        guard isEnabled else { return false }
        onActivate?()
        return true
    }

    override func keyDown(with event: NSEvent) {
        guard isEnabled else {
            super.keyDown(with: event)
            return
        }
        switch event.keyCode {
        case 36, 49, 76: // Return, Space, Numpad Enter
            onActivate?()
        case 53: // Escape
            if let onDismiss {
                onDismiss()
            } else {
                super.keyDown(with: event)
            }
        default:
            super.keyDown(with: event)
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        trackingArea = area
        addTrackingArea(area)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hovered = false
            isKeyboardFocused = false
        }
    }

    override func mouseEntered(with event: NSEvent) {
        guard isEnabled else { return }
        hovered = true
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
    }

    override func mouseUp(with event: NSEvent) {
        guard isEnabled else { return }
        let pt = convert(event.locationInWindow, from: nil)
        if bounds.contains(pt) {
            onActivate?()
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard isEnabled && (isSelectedOption || hovered || isKeyboardFocused) else { return }
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let path = NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6)
        if isSelectedOption {
            Design.blue.withAlphaComponent(isDark ? 0.22 : 0.11).setFill()
            path.fill()
        } else if hovered {
            (isDark ? NSColor.white.withAlphaComponent(0.07) : NSColor.black.withAlphaComponent(0.05)).setFill()
            path.fill()
        }
        if isKeyboardFocused {
            let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 5.5, yRadius: 5.5)
            Design.activeBlue.withAlphaComponent(isDark ? 0.85 : 0.78).setStroke()
            ring.lineWidth = 1.4
            ring.stroke()
        }
    }
}

/// 顶栏紧凑筛选胶囊（「更多 ▾」时间胶囊与「环境·账号」作用域胶囊共用）：前导图标 + 文字 + 紧贴下拉箭头，宽度随文字收缩，选中态高亮。
final class UsageCustomTriggerButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    var isActiveState: Bool = false {
        didSet {
            if oldValue != isActiveState {
                invalidateIntrinsicContentSize()
                needsDisplay = true
            }
        }
    }
    private var hovered: Bool = false { didSet { if oldValue != hovered { needsDisplay = true } } }
    private var trackingArea: NSTrackingArea?
    /// 前导 SF Symbol；为 nil 时按时间胶囊语义使用 calendar（激活态 timer）。
    var iconName: String? {
        didSet { if oldValue != iconName { needsDisplay = true } }
    }
    var maxDisplayWidth: CGFloat? = nil {
        didSet {
            if oldValue != maxDisplayWidth {
                invalidateIntrinsicContentSize()
                needsDisplay = true
            }
        }
    }

    static let pillHeight: CGFloat = 26
    private static let horizontalInset: CGFloat = 10
    private static let iconWidth: CGFloat = 13
    private static let iconGap: CGFloat = 5
    private static let chevronGap: CGFloat = 4
    private static let chevronWidth: CGFloat = 8

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        commonInit()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        commonInit()
    }

    private func commonInit() {
        bezelStyle = .rounded
        isBordered = false
        focusRingType = .none
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        heightAnchor.constraint(equalToConstant: Self.pillHeight).isActive = true
        setAccessibilityRole(.popUpButton)
    }

    /// 给定标题与激活态时胶囊的贴合宽度（顶栏自适应折叠测量复用）。
    static func fittingWidth(title: String, active: Bool) -> CGFloat {
        let font = NSFont.systemFont(ofSize: 12, weight: active ? .semibold : .medium)
        let titleW = ceil((title as NSString).size(withAttributes: [.font: font]).width)
        return max(56, horizontalInset + iconWidth + iconGap + titleW + chevronGap + chevronWidth + horizontalInset)
    }

    override var intrinsicContentSize: NSSize {
        let w = Self.fittingWidth(title: title, active: isActiveState)
        let cappedW = maxDisplayWidth.map { min(w, $0) } ?? w
        return NSSize(width: cappedW, height: Self.pillHeight)
    }

    override var title: String {
        didSet {
            invalidateIntrinsicContentSize()
            needsDisplay = true
        }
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

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hovered = false
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8)
        if isActiveState {
            Design.blue.withAlphaComponent(isDark ? 0.24 : 0.11).setFill()
            path.fill()
            Design.activeBlue.withAlphaComponent(isDark ? 0.50 : 0.30).setStroke()
            path.lineWidth = 0.8
            path.stroke()
        } else {
            let bg = hovered
                ? (isDark ? NSColor.white.withAlphaComponent(0.14) : NSColor.black.withAlphaComponent(0.055))
                : (isDark ? NSColor.white.withAlphaComponent(0.08) : NSColor.white.withAlphaComponent(0.96))
            bg.setFill()
            path.fill()
            (isDark ? NSColor.white.withAlphaComponent(0.14) : NSColor.black.withAlphaComponent(0.10)).setStroke()
            path.lineWidth = 0.65
            path.stroke()
        }

        let fg = isActiveState ? Design.activeBlue : Design.primary
        let font = NSFont.systemFont(ofSize: 12, weight: isActiveState ? .semibold : .medium)
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: fg]
        let textSize = (title as NSString).size(withAttributes: attrs)
        let chevronW = Self.chevronWidth
        let gap = Self.chevronGap
        let iconW = Self.iconWidth
        let totalW = iconW + Self.iconGap + textSize.width + gap + chevronW
        let startX = max(Self.horizontalInset, floor((bounds.width - totalW) / 2))
        let symName = iconName ?? (isActiveState ? "timer" : "calendar")
        let iconColor = isActiveState ? Design.activeBlue : Design.secondary
        if let img = NSImage(systemSymbolName: symName, accessibilityDescription: nil)?
            .withSymbolConfiguration(
                NSImage.SymbolConfiguration(pointSize: 11.5, weight: .medium)
                    .applying(NSImage.SymbolConfiguration(paletteColors: [iconColor]))
            ) {
            let s = img.size
            img.draw(in: NSRect(x: startX + (iconW - s.width) / 2, y: round(bounds.midY - s.height / 2), width: s.width, height: s.height))
        }
        let textX = startX + iconW + Self.iconGap
        let maxTextW = max(0, bounds.width - textX - gap - chevronW - Self.horizontalInset)
        let textRect = NSRect(x: textX, y: floor((bounds.height - textSize.height) / 2), width: min(textSize.width, maxTextW), height: textSize.height)
        let truncAttrs: [NSAttributedString.Key: Any] = attrs.merging([.paragraphStyle: {
            let p = NSMutableParagraphStyle(); p.lineBreakMode = .byTruncatingTail; return p
        }()]) { $1 }
        (title as NSString).draw(in: textRect, withAttributes: truncAttrs)

        let cx = textRect.maxX + gap + chevronW / 2
        let cy = bounds.midY
        let chevron = NSBezierPath()
        chevron.move(to: NSPoint(x: cx - 3.2, y: cy - 1.5))
        chevron.line(to: NSPoint(x: cx, y: cy + 1.7))
        chevron.line(to: NSPoint(x: cx + 3.2, y: cy - 1.5))
        chevron.lineWidth = 1.35
        chevron.lineCapStyle = .round
        chevron.lineJoinStyle = .round
        fg.withAlphaComponent(0.8).setStroke()
        chevron.stroke()
    }
}

/// 轻量级起止日期聚焦胶囊按钮，去重阴影并在聚焦端显示清晰的蓝色焦点边。
private final class UsageDatePillButton: NSButton {
    override var allowsVibrancy: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    var isFocusedEnd: Bool = false { didSet { if oldValue != isFocusedEnd { needsDisplay = true } } }
    var isDimmedByCycle: Bool = false { didSet { if oldValue != isDimmedByCycle { needsDisplay = true } } }
    private var hovered: Bool = false { didSet { if oldValue != hovered { needsDisplay = true } } }
    private var trackingArea: NSTrackingArea?

    init(target: AnyObject?, action: Selector) {
        super.init(frame: .zero)
        self.target = target
        self.action = action
        bezelStyle = .rounded
        isBordered = false
        focusRingType = .none
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 26).isActive = true
    }

    required init?(coder: NSCoder) { fatalError() }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hovered = false
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let rect = bounds.insetBy(dx: 0.75, dy: 0.75)
        let path = NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8)

        if isFocusedEnd && !isDimmedByCycle {
            Design.blue.withAlphaComponent(isDark ? 0.18 : 0.08).setFill()
            path.fill()
            Design.activeBlue.withAlphaComponent(isDark ? 0.85 : 0.75).setStroke()
            path.lineWidth = 1.2
            path.stroke()
        } else {
            let bg = hovered
                ? (isDark ? NSColor.white.withAlphaComponent(0.11) : NSColor.white.withAlphaComponent(0.84))
                : (isDark ? NSColor.white.withAlphaComponent(0.06) : NSColor.white.withAlphaComponent(0.58))
            bg.setFill()
            path.fill()
            (isDark ? NSColor.white.withAlphaComponent(0.11) : NSColor.black.withAlphaComponent(0.08)).setStroke()
            path.lineWidth = 0.65
            path.stroke()
        }

        let fg: NSColor = isDimmedByCycle
            ? Design.secondary
            : (isFocusedEnd ? Design.activeBlue : Design.primary)
        let font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: (isFocusedEnd && !isDimmedByCycle) ? .semibold : .medium)
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: fg]
        let sz = (title as NSString).size(withAttributes: attrs)
        let textRect = NSRect(
            x: round((bounds.width - sz.width) / 2),
            y: round((bounds.height - sz.height) / 2),
            width: sz.width,
            height: sz.height
        )
        (title as NSString).draw(in: textRect, withAttributes: attrs)
    }
}

/// 窄窗顶栏折叠时嵌入左栏顶部的单行 4 段常用周期分段条（今日｜7 天｜30 天｜全部）。
private final class UsageCompactCommonSegmentBar: NSView {
    override var allowsVibrancy: Bool { false }

    private final class SegmentItemButton: NSControl {
        override var allowsVibrancy: Bool { false }
        override var acceptsFirstResponder: Bool { true }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

        let labelText: String
        var isSelectedSegment: Bool = false { didSet { if oldValue != isSelectedSegment { updateA11y(); needsDisplay = true } } }
        private var hovered: Bool = false { didSet { if oldValue != hovered { needsDisplay = true } } }
        private var isKeyboardFocused: Bool = false { didSet { if oldValue != isKeyboardFocused { needsDisplay = true } } }
        private var trackingArea: NSTrackingArea?
        var onActivate: (() -> Void)?
        var onDismiss: (() -> Void)?

        init(title: String, selected: Bool) {
            self.labelText = title
            self.isSelectedSegment = selected
            super.init(frame: .zero)
            translatesAutoresizingMaskIntoConstraints = false
            setAccessibilityElement(true)
            setAccessibilityRole(.radioButton)
            setAccessibilityLabel(title)
            updateA11y()
        }

        required init?(coder: NSCoder) { fatalError() }

        private func updateA11y() {
            setAccessibilityValue(isSelectedSegment ? NSNumber(value: 1) : NSNumber(value: 0))
        }

        override func becomeFirstResponder() -> Bool { isKeyboardFocused = true; return true }
        override func resignFirstResponder() -> Bool { isKeyboardFocused = false; return true }
        override func accessibilityPerformPress() -> Bool { onActivate?(); return true }

        override func keyDown(with event: NSEvent) {
            switch event.keyCode {
            case 36, 49, 76:
                onActivate?()
            case 53:
                if let onDismiss { onDismiss() } else { super.keyDown(with: event) }
            default:
                super.keyDown(with: event)
            }
        }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            if let trackingArea { removeTrackingArea(trackingArea) }
            let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
            trackingArea = area
            addTrackingArea(area)
        }

        override func mouseEntered(with event: NSEvent) { hovered = true }
        override func mouseExited(with event: NSEvent) { hovered = false }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window == nil { hovered = false; isKeyboardFocused = false }
        }

        override func mouseUp(with event: NSEvent) {
            let pt = convert(event.locationInWindow, from: nil)
            if bounds.contains(pt) {
                onActivate?()
            }
        }

        override func draw(_ dirtyRect: NSRect) {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let path = NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6)
            if isSelectedSegment {
                NSGraphicsContext.saveGraphicsState()
                let shadow = NSShadow()
                shadow.shadowColor = NSColor.black.withAlphaComponent(isDark ? 0.28 : 0.10)
                shadow.shadowOffset = NSSize(width: 0, height: -0.8)
                shadow.shadowBlurRadius = 2.0
                shadow.set()
                (isDark ? NSColor.white.withAlphaComponent(0.16) : NSColor.white).setFill()
                path.fill()
                NSGraphicsContext.restoreGraphicsState()
            } else if hovered {
                (isDark ? NSColor.white.withAlphaComponent(0.06) : NSColor.black.withAlphaComponent(0.04)).setFill()
                path.fill()
            }

            if isKeyboardFocused {
                let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.75, dy: 0.75), xRadius: 5.5, yRadius: 5.5)
                Design.activeBlue.withAlphaComponent(isDark ? 0.85 : 0.78).setStroke()
                ring.lineWidth = 1.25
                ring.stroke()
            }

            let fg: NSColor = isSelectedSegment ? Design.primary : (hovered ? Design.primary : Design.secondary)
            let font = NSFont.systemFont(ofSize: 11, weight: isSelectedSegment ? .semibold : .medium)
            let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: fg]
            let sz = (labelText as NSString).size(withAttributes: attrs)
            let rect = NSRect(
                x: round((bounds.width - sz.width) / 2),
                y: round((bounds.height - sz.height) / 2),
                width: sz.width,
                height: sz.height
            )
            (labelText as NSString).draw(in: rect, withAttributes: attrs)
        }
    }

    private var buttons: [SegmentItemButton] = []
    var onSelect: ((Int) -> Void)?
    var onDismiss: (() -> Void)?

    init(titles: [String], selectedIndex: Int?) {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        identifier = NSUserInterfaceItemIdentifier("usage-custom-common-seg")
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)
        heightAnchor.constraint(equalToConstant: 27).isActive = true

        let row = NSStackView()
        row.orientation = .horizontal
        row.distribution = .fillEqually
        row.alignment = .centerY
        row.spacing = 2
        row.translatesAutoresizingMaskIntoConstraints = false
        for (idx, title) in titles.enumerated() {
            let btn = SegmentItemButton(title: title, selected: selectedIndex == idx)
            btn.identifier = NSUserInterfaceItemIdentifier("usage-custom-common-\(idx)")
            btn.heightAnchor.constraint(equalToConstant: 23).isActive = true
            btn.onActivate = { [weak self] in
                self?.onSelect?(idx)
            }
            btn.onDismiss = { [weak self] in
                self?.onDismiss?()
            }
            buttons.append(btn)
            row.addArrangedSubview(btn)
        }
        addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 2),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -2),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let path = NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8)
        (isDark ? NSColor.white.withAlphaComponent(0.08) : NSColor.black.withAlphaComponent(0.055)).setFill()
        path.fill()
    }
}

/// 单层双栏自定义时间范围弹出卡片（左侧单行常用分段 + 官方配额周期 + 日历快捷，右侧常驻 2×2 摘要卡 + 起止日期 + 内嵌日历）。
final class UsageCustomRangePopoverController: NSViewController {
    private enum SummaryMode {
        case cycle
        case common
        case preset
        case custom
    }

    private var calendar: Calendar = {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = .current
        return cal
    }()

    private let initialStartDate: String
    private let initialEndDate: String
    private var draftStartDate: String
    private var draftEndDate: String
    private var pickingStart: Bool = true
    private(set) var displayedMonthStart: Date
    private(set) var pickerMode: DesignCalendarPickerMode = .days
    private var yearPageStart: Int
    private var cycleOptions: [UsageQuotaCycleOption]
    private var activeCycleId: String?
    private var activeCalendarPreset: UsagePage.CustomDatePreset?
    private var summaryMode: SummaryMode = .custom
    private var isCustomDraftModified: Bool = false

    private let leftStack = NSStackView()
    private let rightTitleLabel = text(L10n.t("usage.custom.section.selected_range"), size: 12, weight: .semibold)
    private let dayBadge = pillBadge("", color: Design.blue)
    let cycleInfoBox = DesignCardBox()
    let cycleInfoTitleLabel = text("", size: 11.5, weight: .semibold, color: Design.primary, wrap: false)
    private let cycleInfoMetricLabel = text("", size: 11, weight: .semibold, color: Design.activeBlue, wrap: false)
    private let cycleInfoRangeLabel = text("", size: 10.5, weight: .regular, color: Design.secondary, wrap: false)
    private let cycleInfoNoteLabel = text("", size: 10.5, weight: .regular, color: Design.secondary, wrap: false)
    private let startPillBtn = UsageDatePillButton(target: nil, action: #selector(focusStartPicker))
    private let endPillBtn = UsageDatePillButton(target: nil, action: #selector(focusEndPicker))
    private let errorLabel = text("", size: 10.5, weight: .medium, color: Design.warningText, wrap: true)
    let monthTitleButton = DesignCalendarHeaderTitleButton(fontSize: 12)
    let prevMonthBtn = DesignButton(title: "‹", target: nil, action: #selector(prevMonth))
    let nextMonthBtn = DesignButton(title: "›", target: nil, action: #selector(nextMonth))
    let todayShortcutBtn = DesignButton(title: L10n.t("usage.custom.today"), target: nil, action: #selector(pickToday))
    let calBox = DesignCardBox()
    let gridView: DesignCalendarGridView
    let monthYearGridView: DesignCalendarMonthYearGridView
    private let dayBodyStack = NSStackView()
    private let calendarBodyHost = NSView()
    let hintLabel = text(L10n.t("usage.custom.calendar_hint"), size: 10.5, color: Design.secondary, wrap: false)
    private let applyButton = DesignButton(title: L10n.t("usage.custom.apply"), target: nil, action: #selector(applyDateRange))

    var onSelectCycle: ((UsageQuotaCycleOption) -> Void)?
    var onSelectPreset: ((UsagePage.CustomDatePreset) -> Void)?
    /// 顶栏折叠（4 段常用周期并入「更多」胶囊）时在左栏顶部以单行 4 段分段条展示；未折叠时为空。
    var commonPeriodTitles: [String] = []
    /// 当前生效的常用周期索引（0=今日, 1=近7天, 2=近30天, 3=全部），宽窗与窄窗均透传以驱动右侧统一 2×2 摘要卡。
    var activeCommonPeriodIndex: Int?
    var onSelectCommonPeriod: ((Int) -> Void)?
    var onApplyDates: ((String, String) -> Void)?
    var onDismiss: (() -> Void)?

    private static let monthFormatterZh: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_Hans_CN")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "yyyy 年 M 月"
        return f
    }()

    private static let monthFormatterEn: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "MMM yyyy"
        return f
    }()

    init(
        startDate: String,
        endDate: String,
        cycleOptions: [UsageQuotaCycleOption],
        activeCycleId: String?,
        activeCalendarPreset: UsagePage.CustomDatePreset?
    ) {
        self.initialStartDate = startDate
        self.initialEndDate = endDate
        self.draftStartDate = startDate
        self.draftEndDate = endDate
        self.cycleOptions = cycleOptions
        self.activeCycleId = activeCycleId
        self.activeCalendarPreset = activeCalendarPreset
        let anchor = UsagePage.parseIsoDay(endDate) ?? UsagePage.parseIsoDay(startDate) ?? Date()
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = .current
        cal.firstWeekday = Calendar.current.firstWeekday
        self.calendar = cal
        let comps = cal.dateComponents([.year, .month], from: anchor)
        let mStart = cal.date(from: comps) ?? anchor
        self.displayedMonthStart = mStart
        self.yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(
            for: cal.component(.year, from: mStart)
        )
        self.gridView = DesignCalendarGridView(calendar: cal)
        self.monthYearGridView = DesignCalendarMonthYearGridView(calendar: cal)
        super.init(nibName: nil, bundle: nil)
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        if let rows = leftStack.arrangedSubviews.compactMap({ $0 as? UsageCustomPopoverRow }) as [UsageCustomPopoverRow]?,
           let target = rows.first(where: { $0.isEnabled && $0.isSelectedOption }) ?? rows.first(where: { $0.isEnabled }) {
            view.window?.makeFirstResponder(target)
        }
    }

    override func cancelOperation(_ sender: Any?) {
        if pickerMode == .years {
            setPickerMode(.months, focusGrid: true)
        } else if pickerMode == .months {
            setPickerMode(.days, focusGrid: true)
        } else {
            onDismiss?()
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    private func resolveInitialSummaryMode() {
        if let id = activeCycleId, cycleOptions.contains(where: { $0.id == id && $0.isAvailable }) {
            summaryMode = .cycle
        } else if activeCalendarPreset != nil {
            summaryMode = .preset
        } else if let idx = activeCommonPeriodIndex, (0...3).contains(idx) {
            summaryMode = .common
            if let range = Self.commonPeriodDateRange(for: idx, calendar: calendar) {
                draftStartDate = range.start
                draftEndDate = range.end
                if let endD = UsagePage.parseIsoDay(range.end) {
                    let comps = calendar.dateComponents([.year, .month], from: endD)
                    if let mStart = calendar.date(from: comps) {
                        displayedMonthStart = mStart
                    }
                }
            } else {
                let comps = calendar.dateComponents([.year, .month], from: Date())
                if let mStart = calendar.date(from: comps) {
                    displayedMonthStart = mStart
                }
            }
        } else {
            summaryMode = .custom
        }
        yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(
            for: calendar.component(.year, from: displayedMonthStart)
        )
    }

    private static func commonPeriodDateRange(for idx: Int, calendar: Calendar, now: Date = Date()) -> (start: String, end: String)? {
        let today = calendar.startOfDay(for: now)
        let todayIso = UsagePage.isoDayString(from: today)
        switch idx {
        case 0:
            return (todayIso, todayIso)
        case 1:
            let start = calendar.date(byAdding: .day, value: -6, to: today) ?? today
            return (UsagePage.isoDayString(from: start), todayIso)
        case 2:
            let start = calendar.date(byAdding: .day, value: -29, to: today) ?? today
            return (UsagePage.isoDayString(from: start), todayIso)
        default:
            return nil
        }
    }

    private static func formatDayWindow(start: String, end: String) -> String {
        if start.count >= 10, end.count >= 10, start.prefix(4) == end.prefix(4) {
            return "\(start.suffix(5)) 00:00 → \(end.suffix(5)) 23:59"
        }
        return "\(start) → \(end)"
    }

    private static func presetTitle(_ preset: UsagePage.CustomDatePreset) -> String {
        switch preset {
        case .thisWeek: return L10n.t("usage.custom.preset.this_week")
        case .lastWeek: return L10n.t("usage.custom.preset.last_week")
        case .thisMonth: return L10n.t("usage.custom.preset.this_month")
        case .lastMonth: return L10n.t("usage.custom.preset.last_month")
        case .thisYear: return L10n.t("usage.custom.preset.this_year")
        }
    }

    private static func presetSummaryNote(_ preset: UsagePage.CustomDatePreset) -> String {
        switch preset {
        case .thisWeek: return L10n.t("usage.custom.summary.preset_this_week")
        case .lastWeek: return L10n.t("usage.custom.summary.preset_last_week")
        case .thisMonth: return L10n.t("usage.custom.summary.preset_this_month")
        case .lastMonth: return L10n.t("usage.custom.summary.preset_last_month")
        case .thisYear: return L10n.t("usage.custom.summary.preset_this_year")
        }
    }

    override func loadView() {
        resolveInitialSummaryMode()

        let root = NSView()
        root.translatesAutoresizingMaskIntoConstraints = false

        // Left column: Optional 4-segment common bar + Single-line official cycles + Calendar presets
        leftStack.orientation = .vertical
        leftStack.alignment = .leading
        leftStack.spacing = 2
        leftStack.translatesAutoresizingMaskIntoConstraints = false
        let leftPane = NSView()
        leftPane.translatesAutoresizingMaskIntoConstraints = false
        leftPane.addSubview(leftStack)
        NSLayoutConstraint.activate([
            leftPane.widthAnchor.constraint(equalToConstant: 244),
            leftStack.leadingAnchor.constraint(equalTo: leftPane.leadingAnchor, constant: 8),
            leftStack.trailingAnchor.constraint(equalTo: leftPane.trailingAnchor, constant: -8),
            leftStack.topAnchor.constraint(equalTo: leftPane.topAnchor, constant: 10),
            leftStack.bottomAnchor.constraint(lessThanOrEqualTo: leftPane.bottomAnchor, constant: -10)
        ])

        let vDivider = NSBox()
        vDivider.boxType = .custom
        vDivider.borderWidth = 0
        vDivider.fillColor = NSColor(name: nil) { app in
            app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.white.withAlphaComponent(0.08)
                : NSColor.black.withAlphaComponent(0.07)
        }
        vDivider.translatesAutoresizingMaskIntoConstraints = false
        vDivider.widthAnchor.constraint(equalToConstant: 0.75).isActive = true

        // Right column: Unified Header + Always-On 2x2 Summary Card + Date Pills + Embedded Calendar + Pinned Footer
        dayBadge.label.font = .monospacedDigitSystemFont(ofSize: 10, weight: .semibold)
        let rightHeader = horizontal([rightTitleLabel, flexibleSpace(), dayBadge], spacing: 6)
        rightHeader.alignment = .centerY
        rightHeader.setContentHuggingPriority(.required, for: .vertical)
        rightHeader.setContentCompressionResistancePriority(.required, for: .vertical)

        // Always-visible 2x2 summary card (never stretches vertically)
        cycleInfoTitleLabel.lineBreakMode = .byTruncatingTail
        cycleInfoTitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        cycleInfoMetricLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        cycleInfoMetricLabel.alignment = .right
        cycleInfoMetricLabel.setContentHuggingPriority(.required, for: .horizontal)
        cycleInfoMetricLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        cycleInfoRangeLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        cycleInfoRangeLabel.lineBreakMode = .byTruncatingTail
        cycleInfoRangeLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        cycleInfoNoteLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        cycleInfoNoteLabel.alignment = .right
        cycleInfoNoteLabel.setContentHuggingPriority(.required, for: .horizontal)
        cycleInfoNoteLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        let summaryTop = horizontal([cycleInfoTitleLabel, flexibleSpace(), cycleInfoMetricLabel], spacing: 6)
        summaryTop.alignment = .centerY
        let summaryBottom = horizontal([cycleInfoRangeLabel, flexibleSpace(), cycleInfoNoteLabel], spacing: 8)
        summaryBottom.alignment = .centerY
        let cycleContent = vertical([summaryTop, summaryBottom], spacing: 3)
        cycleContent.alignment = .leading
        cycleContent.setContentHuggingPriority(.required, for: .vertical)
        cycleContent.setContentCompressionResistancePriority(.required, for: .vertical)
        fillWidth(summaryTop, in: cycleContent)
        fillWidth(summaryBottom, in: cycleContent)

        cycleInfoBox.identifier = NSUserInterfaceItemIdentifier("usage-custom-summary-card")
        cycleInfoBox.boxType = .custom
        cycleInfoBox.cornerRadius = 8
        cycleInfoBox.borderWidth = 0.75
        cycleInfoBox.borderColor = Design.dynamicAlpha(Design.blue, 0.24, 0.36)
        cycleInfoBox.fillColor = Design.dynamicAlpha(Design.blue, 0.07, 0.14)
        cycleInfoBox.contentViewMargins = .zero
        cycleInfoBox.enablesHoverHighlight = false
        cycleInfoBox.setContentHuggingPriority(.required, for: .vertical)
        cycleInfoBox.setContentCompressionResistancePriority(.required, for: .vertical)
        cycleInfoBox.addSubview(cycleContent)
        cycleContent.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            cycleContent.leadingAnchor.constraint(equalTo: cycleInfoBox.leadingAnchor, constant: 9),
            cycleContent.trailingAnchor.constraint(equalTo: cycleInfoBox.trailingAnchor, constant: -9),
            cycleContent.topAnchor.constraint(equalTo: cycleInfoBox.topAnchor, constant: 7),
            cycleContent.bottomAnchor.constraint(equalTo: cycleInfoBox.bottomAnchor, constant: -7)
        ])

        for btn in [startPillBtn, endPillBtn] {
            btn.target = self
        }
        let arrow = symbol("arrow.right", size: 10, color: Design.secondary)
        arrow.setContentHuggingPriority(.required, for: .horizontal)
        let datePillRow = horizontal([startPillBtn, arrow, endPillBtn], spacing: 6)
        datePillRow.alignment = .centerY
        datePillRow.distribution = .fill
        datePillRow.setContentHuggingPriority(.required, for: .vertical)
        datePillRow.setContentCompressionResistancePriority(.required, for: .vertical)
        startPillBtn.widthAnchor.constraint(equalTo: endPillBtn.widthAnchor).isActive = true

        errorLabel.isHidden = true

        // Month navigation: Apple Calendar 经典左标题 + 右导航组（< 今天 >）
        monthTitleButton.identifier = NSUserInterfaceItemIdentifier("usage-custom-month-title-btn")
        monthTitleButton.target = self
        monthTitleButton.action = #selector(togglePickerMode)
        for btn in [prevMonthBtn, nextMonthBtn, todayShortcutBtn] {
            btn.target = self
            btn.bezelStyle = .rounded
            btn.isBordered = false
            btn.isQuietAccessory = true
            btn.controlSize = .small
            btn.font = .systemFont(ofSize: 12, weight: .semibold)
            btn.contentTintColor = Design.secondary
        }
        todayShortcutBtn.font = .systemFont(ofSize: 10.5, weight: .medium)
        todayShortcutBtn.setAccessibilityLabel(todayShortcutBtn.title)
        let monthNavGroup = horizontal([prevMonthBtn, todayShortcutBtn, nextMonthBtn], spacing: 2)
        monthNavGroup.alignment = .centerY
        let monthBar = horizontal([monthTitleButton, flexibleSpace(), monthNavGroup], spacing: 6)
        monthBar.alignment = .centerY

        // Weekday header rotated to match calendar.firstWeekday (1 = Sunday ... 7 = Saturday)
        let sundayBasedSymbols = L10n.shared.isEnglish
            ? ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"]
            : ["日", "一", "二", "三", "四", "五", "六"]
        let startIdx = max(0, min(6, calendar.firstWeekday - 1))
        let weekdaySymbols = Array(sundayBasedSymbols[startIdx...]) + Array(sundayBasedSymbols[..<startIdx])
        let dowViews = weekdaySymbols.map { sym -> NSTextField in
            let lbl = text(sym, size: 10, weight: .medium, color: Design.secondary)
            lbl.alignment = .center
            lbl.translatesAutoresizingMaskIntoConstraints = false
            lbl.widthAnchor.constraint(equalToConstant: DesignCalendarGridView.cellWidth).isActive = true
            return lbl
        }
        let dowRow = horizontal(dowViews, spacing: 0)
        dowRow.alignment = .centerY

        gridView.translatesAutoresizingMaskIntoConstraints = false
        gridView.onSelectDate = { [weak self] picked in
            self?.handleCalendarDatePick(picked)
        }
        gridView.onRequestMonthStep = { [weak self] delta in
            self?.stepMonth(by: delta)
        }
        gridView.onDismissRequested = { [weak self] in
            self?.cancelOperation(nil)
        }

        monthYearGridView.onSelectMonth = { [weak self] year, month in
            self?.selectMonth(year: year, month: month, focusGrid: true)
        }
        monthYearGridView.onSelectYear = { [weak self] year in
            self?.selectYear(year, focusGrid: true)
        }
        monthYearGridView.onStepPage = { [weak self] delta in
            self?.stepByCurrentMode(by: delta, preserveFocusedItem: true)
        }
        monthYearGridView.onStepBack = { [weak self] in
            self?.cancelOperation(nil)
        }

        dayBodyStack.orientation = .vertical
        dayBodyStack.alignment = .centerX
        dayBodyStack.spacing = 4
        dayBodyStack.addArrangedSubview(dowRow)
        dayBodyStack.addArrangedSubview(gridView)
        dayBodyStack.translatesAutoresizingMaskIntoConstraints = false

        monthYearGridView.translatesAutoresizingMaskIntoConstraints = false
        monthYearGridView.isHidden = true

        calendarBodyHost.translatesAutoresizingMaskIntoConstraints = false
        calendarBodyHost.widthAnchor.constraint(equalToConstant: DesignCalendarGridView.gridWidth).isActive = true
        calendarBodyHost.addSubview(dayBodyStack)
        calendarBodyHost.addSubview(monthYearGridView)
        pin(dayBodyStack, to: calendarBodyHost)
        pin(monthYearGridView, to: calendarBodyHost)

        let calContainer = vertical([monthBar, calendarBodyHost], spacing: 4)
        calContainer.alignment = .centerX
        fillWidth(monthBar, in: calContainer)

        calBox.boxType = .custom
        calBox.cornerRadius = 10
        calBox.borderWidth = 0.6
        calBox.borderColor = NSColor(name: nil) { app in
            app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.white.withAlphaComponent(0.10)
                : NSColor.black.withAlphaComponent(0.06)
        }
        calBox.fillColor = NSColor(name: nil) { app in
            app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.white.withAlphaComponent(0.055)
                : NSColor.white.withAlphaComponent(0.62)
        }
        calBox.contentViewMargins = .zero
        calBox.enablesHoverHighlight = false
        calBox.setContentHuggingPriority(.required, for: .vertical)
        calBox.setContentCompressionResistancePriority(.required, for: .vertical)
        calBox.addSubview(calContainer)
        calContainer.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            calContainer.leadingAnchor.constraint(equalTo: calBox.leadingAnchor, constant: 9),
            calContainer.trailingAnchor.constraint(equalTo: calBox.trailingAnchor, constant: -9),
            calContainer.topAnchor.constraint(equalTo: calBox.topAnchor, constant: 8),
            calContainer.bottomAnchor.constraint(equalTo: calBox.bottomAnchor, constant: -7)
        ])

        applyButton.target = self
        applyButton.bezelStyle = .rounded
        applyButton.isBordered = false
        applyButton.bezelColor = Design.blue
        applyButton.keyEquivalent = "\r"
        applyButton.controlSize = .small
        applyButton.font = .systemFont(ofSize: 11.5, weight: .semibold)
        applyButton.translatesAutoresizingMaskIntoConstraints = false
        applyButton.heightAnchor.constraint(equalToConstant: 26).isActive = true

        let footerDivider = NSBox()
        footerDivider.boxType = .custom
        footerDivider.borderWidth = 0
        footerDivider.fillColor = NSColor(name: nil) { app in
            app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.white.withAlphaComponent(0.08)
                : NSColor.black.withAlphaComponent(0.07)
        }
        footerDivider.translatesAutoresizingMaskIntoConstraints = false
        footerDivider.heightAnchor.constraint(equalToConstant: 0.75).isActive = true

        hintLabel.identifier = NSUserInterfaceItemIdentifier("usage-custom-calendar-hint")
        hintLabel.lineBreakMode = .byTruncatingTail
        hintLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        hintLabel.translatesAutoresizingMaskIntoConstraints = false
        let hintWrap = NSView()
        hintWrap.translatesAutoresizingMaskIntoConstraints = false
        hintWrap.addSubview(hintLabel)
        NSLayoutConstraint.activate([
            hintLabel.leadingAnchor.constraint(equalTo: hintWrap.leadingAnchor, constant: 9),
            hintLabel.trailingAnchor.constraint(equalTo: hintWrap.trailingAnchor),
            hintLabel.topAnchor.constraint(equalTo: hintWrap.topAnchor),
            hintLabel.bottomAnchor.constraint(equalTo: hintWrap.bottomAnchor)
        ])
        let footerRow = horizontal([hintWrap, flexibleSpace(), applyButton], spacing: 8)
        footerRow.alignment = .centerY
        footerRow.setContentHuggingPriority(.required, for: .vertical)
        footerRow.setContentCompressionResistancePriority(.required, for: .vertical)

        let rightFlexGap = NSView()
        rightFlexGap.translatesAutoresizingMaskIntoConstraints = false
        rightFlexGap.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .vertical)
        rightFlexGap.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .vertical)
        let collapseGap = rightFlexGap.heightAnchor.constraint(equalToConstant: 0)
        collapseGap.priority = NSLayoutConstraint.Priority(750)
        collapseGap.isActive = true

        let rightStack = vertical([rightHeader, cycleInfoBox, datePillRow, errorLabel, calBox, rightFlexGap, footerDivider, footerRow], spacing: 8)
        rightStack.alignment = .leading
        rightStack.detachesHiddenViews = true
        rightStack.setCustomSpacing(0, after: calBox)
        for child in rightStack.arrangedSubviews {
            fillWidth(child, in: rightStack)
        }
        rightStack.translatesAutoresizingMaskIntoConstraints = false

        let rightPane = NSView()
        rightPane.translatesAutoresizingMaskIntoConstraints = false
        rightPane.addSubview(rightStack)
        NSLayoutConstraint.activate([
            rightPane.widthAnchor.constraint(equalToConstant: 305),
            rightStack.leadingAnchor.constraint(equalTo: rightPane.leadingAnchor, constant: 12),
            rightStack.trailingAnchor.constraint(equalTo: rightPane.trailingAnchor, constant: -12),
            rightStack.topAnchor.constraint(equalTo: rightPane.topAnchor, constant: 10),
            rightStack.bottomAnchor.constraint(equalTo: rightPane.bottomAnchor, constant: -10)
        ])

        let body = horizontal([leftPane, vDivider, rightPane], spacing: 0)
        body.alignment = .top
        body.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(body)
        NSLayoutConstraint.activate([
            body.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            body.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            body.topAnchor.constraint(equalTo: root.topAnchor),
            body.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            leftPane.heightAnchor.constraint(equalTo: body.heightAnchor),
            rightPane.heightAnchor.constraint(equalTo: body.heightAnchor),
            vDivider.heightAnchor.constraint(equalTo: body.heightAnchor)
        ])

        self.view = root
        rebuildLeftList()
        refreshRightPane()
    }

    private func makeSectionHeader(_ title: String) -> NSView {
        let header = text(title, size: 10.5, weight: .semibold, color: Design.secondary)
        let wrap = NSView()
        wrap.translatesAutoresizingMaskIntoConstraints = false
        wrap.addSubview(header)
        header.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            header.leadingAnchor.constraint(equalTo: wrap.leadingAnchor, constant: 8),
            header.trailingAnchor.constraint(equalTo: wrap.trailingAnchor, constant: -8),
            header.topAnchor.constraint(equalTo: wrap.topAnchor, constant: 2),
            header.bottomAnchor.constraint(equalTo: wrap.bottomAnchor, constant: -2)
        ])
        return wrap
    }

    private func rebuildLeftList() {
        leftStack.arrangedSubviews.forEach {
            leftStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }

        if !commonPeriodTitles.isEmpty {
            let commonHeader = makeSectionHeader(L10n.t("usage.custom.section.common"))
            commonHeader.identifier = NSUserInterfaceItemIdentifier("usage-custom-common-section")
            leftStack.addArrangedSubview(commonHeader)
            fillWidth(commonHeader, in: leftStack)

            let selectedCommonIdx = summaryMode == .common ? activeCommonPeriodIndex : nil
            let segBar = UsageCompactCommonSegmentBar(titles: commonPeriodTitles, selectedIndex: selectedCommonIdx)
            segBar.onSelect = { [weak self] idx in
                self?.onSelectCommonPeriod?(idx)
            }
            segBar.onDismiss = { [weak self] in
                self?.onDismiss?()
            }
            let segWrap = NSView()
            segWrap.translatesAutoresizingMaskIntoConstraints = false
            segWrap.addSubview(segBar)
            NSLayoutConstraint.activate([
                segBar.leadingAnchor.constraint(equalTo: segWrap.leadingAnchor, constant: 4),
                segBar.trailingAnchor.constraint(equalTo: segWrap.trailingAnchor, constant: -4),
                segBar.topAnchor.constraint(equalTo: segWrap.topAnchor, constant: 1),
                segBar.bottomAnchor.constraint(equalTo: segWrap.bottomAnchor, constant: -2)
            ])
            leftStack.addArrangedSubview(segWrap)
            fillWidth(segWrap, in: leftStack)

            let commonSep = divider()
            leftStack.addArrangedSubview(commonSep)
            fillWidth(commonSep, in: leftStack)
            leftStack.setCustomSpacing(5, after: commonSep)
        }

        let quotaHeaderWrap = makeSectionHeader(L10n.t("usage.custom.section.quota_cycles"))
        leftStack.addArrangedSubview(quotaHeaderWrap)
        fillWidth(quotaHeaderWrap, in: leftStack)

        for opt in cycleOptions {
            let row = UsageCustomPopoverRow(
                title: opt.menuTitle,
                subtitle: nil,
                meta: opt.metaText,
                enabled: opt.isAvailable,
                selected: summaryMode == .cycle && opt.isAvailable && opt.id == activeCycleId,
                accessibilityDetail: opt.subtitle
            )
            if !opt.subtitle.isEmpty {
                row.toolTip = opt.subtitle
            }
            row.onActivate = { [weak self] in
                self?.onSelectCycle?(opt)
            }
            row.onDismiss = { [weak self] in
                self?.onDismiss?()
            }
            leftStack.addArrangedSubview(row)
            fillWidth(row, in: leftStack)
        }

        let sep = divider()
        leftStack.addArrangedSubview(sep)
        fillWidth(sep, in: leftStack)
        leftStack.setCustomSpacing(5, after: sep)

        let presetHeaderWrap = makeSectionHeader(L10n.t("usage.custom.section.calendar_presets"))
        leftStack.addArrangedSubview(presetHeaderWrap)
        fillWidth(presetHeaderWrap, in: leftStack)

        let presetSpecs: [(UsagePage.CustomDatePreset, String)] = [
            (.thisWeek, L10n.t("usage.custom.preset.this_week")),
            (.lastWeek, L10n.t("usage.custom.preset.last_week")),
            (.thisMonth, L10n.t("usage.custom.preset.this_month")),
            (.lastMonth, L10n.t("usage.custom.preset.last_month")),
            (.thisYear, L10n.t("usage.custom.preset.this_year"))
        ]
        for (preset, label) in presetSpecs {
            let isSel = (summaryMode == .preset && activeCalendarPreset == preset)
            let rangePreview = Self.presetRangePreview(for: preset, calendar: calendar)
            let row = UsageCustomPopoverRow(
                title: label,
                meta: rangePreview,
                selected: isSel,
                secondaryPreset: true
            )
            row.onActivate = { [weak self] in
                self?.onSelectPreset?(preset)
            }
            row.onDismiss = { [weak self] in
                self?.onDismiss?()
            }
            leftStack.addArrangedSubview(row)
            fillWidth(row, in: leftStack)
        }
    }

    private static func presetRangePreview(for preset: UsagePage.CustomDatePreset, calendar: Calendar) -> String {
        let range = UsagePage.presetDateRange(preset, firstWeekday: calendar.firstWeekday)
        let s = range.start
        let e = range.end
        let sShort = s.count >= 10 ? String(s.suffix(5)) : s
        let eShort = e.count >= 10 ? String(e.suffix(5)) : e
        return "\(sShort)–\(eShort)"
    }

    private func syncPreferredPopoverSize() {
        view.layoutSubtreeIfNeeded()
        let fit = view.fittingSize
        if fit.width > 0 && fit.height > 0 {
            let target = NSSize(width: max(550, ceil(fit.width)), height: ceil(fit.height))
            if abs(preferredContentSize.width - target.width) > 0.5 || abs(preferredContentSize.height - target.height) > 0.5 {
                preferredContentSize = target
            }
        }
    }

    private func focusActiveCalendarGrid() {
        let target: NSView = pickerMode == .days ? gridView : monthYearGridView
        view.window?.makeFirstResponder(target)
    }

    private func refreshRightPane(preserveFocusedItem: Bool = false) {
        let activeCycle = summaryMode == .cycle
            ? activeCycleId.flatMap { id in cycleOptions.first(where: { $0.id == id && $0.isAvailable }) }
            : nil
        let isAllCommon = (summaryMode == .common && activeCommonPeriodIndex == 3)
        let isCustomMode = (summaryMode == .custom)

        rightTitleLabel.stringValue = L10n.t("usage.custom.section.selected_range")
        cycleInfoBox.isHidden = false
        dayBadge.tint = Design.blue

        startPillBtn.title = isAllCommon ? "—" : draftStartDate
        endPillBtn.title = isAllCommon ? "—" : draftEndDate
        startPillBtn.isFocusedEnd = isCustomMode && pickingStart
        endPillBtn.isFocusedEnd = isCustomMode && !pickingStart
        startPillBtn.isDimmedByCycle = !isCustomMode
        endPillBtn.isDimmedByCycle = !isCustomMode
        startPillBtn.needsDisplay = true
        endPillBtn.needsDisplay = true

        let startD = isAllCommon ? nil : UsagePage.parseIsoDay(draftStartDate)
        let endD = isAllCommon ? nil : UsagePage.parseIsoDay(draftEndDate)
        var isValid = false
        var daysCount = 0
        if isAllCommon {
            isValid = true
            errorLabel.isHidden = true
        } else if let s = startD, let e = endD, draftStartDate <= draftEndDate {
            let sDay = calendar.startOfDay(for: s)
            let eDay = calendar.startOfDay(for: e)
            let diff = calendar.dateComponents([.day], from: sDay, to: eDay).day ?? 0
            daysCount = max(1, diff + 1)
            if daysCount <= UsagePage.maxCustomDateRangeDays {
                isValid = true
                errorLabel.isHidden = true
            } else {
                errorLabel.stringValue = L10n.t("usage.custom.range_too_large", ["max": UsagePage.maxCustomDateRangeDays])
                errorLabel.isHidden = false
            }
        } else {
            errorLabel.stringValue = L10n.t("usage.custom.invalid_range")
            errorLabel.isHidden = false
        }

        let daysBadgeText = daysCount == 1
            ? L10n.t("usage.custom.single_day")
            : L10n.t("usage.custom.days_count", ["days": daysCount])

        if let cyc = activeCycle {
            dayBadge.title = cyc.window == "5h"
                ? L10n.t("usage.custom.cycle.duration_5h")
                : L10n.t("usage.custom.cycle.duration_7d")
            dayBadge.isHidden = false
            cycleInfoTitleLabel.stringValue = cyc.menuTitle
            cycleInfoMetricLabel.stringValue = cyc.remainingPct.map {
                L10n.t("usage.custom.cycle.remaining_pct", ["pct": $0])
            } ?? ""
            cycleInfoRangeLabel.stringValue = cyc.rangeSummaryText
            cycleInfoNoteLabel.stringValue = cyc.countdownText
        } else if summaryMode == .common, let idx = activeCommonPeriodIndex, (0...3).contains(idx) {
            let periodKeys = ["today", "7d", "30d", "all"]
            let pKey = periodKeys[idx]
            dayBadge.title = L10n.t("usage.custom.badge.common")
            dayBadge.isHidden = false
            cycleInfoTitleLabel.stringValue = L10n.t("usage.period.\(pKey)")
            if idx == 3 {
                cycleInfoMetricLabel.stringValue = L10n.t("usage.custom.summary.all_history_badge")
                cycleInfoRangeLabel.stringValue = L10n.t("usage.custom.summary.all_history_range")
                cycleInfoNoteLabel.stringValue = L10n.t("usage.custom.summary.all_history_note")
            } else {
                cycleInfoMetricLabel.stringValue = daysBadgeText
                cycleInfoRangeLabel.stringValue = Self.formatDayWindow(start: draftStartDate, end: draftEndDate)
                cycleInfoNoteLabel.stringValue = L10n.t(idx == 0 ? "usage.custom.summary.full_day" : "usage.custom.summary.inclusive")
            }
        } else if summaryMode == .preset, let preset = activeCalendarPreset {
            dayBadge.title = L10n.t("usage.custom.badge.preset")
            dayBadge.isHidden = false
            cycleInfoTitleLabel.stringValue = Self.presetTitle(preset)
            cycleInfoMetricLabel.stringValue = isValid ? daysBadgeText : ""
            cycleInfoRangeLabel.stringValue = Self.formatDayWindow(start: draftStartDate, end: draftEndDate)
            cycleInfoNoteLabel.stringValue = Self.presetSummaryNote(preset)
        } else {
            dayBadge.title = L10n.t("usage.custom.badge.custom")
            dayBadge.isHidden = false
            cycleInfoTitleLabel.stringValue = L10n.t("usage.custom.section.date_range")
            if isValid {
                let pending = isCustomDraftModified || draftStartDate != initialStartDate || draftEndDate != initialEndDate
                cycleInfoMetricLabel.stringValue = daysBadgeText
                cycleInfoRangeLabel.stringValue = Self.formatDayWindow(start: draftStartDate, end: draftEndDate)
                cycleInfoNoteLabel.stringValue = L10n.t(pending ? "usage.custom.summary.pending_apply" : "usage.custom.summary.inclusive")
            } else {
                cycleInfoMetricLabel.stringValue = ""
                cycleInfoRangeLabel.stringValue = L10n.t("usage.custom.summary.invalid_range")
                cycleInfoNoteLabel.stringValue = ""
            }
        }

        applyButton.isEnabled = !isAllCommon && isValid

        let isEn = L10n.shared.isEnglish
        let dispYear = calendar.component(.year, from: displayedMonthStart)
        switch pickerMode {
        case .days:
            monthTitleButton.title = isEn
                ? Self.monthFormatterEn.string(from: displayedMonthStart)
                : Self.monthFormatterZh.string(from: displayedMonthStart)
            prevMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.prev_month"))
            nextMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.next_month"))
            monthTitleButton.setAccessibilityHelp(L10n.t("usage.custom.pick_month_year"))
        case .months:
            monthTitleButton.title = isEn ? "\(dispYear)" : "\(dispYear) 年"
            prevMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.prev_year"))
            nextMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.next_year"))
            monthTitleButton.setAccessibilityHelp(L10n.t("usage.custom.pick_year"))
        case .years:
            monthTitleButton.title = "\(yearPageStart) – \(yearPageStart + 11)"
            prevMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.prev_years"))
            nextMonthBtn.setAccessibilityLabel(L10n.t("usage.custom.next_years"))
            monthTitleButton.setAccessibilityHelp(L10n.t("usage.custom.back_to_months"))
        }
        monthTitleButton.pickerMode = pickerMode

        let showDays = pickerMode == .days
        dayBodyStack.isHidden = !showDays
        monthYearGridView.isHidden = showDays

        let selectedDate = (pickingStart ? startD : endD) ?? Date()
        if showDays {
            gridView.configure(
                monthStart: displayedMonthStart,
                selectedDate: selectedDate,
                minDate: nil,
                maxDate: nil,
                rangeStartDate: startD,
                rangeEndDate: endD,
                pickerRole: pickingStart ? .rangeStart : .rangeEnd,
                isInvalid: !isValid,
                preserveFocusedDate: preserveFocusedItem,
                showsSelection: !isAllCommon
            )
        } else {
            monthYearGridView.configure(
                mode: pickerMode,
                monthStart: displayedMonthStart,
                yearPageStart: yearPageStart,
                selectedDate: selectedDate,
                minDate: nil,
                maxDate: nil,
                rangeStartDate: startD,
                rangeEndDate: endD,
                isInvalid: !isValid,
                showsSelection: !isAllCommon,
                preserveFocusedItem: preserveFocusedItem
            )
        }
        syncPreferredPopoverSize()
    }

    private func transitionToCustomDraftIfAll() {
        if summaryMode == .common && activeCommonPeriodIndex == 3 {
            let todayIso = UsagePage.isoDayString(from: Date())
            draftStartDate = initialStartDate.isEmpty ? todayIso : initialStartDate
            draftEndDate = initialEndDate.isEmpty ? todayIso : initialEndDate
        }
    }

    private func handleCalendarDatePick(_ date: Date) {
        let iso = UsagePage.isoDayString(from: date)
        let wasAll = (summaryMode == .common && activeCommonPeriodIndex == 3)
        if wasAll || pickingStart {
            draftStartDate = iso
            if wasAll || draftEndDate < iso {
                draftEndDate = iso
            }
            pickingStart = false
        } else {
            if iso < draftStartDate {
                draftEndDate = draftStartDate
                draftStartDate = iso
            } else {
                draftEndDate = iso
            }
            pickingStart = true
        }
        pickerMode = .days
        summaryMode = .custom
        isCustomDraftModified = true
        activeCycleId = nil
        activeCalendarPreset = nil
        activeCommonPeriodIndex = nil
        let comps = calendar.dateComponents([.year, .month], from: date)
        if let mStart = calendar.date(from: comps) {
            displayedMonthStart = mStart
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: comps.year ?? 2026)
        }
        rebuildLeftList()
        refreshRightPane()
    }

    func setPickerMode(_ nextMode: DesignCalendarPickerMode, focusGrid: Bool = false) {
        if nextMode == .years && pickerMode != .years {
            let y = calendar.component(.year, from: displayedMonthStart)
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: y)
        }
        pickerMode = nextMode
        refreshRightPane()
        if focusGrid {
            focusActiveCalendarGrid()
        }
    }

    func selectMonth(year: Int, month: Int, focusGrid: Bool = false) {
        var comps = DateComponents()
        comps.year = year
        comps.month = month
        comps.day = 1
        comps.hour = 12
        if let mStart = calendar.date(from: comps) {
            displayedMonthStart = mStart
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: year)
        }
        setPickerMode(.days, focusGrid: focusGrid)
    }

    func selectYear(_ year: Int, focusGrid: Bool = false) {
        let curMonth = calendar.component(.month, from: displayedMonthStart)
        var comps = DateComponents()
        comps.year = year
        comps.month = curMonth
        comps.day = 1
        comps.hour = 12
        if let mStart = calendar.date(from: comps) {
            displayedMonthStart = mStart
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: year)
        }
        setPickerMode(.months, focusGrid: focusGrid)
    }

    private func stepMonth(by delta: Int, preserveFocusedItem: Bool = false) {
        if let next = calendar.date(byAdding: .month, value: delta, to: displayedMonthStart) {
            displayedMonthStart = next
            yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(
                for: calendar.component(.year, from: next)
            )
            refreshRightPane(preserveFocusedItem: preserveFocusedItem)
        }
    }

    private func stepByCurrentMode(by delta: Int, preserveFocusedItem: Bool = false) {
        switch pickerMode {
        case .days:
            stepMonth(by: delta, preserveFocusedItem: preserveFocusedItem)
        case .months:
            stepMonth(by: delta * 12, preserveFocusedItem: preserveFocusedItem)
        case .years:
            yearPageStart += delta * 12
            refreshRightPane(preserveFocusedItem: preserveFocusedItem)
        }
    }

    @objc func togglePickerMode() {
        switch pickerMode {
        case .days:
            setPickerMode(.months, focusGrid: true)
        case .months:
            setPickerMode(.years, focusGrid: true)
        case .years:
            setPickerMode(.months, focusGrid: true)
        }
    }

    @objc private func focusStartPicker() {
        transitionToCustomDraftIfAll()
        pickerMode = .days
        pickingStart = true
        summaryMode = .custom
        isCustomDraftModified = true
        activeCycleId = nil
        activeCalendarPreset = nil
        activeCommonPeriodIndex = nil
        if let s = UsagePage.parseIsoDay(draftStartDate) {
            let comps = calendar.dateComponents([.year, .month], from: s)
            if let mStart = calendar.date(from: comps) {
                displayedMonthStart = mStart
                yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: comps.year ?? 2026)
            }
        }
        rebuildLeftList()
        refreshRightPane()
    }

    @objc private func focusEndPicker() {
        transitionToCustomDraftIfAll()
        pickerMode = .days
        pickingStart = false
        summaryMode = .custom
        isCustomDraftModified = true
        activeCycleId = nil
        activeCalendarPreset = nil
        activeCommonPeriodIndex = nil
        if let e = UsagePage.parseIsoDay(draftEndDate) {
            let comps = calendar.dateComponents([.year, .month], from: e)
            if let mStart = calendar.date(from: comps) {
                displayedMonthStart = mStart
                yearPageStart = DesignCalendarMonthYearGridView.yearPageStart(for: comps.year ?? 2026)
            }
        }
        rebuildLeftList()
        refreshRightPane()
    }

    @objc func prevMonth() { stepByCurrentMode(by: -1) }
    @objc func nextMonth() { stepByCurrentMode(by: 1) }

    @objc private func pickToday() {
        pickerMode = .days
        handleCalendarDatePick(Date())
    }

    @objc private func applyDateRange() {
        guard applyButton.isEnabled else { return }
        onApplyDates?(draftStartDate, draftEndDate)
    }
}
