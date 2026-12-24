import Cocoa

/// Shared presentation layer for the backend quota contract.
///
/// The backend passes `familyWindows` / `argonStatus` / `carbonStatus` / `standaloneModels` /
/// `quotaWarnings` / `refreshState` at the top level of account cards and dashboard accounts.
/// Fractions are 0...1 and are converted to percent only here. Legacy percent fields remain a
/// fallback for older fixtures, but a legacy weekly value is never relabelled as a 5-hour value.
enum QuotaPresentation {
    static var staleResetText: String {
        L10n.t("quota.stale_data", fallback: "数据已过期")
    }
    static var overdueResetText: String {
        L10n.t("quota.countdown.overdue", fallback: L10n.shared.isEnglish ? "Reset overdue" : "重置时间已过")
    }
    static let isoFormatterWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    static let isoFormatterStandard: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()
    static func parseResetDate(_ raw: String?) -> Date? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let d = isoFormatterWithFractional.date(from: trimmed) ?? isoFormatterStandard.date(from: trimmed) {
            return d
        }
        if let ts = Double(trimmed), ts.isFinite, ts > 0 {
            return Date(timeIntervalSince1970: ts < 1e11 ? ts : ts / 1000.0)
        }
        return nil
    }
    static func formatLocalCountdown(to resetDate: Date, now: Date = Date()) -> String {
        let diff = resetDate.timeIntervalSince(now)
        if diff <= 0 {
            return overdueResetText
        }
        if diff <= 60 {
            return L10n.t("quota.countdown.soon", fallback: L10n.shared.isEnglish ? "Resetting soon" : "即将重置")
        }
        let totalMin = Int(floor(diff / 60.0))
        let days = totalMin / (24 * 60)
        let hours = (totalMin % (24 * 60)) / 60
        let mins = totalMin % 60
        if days > 0 {
            return L10n.t(
                "quota.countdown.days_hours",
                ["days": days, "hours": hours],
                fallback: L10n.shared.isEnglish ? "Resets in \(days)d \(hours)h" : "\(days)天 \(hours)小时后重置"
            )
        }
        if hours > 0 {
            return L10n.t(
                "quota.countdown.hours_mins",
                ["hours": hours, "mins": mins],
                fallback: L10n.shared.isEnglish ? "Resets in \(hours)h \(mins)m" : "\(hours)小时 \(mins)分后重置"
            )
        }
        return L10n.t(
            "quota.countdown.mins",
            ["mins": mins],
            fallback: L10n.shared.isEnglish ? "Resets in \(mins)m" : "\(mins)分钟后重置"
        )
    }
    static let orchestratorDisplayRegex = try? NSRegularExpression(
        pattern: "^orchestrator(?:[-_].+|\\s*\\([^)]*\\)|\\s+.+)?$",
        options: [.caseInsensitive]
    )
    static let geminiVersionedNameRegex = try? NSRegularExpression(
        pattern: "^gemini\\s+[0-9]+(?:\\.[0-9]+)?\\s+(.+)$",
        options: [.caseInsensitive]
    )
    static let groupMemberListRegex = try? NSRegularExpression(
        pattern: "models?\\s+(?:within|in)\\s+this\\s+group\\s*:\\s*([^\\n\\r]+)",
        options: [.caseInsensitive]
    )
    static let genericGeminiTierTokens: Set<String> = [
        "pro", "flash", "ultra", "nano", "lite", "default", "exp", "preview", "trial"
    ]

    /// Recognizes Antigravity orchestrator meta-models (e.g. `gemini-pro-coordinator`,
    /// `gemini-pro-orchestrator`, `gemini-pro-orchestrator-*`, `Orchestrator (Neon)`).
    /// These are composite agent modes, never independent quota pools.
    static func isOrchestratorMetaModel(id: String? = nil, displayName: String? = nil) -> Bool {
        if let rawId = id?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !rawId.isEmpty {
            if rawId == "gemini-pro-coordinator"
                || rawId == "gemini-pro-orchestrator"
                || rawId.hasPrefix("gemini-pro-orchestrator-") {
                return true
            }
            if let regex = orchestratorDisplayRegex,
               regex.firstMatch(in: rawId, range: NSRange(location: 0, length: (rawId as NSString).length)) != nil {
                return true
            }
        }
        if let rawDisplay = displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !rawDisplay.isEmpty {
            if let regex = orchestratorDisplayRegex,
               regex.firstMatch(in: rawDisplay, range: NSRange(location: 0, length: (rawDisplay as NSString).length)) != nil {
                return true
            }
        }
        return false
    }

    struct Window {
        var percentage: Int?
        var known: Bool
        var stale: Bool
        var resetCountdown: String
        var resetTime: String? = nil
        var observedAt: Double?
        var source: String
        var unknownReason: String
        var standbyMode: String? = nil

        var resetDate: Date? { QuotaPresentation.parseResetDate(resetTime) }
        func isResetOverdue(at now: Date = Date()) -> Bool {
            if let resetDate, resetDate <= now { return true }
            let trimmed = resetCountdown.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed == "重置时间已过" || trimmed == "已过" || trimmed.localizedCaseInsensitiveContains("overdue")
        }
        var resetText: String {
            if known && stale { return resetCountdown.isEmpty ? staleResetText : "\(staleResetText) · \(resetCountdown)" }
            if known { return resetCountdown }
            return ""
        }
        var placeholder: String {
            if stale && !known { return L10n.t("quota.stale", fallback: "已过期") }
            if unknownReason.contains("失败") || unknownReason.localizedCaseInsensitiveContains("fail") {
                return L10n.t("quota.read_failed", fallback: "读取失败")
            }
            return L10n.t("common.unknown", fallback: "未知")
        }
    }

    struct GroupWindow {
        var id: String
        var period: String
        var label: String
        var known: Bool
        var remaining: Double?
        var stale: Bool
        var resetCountdown: String
        var resetTime: String? = nil
        var observedAt: Double?
        var source: String
        var unknownReason: String = ""
        var standbyMode: String? = nil

        var resetDate: Date? { QuotaPresentation.parseResetDate(resetTime) }
        func isResetOverdue(at now: Date = Date()) -> Bool {
            if let resetDate, resetDate <= now { return true }
            let trimmed = resetCountdown.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed == "重置时间已过" || trimmed == "已过" || trimmed.localizedCaseInsensitiveContains("overdue")
        }
        func effectiveStale(at now: Date = Date()) -> Bool {
            if stale { return true }
            let isStandbySnapshot = standbyMode == "snapshot_cooling" || standbyMode == "snapshot_cooldown_elapsed"
            if !isStandbySnapshot, isResetOverdue(at: now) { return true }
            return false
        }
        func effectiveResetText(at now: Date = Date(), standbyMode: String? = nil, compact: Bool = false) -> String {
            guard percentage != nil else { return "" }
            let resolvedMode = standbyMode ?? self.standbyMode
            if resolvedMode == "snapshot_cooling" || resolvedMode == "snapshot_cooldown_elapsed" {
                if isResetOverdue(at: now) {
                    return compact
                        ? L10n.t("accounts.standby.likely_reset", fallback: L10n.shared.isEnglish ? "Likely reset" : "预计已重置")
                        : L10n.t("accounts.standby.likely_reset_sync", fallback: L10n.shared.isEnglish ? "Likely reset · Syncs on switch" : "预计已重置 · 切换后更新")
                }
                if let resetDate {
                    return QuotaPresentation.formatLocalCountdown(to: resetDate, now: now)
                }
                return resetCountdown
            }
            let isStale = effectiveStale(at: now)
            let countdown: String
            if let resetDate {
                countdown = QuotaPresentation.formatLocalCountdown(to: resetDate, now: now)
            } else {
                countdown = resetCountdown
            }
            if isStale {
                return countdown.isEmpty ? staleResetText : "\(staleResetText) · \(countdown)"
            }
            return countdown
        }

        var percentage: Int? {
            guard known, let remaining, remaining.isFinite else { return nil }
            return Int((min(1, max(0, remaining)) * 100).rounded())
        }

        var localizedLabel: String {
            QuotaPresentation.localizedWindowLabel(period: period, label: label)
        }

        var resetText: String {
            if percentage != nil && stale {
                return resetCountdown.isEmpty ? staleResetText : "\(staleResetText) · \(resetCountdown)"
            }
            if percentage != nil {
                return resetCountdown
            }
            return ""
        }

        var placeholder: String {
            placeholder(availability: "unknown")
        }

        func placeholder(availability: String) -> String {
            if stale && percentage == nil { return L10n.t("quota.stale", fallback: "已过期") }
            if availability == "disabled" { return L10n.t("common.unavailable", fallback: "不可用") }
            if unknownReason.contains("失败") || unknownReason.localizedCaseInsensitiveContains("fail") {
                return L10n.t("quota.read_failed", fallback: "读取失败")
            }
            return L10n.t("common.unknown", fallback: "未知")
        }

        func asWindow() -> Window {
            Window(
                percentage: percentage,
                known: percentage != nil,
                stale: stale,
                resetCountdown: resetCountdown,
                resetTime: resetTime,
                observedAt: observedAt,
                source: source,
                unknownReason: unknownReason.isEmpty ? L10n.t("quota.unknown_reason.api_no_value", fallback: "接口未返回可用数值") : unknownReason
            )
        }
    }

    struct QuotaGroup {
        var key: String
        var displayName: String
        var description: String = ""
        var summaryLabel: String
        var brands: [String]
        var isStandalone: Bool
        var availability: String
        var quotaState: String
        var windows: [GroupWindow]
        var message: String
        var standbyMode: String? = nil

        var primaryWindow: GroupWindow? {
            windows.first(where: { $0.percentage != nil && !$0.stale })
                ?? windows.first(where: { $0.percentage != nil })
                ?? windows.first
        }

        var primaryPercentage: Int? {
            windows.first(where: { $0.percentage != nil && !$0.stale })?.percentage
                ?? windows.first(where: { $0.percentage != nil })?.percentage
        }

        enum CompactSeverity: String, Equatable {
            case normal
            case warning
            case danger
            case stale
        }

        struct CompactWindowSummary: Equatable {
            let groupKey: String
            let groupLabel: String
            let isStandalone: Bool
            let percentage: Int
            let periodBadge: String?
            let stale: Bool
            let hasOtherStaleWindow: Bool
            let severity: CompactSeverity

            /// Text for host-level compact badges (Overview companion row & MenuPanel SSH row).
            var hostCompactText: String {
                var parts: [String] = []
                if isStandalone, !groupLabel.isEmpty {
                    parts.append(groupLabel)
                }
                if let periodBadge, !periodBadge.isEmpty {
                    parts.append(periodBadge)
                }
                parts.append("\(percentage)%")
                let base = parts.joined(separator: " ")
                if stale {
                    let staleWord = L10n.t("quota.stale", fallback: "已过期")
                    return "\(base) · \(staleWord)"
                }
                return base
            }

            var cacheKey: String {
                "\(groupKey)|\(groupLabel)|\(isStandalone ? 1 : 0)|\(periodBadge ?? "")|\(percentage)|\(stale ? 1 : 0)|\(hasOtherStaleWindow ? 1 : 0)|\(severity.rawValue)"
            }
        }

        /// C01/R02/R03: Tightest (lowest remaining %) window with known quota, preferring fresh over stale windows.
        func tightestWindow(at now: Date = Date()) -> GroupWindow? {
            let knownFresh = windows.filter { $0.percentage != nil && !$0.effectiveStale(at: now) }
            if let minFresh = knownFresh.min(by: { ($0.percentage ?? 101) < ($1.percentage ?? 101) }) {
                return minFresh
            }
            let knownAll = windows.filter { $0.percentage != nil }
            return knownAll.min(by: { ($0.percentage ?? 101) < ($1.percentage ?? 101) })
        }

        static func compactPeriodBadge(for period: String) -> String? {
            switch period.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "5h", "fivehour":
                return "5h"
            case "weekly":
                return L10n.shared.isEnglish ? "Weekly" : "周"
            case "daily", "24h", "day":
                return L10n.shared.isEnglish ? "24h" : "日"
            default:
                return nil
            }
        }

        static func severity(percentage: Int, stale: Bool) -> CompactSeverity {
            if stale { return .stale }
            if percentage <= 10 { return .danger }
            if percentage <= 30 { return .warning }
            return .normal
        }

        func compactSummary(at now: Date = Date()) -> CompactWindowSummary? {
            guard let win = tightestWindow(at: now), let pct = win.percentage else { return nil }
            let clamped = max(0, min(100, pct))
            let badge = Self.compactPeriodBadge(for: win.period)
            let isWinStale = win.effectiveStale(at: now)
            let hasOtherStale = windows.contains { candidate in
                candidate.id != win.id && candidate.effectiveStale(at: now)
            }
            let label = summaryLabel.isEmpty ? displayName : summaryLabel
            return CompactWindowSummary(
                groupKey: key,
                groupLabel: label,
                isStandalone: isStandalone,
                percentage: clamped,
                periodBadge: badge,
                stale: isWinStale,
                hasOtherStaleWindow: hasOtherStale,
                severity: Self.severity(percentage: clamped, stale: isWinStale)
            )
        }

        var isDisplayableGroup: Bool {
            guard isStandalone else { return true }
            let normAvail = availability.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let normState = quotaState.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return normAvail != "disabled" && !(normState == "not_reported" && primaryPercentage == nil)
        }

        func barTitle(for window: GroupWindow) -> String {
            let name = displayName.isEmpty ? (summaryLabel.isEmpty ? key : summaryLabel) : displayName
            if !isStandalone {
                return "\(name) · \(window.localizedLabel)"
            }
            if windows.count > 1 || window.percentage != nil || quotaState == "known" || quotaState == "stale" {
                switch window.period.lowercased() {
                case "weekly", "5h", "fivehour", "daily", "24h", "day":
                    return L10n.t("quota.model_with_period", ["model": name, "period": window.localizedLabel], fallback: "\(name) · \(window.localizedLabel)")
                default:
                    return name
                }
            }
            return name
        }

        func iconName(for window: GroupWindow) -> String {
            if isStandalone { return "hexagon" }
            if window.period == "weekly" || window.id == "weekly" { return "calendar" }
            if window.period == "daily" || window.id == "daily" { return "clock" }
            if key == "claude" { return "hourglass" }
            return "bolt.fill"
        }
    }

    struct Argon {
        var key: String = "argon"
        var modelName: String = ModelDisplayName.name("gemini-4-argon")
        var availability: String   // available | disabled | unknown
        var quotaState: String     // known | not_reported | stale
        var period: String?        // 5h | daily | weekly | unspecified | nil
        var remaining: Double?     // fraction 0...1
        var resetCountdown: String
        var resetTime: String? = nil
        var message: String
        var observedAt: Double?
        var source: String?
        var mode: String = ""
        var pooledInFamily: String = ""

        var percentage: Int? {
            guard ["known", "stale"].contains(quotaState), let remaining, remaining.isFinite else { return nil }
            return Int((min(1, max(0, remaining)) * 100).rounded())
        }
        var stale: Bool { quotaState == "stale" }
        var isDisplayableStandalone: Bool {
            mode != "unified"
                && availability != "disabled"
                && !(quotaState == "not_reported" && percentage == nil)
        }
        var periodLabel: String {
            switch period {
            case "5h": return L10n.t("common.period.5h", fallback: "5 小时")
            case "weekly": return L10n.t("common.period.weekly", fallback: "每周")
            case "daily": return L10n.t("common.period.daily", fallback: L10n.shared.isEnglish ? "Daily" : "每日")
            case "unspecified": return L10n.t("quota.model_quota", fallback: "模型配额")
            default: return ""
            }
        }
        var title: String {
            if (quotaState == "known" || quotaState == "stale") && percentage != nil {
                switch period {
                case "weekly":
                    return L10n.t("quota.model_with_period", ["model": modelName, "period": L10n.t("common.period.weekly", fallback: "每周")], fallback: "\(modelName) · 每周")
                case "5h":
                    return L10n.t("quota.model_with_period", ["model": modelName, "period": L10n.t("common.period.5h", fallback: "5 小时")], fallback: "\(modelName) · 5 小时")
                case "daily":
                    return L10n.t("quota.model_with_period", ["model": modelName, "period": L10n.t("common.period.daily", fallback: L10n.shared.isEnglish ? "Daily" : "每日")], fallback: "\(modelName) · 每日")
                case "unspecified": return modelName
                default: return modelName
                }
            }
            return modelName
        }
        var placeholder: String {
            if stale { return L10n.t("quota.stale", fallback: "已过期") }
            switch availability {
            case "disabled": return L10n.t("common.unavailable", fallback: "不可用")
            case "available": return L10n.t("quota.unknown", fallback: "配额未知")
            default: return L10n.t("common.unknown", fallback: "未知")
            }
        }
        var resetText: String {
            if stale {
                let base = resetCountdown.isEmpty ? "" : "\(resetCountdown) · "
                return base + staleResetText
            }
            if quotaState == "known" {
                return resetCountdown
            }
            switch availability {
            case "disabled": return ""
            case "available": return L10n.t("quota.unknown", fallback: "配额未知")
            default: return L10n.t("quota.unknown", fallback: "配额未知")
            }
        }
    }

    struct Contract {
        var hasContract = false
        var quotaGroups: [QuotaGroup] = []
        var synthesizedGroups: [QuotaGroup] = []
        var gemini5h: Window?
        var geminiWeekly: Window?
        var claude5h: Window?
        var claudeWeekly: Window?
        var geminiModel: Window?
        var claudeModel: Window?
        var argon: Argon?
        var carbon: Argon?
        var standaloneModels: [Argon] = []
        var quotaWarnings: [String] = []
        var quotaWarningCodes: [String] = []
        var refreshComplete: Bool?
        var refreshMessage = ""
        var standbyMode: String? = nil
        var geminiPrimary: PrimaryWindow { primaryWindow(gemini5h, model: geminiModel) }
        var claudePrimary: PrimaryWindow { primaryWindow(claude5h, model: claudeModel) }
        var displayGroups: [QuotaGroup] {
            let groups = !quotaGroups.isEmpty ? quotaGroups : synthesizedGroups
            return groups.filter(\.isDisplayableGroup)
        }
        var coreGroups: [QuotaGroup] {
            displayGroups.filter { !$0.isStandalone }
        }
        var standaloneGroups: [QuotaGroup] {
            displayGroups.filter { $0.isStandalone }
        }
        /// R01/R02/R03: Single authoritative host-level compact summary shared across Overview and MenuPanel.
        func tightestHostQuotaSummary(at now: Date = Date()) -> QuotaGroup.CompactWindowSummary? {
            let candidates = displayGroups.compactMap { $0.compactSummary(at: now) }
            let fresh = candidates.filter { !$0.stale }
            if let minFresh = fresh.min(by: { $0.percentage < $1.percentage }) {
                return minFresh
            }
            return candidates.min(by: { $0.percentage < $1.percentage })
        }
        /// 是否实际获取到后端上报的配额（区别于空载荷时由 synthesizedGroups 生成的全「未知」占位分组）
        var hasReportedQuota: Bool {
            !quotaGroups.isEmpty || displayGroups.contains { group in
                group.windows.contains { $0.known }
            }
        }
        /// Extra standalone models beyond Argon and Carbon (automatically detected new models/groups)
        var extraStandaloneModels: [Argon] {
            standaloneModels.filter { $0.key != "argon" && $0.key != "carbon" }
        }
        func overdueResetSignature(at now: Date = Date()) -> String {
            var parts: [String] = []
            for grp in displayGroups {
                for win in grp.windows where win.known && win.isResetOverdue(at: now) {
                    parts.append("\(grp.key):\(win.period):\(win.resetTime ?? win.resetCountdown)")
                }
            }
            if parts.isEmpty {
                for (name, win) in [("g5h", gemini5h), ("gw", geminiWeekly), ("c5h", claude5h), ("cw", claudeWeekly)] {
                    if let win, win.known && win.isResetOverdue(at: now) {
                        parts.append("\(name):\(win.resetTime ?? win.resetCountdown)")
                    }
                }
            }
            return parts.joined(separator: "|")
        }
        func hasOverdueKnownWindow(at now: Date = Date()) -> Bool {
            !overdueResetSignature(at: now).isEmpty
        }
    }

    struct PrimaryWindow {
        var window: Window?
        var label: String
    }

    static func primaryWindow(_ fiveHour: Window?, model: Window?) -> PrimaryWindow {
        if let fiveHour, fiveHour.known && !fiveHour.stale { return PrimaryWindow(window: fiveHour, label: L10n.t("common.period.5h", fallback: "5 小时")) }
        if let model, model.known && (!model.stale || fiveHour?.known != true) {
            return PrimaryWindow(window: model, label: L10n.t("quota.model_quota", fallback: "模型配额"))
        }
        return PrimaryWindow(window: fiveHour, label: L10n.t("common.period.5h", fallback: "5 小时"))
    }

    // MARK: - Parsing

    static func dict(_ any: Any?) -> [String: Any]? { any as? [String: Any] }

    static func number(_ any: Any?) -> Double? {
        if let n = any as? NSNumber { return n.doubleValue }
        if let d = any as? Double { return d }
        if let i = any as? Int { return Double(i) }
        if let s = any as? String, let d = Double(s) { return d }
        return nil
    }

    static func boolValue(_ any: Any?) -> Bool? {
        if let b = any as? Bool { return b }
        if let n = any as? NSNumber { return n.boolValue }
        return nil
    }

    static func text(_ any: Any?) -> String {
        (any as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    /// Backend contract fractions are 0...1. Anything outside the range is rejected (no fake 100%).
    static func fraction(_ any: Any?) -> Double? {
        guard let value = number(any), value.isFinite, value >= 0, value <= 1 else { return nil }
        return value
    }

    static func percent(_ fraction: Double?) -> Int? {
        guard let fraction, fraction.isFinite else { return nil }
        return Int((min(1, max(0, fraction)) * 100).rounded())
    }

    static func fallbackWindow(percentValue: Int?, countdown: String, unknownReason: String) -> Window? {
        guard let percentValue else { return nil }
        return Window(percentage: max(0, min(100, percentValue)), known: true, stale: false,
                      resetCountdown: countdown, observedAt: nil, source: "legacy", unknownReason: unknownReason)
    }

    static func localizedWindowLabel(period: String, label: String) -> String {
        switch period.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "5h", "fivehour":
            return L10n.t("common.period.5h", fallback: "5 小时")
        case "weekly":
            return L10n.t("common.period.weekly", fallback: "每周")
        case "daily", "day", "24h":
            return L10n.t("common.period.daily", fallback: L10n.shared.isEnglish ? "Daily" : "每日")
        case "unspecified":
            return L10n.t("quota.model_quota", fallback: "模型配额")
        default:
            let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
            switch trimmed {
            case "", "周期未知", "Unknown Cycle", "unspecified":
                return L10n.t("quota.model_quota", fallback: "模型配额")
            case "5小时", "5 小时", "5 Hours", "5h":
                return L10n.t("common.period.5h", fallback: "5 小时")
            case "每周", "Weekly":
                return L10n.t("common.period.weekly", fallback: "每周")
            case "每日", "Daily":
                return L10n.t("common.period.daily", fallback: L10n.shared.isEnglish ? "Daily" : "每日")
            case "模型配额", "Model Quota":
                return L10n.t("quota.model_quota", fallback: "模型配额")
            default:
                return trimmed
            }
        }
    }

    static func inferredBrands(for title: String) -> [String] {
        let lower = title.lowercased()
        if lower.contains("claude") && (lower.contains("gpt") || lower.contains("openai")) { return ["claude", "openai"] }
        if lower.contains("gemini") || lower.contains("orchestrator") || lower.contains("argon") || lower.contains("carbon") || lower.contains("neon") || lower.contains("hydrogen") || lower.contains("helium") { return ["gemini"] }
        if lower.contains("claude") { return ["claude"] }
        if lower.contains("gpt") || lower.contains("openai") || lower.range(of: "(?:^|\\b)o[1-9](?:$|[-_\\s])", options: .regularExpression) != nil { return ["openai"] }
        return []
    }

    static func normalizeBrands(_ rawBrands: [String], fallbackTitle: String, key: String) -> [String] {
        var normalized: [String] = []
        for brand in rawBrands {
            let lower = brand.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let mapped: [String]
            switch lower {
            case "gemini":
                mapped = ["gemini"]
            case "claude":
                mapped = ["claude"]
            case "gpt", "openai":
                mapped = ["openai"]
            default:
                mapped = inferredBrands(for: lower)
            }
            for item in mapped where !normalized.contains(item) {
                normalized.append(item)
            }
        }
        if !normalized.isEmpty { return normalized }
        return inferredBrands(for: "\(key) \(fallbackTitle)")
    }

    static func shortSummaryLabel(key: String, displayName: String) -> String {
        switch key.lowercased() {
        case "gemini": return "Gemini"
        case "claude", "claude_gpt":
            let trimmed = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "Claude/GPT" : trimmed
        case "argon": return "Argon"
        case "carbon": return "Carbon"
        default:
            let trimmed = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? key : trimmed
        }
    }

    static func inferredThirdPartyIdentity(from rawModels: [[String: Any]]) -> (displayName: String, brands: [String])? {
        var candidates: [[String: Any]] = []
        for m in rawModels {
            let rawId = (m["model_id"] as? String ?? (m["id"] as? String ?? (m["name"] as? String ?? ""))).trimmingCharacters(in: .whitespacesAndNewlines)
            let displayName = (m["display_name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if isOrchestratorMetaModel(id: rawId, displayName: displayName) { continue }
            let family = ((m["family"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let hay = "\(rawId) \(displayName)".lowercased()
            let isThirdParty = family == "claude" || family == "openai" || family == "3p"
                || (family.isEmpty && (hay.contains("claude") || hay.contains("anthropic") || hay.contains("gpt") || hay.contains("openai")))
            if isThirdParty {
                candidates.append(m)
            }
        }
        guard !candidates.isEmpty else { return nil }
        let active = candidates.filter {
            let rawId = ($0["model_id"] as? String ?? ($0["id"] as? String ?? ($0["name"] as? String ?? ""))).lowercased()
            return ($0["disabled"] as? Bool) != true && !rawId.contains("disabled")
        }
        let effective = active.isEmpty ? candidates : active
        var hasClaude = false
        var hasOpenAI = false
        for m in effective {
            let rawId = (m["model_id"] as? String ?? (m["id"] as? String ?? (m["name"] as? String ?? "")))
            let displayName = (m["display_name"] as? String ?? "")
            let hay = "\(rawId) \(displayName)".lowercased()
            if hay.contains("claude") || hay.contains("anthropic") || hay.contains("opus") || hay.contains("sonnet") || hay.contains("haiku") {
                hasClaude = true
            }
            if hay.contains("gpt") || hay.contains("openai") || hay.contains("chatgpt")
                || hay.range(of: "(?:^|[^a-z0-9])o[1-9]\\d*(?:$|[-_\\s])", options: .regularExpression) != nil {
                hasOpenAI = true
            }
        }
        if hasClaude && hasOpenAI { return ("Claude/GPT", ["claude", "openai"]) }
        if hasClaude { return ("Claude", ["claude"]) }
        if hasOpenAI { return ("GPT", ["openai"]) }
        return nil
    }

    static func thirdPartyPoolTitle(for activeAccount: [String: Any]?) -> String {
        guard let activeAccount else { return "Claude/GPT" }
        let parsed = contract(activeAccount)
        if let grp = parsed.displayGroups.first(where: {
            let k = $0.key.lowercased()
            return k == "claude" || k == "claude_gpt"
        }), !grp.displayName.isEmpty {
            return grp.displayName
        }
        let nested = dict(activeAccount["quota"])
        let rawModels = (activeAccount["models"] as? [[String: Any]]) ?? (nested?["models"] as? [[String: Any]]) ?? []
        if let inferred = inferredThirdPartyIdentity(from: rawModels) {
            return inferred.displayName
        }
        return "Claude/GPT"
    }

    static func window(_ raw: Any?, unknownReason: String) -> Window? {
        guard let raw = dict(raw) else { return nil }
        let knownFlag = boolValue(raw["known"]) ?? false
        let remaining = fraction(raw["remaining"])
        let stale = boolValue(raw["stale"]) ?? false
        let countdown = text(raw["resetCountdown"])
        let resetTime = text(raw["resetTime"])
        let observed = number(raw["observedAt"])
        let source = text(raw["source"])
        let percentage = knownFlag ? percent(remaining) : nil
        return Window(percentage: percentage, known: knownFlag && percentage != nil,
                      stale: stale, resetCountdown: countdown, resetTime: resetTime.isEmpty ? nil : resetTime,
                      observedAt: observed, source: source,
                      unknownReason: knownFlag ? L10n.t("quota.unknown_reason.api_no_value", fallback: "接口未返回可用数值") : unknownReason)
    }
}
