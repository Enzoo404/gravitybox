import Cocoa

struct UsageQueryIdentity: Equatable {
    let period: String
    let environmentId: String
    let accountId: String
    let customStartDate: String
    let customEndDate: String
    let customStartSec: Int?
    let customEndExclusiveSec: Int?

    init(
        period: String,
        environmentId: String = "all",
        accountId: String = "all",
        customStartDate: String = "",
        customEndDate: String = "",
        customStartSec: Int? = nil,
        customEndExclusiveSec: Int? = nil
    ) {
        self.period = period
        let trimmedEnv = environmentId.trimmingCharacters(in: .whitespacesAndNewlines)
        self.environmentId = trimmedEnv.isEmpty ? "all" : trimmedEnv
        let trimmedAcc = accountId.trimmingCharacters(in: .whitespacesAndNewlines)
        self.accountId = trimmedAcc.isEmpty ? "all" : trimmedAcc
        self.customStartDate = period == "custom" ? customStartDate.trimmingCharacters(in: .whitespacesAndNewlines) : ""
        self.customEndDate = period == "custom" ? customEndDate.trimmingCharacters(in: .whitespacesAndNewlines) : ""
        if period == "custom", let s = customStartSec, let e = customEndExclusiveSec, e > s {
            self.customStartSec = s
            self.customEndExclusiveSec = e
        } else {
            self.customStartSec = nil
            self.customEndExclusiveSec = nil
        }
    }

    func matches(_ report: [String: Any]) -> Bool {
        guard report["period"] as? String == period else { return false }
        if period == "custom",
           let range = (report["customRange"] as? [String: Any]) ?? (report["custom_range"] as? [String: Any]) {
            if let expectedS = customStartSec, let expectedE = customEndExclusiveSec {
                let rStartSec = (range["startSec"] as? NSNumber)?.intValue ?? (range["start_sec"] as? NSNumber)?.intValue
                let rEndSec = (range["endExclusiveSec"] as? NSNumber)?.intValue ?? (range["end_exclusive_sec"] as? NSNumber)?.intValue
                if let rStartSec, rStartSec != expectedS { return false }
                if let rEndSec, rEndSec != expectedE { return false }
            } else {
                let rStart = ((range["startDate"] as? String) ?? (range["start_date"] as? String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let rEnd = ((range["endDate"] as? String) ?? (range["end_date"] as? String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !rStart.isEmpty && rStart != customStartDate { return false }
                if !rEnd.isEmpty && rEnd != customEndDate { return false }
            }
        }
        let summary = report["summary"] as? [String: Any]
        let rawEnv = (report["selectedEnvironmentId"] as? String)
            ?? (report["selected_environment_id"] as? String)
            ?? (summary?["selectedEnvironmentId"] as? String)
            ?? (summary?["selected_environment_id"] as? String)
            ?? "all"
        let trimmedEnv = rawEnv.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedEnv = trimmedEnv.isEmpty ? "all" : trimmedEnv
        let rawAcc = (report["selectedAccountId"] as? String)
            ?? (report["selected_account_id"] as? String)
            ?? (summary?["selectedAccountId"] as? String)
            ?? (summary?["selected_account_id"] as? String)
            ?? "all"
        let trimmedAcc = rawAcc.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedAcc = trimmedAcc.isEmpty ? "all" : trimmedAcc
        return normalizedEnv == environmentId && normalizedAcc == accountId
    }
}

enum UsageFilterSupport {
    static func extractAvailableEnvironments(from report: [String: Any]) -> [[String: Any]] {
        let summary = report["summary"] as? [String: Any]
        return (report["availableEnvironments"] as? [[String: Any]])
            ?? (report["available_environments"] as? [[String: Any]])
            ?? (summary?["availableEnvironments"] as? [[String: Any]])
            ?? (summary?["available_environments"] as? [[String: Any]])
            ?? []
    }

    static func extractAvailableAccounts(from report: [String: Any]) -> [[String: Any]] {
        let summary = report["summary"] as? [String: Any]
        return (report["availableAccounts"] as? [[String: Any]])
            ?? (report["available_accounts"] as? [[String: Any]])
            ?? (summary?["availableAccounts"] as? [[String: Any]])
            ?? (summary?["available_accounts"] as? [[String: Any]])
            ?? []
    }

    static func extractEnvironmentBreakdown(from report: [String: Any]) -> [String: Any]? {
        let summary = report["summary"] as? [String: Any]
        return (report["environmentBreakdown"] as? [String: Any])
            ?? (report["environment_breakdown"] as? [String: Any])
            ?? (summary?["environmentBreakdown"] as? [String: Any])
            ?? (summary?["environment_breakdown"] as? [String: Any])
    }

    static func hasSshEnvironment(environments: [[String: Any]], breakdown: [String: Any]?, rows: [[String: Any]] = []) -> Bool {
        if environments.contains(where: { item in
            let kind = (item["kind"] as? String) ?? ""
            let id = (item["id"] as? String) ?? ""
            return kind == "ssh" || id.hasPrefix("ssh:")
        }) {
            return true
        }
        if let breakdown {
            if (breakdown["has_ssh_data"] as? Bool == true) || (breakdown["hasSshData"] as? Bool == true) {
                return true
            }
            if intVal(breakdown, "ssh_tokens", fallback: intVal(breakdown, "sshTokens")) > 0 {
                return true
            }
        }
        return rows.contains { row in
            let kind = (row["environment_kind"] as? String) ?? (row["environmentKind"] as? String) ?? ""
            let id = (row["environment_id"] as? String) ?? (row["environmentId"] as? String) ?? ""
            return kind == "ssh" || id.hasPrefix("ssh:")
        }
    }

    static func offlineSshHosts(environments: [[String: Any]], breakdown: [String: Any]?, report: [String: Any] = [:]) -> [String] {
        let summary = report["summary"] as? [String: Any]
        if let explicit = (breakdown?["offline_ssh_hosts"] as? [String])
            ?? (breakdown?["offlineSshHosts"] as? [String])
            ?? (report["offlineSshHosts"] as? [String])
            ?? (report["offline_ssh_hosts"] as? [String])
            ?? (summary?["offlineSshHosts"] as? [String])
            ?? (summary?["offline_ssh_hosts"] as? [String]) {
            return explicit.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        }
        var hosts: [String] = []
        for item in environments {
            let kind = (item["kind"] as? String) ?? ""
            let id = (item["id"] as? String) ?? ""
            guard kind == "ssh" || id.hasPrefix("ssh:") else { continue }
            guard (item["online"] as? Bool) == false else { continue }
            let rawHost = ((item["host_label"] as? String)
                ?? (item["hostLabel"] as? String)
                ?? (item["label"] as? String)
                ?? id).trimmingCharacters(in: .whitespacesAndNewlines)
            let cleaned = strippedSshPrefix(rawHost)
            if !cleaned.isEmpty && !hosts.contains(cleaned) {
                hosts.append(cleaned)
            }
        }
        return hosts
    }

    static func strippedOfflineSuffix(_ raw: String) -> String {
        var result = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for suffix in ["（离线）", " (Offline)", "(Offline)"] {
            if result.hasSuffix(suffix) {
                result = String(result.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return result
    }

    static func strippedSshPrefix(_ raw: String) -> String {
        var trimmed = strippedOfflineSuffix(raw)
        for prefix in ["SSH: ", "SSH · ", "ssh: ", "ssh · ", "ssh:", "host:"] {
            if trimmed.hasPrefix(prefix) {
                trimmed = String(trimmed.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
        }
        return trimmed
    }

    static func cleanedHostLabel(
        from row: [String: Any],
        environments: [[String: Any]] = [],
        canonicalHosts: [CanonicalHostEnvironment] = []
    ) -> String {
        let envId = ((row["environment_id"] as? String) ?? (row["environmentId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawLabel = ((row["environment_label"] as? String) ?? (row["environmentLabel"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !rawLabel.isEmpty {
            let cleaned = strippedSshPrefix(rawLabel)
            if !cleaned.isEmpty { return cleaned }
        }
        if !envId.isEmpty {
            if let live = canonicalHosts.first(where: { $0.environmentId == envId }) {
                return live.hostLabel
            }
            if let envItem = environments.first(where: { ($0["id"] as? String) == envId }) {
                let candidate = ((envItem["host_label"] as? String)
                    ?? (envItem["hostLabel"] as? String)
                    ?? (envItem["label"] as? String)
                    ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let cleaned = strippedSshPrefix(candidate)
                if !cleaned.isEmpty { return cleaned }
            }
            let cleanedId = strippedSshPrefix(envId)
            if !cleanedId.isEmpty { return cleanedId }
        }
        return "SSH"
    }

    static func localSharePercent(environments: [[String: Any]], breakdown: [String: Any]?) -> Int? {
        if let breakdown {
            if breakdown["local_share_pct"] != nil || breakdown["localSharePct"] != nil {
                let rawLocal = doubleVal(breakdown, "local_share_pct", fallback: doubleVal(breakdown, "localSharePct"))
                return max(0, min(100, Int(round(rawLocal))))
            }
            let localTokens = intVal(breakdown, "local_tokens", fallback: intVal(breakdown, "localTokens"))
            let sshTokens = intVal(breakdown, "ssh_tokens", fallback: intVal(breakdown, "sshTokens"))
            let total = localTokens + sshTokens
            if total > 0 {
                return max(0, min(100, Int(round((Double(localTokens) / Double(total)) * 100.0))))
            }
        }
        var localTokens = 0
        var totalEnvTokens = 0
        for env in environments {
            let id = (env["id"] as? String) ?? ""
            let kind = (env["kind"] as? String) ?? ""
            if id == "all" || kind == "all" { continue }
            let tokens = max(0, intVal(env, "total_tokens", fallback: intVal(env, "totalTokens")))
            if id == "local" || kind == "local" {
                localTokens += tokens
            }
            totalEnvTokens += tokens
        }
        guard totalEnvTokens > 0 else { return nil }
        return max(0, min(100, Int(round((Double(localTokens) / Double(totalEnvTokens)) * 100.0))))
    }

    static func sshSharePercentText(
        for environmentId: String,
        environments: [[String: Any]],
        breakdown: [String: Any]?,
        sshCount: Int
    ) -> String? {
        var totalEnvTokens = 0
        var hostTokens: Int?
        for env in environments {
            let id = (env["id"] as? String) ?? ""
            let kind = (env["kind"] as? String) ?? ""
            if id == "all" || kind == "all" { continue }
            let tokens = max(0, intVal(env, "total_tokens", fallback: intVal(env, "totalTokens")))
            totalEnvTokens += tokens
            if id == environmentId {
                hostTokens = tokens
            }
        }
        if totalEnvTokens <= 0, let breakdown {
            let localT = max(0, intVal(breakdown, "local_tokens", fallback: intVal(breakdown, "localTokens")))
            let sshT = max(0, intVal(breakdown, "ssh_tokens", fallback: intVal(breakdown, "sshTokens")))
            totalEnvTokens = localT + sshT
        }
        if let hostTokens, hostTokens > 0, totalEnvTokens > 0 {
            let pct = max(0, min(100, Int(round((Double(hostTokens) / Double(totalEnvTokens)) * 100.0))))
            return pct == 0 ? "<1%" : "\(pct)%"
        }
        if sshCount == 1, let breakdown {
            if breakdown["ssh_share_pct"] != nil || breakdown["sshSharePct"] != nil {
                let rawSsh = doubleVal(breakdown, "ssh_share_pct", fallback: doubleVal(breakdown, "sshSharePct"))
                let pct = max(0, min(100, Int(round(rawSsh))))
                return pct > 0 ? "\(pct)%" : nil
            }
            if let localPct = localSharePercent(environments: environments, breakdown: breakdown) {
                let sshPct = max(0, 100 - localPct)
                return sshPct > 0 ? "\(sshPct)%" : nil
            }
        }
        return nil
    }

    static func environmentShareNote(breakdown: [String: Any]?, selectedEnvironmentId: String) -> String? {
        guard selectedEnvironmentId == "all", let breakdown else { return nil }
        let localTokens = intVal(breakdown, "local_tokens", fallback: intVal(breakdown, "localTokens"))
        let sshTokens = intVal(breakdown, "ssh_tokens", fallback: intVal(breakdown, "sshTokens"))
        let hasSsh = (breakdown["has_ssh_data"] as? Bool) ?? (breakdown["hasSshData"] as? Bool) ?? (sshTokens > 0)
        guard hasSsh else { return nil }
        let hasExplicitPct = breakdown["local_share_pct"] != nil || breakdown["localSharePct"] != nil
        let localPct: Int
        let sshPct: Int
        if hasExplicitPct {
            let rawLocal = doubleVal(breakdown, "local_share_pct", fallback: doubleVal(breakdown, "localSharePct"))
            let clampedLocal = max(0, min(100, Int(round(rawLocal))))
            localPct = clampedLocal
            if breakdown["ssh_share_pct"] != nil || breakdown["sshSharePct"] != nil {
                let rawSsh = doubleVal(breakdown, "ssh_share_pct", fallback: doubleVal(breakdown, "sshSharePct"))
                sshPct = max(0, min(100, Int(round(rawSsh))))
            } else {
                sshPct = 100 - clampedLocal
            }
        } else {
            let total = localTokens + sshTokens
            guard total > 0 else { return nil }
            localPct = max(0, min(100, Int(round((Double(localTokens) / Double(total)) * 100.0))))
            sshPct = 100 - localPct
        }
        guard localTokens + sshTokens > 0 || (localPct + sshPct > 0) else { return nil }
        return L10n.t("usage.env.share_note", ["localPct": localPct, "sshPct": sshPct])
    }

    @discardableResult
    static func syncAccountPopup(
        _ popup: NSPopUpButton,
        accounts: [[String: Any]],
        cachedAccounts: [[String: Any]] = [],
        selectedId: String,
        allTitle: String,
        maxWidth: CGFloat = 220,
        fitsSelectedTitleOnly: Bool = true,
        masked: Bool = AccountIdentity.isPrivacyMaskEnabled
    ) -> String {
        if (popup.cell as? DesignPopUpCell)?.isTrackingMenu == true {
            let trimmed = selectedId.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "all" : trimmed
        }
        if !(popup.cell is DesignPopUpCell) {
            Design.applyControls(popup)
        }
        if let cell = popup.cell as? DesignPopUpCell {
            cell.leadingImage = nil
            cell.leadingSymbolName = "person.crop.circle"
            cell.visualStyle = .headerPill
            cell.customHeight = 26
        }
        if let existingH = popup.constraints.first(where: { $0.identifier == "design-control-height" }) {
            existingH.constant = 26
        } else {
            let h = popup.heightAnchor.constraint(equalToConstant: 26)
            h.identifier = "design-control-height"
            h.isActive = true
        }
        var items: [(id: String, title: String)] = [("all", allTitle)]
        var seen = Set<String>(["all", "unattributed"])
        let source = accounts.isEmpty ? cachedAccounts : accounts
        for acc in source {
            guard let rawId = (acc["id"] as? String) ?? (acc["email"] as? String) else { continue }
            let id = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, !seen.contains(id) else { continue }
            seen.insert(id)
            let email = (acc["email"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let label = (acc["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let name = (acc["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let title: String
            if masked {
                let shownEmail = AccountIdentity.displayEmail(email, masked: true)
                let shownName = AccountIdentity.maskDisplayName(name)
                if !shownName.isEmpty && name.caseInsensitiveCompare(email) != .orderedSame && !shownEmail.isEmpty {
                    title = "\(shownName) (\(shownEmail))"
                } else if !shownEmail.isEmpty {
                    title = shownEmail
                } else if !label.isEmpty {
                    title = AccountIdentity.maskDisplayName(label)
                } else if id.contains("@") {
                    title = AccountIdentity.displayEmail(id, masked: true)
                } else {
                    title = AccountIdentity.maskDisplayName(id)
                }
            } else {
                title = !email.isEmpty ? email : (!label.isEmpty ? label : (!name.isEmpty ? name : id))
            }
            items.append((id, title))
        }
        let trimmedSelected = selectedId.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedSelected: String
        if trimmedSelected.isEmpty
            || trimmedSelected == "unattributed"
            || !items.contains(where: { $0.id == trimmedSelected }) {
            normalizedSelected = "all"
        } else {
            normalizedSelected = trimmedSelected
        }
        applyPopupItems(
            popup,
            items: items,
            selectedId: normalizedSelected,
            maxWidth: maxWidth,
            fitsSelectedTitleOnly: fitsSelectedTitleOnly,
            isActiveState: normalizedSelected != "all"
        )
        return normalizedSelected
    }

    private static func applyPopupItems(
        _ popup: NSPopUpButton,
        items: [(id: String, title: String)],
        selectedId: String,
        maxWidth: CGFloat,
        fitsSelectedTitleOnly: Bool = true,
        isActiveState: Bool = false
    ) {
        let existingCell = popup.cell as? DesignPopUpCell
        let oldFits = existingCell?.fitsSelectedTitleOnly ?? false
        let oldStyle = existingCell?.visualStyle ?? .form
        let oldCustomHeight = existingCell?.customHeight
        let oldActive = existingCell?.isActiveState ?? false
        let currentItems: [(id: String, title: String)] = (popup.menu?.items ?? []).map {
            (id: ($0.representedObject as? String) ?? "", title: $0.title)
        }
        var itemsMatch = currentItems.count == items.count
        if itemsMatch {
            for idx in 0..<items.count {
                if currentItems[idx].id != items[idx].id || currentItems[idx].title != items[idx].title {
                    itemsMatch = false
                    break
                }
            }
        }
        let targetIdx = items.firstIndex(where: { $0.id == selectedId }) ?? 0
        let targetId = items.indices.contains(targetIdx) ? items[targetIdx].id : ""
        let currentSelectedId = popup.selectedItem?.representedObject as? String
        let currentMaxWidth = popup.constraints.first(where: { $0.identifier == "usage-popup-max-width" })?.constant
        let currentDesignMax = popup.constraints.first(where: { $0.identifier == "design-control-max-width" })?.constant
        let currentHeightConstraint = popup.constraints.first(where: { $0.identifier == "design-control-height" })?.constant
        let effectiveFits = true
        let designMaxMatches = currentDesignMax == maxWidth

        if itemsMatch
            && currentSelectedId == targetId
            && oldFits == effectiveFits
            && oldStyle == .headerPill
            && oldCustomHeight == 26
            && oldActive == isActiveState
            && currentHeightConstraint == 26
            && currentMaxWidth == maxWidth
            && designMaxMatches {
            return
        }

        if let cell = popup.cell as? DesignPopUpCell {
            cell.visualStyle = .headerPill
            cell.customHeight = 26
            cell.fitsSelectedTitleOnly = true
            cell.isActiveState = isActiveState
        }
        if let existingH = popup.constraints.first(where: { $0.identifier == "design-control-height" }) {
            existingH.constant = 26
        } else {
            let hConstraint = popup.heightAnchor.constraint(equalToConstant: 26)
            hConstraint.identifier = "design-control-height"
            hConstraint.isActive = true
        }
        if !itemsMatch {
            popup.removeAllItems()
            for entry in items {
                let item = NSMenuItem(title: entry.title, action: nil, keyEquivalent: "")
                item.representedObject = entry.id
                popup.menu?.addItem(item)
            }
        }
        if popup.numberOfItems > targetIdx {
            popup.selectItem(at: targetIdx)
        }
        let fitted = Design.syncPopUpWidth(popup, maxWidth: maxWidth)
        if let widthConstraint = popup.constraints.first(where: { $0.identifier == "design-control-width" }) {
            widthConstraint.constant = min(maxWidth, fitted)
        }
        if let existingMax = popup.constraints.first(where: { $0.identifier == "usage-popup-max-width" }) {
            existingMax.constant = maxWidth
        } else {
            let maxConstraint = popup.widthAnchor.constraint(lessThanOrEqualToConstant: maxWidth)
            maxConstraint.identifier = "usage-popup-max-width"
            maxConstraint.priority = NSLayoutConstraint.Priority(999)
            maxConstraint.isActive = true
        }
        popup.invalidateIntrinsicContentSize()
        popup.needsDisplay = true
    }

    static func breakdownFingerprint(_ breakdown: [String: Any]?, environments: [[String: Any]]) -> String {
        let envSig = environments.map { env in
            let id = env["id"] as? String ?? ""
            let online = (env["online"] as? Bool).map { $0 ? "1" : "0" } ?? "?"
            return "\(id):\(online)"
        }.joined(separator: ",")
        let localT = breakdown.map { intVal($0, "local_tokens", fallback: intVal($0, "localTokens")) } ?? 0
        let sshT = breakdown.map { intVal($0, "ssh_tokens", fallback: intVal($0, "sshTokens")) } ?? 0
        let hasSsh = breakdown.map { (($0["has_ssh_data"] as? Bool) ?? ($0["hasSshData"] as? Bool) ?? (sshT > 0)) ? "1" : "0" } ?? "0"
        let offline = offlineSshHosts(environments: environments, breakdown: breakdown).joined(separator: ",")
        return "\(L10n.shared.currentLocale)|\(envSig)|\(hasSsh):\(localT):\(sshT):\(offline)"
    }
}

typealias UsageCardActionPillButton = DesignDisclosureButton
typealias UsageQuotaEstimatePillButton = DesignDisclosureButton

final class UsagePage: NSObject, NSPopoverDelegate {
    unowned let app: Assistant
    let view: NSView

    let periodSegment = DesignSegmentedControl(
        labels: [
            L10n.t("usage.period.today"),
            L10n.t("usage.period.7d_short"),
            L10n.t("usage.period.30d_short"),
            L10n.t("usage.period.all")
        ],
        trackingMode: .selectOne,
        target: nil,
        action: nil,
        equalWidthSegments: false,
        segmentHorizontalPadding: 9,
        minSegmentWidth: 38
    )
    /// 「更多 ▾」时间胶囊：官方配额周期 / 日历快捷范围 / 自定义日期；顶栏放不下时兼收 4 段常用周期。
    let customRangeButton = UsageCustomTriggerButton()
    /// 「环境 · 账号」合并作用域胶囊：单行顶栏中唯一的范围筛选入口，点开为分组原生菜单。
    let scopeButton = UsageCustomTriggerButton()
    /// 单行顶栏放不下时，4 段常用周期折叠进「更多」胶囊（类似 NSToolbar 溢出）。
    private(set) var isPeriodSegmentFolded = false
    private var isEvaluatingHeaderFold = false
    private weak var headerRowRef: NSStackView?
    private weak var headerTitleRef: NSView?
    private var headerFrameObserver: NSObjectProtocol?
    private(set) var customRangePopover: NSPopover?
    private(set) var customRangePopoverController: UsageCustomRangePopoverController?
    private var remoteSessionsObserver: NSObjectProtocol?
    let environmentPill = EnvironmentContextPill(style: .headerPill, compact: false, minWidth: 68, maxWidth: 180, height: 26)
    let shareNoteLabel = text("", size: 11.5, color: .secondaryLabelColor)
    let accountPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    let contextBarRow: NSStackView
    let historicalEnvNoticeBox = DesignCardBox()
    let historicalEnvNoticeLabel = text("", size: 11.5, color: .secondaryLabelColor, wrap: true)
    let historicalEnvBadge = pillBadge(L10n.t("usage.env.historical_badge", fallback: "历史已归档"), color: Design.blue)
    let readErrorBannerBox = DesignCardBox()
    let readErrorBannerLabel = text("", size: 11.5, weight: .medium, color: accessibleWarningColor(), wrap: true)
    let readErrorRetryButton = DesignButton(title: L10n.t("usage.error.retry"), target: nil, action: #selector(refreshUsage))
    let refreshButton: InlineRefreshButton
    let exportButton = DesignButton(title: L10n.t("usage.export_btn"), target: nil, action: #selector(showExportMenu))

    // 顶部 4 张 KPI 指标卡
    let quotaEstimateButton = DesignDisclosureButton(
        title: L10n.t("usage.quota_est.entry_btn"),
        symbolName: "gauge.with.dots.needle.67percent",
        fallbackSymbolName: "gauge.medium",
        accessibilityHelp: L10n.t("usage.quota_est.entry_tooltip")
    )
    let totalTokensMetric = metricValue()
    let tokensDetail = text(L10n.t("usage.tokens.placeholder"), size: 11, color: .secondaryLabelColor, wrap: true)
    let costTitle = text(L10n.t("usage.section.cost"), size: 12, weight: .semibold)
    let costStatusBadge = pillBadge("", color: accessibleWarningColor())
    let usdMetric = metricValue()
    let usdDetail = text("", size: 11, color: .secondaryLabelColor, wrap: true)
    let cacheRateMetric = metricValue()
    let cacheTrack = UsageCacheTrack()
    let requestDetailsButton = DesignDisclosureButton(
        title: L10n.t("usage.request_details_btn"),
        symbolName: "list.bullet.rectangle.portrait",
        fallbackSymbolName: "doc.text"
    )
    let cacheRateDetail = text("", size: 11, color: .secondaryLabelColor, wrap: true)
    let requestsMetric = metricValue()
    let requestsDetail = text("", size: 10.5, color: Design.secondary, wrap: false)
    let speedMetric = metricValue()
    let speedDetail = text(L10n.t("usage.speed.no_samples"), size: 10.5, color: Design.secondary, wrap: false)
    private var requestsSubcardBox: NSView?
    private var speedSubcardBox: NSView?

    // 中部可视化图表
    let trendTitleLabel = text(L10n.t("usage.trend_title.today"), size: 11.5, weight: .medium, color: Design.secondary)
    let trendRangeSubtitleLabel = text("", size: 11, color: Design.secondary)
    let trendChart = UsageTrendChartView()
    let donutChart = ModelDonutChartView()
    let donutLegendStack = NSStackView()

    // Model summaries share the same card surface as the rest of the application.
    let effortModeSegment = DesignSegmentedControl(
        labels: [L10n.t("usage.model_view.folded"), L10n.t("usage.model_view.by_effort")],
        trackingMode: .selectOne,
        target: nil,
        action: nil,
        compact: true,
        equalWidthSegments: false,
        segmentHorizontalPadding: 12,
        minSegmentWidth: 48
    )
    let modelsBreakdownStack = NSStackView()
    let modelsCountLabel = text("", size: 11.5, color: .secondaryLabelColor)

    let statusSummary = text("", size: 11.5, color: .secondaryLabelColor, wrap: true)
    let footerBox = DesignCardBox()

    var latestReport: [String: Any] = [:]
    var latestReportIdentity: UsageQueryIdentity?
    var logController: UsageLogController?
    var quotaEquivalenceSheet: QuotaEquivalenceSheetController?
    private var quotaRefreshSheetPollTimer: Timer?
    private var quotaRefreshSheetPollStartedAt: Date?
    var loading = false
    private var requestGeneration: Int = 0
    private var pendingFilterFetchGeneration: Int = 0
    private var pendingFilterFetchWorkItem: DispatchWorkItem?
    var selectedEnvironmentId: String = "all"
    var selectedAccountId: String = "all"
    var selectedPeriodIndex: Int {
        get {
            let seg = periodSegment.selectedSegment
            return seg >= 0 ? min(3, seg) : 4
        }
        set {
            let clamped = max(0, min(periods.count - 1, newValue))
            periodSegment.selectedSegment = clamped < 4 ? clamped : -1
        }
    }
    private(set) var customStartDate: String
    private(set) var customEndDate: String
    private(set) var activeQuotaCycle: UsageQuotaCycleOption?
    private var selectedCalendarPreset: CustomDatePreset?
    /// 当从「全部账号」下钻官方配额周期时临时记录原账号范围，切回常用周期时自动恢复。
    private(set) var accountIdBeforeQuotaCycle: String?
    /// 当从特定环境范围下钻官方配额周期时临时记录原环境范围，切回常用周期时自动恢复。
    private(set) var environmentIdBeforeQuotaCycle: String?
    private var rawReadErrorMessage: String?
    private var rawReadErrorFallbackPeriod: String?
    private var rawReadErrorLastOk: Date?
    var customStartSec: Int? { activeQuotaCycle?.startSec }
    var customEndExclusiveSec: Int? { activeQuotaCycle?.endExclusiveSec }
    var currentPeriod: String { periods[max(0, min(periods.count - 1, selectedPeriodIndex))] }
    private var availableEnvironments: [[String: Any]] = []
    private var availableAccounts: [[String: Any]] = []
    // E02: 与总览页一致的 15s 节流指纹，避免每次 3s tick 都重拉 usage_summary 并重建图表。
    var metricsKey = ""
    private var renderedSnapshotKey = ""
    private var lastFallbackRefetchKey = ""
    private var restoreScroll = true
    var lastFetchTime: Date = .distantPast
    var lastSuccessfulFetchAt: Date?
    private static let snapshotTimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = .current
        f.dateFormat = "HH:mm"
        return f
    }()
    var modelRows: [[String: Any]] = []
    var effortModelRows: [[String: Any]] = []
    var hasThinkingEffortVariants: Bool = false
    var isEffortSplitMode: Bool = false
    let periods = ["today", "7d", "30d", "all", "custom"]
    let palette: [NSColor] = [
        Design.color(0x2563EB, 0x3B82F6),
        Design.color(0x0D9488, 0x2DD4BF),
        Design.color(0x7C3AED, 0xA78BFA),
        Design.color(0xD97706, 0xFBBF24),
        Design.color(0x4F46E5, 0x818CF8),
        Design.color(0xDB2777, 0xF472B6)
    ]

    private static let isoDayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    static func isoDayString(from date: Date) -> String {
        isoDayFormatter.string(from: date)
    }

    static func parseIsoDay(_ raw: String) -> Date? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count == 10, let base = isoDayFormatter.date(from: trimmed) else { return nil }
        return base.addingTimeInterval(12 * 3600)
    }

    static func defaultCustomDateRange(reference: Date = Date()) -> (start: String, end: String) {
        let cal = Calendar(identifier: .gregorian)
        let startDate = cal.date(byAdding: .day, value: -6, to: reference) ?? reference
        return (isoDayString(from: startDate), isoDayString(from: reference))
    }

    deinit {
        quotaRefreshSheetPollTimer?.invalidate()
        quotaRefreshSheetPollTimer = nil
        if let remoteSessionsObserver {
            NotificationCenter.default.removeObserver(remoteSessionsObserver)
        }
        if let headerFrameObserver {
            NotificationCenter.default.removeObserver(headerFrameObserver)
        }
    }

    init(app: Assistant) {
        self.app = app
        let defaultRange = Self.defaultCustomDateRange()
        let savedStart = app.usageCustomStartDate.trimmingCharacters(in: .whitespacesAndNewlines)
        let savedEnd = app.usageCustomEndDate.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasValidSaved = Self.parseIsoDay(savedStart) != nil && Self.parseIsoDay(savedEnd) != nil
        self.customStartDate = hasValidSaved ? savedStart : defaultRange.start
        self.customEndDate = hasValidSaved ? savedEnd : defaultRange.end
        if app.usageCustomStartDate != self.customStartDate {
            app.usageCustomStartDate = self.customStartDate
        }
        if app.usageCustomEndDate != self.customEndDate {
            app.usageCustomEndDate = self.customEndDate
        }
        self.isEffortSplitMode = app.usageModelEffortSplit
        let scopeEnv = app.usageFilterScope.rawEnvironmentId
        let legacyEnv = app.usageSelectedEnvironment.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedInitialEnv = (scopeEnv != "all" || legacyEnv.isEmpty) ? scopeEnv : legacyEnv
        self.selectedEnvironmentId = resolvedInitialEnv
        if app.usageFilterScope.rawEnvironmentId != resolvedInitialEnv {
            app.setUsageFilterScope(
                EnvironmentScope(rawEnvironmentId: resolvedInitialEnv),
                persist: false,
                syncOverview: false,
                syncUsagePage: false,
                syncMenuPanel: false
            )
        }
        let initialAcc = app.usageSelectedAccount.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedInitialAcc = (initialAcc.isEmpty || initialAcc == "unattributed") ? "all" : initialAcc
        self.selectedAccountId = normalizedInitialAcc
        if app.usageSelectedAccount != normalizedInitialAcc {
            app.usageSelectedAccount = normalizedInitialAcc
        }
        refreshButton = InlineRefreshButton(
            L10n.t("common.refresh"),
            width: 72,
            target: nil,
            action: #selector(refreshUsage)
        )
        refreshButton.toolTip = nil
        refreshButton.setAccessibilityLabel(L10n.t("common.refresh"))
        refreshButton.setContentHuggingPriority(.required, for: .horizontal)
        refreshButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        exportButton.bezelStyle = .rounded
        exportButton.isBordered = false
        exportButton.font = .systemFont(ofSize: 12, weight: .medium)
        exportButton.controlSize = .regular
        exportButton.toolTip = nil
        exportButton.setAccessibilityLabel(L10n.t("usage.export_btn"))
        exportButton.setContentHuggingPriority(.required, for: .horizontal)
        exportButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        let initialPeriodSeg = max(0, min(periods.count - 1, app.usageSelectedPeriod))
        if app.usageSelectedPeriod != initialPeriodSeg {
            app.usageSelectedPeriod = initialPeriodSeg
        }
        periodSegment.allowsNoSelection = true
        periodSegment.selectedSegment = initialPeriodSeg < 4 ? initialPeriodSeg : -1
        periodSegment.controlSize = .regular
        periodSegment.setAccessibilityLabel(L10n.t("usage.period_a11y"))
        periodSegment.setContentHuggingPriority(.required, for: .horizontal)
        periodSegment.setContentCompressionResistancePriority(.required, for: .horizontal)
        periodSegment.translatesAutoresizingMaskIntoConstraints = false
        periodSegment.heightAnchor.constraint(equalToConstant: UsageCustomTriggerButton.pillHeight).isActive = true

        customRangeButton.identifier = NSUserInterfaceItemIdentifier("usage-custom-range-trigger")
        customRangeButton.title = initialPeriodSeg == 4 ? L10n.t("usage.period.custom") : L10n.t("usage.period.more")
        customRangeButton.isActiveState = (initialPeriodSeg == 4)
        customRangeButton.setAccessibilityLabel(L10n.t("usage.period.more_a11y"))

        scopeButton.identifier = NSUserInterfaceItemIdentifier("usage-scope-trigger")
        scopeButton.iconName = "person.crop.circle"
        scopeButton.title = L10n.t("usage.scope.all_accounts_short")
        scopeButton.toolTip = nil
        scopeButton.setAccessibilityLabel(L10n.t("usage.scope.a11y"))
        scopeButton.maxDisplayWidth = 165
        scopeButton.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        scopeButton.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        scopeButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 76).isActive = true
        scopeButton.widthAnchor.constraint(lessThanOrEqualToConstant: 165).isActive = true
        scopeButton.isHidden = true

        environmentPill.setAccessibilityLabel(L10n.t("usage.env.a11y", fallback: "按环境筛选用量"))

        shareNoteLabel.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
        shareNoteLabel.maximumNumberOfLines = 1
        shareNoteLabel.lineBreakMode = .byTruncatingTail
        shareNoteLabel.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        shareNoteLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        shareNoteLabel.isHidden = true

        accountPopup.controlSize = .regular
        accountPopup.toolTip = nil
        accountPopup.setAccessibilityLabel(L10n.t("usage.account.a11y"))
        accountPopup.setContentHuggingPriority(.required, for: .horizontal)
        accountPopup.setContentCompressionResistancePriority(.required, for: .horizontal)

        effortModeSegment.selectedSegment = isEffortSplitMode ? 1 : 0
        effortModeSegment.controlSize = .small
        effortModeSegment.setAccessibilityLabel(L10n.t("usage.model_view.a11y"))
        effortModeSegment.toolTip = nil
        effortModeSegment.setAccessibilityHelp(L10n.t("usage.model_view.tooltip"))
        effortModeSegment.identifier = NSUserInterfaceItemIdentifier("usage-effort-mode-segment")
        effortModeSegment.setContentHuggingPriority(.required, for: .horizontal)
        effortModeSegment.setContentCompressionResistancePriority(.required, for: .horizontal)
        effortModeSegment.translatesAutoresizingMaskIntoConstraints = false
        effortModeSegment.heightAnchor.constraint(equalToConstant: 24).isActive = true
        effortModeSegment.isHidden = true

        // v1.3.1：环境/账号已合并进单行顶栏的 scopeButton；该栏仅保留为环境胶囊、占比与账号弹出按钮的状态模型宿主，永久隐藏。
        contextBarRow = horizontal([environmentPill, shareNoteLabel, flexibleSpace(), accountPopup], spacing: 8)
        contextBarRow.alignment = .centerY
        contextBarRow.detachesHiddenViews = true
        contextBarRow.identifier = NSUserInterfaceItemIdentifier("usage-context-bar")
        contextBarRow.translatesAutoresizingMaskIntoConstraints = false
        contextBarRow.heightAnchor.constraint(equalToConstant: 28).isActive = true
        contextBarRow.isHidden = true

        let histIcon = symbol("clock.badge.checkmark", size: 13, color: Design.blue)
        histIcon.setContentHuggingPriority(.required, for: .horizontal)
        historicalEnvNoticeLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        historicalEnvNoticeLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        historicalEnvBadge.label.font = .systemFont(ofSize: 10, weight: .semibold)
        historicalEnvBadge.setContentHuggingPriority(.required, for: .horizontal)
        historicalEnvBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        let histRow = horizontal([histIcon, historicalEnvNoticeLabel, flexibleSpace(), historicalEnvBadge], spacing: 8)
        histRow.alignment = .centerY
        historicalEnvNoticeBox.boxType = .custom
        historicalEnvNoticeBox.cornerRadius = 10
        historicalEnvNoticeBox.borderWidth = 0.75
        historicalEnvNoticeBox.borderColor = Design.dynamicAlpha(Design.blue, 0.22, 0.30)
        historicalEnvNoticeBox.fillColor = Design.dynamicAlpha(Design.blue, 0.05, 0.09)
        historicalEnvNoticeBox.enablesHoverHighlight = false
        historicalEnvNoticeBox.addSubview(histRow)
        histRow.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            histRow.leadingAnchor.constraint(equalTo: historicalEnvNoticeBox.leadingAnchor, constant: 12),
            histRow.trailingAnchor.constraint(equalTo: historicalEnvNoticeBox.trailingAnchor, constant: -12),
            histRow.topAnchor.constraint(equalTo: historicalEnvNoticeBox.topAnchor, constant: 9),
            histRow.bottomAnchor.constraint(equalTo: historicalEnvNoticeBox.bottomAnchor, constant: -9)
        ])
        historicalEnvNoticeBox.isHidden = true

        let readErrIcon = symbol("exclamationmark.triangle.fill", size: 12.5, color: accessibleWarningColor())
        readErrIcon.setContentHuggingPriority(.required, for: .horizontal)
        readErrIcon.setContentCompressionResistancePriority(.required, for: .horizontal)
        readErrorBannerLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        readErrorRetryButton.controlSize = .small
        readErrorRetryButton.font = .systemFont(ofSize: 11, weight: .medium)
        readErrorRetryButton.setContentHuggingPriority(.required, for: .horizontal)
        readErrorRetryButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        readErrorRetryButton.identifier = NSUserInterfaceItemIdentifier("usage-read-error-retry-btn")
        let readErrRow = horizontal([readErrIcon, readErrorBannerLabel, flexibleSpace(), readErrorRetryButton], spacing: 8)
        readErrRow.alignment = .centerY
        readErrorBannerBox.boxType = .custom
        readErrorBannerBox.cornerRadius = 10
        readErrorBannerBox.borderWidth = 0.75
        readErrorBannerBox.borderColor = Design.dynamicAlpha(Design.color(0xD97706, 0xF59E0B), 0.30, 0.38)
        readErrorBannerBox.fillColor = Design.dynamicAlpha(Design.color(0xD97706, 0xF59E0B), 0.08, 0.14)
        readErrorBannerBox.enablesHoverHighlight = false
        readErrorBannerBox.identifier = NSUserInterfaceItemIdentifier("usage-read-error-banner")
        readErrorBannerBox.addSubview(readErrRow)
        readErrRow.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            readErrRow.leadingAnchor.constraint(equalTo: readErrorBannerBox.leadingAnchor, constant: 12),
            readErrRow.trailingAnchor.constraint(equalTo: readErrorBannerBox.trailingAnchor, constant: -12),
            readErrRow.topAnchor.constraint(equalTo: readErrorBannerBox.topAnchor, constant: 8),
            readErrRow.bottomAnchor.constraint(equalTo: readErrorBannerBox.bottomAnchor, constant: -8)
        ])
        readErrorBannerBox.isHidden = true

        let titleLabel = text(L10n.t("usage.title"), size: 22, weight: .bold)
        titleLabel.identifier = NSUserInterfaceItemIdentifier("page-title")
        titleLabel.setContentHuggingPriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        let headerSpacer = NSView()
        headerSpacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        headerSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)

        // v1.3.1 单行顶栏：标题 · [环境·账号] [今日|近7天|近30天|全部] [更多] …… [刷新] [导出…]
        let timeCluster = horizontal([periodSegment, customRangeButton], spacing: 6)
        timeCluster.alignment = .centerY
        timeCluster.detachesHiddenViews = true
        timeCluster.identifier = NSUserInterfaceItemIdentifier("usage-time-cluster")
        timeCluster.setContentHuggingPriority(.required, for: .horizontal)
        timeCluster.setContentCompressionResistancePriority(.required, for: .horizontal)

        let filterCluster = horizontal([scopeButton, timeCluster], spacing: 8)
        filterCluster.alignment = .centerY
        filterCluster.detachesHiddenViews = true
        filterCluster.identifier = NSUserInterfaceItemIdentifier("usage-filter-cluster")
        filterCluster.setContentHuggingPriority(.required, for: .horizontal)
        filterCluster.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        let headerActions = horizontal([refreshButton, exportButton], spacing: 8)
        headerActions.alignment = .centerY
        headerActions.setContentHuggingPriority(.required, for: .horizontal)
        headerActions.setContentCompressionResistancePriority(.required, for: .horizontal)

        let headerRow = horizontal([titleLabel, filterCluster, headerSpacer, headerActions], spacing: 10)
        headerRow.alignment = .centerY
        headerRow.detachesHiddenViews = true
        headerRow.identifier = NSUserInterfaceItemIdentifier("usage-page-header")
        headerRow.setCustomSpacing(12, after: titleLabel)
        headerRow.setCustomSpacing(0, after: headerSpacer)

        let root = vertical([headerRow], spacing: Design.Spacing.standard)
        root.detachesHiddenViews = true
        root.addArrangedSubview(historicalEnvNoticeBox)
        root.addArrangedSubview(readErrorBannerBox)
        totalTokensMetric.font = .monospacedDigitSystemFont(ofSize: 30, weight: .semibold)
        trendTitleLabel.alignment = .right
        trendTitleLabel.isHidden = true
        trendRangeSubtitleLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        trendRangeSubtitleLabel.alignment = .right
        trendRangeSubtitleLabel.maximumNumberOfLines = 1
        trendRangeSubtitleLabel.lineBreakMode = .byTruncatingTail
        trendRangeSubtitleLabel.isHidden = true
        quotaEstimateButton.identifier = NSUserInterfaceItemIdentifier("usage-quota-estimate-btn")
        let trendTitleStack = vertical([quotaEstimateButton, trendTitleLabel, trendRangeSubtitleLabel], spacing: 4)
        trendTitleStack.alignment = .trailing
        trendTitleStack.detachesHiddenViews = true
        trendTitleStack.identifier = NSUserInterfaceItemIdentifier("usage-trend-title-stack")
        trendTitleStack.setContentHuggingPriority(.required, for: .vertical)
        trendTitleStack.setContentCompressionResistancePriority(.required, for: .vertical)
        let tokenTitle = text(L10n.t("usage.section.token_usage"), size: 11, color: Design.secondary)
        tokenTitle.setContentHuggingPriority(.required, for: .horizontal)
        tokenTitle.setContentCompressionResistancePriority(.required, for: .horizontal)
        let trendLeftStack = vertical([tokenTitle, totalTokensMetric, tokensDetail], spacing: 4)
        trendLeftStack.setContentHuggingPriority(.required, for: .vertical)
        let trendHeader = horizontal([trendLeftStack, flexibleSpace(), trendTitleStack])
        trendHeader.alignment = .top

        trendChart.setFixedHeight(86)
        let trend = vertical([trendHeader, trendChart], spacing: 8)
        trend.detachesHiddenViews = true
        fillWidth(trendHeader, in: trend); fillWidth(trendChart, in: trend)
        root.addArrangedSubview(group([trend], inset: 14))
        costTitle.font = .systemFont(ofSize: 13, weight: .semibold)
        costTitle.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        costStatusBadge.label.font = .systemFont(ofSize: 10, weight: .semibold)
        costStatusBadge.isHidden = true
        costStatusBadge.setContentHuggingPriority(.required, for: .horizontal)
        costStatusBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        usdMetric.font = .monospacedDigitSystemFont(ofSize: 24, weight: .semibold)
        usdMetric.setContentCompressionResistancePriority(.required, for: .horizontal)
        donutLegendStack.orientation = .vertical; donutLegendStack.alignment = .leading; donutLegendStack.spacing = 5
        donutLegendStack.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let costHeading = horizontal([costTitle, costStatusBadge, flexibleSpace(), usdMetric], spacing: 6)
        costHeading.alignment = .centerY
        costHeading.detachesHiddenViews = true
        costHeading.heightAnchor.constraint(equalToConstant: 28).isActive = true
        let donutBody = horizontal([donutChart, donutLegendStack], spacing: 10)
        donutBody.alignment = .centerY
        donutBody.distribution = .fill
        donutBody.detachesHiddenViews = true
        donutChart.setContentHuggingPriority(.required, for: .horizontal)
        donutChart.setContentCompressionResistancePriority(.required, for: .horizontal)
        donutLegendStack.translatesAutoresizingMaskIntoConstraints = false
        donutLegendStack.setContentHuggingPriority(NSLayoutConstraint.Priority(100), for: .horizontal)
        donutLegendStack.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let donutBodyHost = NSView()
        donutBodyHost.translatesAutoresizingMaskIntoConstraints = false
        donutBodyHost.setContentHuggingPriority(NSLayoutConstraint.Priority(200), for: .vertical)
        donutBodyHost.addSubview(donutBody)
        let donutBodyTight = donutBodyHost.heightAnchor.constraint(equalTo: donutBody.heightAnchor)
        donutBodyTight.priority = NSLayoutConstraint.Priority(210)
        NSLayoutConstraint.activate([
            donutBody.leadingAnchor.constraint(equalTo: donutBodyHost.leadingAnchor),
            donutBody.trailingAnchor.constraint(equalTo: donutBodyHost.trailingAnchor),
            donutBody.centerYAnchor.constraint(equalTo: donutBodyHost.centerYAnchor),
            donutBody.topAnchor.constraint(greaterThanOrEqualTo: donutBodyHost.topAnchor),
            donutBody.bottomAnchor.constraint(lessThanOrEqualTo: donutBodyHost.bottomAnchor),
            donutBodyTight
        ])
        usdDetail.isHidden = true
        let donutContent = vertical([costHeading, divider(), donutBodyHost, usdDetail], spacing: 12)
        donutContent.detachesHiddenViews = true
        for row in donutContent.arrangedSubviews { fillWidth(row, in: donutContent) }

        cacheRateMetric.font = .monospacedDigitSystemFont(ofSize: 22, weight: .semibold)
        Self.applyRequestsMetricValue(requestsMetric, requests: nil)
        Self.applySpeedMetricValue(speedMetric, tps: nil)
        requestDetailsButton.identifier = NSUserInterfaceItemIdentifier("usage-request-details-btn")
        let requestTitle = text(L10n.t("usage.section.requests_cache"), size: 13, weight: .semibold)
        requestTitle.lineBreakMode = .byTruncatingTail
        requestTitle.allowsDefaultTighteningForTruncation = true
        requestTitle.maximumNumberOfLines = 1
        requestTitle.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
        let requestSpacer = flexibleSpace()
        let requestHeading = horizontal([requestTitle, requestSpacer, requestDetailsButton], spacing: 6)
        requestHeading.setCustomSpacing(0, after: requestSpacer)
        requestHeading.alignment = .centerY
        requestHeading.heightAnchor.constraint(equalToConstant: 28).isActive = true

        let cacheTitle = text(L10n.t("usage.section.cache_hit_rate"), size: 12, weight: .semibold, color: .labelColor)
        cacheTitle.identifier = NSUserInterfaceItemIdentifier("usage-cache-title")
        let cacheLeft = vertical([cacheTitle, cacheRateDetail], spacing: 3)
        let cacheHeading = horizontal([cacheLeft, flexibleSpace(), cacheRateMetric], spacing: 10)
        cacheHeading.alignment = .centerY
        let cacheStats = vertical([cacheHeading, cacheTrack], spacing: 9)
        fillWidth(cacheHeading, in: cacheStats); fillWidth(cacheTrack, in: cacheStats)

        // 当左侧费用卡因 5 行图例变高时，保留右侧首行与左侧图例首行同一 12pt 起跑线，把额外纵向空间放在进度条与下方双列子卡之间
        let cacheFlexGap = NSView()
        cacheFlexGap.translatesAutoresizingMaskIntoConstraints = false
        cacheFlexGap.setContentHuggingPriority(NSLayoutConstraint.Priority(200), for: .vertical)
        cacheFlexGap.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(200), for: .vertical)
        let collapseFlexGap = cacheFlexGap.heightAnchor.constraint(equalToConstant: 0)
        collapseFlexGap.priority = NSLayoutConstraint.Priority(210)
        collapseFlexGap.isActive = true

        func makeEfficiencySubcard(id: String, title: String, metric: NSTextField, detail: NSTextField, leadingInset: CGFloat) -> NSView {
            let titleLabel = text(title, size: 11, weight: .medium, color: Design.secondary)
            titleLabel.cell?.wraps = false
            titleLabel.maximumNumberOfLines = 1
            titleLabel.lineBreakMode = .byTruncatingTail
            titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            metric.cell?.wraps = false
            metric.maximumNumberOfLines = 1
            metric.lineBreakMode = .byTruncatingTail
            metric.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            detail.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
            detail.textColor = Design.secondary
            detail.cell?.wraps = false
            detail.maximumNumberOfLines = 1
            detail.lineBreakMode = .byTruncatingTail
            detail.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            let stack = vertical([titleLabel, metric, detail], spacing: 4)
            stack.setCustomSpacing(5, after: metric)
            fillWidth(titleLabel, in: stack)
            fillWidth(metric, in: stack)
            fillWidth(detail, in: stack)

            let box = NSView()
            box.identifier = NSUserInterfaceItemIdentifier(id)
            box.translatesAutoresizingMaskIntoConstraints = false
            box.setContentHuggingPriority(.required, for: .vertical)
            box.addSubview(stack)
            stack.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                stack.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: leadingInset),
                stack.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -4),
                stack.topAnchor.constraint(equalTo: box.topAnchor, constant: 6),
                stack.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -4)
            ])
            return box
        }

        let requestsSubcard = makeEfficiencySubcard(
            id: "requests-subcard",
            title: L10n.t("usage.section.total_requests"),
            metric: requestsMetric,
            detail: requestsDetail,
            leadingInset: 0
        )
        let speedSubcard = makeEfficiencySubcard(
            id: "speed-subcard",
            title: L10n.t("usage.section.output_speed"),
            metric: speedMetric,
            detail: speedDetail,
            leadingInset: 10
        )
        let subcardSeparator = NSBox()
        subcardSeparator.boxType = .custom
        subcardSeparator.borderWidth = 0
        subcardSeparator.fillColor = Design.border
        subcardSeparator.translatesAutoresizingMaskIntoConstraints = false
        subcardSeparator.widthAnchor.constraint(equalToConstant: 0.75).isActive = true

        let subcardsRow = horizontal([requestsSubcard, subcardSeparator, speedSubcard], spacing: 6)
        subcardsRow.distribution = .fill
        subcardsRow.alignment = .centerY
        subcardsRow.setContentHuggingPriority(.required, for: .vertical)
        requestsSubcard.widthAnchor.constraint(equalTo: speedSubcard.widthAnchor).isActive = true
        requestsSubcard.heightAnchor.constraint(equalTo: speedSubcard.heightAnchor).isActive = true
        subcardSeparator.heightAnchor.constraint(equalTo: requestsSubcard.heightAnchor, constant: -10).isActive = true

        let requestContent = vertical([requestHeading, divider(), cacheStats, cacheFlexGap, divider(), subcardsRow], spacing: 11)
        requestContent.setCustomSpacing(0, after: cacheStats)
        requestContent.detachesHiddenViews = true
        for row in requestContent.arrangedSubviews { fillWidth(row, in: requestContent) }
        let costCard = group([donutContent], inset: 15); let requestCard = group([requestContent], inset: 15); requestCard.identifier = NSUserInterfaceItemIdentifier("requests-cache-card")
        let middle = horizontal([costCard, requestCard], spacing: 12); middle.distribution = .fill; middle.alignment = .top
        costCard.heightAnchor.constraint(equalTo: requestCard.heightAnchor).isActive = true
        costCard.widthAnchor.constraint(equalTo: requestCard.widthAnchor, multiplier: 1.12).isActive = true
        root.addArrangedSubview(middle)
        modelsBreakdownStack.orientation = .vertical; modelsBreakdownStack.alignment = .leading; modelsBreakdownStack.spacing = 10
        modelsBreakdownStack.identifier = NSUserInterfaceItemIdentifier("model-usage-list")
        let breakdownHeader = horizontal([text(L10n.t("usage.section.model_breakdown"), size: 13, weight: .semibold), flexibleSpace(), modelsCountLabel, effortModeSegment], spacing: 10)
        breakdownHeader.identifier = NSUserInterfaceItemIdentifier("usage-breakdown-header")
        breakdownHeader.alignment = .centerY
        breakdownHeader.detachesHiddenViews = true
        let breakdown = vertical([breakdownHeader, modelsBreakdownStack], spacing: 12)
        for row in breakdown.arrangedSubviews { fillWidth(row, in: breakdown) }
        let footerRow = horizontal([statusSummary], spacing: 8)
        footerRow.alignment = .centerY
        footerBox.boxType = .custom
        footerBox.cornerRadius = 10
        footerBox.borderWidth = 0.5
        footerBox.borderColor = Design.border
        footerBox.fillColor = Design.subcard
        footerBox.contentViewMargins = NSSize(width: 12, height: 10)
        footerBox.addSubview(footerRow)
        footerRow.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            footerRow.leadingAnchor.constraint(equalTo: footerBox.leadingAnchor, constant: 12),
            footerRow.trailingAnchor.constraint(equalTo: footerBox.trailingAnchor, constant: -12),
            footerRow.topAnchor.constraint(equalTo: footerBox.topAnchor, constant: 10),
            footerRow.bottomAnchor.constraint(equalTo: footerBox.bottomAnchor, constant: -10)
        ])
        footerBox.isHidden = true
        let breakdownCard = group([breakdown])
        breakdownCard.identifier = NSUserInterfaceItemIdentifier("model-breakdown-card")
        root.addArrangedSubview(breakdownCard); root.addArrangedSubview(footerBox)

        view = scrollPage(root, stickySubHeader: contextBarRow)
        super.init()
        (view as? StickyHeaderScrollView)?.onDidLayout = { [weak self] in
            self?.updateHeaderFold()
        }
        headerRowRef = headerRow
        headerTitleRef = titleLabel
        headerRow.postsFrameChangedNotifications = true
        headerFrameObserver = NotificationCenter.default.addObserver(
            forName: NSView.frameDidChangeNotification,
            object: headerRow,
            queue: .main
        ) { [weak self] _ in
            self?.updateHeaderFold()
        }

        self.requestsSubcardBox = requestsSubcard
        self.speedSubcardBox = speedSubcard

        trendTitleLabel.stringValue = Self.trendTitleForPeriod(periods[initialPeriodSeg])
        let titleClick = NSClickGestureRecognizer(target: self, action: #selector(trendTitleClicked))
        trendTitleLabel.addGestureRecognizer(titleClick)
        syncCustomDateControls()
        exportButton.target = self
        readErrorRetryButton.target = self
        quotaEstimateButton.target = self
        quotaEstimateButton.action = #selector(showQuotaEquivalenceSheet)
        requestDetailsButton.target = self
        requestDetailsButton.action = #selector(showLog)
        customRangeButton.target = self
        customRangeButton.action = #selector(toggleCustomRangePopover)
        scopeButton.target = self
        scopeButton.action = #selector(showScopeMenu)
        accountPopup.target = self
        accountPopup.action = #selector(accountChanged(_:))
        effortModeSegment.target = self
        effortModeSegment.action = #selector(effortModeChanged(_:))
        environmentPill.onSelectScope = { [weak self] scope in
            self?.applyEnvironmentSelection(scope.rawEnvironmentId)
        }
        UsageFilterSupport.syncAccountPopup(
            accountPopup,
            accounts: [],
            cachedAccounts: app.cachedAccounts,
            selectedId: selectedAccountId,
            allTitle: L10n.t("usage.account.all"),
            maxWidth: 210,
            fitsSelectedTitleOnly: true
        )
        accountPopup.toolTip = nil
        refreshEnvironmentContextBarFromCurrentState()
        syncContextBarVisibility()
        func connect(_ view: NSView) { if let control = view as? NSButton, control.target == nil { control.target = self }; for child in view.subviews { connect(child) } }; connect(view)
        refreshButton.target = self
        periodSegment.target = self
        periodSegment.action = #selector(periodChanged(_:))

        remoteSessionsObserver = NotificationCenter.default.addObserver(
            forName: Assistant.remoteSessionsDidChangeNotification,
            object: app,
            queue: .main
        ) { [weak self, weak app] _ in
            guard let self, let _ = app else { return }
            if !self.latestReport.isEmpty {
                self.updateFilterBar(from: self.latestReport)
            } else {
                self.refreshEnvironmentContextBarFromCurrentState()
                self.syncContextBarVisibility()
            }
        }

        fetch()
    }

    func refreshPrivacyMaskState() {
        quotaEquivalenceSheet?.syncPrivacyMaskUI(animated: true)
        applyReadErrorBannerText()
        if !latestReport.isEmpty {
            _ = updateFilterBar(from: latestReport)
        } else {
            _ = UsageFilterSupport.syncAccountPopup(
                accountPopup,
                accounts: availableAccounts,
                cachedAccounts: app.cachedAccounts,
                selectedId: selectedAccountId,
                allTitle: L10n.t("usage.account.all"),
                maxWidth: 210,
                fitsSelectedTitleOnly: true
            )
            refreshEnvironmentContextBarFromCurrentState()
            syncContextBarVisibility()
        }
    }

    private func scheduleFilterFetch(debounceMs: Int = 0) {
        pendingFilterFetchWorkItem?.cancel()
        pendingFilterFetchWorkItem = nil
        pendingFilterFetchGeneration &+= 1
        let scheduledGen = pendingFilterFetchGeneration
        // Invalidate any older in-flight fetch immediately and expose loading state
        // right away while deferring heavy IPC + chart work until rapid date stepping settles.
        requestGeneration += 1
        loading = true
        refreshButton.setBusy(true, available: app.reachable)
        exportButton.isEnabled = false
        let work = DispatchWorkItem { [weak self, weak app = self.app] in
            guard let self, let _ = app, scheduledGen == self.pendingFilterFetchGeneration else { return }
            self.pendingFilterFetchWorkItem = nil
            self.fetch(force: false, interruptInFlight: true)
        }
        pendingFilterFetchWorkItem = work
        #if NATIVE_UI_TEST
        DispatchQueue.main.async(execute: work)
        #else
        if debounceMs > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(debounceMs), execute: work)
        } else {
            DispatchQueue.main.async(execute: work)
        }
        #endif
    }

    private func applyEnvironmentSelection(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.isEmpty ? "all" : trimmed
        guard normalized != selectedEnvironmentId else { return }
        environmentIdBeforeQuotaCycle = nil
        selectedEnvironmentId = normalized
        let scope = EnvironmentScope(rawEnvironmentId: normalized)
        app.setUsageFilterScope(
            scope,
            persist: true,
            syncOverview: true,
            syncUsagePage: false,
            syncMenuPanel: true
        )
        if activeQuotaCycle != nil {
            reconcileActiveQuotaCycleForCurrentScope()
        }
        refreshEnvironmentContextBarFromCurrentState()
        syncContextBarVisibility()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        scheduleFilterFetch()
    }

    private func resolvedEnvironmentPillItems(
        environments: [[String: Any]],
        breakdown: [String: Any]?
    ) -> [EnvironmentContextPill.Item] {
        var baseItems = app.buildContextPillItems(
            includeAll: true,
            includeHistorical: true,
            includeSharePct: true
        )
        var seenIds = Set(baseItems.map(\.id))

        for env in environments {
            let id = ((env["environmentId"] as? String) ?? (env["id"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, !seenIds.contains(id) else { continue }
            let kindStr = ((env["kind"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard kindStr == "ssh" || id.hasPrefix("ssh:") || id.hasPrefix("host:") else { continue }
            seenIds.insert(id)
            let rawHost = ((env["host_label"] as? String)
                ?? (env["hostLabel"] as? String)
                ?? (env["label"] as? String)
                ?? id).trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanHost = SshEnvironmentResolver.cleanHostLabel(rawHost)
            let hostLabel = cleanHost.isEmpty ? id : cleanHost
            let rawState = (env["lifecycleState"] as? String) ?? (env["state"] as? String)
            let state: SshHostState
            if let rawState, !rawState.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                state = SshHostState(rawSessionState: rawState)
            } else if (env["online"] as? Bool) == true {
                state = .online
            } else {
                state = .historicalOnly
            }
            let winCount = state.isOfflineLike ? 0 : ((env["windowCount"] as? Int) ?? (env["window_count"] as? Int) ?? 1)
            baseItems.append(EnvironmentContextPill.Item(
                scope: .remote(environmentId: id),
                hostLabel: hostLabel,
                state: state,
                windowCount: winCount
            ))
        }

        let currentScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        if case .remote(let remoteEnvId) = currentScope, !seenIds.contains(currentScope.rawEnvironmentId) {
            let fallbackHost = SshEnvironmentResolver.cleanHostLabel(remoteEnvId)
            baseItems.append(EnvironmentContextPill.Item(
                scope: currentScope,
                hostLabel: fallbackHost.isEmpty ? remoteEnvId : fallbackHost,
                state: .historicalOnly,
                windowCount: 0
            ))
        }

        let sshItemsCount = max(
            baseItems.filter { $0.kind == .ssh }.count,
            environments.filter { (($0["kind"] as? String) ?? "") == "ssh" || (($0["id"] as? String) ?? "").hasPrefix("ssh:") }.count
        )
        let localSharePct = UsageFilterSupport.localSharePercent(environments: environments, breakdown: breakdown)
        let hasReportShare = !environments.isEmpty || breakdown != nil

        return baseItems.map { item in
            let reportSecondary: String?
            if hasReportShare {
                switch item.kind {
                case .all:
                    reportSecondary = (localSharePct != nil || sshItemsCount > 0) ? "100%" : nil
                case .local:
                    reportSecondary = localSharePct.map { "\($0)%" }
                case .ssh:
                    reportSecondary = UsageFilterSupport.sshSharePercentText(
                        for: item.id,
                        environments: environments,
                        breakdown: breakdown,
                        sshCount: max(1, sshItemsCount)
                    )
                }
            } else {
                reportSecondary = nil
            }
            let resolvedSecondary = reportSecondary ?? item.secondaryText
            guard resolvedSecondary != item.secondaryText else { return item }
            return EnvironmentContextPill.Item(
                scope: item.scope,
                hostLabel: item.hostLabel,
                state: item.state,
                windowCount: item.windowCount,
                email: item.email,
                secondaryText: resolvedSecondary
            )
        }
    }

    @discardableResult
    private func refreshEnvironmentContextBarFromCurrentState() -> [EnvironmentContextPill.Item] {
        let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: latestReport)
        let items = resolvedEnvironmentPillItems(environments: availableEnvironments, breakdown: breakdown)
        let selectedScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        environmentPill.update(items: items, selectedScope: selectedScope)

        let sshTokensInBreakdown = breakdown.map { intVal($0, "ssh_tokens", fallback: intVal($0, "sshTokens")) } ?? 0
        let sshPctInBreakdown = breakdown.map { Int(round(doubleVal($0, "ssh_share_pct", fallback: doubleVal($0, "sshSharePct")))) } ?? 0
        let hasPositiveSshShare = sshTokensInBreakdown > 0 || sshPctInBreakdown > 0
        if !environmentPill.isHidden,
           selectedScope == .all,
           hasPositiveSshShare,
           let shareNote = UsageFilterSupport.environmentShareNote(breakdown: breakdown, selectedEnvironmentId: "all") {
            shareNoteLabel.stringValue = shareNote
            shareNoteLabel.isHidden = false
        } else {
            shareNoteLabel.stringValue = ""
            shareNoteLabel.isHidden = true
        }
        return items
    }

    private func syncContextBarVisibility() {
        let realAccountIds = Set(
            (accountPopup.menu?.items ?? [])
                .compactMap { $0.representedObject as? String }
                .filter { !$0.isEmpty && $0 != "all" && $0 != "unattributed" }
        )
        let showEnvPill = !environmentPill.isHidden
        let showAccountPopup = realAccountIds.count > 1 || selectedAccountId != "all"
        let showEffortToggle = hasThinkingEffortVariants
        accountPopup.isHidden = !showAccountPopup
        effortModeSegment.isHidden = !showEffortToggle
        // v1.3.1：上下文栏不再显示，环境与账号合并进单行顶栏的 scopeButton。
        if !contextBarRow.isHidden {
            contextBarRow.isHidden = true
            (view as? StickyHeaderScrollView)?.refreshHeaderHeight()
        }
        scopeButton.isHidden = !(showEnvPill || showAccountPopup)
        syncScopeButton()
        updateHeaderFold()
    }

    // MARK: - v1.3.1 合并作用域胶囊（环境 · 账号）

    /// 账号简称：取 @ 前本地部分按 . _ - 切分的第一段；与其他账号第一段重名时退回完整本地部分；最多 10 字符。
    /// 基于账号菜单的显示标题计算，隐私遮挡开启时天然只用到已遮挡文本。
    static func scopeAccountShortLabel(_ title: String, others: [String]) -> String {
        func clip(_ t: String, _ n: Int) -> String { t.count <= n ? t : String(t.prefix(max(1, n - 1))) + "…" }
        func local(_ t: String) -> String {
            let trimmed = t.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let at = trimmed.firstIndex(of: "@") else { return trimmed }
            return String(trimmed[..<at])
        }
        func firstToken(_ t: String) -> String {
            let parts = t.split(whereSeparator: { ".-_".contains($0) })
            return parts.first.map(String.init) ?? t
        }
        let selfLocal = local(title)
        guard title.contains("@") else { return clip(selfLocal, 10) }
        let token = firstToken(selfLocal)
        let clash = others.contains { other in
            other.contains("@") && firstToken(local(other)) == token && local(other) != selfLocal
        }
        return clip(clash || token.isEmpty ? selfLocal : token, 10)
    }

    static func scopeEnvironmentShortLabel(_ title: String) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.count <= 12 ? trimmed : String(trimmed.prefix(11)) + "…"
    }

    private func scopeAccountTitles() -> (selected: String?, others: [String]) {
        let items = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all" && id != "unattributed"
        }
        let selected = items.first { ($0.representedObject as? String) == selectedAccountId }?.title
        let others = items.filter { ($0.representedObject as? String) != selectedAccountId }.map(\.title)
        return (selected, others)
    }

    func syncScopeButton() {
        let envVisible = !environmentPill.isHidden
        let titles = scopeAccountTitles()
        let accountShort: String? = (selectedAccountId == "all") ? nil
            : titles.selected.map { Self.scopeAccountShortLabel($0, others: titles.others) }
        let envActive = envVisible && !EnvironmentScope(rawEnvironmentId: selectedEnvironmentId).isAll
        let nextTitle: String
        if envVisible {
            scopeButton.iconName = "square.3.layers.3d"
            let envTitle = Self.scopeEnvironmentShortLabel(environmentPill.displayTitle)
            nextTitle = accountShort.map { "\(envTitle) · \($0)" } ?? envTitle
        } else {
            scopeButton.iconName = "person.crop.circle"
            nextTitle = accountShort ?? L10n.t("usage.scope.all_accounts_short")
        }
        if scopeButton.title != nextTitle { scopeButton.title = nextTitle }
        scopeButton.isActiveState = envActive || selectedAccountId != "all"
        scopeButton.setAccessibilityLabel(L10n.t("usage.scope.a11y"))
        scopeButton.setAccessibilityValue(nextTitle)
    }

    /// 分组原生菜单：「环境」（含各环境 Token 占比）+「账号」，各组当前项打勾。
    func buildScopeMenu() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let envVisible = !environmentPill.isHidden
        let accountVisible = !accountPopup.isHidden
        if envVisible {
            if accountVisible {
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.environment")))
            }
            let envMenu = environmentPill.buildMenu()
            let envItems = envMenu.items
            envMenu.removeAllItems()
            for item in envItems {
                if item.representedObject is String {
                    item.target = self
                    item.action = #selector(scopeEnvironmentItemSelected(_:))
                    item.isEnabled = true
                }
                menu.addItem(item)
            }
        }
        if accountVisible {
            if envVisible {
                menu.addItem(.separator())
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.account")))
            }
            for (idx, source) in (accountPopup.menu?.items ?? []).enumerated() where !source.isSeparatorItem {
                let item = NSMenuItem(title: source.title, action: #selector(scopeAccountItemSelected(_:)), keyEquivalent: "")
                item.target = self
                item.tag = idx
                item.representedObject = source.representedObject
                item.isEnabled = true
                item.state = (accountPopup.indexOfSelectedItem == idx) ? .on : .off
                menu.addItem(item)
            }
        }
        return menu
    }

    @objc func showScopeMenu() {
        let menu = buildScopeMenu()
        guard !menu.items.isEmpty else { return }
        Design.popUpMenu(menu, below: scopeButton)
    }

    @objc func scopeEnvironmentItemSelected(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        environmentPill.selectItem(id: id, notify: true)
        syncScopeButton()
        updateHeaderFold()
    }

    @objc func scopeAccountItemSelected(_ sender: NSMenuItem) {
        guard sender.tag >= 0, sender.tag < accountPopup.numberOfItems else { return }
        accountPopup.selectItem(at: sender.tag)
        accountChanged(accountPopup)
        syncScopeButton()
        updateHeaderFold()
    }

    // MARK: - v1.3.1 单行顶栏自适应折叠

    /// 「更多」胶囊在未折叠状态下应显示的标题与激活态。
    private func unfoldedTimeTriggerState() -> (title: String, active: Bool) {
        if currentPeriod == "custom" { return (customRangeButton.title, true) }
        return (L10n.t("usage.period.more"), false)
    }

    func updateHeaderFold() {
        guard !isEvaluatingHeaderFold, let headerRow = headerRowRef, let titleView = headerTitleRef else { return }
        let available = headerRow.bounds.width
        guard available > 1 else { return }
        isEvaluatingHeaderFold = true
        defer { isEvaluatingHeaderFold = false }
        let time = unfoldedTimeTriggerState()
        var need: CGFloat = titleView.intrinsicContentSize.width + 12
        if !scopeButton.isHidden { need += min(165, max(76, scopeButton.intrinsicContentSize.width)) + 8 }
        need += periodSegment.intrinsicContentSize.width + 6
        need += UsageCustomTriggerButton.fittingWidth(title: time.title, active: time.active)
        need += 10 + refreshButton.intrinsicContentSize.width + 8 + exportButton.intrinsicContentSize.width
        let shouldFold = need + 16 > available
        guard shouldFold != isPeriodSegmentFolded else { return }
        isPeriodSegmentFolded = shouldFold
        periodSegment.isHidden = shouldFold
        syncCustomDateControls()
    }

    private static func trendTitleForPeriod(_ period: String) -> String {
        switch period {
        case "today": return L10n.t("usage.trend_title.today")
        case "7d": return L10n.t("usage.trend_title.7d")
        case "30d": return L10n.t("usage.trend_title.30d")
        case "all": return L10n.t("usage.trend_title.all")
        case "custom": return L10n.t("usage.trend_title.custom")
        default: return period
        }
    }

    private static func optionalPositiveDoubleVal(_ dict: [String: Any], keys: [String]) -> Double? {
        for key in keys {
            if let num = dict[key] as? NSNumber {
                let d = num.doubleValue
                if d.isFinite && d > 0 { return d }
            } else if let str = dict[key] as? String, let d = Double(str), d.isFinite && d > 0 {
                return d
            }
        }
        return nil
    }

    private static func applyRequestsMetricValue(_ label: NSTextField, requests: Int?) {
        let mainFont = NSFont.monospacedDigitSystemFont(ofSize: 18, weight: .semibold)
        let unitFont = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        guard let requests else {
            label.font = mainFont
            label.textColor = Design.primary
            label.stringValue = "—"
            return
        }
        let countStr = InterfaceText.formatCompactCount(requests, compactThreshold: 100_000)
        let full = L10n.t("usage.requests.value", ["count": countStr])
        let attr = NSMutableAttributedString(string: full, attributes: [
            .font: mainFont,
            .foregroundColor: Design.primary
        ])
        if let countRange = full.range(of: countStr) {
            let nsCount = NSRange(countRange, in: full)
            if nsCount.location > 0 {
                attr.addAttributes([.font: unitFont, .foregroundColor: Design.secondary], range: NSRange(location: 0, length: nsCount.location))
            }
            let suffixStart = nsCount.location + nsCount.length
            let fullLength = (full as NSString).length
            if suffixStart < fullLength {
                attr.addAttributes([.font: unitFont, .foregroundColor: Design.secondary], range: NSRange(location: suffixStart, length: fullLength - suffixStart))
            }
        }
        label.attributedStringValue = attr
    }

    private static func applySpeedMetricValue(_ label: NSTextField, tps: Double?) {
        let mainFont = NSFont.monospacedDigitSystemFont(ofSize: 18, weight: .semibold)
        let unitFont = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        guard let tps, tps.isFinite, tps > 0 else {
            label.font = mainFont
            label.textColor = .tertiaryLabelColor
            label.stringValue = "—"
            return
        }
        let numStr = String(format: "%.1f", locale: Locale(identifier: "en_US_POSIX"), tps)
        let attr = NSMutableAttributedString(string: numStr, attributes: [
            .font: mainFont,
            .foregroundColor: Design.primary
        ])
        attr.append(NSAttributedString(string: " tok/s", attributes: [
            .font: unitFont,
            .foregroundColor: Design.secondary
        ]))
        label.attributedStringValue = attr
    }

    static let maxCustomDateRangeDays = 3660

    private enum CustomDateRangeValidation {
        case valid(days: Int)
        case reversed
        case tooLarge(days: Int)
    }

    private func customDateRangeValidation() -> CustomDateRangeValidation {
        guard !customStartDate.isEmpty,
              !customEndDate.isEmpty,
              customStartDate <= customEndDate,
              let start = Self.parseIsoDay(customStartDate),
              let end = Self.parseIsoDay(customEndDate) else {
            return .reversed
        }
        let cal = Calendar(identifier: .gregorian)
        let startDay = cal.startOfDay(for: start)
        let endDay = cal.startOfDay(for: end)
        let diff = cal.dateComponents([.day], from: startDay, to: endDay).day ?? 0
        let days = max(1, diff + 1)
        if days > Self.maxCustomDateRangeDays {
            return .tooLarge(days: days)
        }
        return .valid(days: days)
    }

    private func isCustomDateRangeValid() -> Bool {
        if activeQuotaCycle != nil, let s = customStartSec, let e = customEndExclusiveSec, e > s {
            return true
        }
        if case .valid = customDateRangeValidation() { return true }
        return false
    }

    private func customRangeDayCount() -> Int? {
        if case .valid(let days) = customDateRangeValidation() { return days }
        return nil
    }

    enum CustomDatePreset: Int, CaseIterable {
        case thisWeek = 0
        case lastWeek = 1
        case thisMonth = 2
        case lastMonth = 3
        case thisYear = 4
    }

    static func presetDateRange(
        _ preset: CustomDatePreset,
        now: Date = Date(),
        firstWeekday: Int = Calendar.current.firstWeekday
    ) -> (start: String, end: String) {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = .current
        cal.firstWeekday = firstWeekday
        let today = cal.startOfDay(for: now)
        let weekday = cal.component(.weekday, from: today)
        let weekOffset = (weekday - firstWeekday + 7) % 7
        switch preset {
        case .thisWeek:
            let start = cal.date(byAdding: .day, value: -weekOffset, to: today) ?? today
            return (isoDayString(from: start), isoDayString(from: today))
        case .lastWeek:
            let thisWeekStart = cal.date(byAdding: .day, value: -weekOffset, to: today) ?? today
            let start = cal.date(byAdding: .day, value: -7, to: thisWeekStart) ?? thisWeekStart
            let end = cal.date(byAdding: .day, value: -1, to: thisWeekStart) ?? thisWeekStart
            return (isoDayString(from: start), isoDayString(from: end))
        case .thisMonth:
            let comps = cal.dateComponents([.year, .month], from: today)
            let firstOfMonth = cal.date(from: comps) ?? today
            return (isoDayString(from: firstOfMonth), isoDayString(from: today))
        case .lastMonth:
            let comps = cal.dateComponents([.year, .month], from: today)
            let firstOfCurrent = cal.date(from: comps) ?? today
            let lastOfPrev = cal.date(byAdding: .day, value: -1, to: firstOfCurrent) ?? today
            let prevComps = cal.dateComponents([.year, .month], from: lastOfPrev)
            let firstOfPrev = cal.date(from: prevComps) ?? lastOfPrev
            return (isoDayString(from: firstOfPrev), isoDayString(from: lastOfPrev))
        case .thisYear:
            let comps = cal.dateComponents([.year], from: today)
            let firstOfYear = cal.date(from: DateComponents(year: comps.year, month: 1, day: 1)) ?? today
            return (isoDayString(from: firstOfYear), isoDayString(from: today))
        }
    }

    private func matchedCalendarPreset() -> CustomDatePreset? {
        guard activeQuotaCycle == nil else { return nil }
        if let preferred = selectedCalendarPreset {
            let range = Self.presetDateRange(preferred)
            if customStartDate == range.start && customEndDate == range.end {
                return preferred
            }
        }
        for preset in CustomDatePreset.allCases {
            let range = Self.presetDateRange(preset)
            if customStartDate == range.start && customEndDate == range.end {
                return preset
            }
        }
        return nil
    }

    private func presetShortTitle(_ preset: CustomDatePreset) -> String {
        switch preset {
        case .thisWeek: return L10n.t("usage.custom.preset.this_week")
        case .lastWeek: return L10n.t("usage.custom.preset.last_week")
        case .thisMonth: return L10n.t("usage.custom.preset.this_month")
        case .lastMonth: return L10n.t("usage.custom.preset.last_month")
        case .thisYear: return L10n.t("usage.custom.preset.this_year")
        }
    }

    private struct QuotaCycleContext {
        let options: [UsageQuotaCycleOption]
        let poolEstimateOptions: [UsageQuotaCycleOption]
        let targetAccountId: String?
        let sourceEnvironmentId: String?
        let displayName: String
        let email: String
        let subscriptionTier: String?
    }

    private func liveDashboardQuotaSource(matchingEmailLower targetLower: String) -> [String: Any]? {
        let candidates = [
            app.overview?.lastSuccessfulSummary?["accounts"] as? [String: Any],
            app.cachedDashboardBootstrapSummary?["accounts"] as? [String: Any]
        ].compactMap { $0 }
        for cand in candidates {
            let activeEmail = ((cand["activeEmail"] as? String) ?? (cand["email"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let liveEmail = (cand["liveAccountEmail"] as? String ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let matchesEmail = (!activeEmail.isEmpty && activeEmail.lowercased() == targetLower)
                || (activeEmail.isEmpty && !liveEmail.isEmpty && liveEmail.lowercased() == targetLower)
            guard matchesEmail else { continue }
            let contract = QuotaPresentation.contract(cand)
            guard !contract.displayGroups.isEmpty || contract.hasContract else { continue }
            var normalized = cand
            let resolvedEmail = activeEmail.isEmpty ? liveEmail : activeEmail
            if (normalized["email"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               !resolvedEmail.isEmpty {
                normalized["email"] = resolvedEmail
            }
            if (normalized["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               let activeName = (cand["activeName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !activeName.isEmpty {
                normalized["name"] = activeName
            }
            if (normalized["subscription_tier"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let tier = ((cand["activeTier"] as? String) ?? (cand["tier"] as? String) ?? app.statusValue.activeSubscriptionTier)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !tier.isEmpty {
                    normalized["subscription_tier"] = tier
                }
            }
            return normalized
        }
        return nil
    }

    private func resolveQuotaCycleContext(now: Date = Date()) -> QuotaCycleContext {
        let explicitAccountFilter: String? = selectedAccountId != "all" ? selectedAccountId : nil
        var targetAccId: String? = explicitAccountFilter
        var sourceEnvId: String? = nil
        var rawQuotaSource: [String: Any]? = nil
        var fallbackName = ""
        var fallbackEmail = ""
        var fallbackTier = ""

        func findSavedAccount(matching idOrEmail: String) -> [String: Any]? {
            let lowered = idOrEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return app.cachedAccounts.first(where: {
                let id = (($0["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let email = (($0["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return id == idOrEmail || (!lowered.isEmpty && email == lowered)
            })
        }

        func findRemoteHostForQuotaCycle(matchingAccountId accId: String?, preferredEnvId: String?) -> CanonicalHostEnvironment? {
            let prefEnv = preferredEnvId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let eligibleHosts = app.canonicalRemoteHosts()
                .filter { host in
                    guard host.state.isLiveOrRecent, !host.rawSession.isEmpty else { return false }
                    let remoteContract = QuotaPresentation.contract(host.rawSession)
                    return !remoteContract.displayGroups.isEmpty || remoteContract.hasContract
                }
                .sorted { lhs, rhs in
                    let lhsPref = !prefEnv.isEmpty && prefEnv != "all" && prefEnv != "local" && lhs.environmentId == prefEnv
                    let rhsPref = !prefEnv.isEmpty && prefEnv != "all" && prefEnv != "local" && rhs.environmentId == prefEnv
                    if lhsPref != rhsPref { return lhsPref }
                    if lhs.state.sortPriority != rhs.state.sortPriority {
                        return lhs.state.sortPriority > rhs.state.sortPriority
                    }
                    return lhs.quotaLastUpdated > rhs.quotaLastUpdated
                }
            if let accId, !accId.isEmpty {
                let explicitSaved = findSavedAccount(matching: accId)
                let explicitEmailLower = ((explicitSaved?["email"] as? String) ?? accId)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .lowercased()
                return eligibleHosts.first { host in
                    let sshEmail = host.email.trimmingCharacters(in: .whitespacesAndNewlines)
                    let sshEmailLower = sshEmail.lowercased()
                    let sshSaved = sshEmail.isEmpty ? nil : findSavedAccount(matching: sshEmail)
                    let sshSavedId = ((sshSaved?["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let matchedLocalId = (host.matchedLocalAccountId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    return accId == sshSavedId
                        || (!matchedLocalId.isEmpty && accId == matchedLocalId)
                        || (!sshEmailLower.isEmpty && explicitEmailLower == sshEmailLower)
                }
            }
            guard !prefEnv.isEmpty, prefEnv != "all", prefEnv != "local" else { return nil }
            return eligibleHosts.first { $0.environmentId == prefEnv }
        }

        if selectedEnvironmentId != "all" && selectedEnvironmentId != "local" {
            if let host = app.canonicalRemoteHosts().first(where: { $0.environmentId == selectedEnvironmentId }),
               !host.rawSession.isEmpty {
                let remoteContract = QuotaPresentation.contract(host.rawSession)
                if !remoteContract.displayGroups.isEmpty || remoteContract.hasContract {
                    let sshEmail = host.email.trimmingCharacters(in: .whitespacesAndNewlines)
                    let sshEmailLower = sshEmail.lowercased()
                    let sshSaved = sshEmail.isEmpty ? nil : findSavedAccount(matching: sshEmail)
                    let sshSavedId = ((sshSaved?["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let explicitSaved = explicitAccountFilter.flatMap { findSavedAccount(matching: $0) }
                    let explicitEmailLower = ((explicitSaved?["email"] as? String) ?? explicitAccountFilter ?? "")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                        .lowercased()

                    // P1-2: Never pair SSH host B's quota percentage with a different explicitly selected account A.
                    let sshMatchesSelectedAccount: Bool
                    if let explicitId = explicitAccountFilter {
                        sshMatchesSelectedAccount = !sshEmailLower.isEmpty
                            && (explicitId == sshSavedId || explicitEmailLower == sshEmailLower)
                    } else {
                        sshMatchesSelectedAccount = true
                    }

                    if sshMatchesSelectedAccount {
                        rawQuotaSource = host.rawSession
                        sourceEnvId = selectedEnvironmentId
                        fallbackName = host.name
                        fallbackEmail = host.email
                        fallbackTier = host.tier
                        if targetAccId == nil {
                            if !sshSavedId.isEmpty {
                                targetAccId = sshSavedId
                            } else if !sshEmail.isEmpty {
                                targetAccId = sshEmail
                            }
                        }
                    }
                }
            }
        }

        if rawQuotaSource == nil {
            let liveEmail = app.statusValue.liveAccountEmail.trimmingCharacters(in: .whitespacesAndNewlines)
            let liveEmailLower = liveEmail.lowercased()
            let matchedLiveSaved = liveEmailLower.isEmpty ? nil : findSavedAccount(matching: liveEmail)

            if let accId = targetAccId {
                let lowered = accId.lowercased()
                if let matched = findSavedAccount(matching: accId) {
                    rawQuotaSource = matched
                } else if !liveEmailLower.isEmpty,
                          lowered == liveEmailLower,
                          matchedLiveSaved == nil,
                          let liveDash = liveDashboardQuotaSource(matchingEmailLower: liveEmailLower) {
                    // D3-2: Unsaved local live account keeps its own dashboard/status quota rather than falling back.
                    rawQuotaSource = liveDash
                    fallbackName = ((liveDash["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    fallbackEmail = liveEmail
                    fallbackTier = ((liveDash["subscription_tier"] as? String) ?? app.statusValue.activeSubscriptionTier)
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                } else if let active = app.resolvedMenuAccount() {
                    let id = ((active["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let email = ((active["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if id == accId || email == lowered {
                        rawQuotaSource = active
                    }
                }
                // D3-1: Drilling into an unsaved SSH account cycle switches selectedEnvironmentId to "all";
                // resolve back against live/recent canonicalRemoteHosts() (preferring environmentIdBeforeQuotaCycle).
                if rawQuotaSource == nil,
                   selectedEnvironmentId == "all",
                   let host = findRemoteHostForQuotaCycle(matchingAccountId: accId, preferredEnvId: environmentIdBeforeQuotaCycle) {
                    rawQuotaSource = host.rawSession
                    sourceEnvId = host.environmentId
                    fallbackName = host.name
                    fallbackEmail = host.email
                    fallbackTier = host.tier
                }
            } else if selectedEnvironmentId == "all",
                      let prefEnv = environmentIdBeforeQuotaCycle,
                      !prefEnv.isEmpty,
                      prefEnv != "all",
                      prefEnv != "local",
                      let host = findRemoteHostForQuotaCycle(matchingAccountId: nil, preferredEnvId: prefEnv) {
                rawQuotaSource = host.rawSession
                sourceEnvId = host.environmentId
                fallbackName = host.name
                fallbackEmail = host.email
                fallbackTier = host.tier
                let sshEmail = host.email.trimmingCharacters(in: .whitespacesAndNewlines)
                let sshSavedId = sshEmail.isEmpty ? "" : ((findSavedAccount(matching: sshEmail)?["id"] as? String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !sshSavedId.isEmpty {
                    targetAccId = sshSavedId
                } else if !sshEmail.isEmpty {
                    targetAccId = sshEmail
                }
            } else if !liveEmailLower.isEmpty, matchedLiveSaved == nil {
                // D3-2: Local live account is not saved; do not misattribute cachedAccounts.first via resolvedMenuAccount().
                targetAccId = liveEmail
                fallbackEmail = liveEmail
                fallbackTier = app.statusValue.activeSubscriptionTier.trimmingCharacters(in: .whitespacesAndNewlines)
                if let liveDash = liveDashboardQuotaSource(matchingEmailLower: liveEmailLower) {
                    rawQuotaSource = liveDash
                    fallbackName = ((liveDash["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let dashTier = (liveDash["subscription_tier"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    if !dashTier.isEmpty { fallbackTier = dashTier }
                }
            } else {
                if let active = app.resolvedMenuAccount() {
                    rawQuotaSource = active
                    let id = ((active["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let email = ((active["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    targetAccId = !id.isEmpty ? id : (!email.isEmpty ? email : nil)
                } else if !app.activeAccountId.isEmpty,
                          let matched = app.cachedAccounts.first(where: { ($0["id"] as? String) == app.activeAccountId }) {
                    rawQuotaSource = matched
                    targetAccId = app.activeAccountId
                } else if let firstAcc = app.cachedAccounts.first {
                    rawQuotaSource = firstAcc
                    targetAccId = (firstAcc["id"] as? String) ?? (firstAcc["email"] as? String)
                }
            }
        }

        let contract = rawQuotaSource.map { QuotaPresentation.contract($0) }
        let options = UsageQuotaCycleCatalog.buildOptions(
            contract: contract,
            targetAccountId: targetAccId,
            now: now,
            separateFamilies: false
        )
        let poolEstimateOptions = UsageQuotaCycleCatalog.buildOptions(
            contract: contract,
            targetAccountId: targetAccId,
            now: now,
            separateFamilies: true
        )
        let rawName = ((rawQuotaSource?["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawEmail = ((rawQuotaSource?["email"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawTier = ((rawQuotaSource?["subscription_tier"] as? String) ?? (rawQuotaSource?["tier"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = rawName.isEmpty ? fallbackName : rawName
        let email = rawEmail.isEmpty ? fallbackEmail : rawEmail
        let normalizedTier = AccountIdentity.normalizeTier(rawTier.isEmpty ? fallbackTier : rawTier)
        return QuotaCycleContext(
            options: options,
            poolEstimateOptions: poolEstimateOptions,
            targetAccountId: targetAccId,
            sourceEnvironmentId: sourceEnvId,
            displayName: displayName,
            email: email,
            subscriptionTier: normalizedTier.isEmpty ? nil : normalizedTier
        )
    }

    private func reconcileActiveQuotaCycleForCurrentScope() {
        guard let current = activeQuotaCycle else { return }
        let ctx = resolveQuotaCycleContext()
        if selectedAccountId == "all" && ctx.sourceEnvironmentId == nil {
            activeQuotaCycle = nil
            syncCustomDateControls()
            return
        }
        let matched = ctx.poolEstimateOptions.first(where: { $0.id == current.id && $0.isAvailable })
            ?? ctx.options.first(where: { $0.id == current.id && $0.isAvailable })
            ?? ctx.options.first(where: { $0.window == current.window && $0.isAvailable })
            ?? ctx.poolEstimateOptions.first(where: { $0.window == current.window && $0.isAvailable })
        if let matched, matched.targetAccountId == ctx.targetAccountId {
            activeQuotaCycle = matched
            if let s = matched.startSec, let e = matched.endExclusiveSec {
                customStartDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(s)))
                customEndDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(max(s, e - 1))))
            }
        } else {
            activeQuotaCycle = nil
        }
        syncCustomDateControls()
    }

    func resolveQuotaCycleCatalog(now: Date = Date()) -> [UsageQuotaCycleOption] {
        resolveQuotaCycleContext(now: now).options
    }

    @objc func showQuotaEquivalenceSheet() {
        guard let window = app.window, window.activeSheetWindow == nil else { return }
        dismissCustomRangePopover()
        let ctx = resolveQuotaCycleContext()
        let controller = QuotaEquivalenceSheetController(
            app: app,
            cycleOptions: ctx.poolEstimateOptions,
            targetAccountId: ctx.targetAccountId,
            accountDisplayName: ctx.displayName,
            accountEmail: ctx.email,
            subscriptionTier: ctx.subscriptionTier,
            onInspectCycle: { [weak self] option in
                self?.applyQuotaCycleOption(option)
            },
            onRequestRefreshQuota: { [weak self] in
                self?.requestQuotaRefreshFromEstimateSheet()
            },
            onRebuildForLocaleChange: { [weak self] in
                self?.resolveQuotaCycleContext().poolEstimateOptions
            }
        )
        quotaEquivalenceSheet = controller
        controller.show(in: window) { [weak self, weak controller] in
            guard let self, let controller else { return }
            if self.quotaEquivalenceSheet === controller {
                self.quotaRefreshSheetPollTimer?.invalidate()
                self.quotaRefreshSheetPollTimer = nil
                self.quotaRefreshSheetPollStartedAt = nil
                self.quotaEquivalenceSheet = nil
            }
        }
    }

    private func requestQuotaRefreshFromEstimateSheet() {
        guard let sheetCtrl = quotaEquivalenceSheet, app.reachable else { return }
        sheetCtrl.setQuotaRefreshing(true)
        let currentCtx = resolveQuotaCycleContext()
        if let sourceEnvId = currentCtx.sourceEnvironmentId,
           sourceEnvId != "all",
           sourceEnvId != "local" {
            app.refreshRemoteQuota(environmentId: sourceEnvId, onError: { [weak self, weak sheetCtrl] errMsg in
                let finish = {
                    guard let self, let sheetCtrl, self.quotaEquivalenceSheet === sheetCtrl else { return }
                    let refreshed = self.resolveQuotaCycleContext()
                    sheetCtrl.setQuotaRefreshing(false)
                    sheetCtrl.setQuotaRefreshError(errMsg)
                    sheetCtrl.reload(
                        cycleOptions: refreshed.poolEstimateOptions,
                        targetAccountId: refreshed.targetAccountId,
                        accountDisplayName: refreshed.displayName,
                        accountEmail: refreshed.email,
                        subscriptionTier: refreshed.subscriptionTier
                    )
                }
                if Thread.isMainThread { finish() } else { DispatchQueue.main.async(execute: finish) }
            })
            return
        }
        if let targetId = currentCtx.targetAccountId,
           !targetId.isEmpty,
           app.cachedAccounts.contains(where: { ($0["id"] as? String) == targetId }) {
            app.refreshSingleAccountQuota(id: targetId) { [weak self, weak sheetCtrl] response in
                let finish = {
                    guard let self, let sheetCtrl, self.quotaEquivalenceSheet === sheetCtrl else { return }
                    let errMsg: String?
                    switch response {
                    case .failure(let error):
                        errMsg = error.localizedDescription
                    case .success(let value):
                        if value["standbyDeferred"] as? Bool == true {
                            let notice = (value["notice"] as? String ?? value["message"] as? String)?
                                .trimmingCharacters(in: .whitespacesAndNewlines)
                            errMsg = (notice?.isEmpty == false) ? notice : nil
                        } else {
                            let accErr = (value["account"] as? [String: Any])?["quota_refresh_error"] as? String
                            let cleaned = accErr?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                            errMsg = cleaned.isEmpty ? nil : cleaned
                        }
                    }
                    let refreshed = self.resolveQuotaCycleContext()
                    sheetCtrl.setQuotaRefreshing(false)
                    sheetCtrl.setQuotaRefreshError(errMsg)
                    sheetCtrl.reload(
                        cycleOptions: refreshed.poolEstimateOptions,
                        targetAccountId: refreshed.targetAccountId,
                        accountDisplayName: refreshed.displayName,
                        accountEmail: refreshed.email,
                        subscriptionTier: refreshed.subscriptionTier
                    )
                }
                if Thread.isMainThread { finish() } else { DispatchQueue.main.async(execute: finish) }
            }
            return
        }
        if !app.quotaRefreshing && app.pendingAccountTaskId != nil {
            sheetCtrl.setQuotaRefreshing(false)
            sheetCtrl.setQuotaRefreshError(L10n.t("assistant_account.refresh_in_progress"))
            return
        }
        app.refreshAccountQuotas()
        quotaRefreshSheetPollTimer?.invalidate()
        quotaRefreshSheetPollStartedAt = Date()
        let timer = Timer(timeInterval: 0.35, repeats: true) { [weak self, weak sheetCtrl, weak app = self.app] t in
            guard let self, let sheetCtrl, let app else {
                t.invalidate()
                return
            }
            guard self.quotaEquivalenceSheet === sheetCtrl else {
                t.invalidate()
                self.quotaRefreshSheetPollTimer = nil
                self.quotaRefreshSheetPollStartedAt = nil
                return
            }
            let elapsed = self.quotaRefreshSheetPollStartedAt.map { Date().timeIntervalSince($0) } ?? 0
            if !app.quotaRefreshing || elapsed >= 45 {
                let refreshErr: String? = app.quotaRefreshError ?? (elapsed >= 45 ? L10n.t("assistant_account.refresh_task_missing") : nil)
                t.invalidate()
                self.quotaRefreshSheetPollTimer = nil
                self.quotaRefreshSheetPollStartedAt = nil
                app.fetchAccountList(notifyPage: false) { [weak self, weak sheetCtrl, weak app] _ in
                    guard let self, let sheetCtrl, app != nil, self.quotaEquivalenceSheet === sheetCtrl else { return }
                    let refreshed = self.resolveQuotaCycleContext()
                    sheetCtrl.setQuotaRefreshing(false)
                    sheetCtrl.setQuotaRefreshError(refreshErr)
                    sheetCtrl.reload(
                        cycleOptions: refreshed.poolEstimateOptions,
                        targetAccountId: refreshed.targetAccountId,
                        accountDisplayName: refreshed.displayName,
                        accountEmail: refreshed.email,
                        subscriptionTier: refreshed.subscriptionTier
                    )
                }
            }
        }
        quotaRefreshSheetPollTimer = timer
        RunLoop.main.add(timer, forMode: .common)
        RunLoop.main.add(timer, forMode: .eventTracking)
    }

    func dismissCustomRangePopover(restoreFocus: Bool = false) {
        if let pop = customRangePopover, pop.isShown {
            pop.performClose(nil)
        }
        customRangePopover = nil
        customRangePopoverController = nil
        if restoreFocus {
            customRangeButton.window?.makeFirstResponder(customRangeButton)
        }
    }

    func popoverDidClose(_ notification: Notification) {
        if (notification.object as? NSPopover) === customRangePopover {
            customRangePopover = nil
            customRangePopoverController = nil
        }
    }

    @objc func toggleCustomRangePopover() {
        if let pop = customRangePopover, pop.isShown {
            dismissCustomRangePopover()
            return
        }
        openCustomRangePopover()
    }

    @objc func trendTitleClicked() {
        guard currentPeriod == "custom" else { return }
        openCustomRangePopover()
    }

    func openCustomRangePopover() {
        dismissCustomRangePopover()
        let options = resolveQuotaCycleCatalog()
        let controller = UsageCustomRangePopoverController(
            startDate: customStartDate,
            endDate: customEndDate,
            cycleOptions: options,
            activeCycleId: currentPeriod == "custom" ? activeQuotaCycle?.id : nil,
            activeCalendarPreset: currentPeriod == "custom" ? matchedCalendarPreset() : nil
        )
        controller.onSelectCycle = { [weak self] option in
            self?.applyQuotaCycleOption(option)
        }
        controller.onSelectPreset = { [weak self] preset in
            self?.applyCustomDatePreset(preset)
        }
        controller.onApplyDates = { [weak self] start, end in
            self?.applyCustomDateRange(startDate: start, endDate: end)
        }
        controller.onDismiss = { [weak self] in
            self?.dismissCustomRangePopover(restoreFocus: true)
        }
        controller.activeCommonPeriodIndex = currentPeriod == "custom" ? nil : selectedPeriodIndex
        if isPeriodSegmentFolded {
            controller.commonPeriodTitles = ["today", "7d", "30d", "all"].map { L10n.t("usage.custom.common.\($0)") }
            controller.onSelectCommonPeriod = { [weak self] idx in
                guard let self else { return }
                self.dismissCustomRangePopover()
                self.periodSegment.selectedSegment = idx
                self.periodChanged(self.periodSegment)
            }
        }

        controller.loadViewIfNeeded()
        let popover = NSPopover()
        popover.behavior = .transient
        popover.animates = Design.shouldAnimate(in: customRangeButton)
        popover.delegate = self
        popover.contentViewController = controller
        customRangePopover = popover
        customRangePopoverController = controller
        popover.show(relativeTo: customRangeButton.bounds, of: customRangeButton, preferredEdge: .maxY)
    }

    private func restoreScopeBeforeQuotaCycleIfNeeded() {
        var didChangeScope = false
        if let previousAcc = accountIdBeforeQuotaCycle {
            accountIdBeforeQuotaCycle = nil
            if selectedAccountId != previousAcc {
                selectedAccountId = previousAcc
                app.usageSelectedAccount = previousAcc
                _ = UsageFilterSupport.syncAccountPopup(
                    accountPopup,
                    accounts: availableAccounts,
                    cachedAccounts: app.cachedAccounts,
                    selectedId: selectedAccountId,
                    allTitle: L10n.t("usage.account.all"),
                    maxWidth: 210,
                    fitsSelectedTitleOnly: true
                )
                didChangeScope = true
            }
        }
        if let previousEnv = environmentIdBeforeQuotaCycle {
            environmentIdBeforeQuotaCycle = nil
            if selectedEnvironmentId != previousEnv {
                selectedEnvironmentId = previousEnv
                app.setUsageFilterScope(
                    EnvironmentScope(rawEnvironmentId: previousEnv),
                    persist: false,
                    syncOverview: false,
                    syncUsagePage: false,
                    syncMenuPanel: true
                )
                refreshEnvironmentContextBarFromCurrentState()
                didChangeScope = true
            }
        }
        if didChangeScope {
            syncContextBarVisibility()
        }
    }

    func applyQuotaCycleOption(_ option: UsageQuotaCycleOption) {
        guard option.isAvailable, let sSec = option.startSec, let eSec = option.endExclusiveSec, eSec > sSec else {
            return
        }
        dismissCustomRangePopover()
        var scopeChanged = false
        if selectedEnvironmentId != "all" {
            if environmentIdBeforeQuotaCycle == nil {
                environmentIdBeforeQuotaCycle = selectedEnvironmentId
            }
            selectedEnvironmentId = "all"
            app.setUsageFilterScope(
                .all,
                persist: false,
                syncOverview: false,
                syncUsagePage: false,
                syncMenuPanel: true
            )
            refreshEnvironmentContextBarFromCurrentState()
            scopeChanged = true
        }
        if selectedAccountId == "all", let targetAcc = option.targetAccountId, !targetAcc.isEmpty {
            if accountIdBeforeQuotaCycle == nil {
                accountIdBeforeQuotaCycle = "all"
            }
            selectedAccountId = targetAcc
            _ = UsageFilterSupport.syncAccountPopup(
                accountPopup,
                accounts: availableAccounts,
                cachedAccounts: app.cachedAccounts,
                selectedId: selectedAccountId,
                allTitle: L10n.t("usage.account.all"),
                maxWidth: 210,
                fitsSelectedTitleOnly: true
            )
            scopeChanged = true
        }
        if scopeChanged {
            syncContextBarVisibility()
        }
        activeQuotaCycle = option
        selectedCalendarPreset = nil
        selectedPeriodIndex = 4
        app.usageSelectedPeriod = 4
        periodSegment.selectedSegment = -1
        customStartDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(sSec)))
        customEndDate = Self.isoDayString(from: Date(timeIntervalSince1970: TimeInterval(max(sSec, eSec - 1))))
        app.usageCustomStartDate = customStartDate
        app.usageCustomEndDate = customEndDate
        syncCustomDateControls()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        scheduleFilterFetch()
    }

    func applyCustomDatePreset(_ preset: CustomDatePreset) {
        let range = Self.presetDateRange(preset)
        applyCustomDateRange(startDate: range.start, endDate: range.end, selectedPreset: preset)
    }

    func applyCustomDateRange(startDate: String, endDate: String, selectedPreset: CustomDatePreset? = nil) {
        dismissCustomRangePopover()
        activeQuotaCycle = nil
        selectedCalendarPreset = selectedPreset
        restoreScopeBeforeQuotaCycleIfNeeded()
        customStartDate = startDate
        customEndDate = endDate
        app.usageCustomStartDate = customStartDate
        app.usageCustomEndDate = customEndDate
        selectedPeriodIndex = 4
        app.usageSelectedPeriod = 4
        periodSegment.selectedSegment = -1
        syncCustomDateControls()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        if !isCustomDateRangeValid() {
            pendingFilterFetchWorkItem?.cancel()
            pendingFilterFetchWorkItem = nil
            pendingFilterFetchGeneration &+= 1
            requestGeneration += 1
            loading = false
            refreshButton.setBusy(false, available: app.reachable)
            syncExportButtonState(for: "custom", environmentId: selectedEnvironmentId, accountId: selectedAccountId)
            return
        }
        scheduleFilterFetch()
    }

    private func syncCustomDateControls() {
        let isCustom = (currentPeriod == "custom")
        customRangeButton.isActiveState = isCustom
        customRangeButton.iconName = (isCustom && activeQuotaCycle != nil) ? "timer" : "calendar"
        if isCustom {
            trendTitleLabel.isHidden = false
            if let cyc = activeQuotaCycle {
                customRangeButton.title = cyc.buttonShortTitle
                trendTitleLabel.stringValue = cyc.trendTitle
                let parts = [
                    cyc.rangeSummaryText,
                    cyc.countdownText,
                    cyc.familyKey != "all" ? L10n.t("usage.custom.cycle.all_models_note") : ""
                ].filter { !$0.isEmpty }
                trendRangeSubtitleLabel.stringValue = parts.joined(separator: " · ")
                trendRangeSubtitleLabel.isHidden = trendRangeSubtitleLabel.stringValue.isEmpty
            } else {
                if let preset = matchedCalendarPreset() {
                    customRangeButton.title = presetShortTitle(preset)
                } else {
                    customRangeButton.title = L10n.t("usage.period.custom")
                }
                trendTitleLabel.stringValue = Self.trendTitleForPeriod("custom")
                if let days = customRangeDayCount() {
                    let countStr = days == 1
                        ? L10n.t("usage.custom.single_day")
                        : L10n.t("usage.custom.days_count", ["days": days])
                    trendRangeSubtitleLabel.stringValue = "\(customStartDate) → \(customEndDate) · \(countStr)"
                    trendRangeSubtitleLabel.isHidden = false
                } else {
                    trendRangeSubtitleLabel.stringValue = ""
                    trendRangeSubtitleLabel.isHidden = true
                }
            }
            requestDetailsButton.isEnabled = isCustomDateRangeValid()
        } else {
            dismissCustomRangePopover()
            customRangeButton.title = isPeriodSegmentFolded
                ? L10n.t("usage.period.\(currentPeriod)")
                : L10n.t("usage.period.more")
            trendTitleLabel.stringValue = Self.trendTitleForPeriod(currentPeriod)
            trendTitleLabel.isHidden = true
            trendRangeSubtitleLabel.stringValue = ""
            trendRangeSubtitleLabel.isHidden = true
            requestDetailsButton.isEnabled = true
        }
        updateHeaderFold()
    }

    func applyExternalFilter(period: Int? = nil, environmentId: String? = nil) {
        if let period {
            let clamped = max(0, min(periods.count - 1, period))
            selectedPeriodIndex = clamped
            periodSegment.selectedSegment = clamped < 4 ? clamped : -1
            if clamped < 4 {
                activeQuotaCycle = nil
                restoreScopeBeforeQuotaCycleIfNeeded()
            }
            app.usageSelectedPeriod = clamped
            syncCustomDateControls()
        }
        if let environmentId {
            let trimmed = environmentId.trimmingCharacters(in: .whitespacesAndNewlines)
            let normalized = trimmed.isEmpty ? "all" : trimmed
            if normalized != selectedEnvironmentId {
                environmentIdBeforeQuotaCycle = nil
            }
            selectedEnvironmentId = normalized
            let scope = EnvironmentScope(rawEnvironmentId: normalized)
            if app.usageFilterScope != scope || app.usageSelectedEnvironment != normalized {
                app.setUsageFilterScope(
                    scope,
                    persist: false,
                    syncOverview: false,
                    syncUsagePage: false,
                    syncMenuPanel: true
                )
            }
            if activeQuotaCycle != nil {
                reconcileActiveQuotaCycleForCurrentScope()
            }
            refreshEnvironmentContextBarFromCurrentState()
            syncContextBarVisibility()
        }
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        fetch(force: false, interruptInFlight: true)
    }

    @objc func periodChanged(_ sender: DesignSegmentedControl) {
        let segIdx = max(0, min(3, sender.selectedSegment))
        selectedPeriodIndex = segIdx
        activeQuotaCycle = nil
        restoreScopeBeforeQuotaCycleIfNeeded()
        app.usageSelectedPeriod = segIdx
        syncCustomDateControls()
        lastFallbackRefetchKey = ""
        scheduleFilterFetch()
    }

    @objc func effortModeChanged(_ sender: DesignSegmentedControl) {
        let split = sender.selectedSegment == 1
        guard split != isEffortSplitMode else { return }
        isEffortSplitMode = split
        app.usageModelEffortSplit = split
        guard !latestReport.isEmpty else { return }
        let summary = latestReport["summary"] as? [String: Any] ?? [:]
        let total = intVal(summary, "totalTokens")
        let usd = doubleVal(summary, "estimatedUsd")
        updateChartsAndBreakdown(summary: summary, value: latestReport, segIdx: selectedPeriodIndex, totalTokens: total, totalUsd: usd)
    }

    @objc func accountChanged(_ sender: NSPopUpButton) {
        let next = ((sender.selectedItem?.representedObject as? String) ?? "all").trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = (next.isEmpty || next == "unattributed") ? "all" : next
        if let cell = sender.cell as? DesignPopUpCell {
            cell.visualStyle = .headerPill
            cell.customHeight = 26
            cell.fitsSelectedTitleOnly = true
            cell.isActiveState = (normalized != "all")
        }
        _ = Design.syncPopUpWidth(sender, maxWidth: 210)
        sender.toolTip = nil
        sender.needsDisplay = true
        guard normalized != selectedAccountId else { return }
        accountIdBeforeQuotaCycle = nil
        selectedAccountId = normalized
        app.usageSelectedAccount = normalized
        if activeQuotaCycle != nil {
            reconcileActiveQuotaCycleForCurrentScope()
        }
        syncContextBarVisibility()
        lastFallbackRefetchKey = ""
        renderedSnapshotKey = ""
        scheduleFilterFetch()
    }

    @objc func refreshUsage() {
        guard !loading else { return }
        lastFallbackRefetchKey = ""
        fetch(force: true)
    }

    /// E02: 仅在数据/时间范围/任务状态变化或距上次刷新 ≥15s 时重新拉取；hover 与滚动不再每 3 秒被打断。
    func update(force: Bool = false) {
        let appEnv = app.usageFilterScope.rawEnvironmentId
        if appEnv != selectedEnvironmentId {
            environmentIdBeforeQuotaCycle = nil
            selectedEnvironmentId = appEnv
            if activeQuotaCycle != nil {
                reconcileActiveQuotaCycleForCurrentScope()
            }
            refreshEnvironmentContextBarFromCurrentState()
            syncContextBarVisibility()
            lastFallbackRefetchKey = ""
            renderedSnapshotKey = ""
            fetch(force: force, interruptInFlight: true)
            return
        }
        if force {
            pendingFilterFetchGeneration &+= 1
            fetch(force: true, interruptInFlight: true)
            return
        }
        guard !loading else { return }
        let key = metricsKeyForCurrentPeriod()
        let timeExpired = Date().timeIntervalSince(lastFetchTime) >= 15.0
        if !timeExpired && key == metricsKey { return }
        fetch(force: false)
    }

    private func metricsKeyForCurrentPeriod() -> String {
        let period = currentPeriod
        let dateSuffix: String
        if period == "custom" {
            if let sSec = customStartSec, let eSec = customEndExclusiveSec {
                dateSuffix = "_ts_\(sSec)_\(eSec)"
            } else {
                dateSuffix = "_\(customStartDate)_\(customEndDate)"
            }
        } else {
            dateSuffix = ""
        }
        return "\(period)\(dateSuffix)_\(selectedEnvironmentId)_\(selectedAccountId)_\(app.activeAccountId)_\(app.statusValue.activeAccountEmail)_\(app.statusValue.remoteSyncRevision)_\(app.reachable)"
    }

    private func formatCompactTokens(_ count: Int) -> String {
        InterfaceText.formatCompactTokens(count, formatSmallWithLocale: true)
    }

    /// F14: one currency format everywhere on the usage surfaces.
    private func formatUsd(_ value: Double) -> String {
        InterfaceText.formatUsd(value)
    }

    private func syncExportButtonState(for period: String, environmentId: String? = nil, accountId: String? = nil) {
        let envId = environmentId ?? selectedEnvironmentId
        let accId = accountId ?? selectedAccountId
        let summary = latestReport["summary"] as? [String: Any] ?? [:]
        let invalidCustom = (period == "custom" && !isCustomDateRangeValid())
        exportButton.isEnabled = !loading
            && !invalidCustom
            && UsageQueryIdentity(
                period: period,
                environmentId: envId,
                accountId: accId,
                customStartDate: customStartDate,
                customEndDate: customEndDate,
                customStartSec: customStartSec,
                customEndExclusiveSec: customEndExclusiveSec
            ).matches(latestReport)
            && latestReport["snapshotId"] != nil
            && (summary["availability"] as? String) != "unavailable"
    }

    func fetch(force: Bool = false, interruptInFlight: Bool = false) {
        if loading && !interruptInFlight { return }
        pendingFilterFetchWorkItem?.cancel()
        pendingFilterFetchWorkItem = nil
        pendingFilterFetchGeneration &+= 1
        let requestKey = metricsKeyForCurrentPeriod()
        let segIdx = selectedPeriodIndex
        let period = currentPeriod
        let requestedEnv = selectedEnvironmentId
        let requestedAcc = selectedAccountId
        let reqStart = period == "custom" ? customStartDate : ""
        let reqEnd = period == "custom" ? customEndDate : ""
        let reqStartSec = period == "custom" ? customStartSec : nil
        let reqEndSec = period == "custom" ? customEndExclusiveSec : nil
        let reqCycle = period == "custom" ? activeQuotaCycle : nil
        syncCustomDateControls()
        if period == "custom" && !isCustomDateRangeValid() {
            loading = false
            refreshButton.setBusy(false, available: app.reachable)
            syncExportButtonState(for: period, environmentId: requestedEnv, accountId: requestedAcc)
            return
        }
        let periodToken: String
        if period == "custom" {
            if let sSec = reqStartSec, let eSec = reqEndSec {
                periodToken = "\(period):ts:\(sSec)..\(eSec)"
            } else {
                periodToken = "\(period):\(reqStart)..\(reqEnd)"
            }
        } else {
            periodToken = period
        }
        let cacheKey = (requestedEnv == "all" && requestedAcc == "all") ? periodToken : "\(periodToken)|env=\(requestedEnv)|acc=\(requestedAcc)"
        let identity = UsageQueryIdentity(
            period: period,
            environmentId: requestedEnv,
            accountId: requestedAcc,
            customStartDate: reqStart,
            customEndDate: reqEnd,
            customStartSec: reqStartSec,
            customEndExclusiveSec: reqEndSec
        )
        if !force, let preloaded = app.cachedUsageReportsByPeriod[cacheKey], !identity.matches(latestReport), identity.matches(preloaded) {
            applyUsagePayload(preloaded, period: period, segIdx: segIdx, requestKey: requestKey, environmentId: requestedEnv, accountId: requestedAcc)
            if selectedEnvironmentId != requestedEnv || selectedAccountId != requestedAcc {
                return
            }
        }
        requestGeneration += 1
        let gen = requestGeneration
        loading = true
        refreshButton.setBusy(true, available: app.reachable)
        exportButton.isEnabled = false

        app.fetchUsageSummary(
            period: period,
            environmentId: requestedEnv,
            accountId: requestedAcc,
            startDate: period == "custom" ? reqStart : nil,
            endDate: period == "custom" ? reqEnd : nil,
            startSec: reqStartSec,
            endExclusiveSec: reqEndSec,
            cycleWindow: reqCycle?.window,
            cycleFamily: reqCycle?.familyKey,
            cycleResetTime: reqCycle?.resetTimeIso,
            force: force,
            allowCached: !force
        ) { [weak self, weak app = self.app] response in
            guard let self, let _ = app else { return }
            guard gen == self.requestGeneration else { return }
            self.loading = false
            self.refreshButton.setBusy(false, available: self.app.reachable)
            self.lastFetchTime = Date()
            let activePeriod = self.currentPeriod
            let sameCustom = (period != "custom")
                || (reqStartSec != nil
                    ? (reqStartSec == self.customStartSec && reqEndSec == self.customEndExclusiveSec)
                    : (self.customStartSec == nil && reqStart == self.customStartDate && reqEnd == self.customEndDate))
            if activePeriod != period
                || !sameCustom
                || self.selectedEnvironmentId != requestedEnv
                || self.selectedAccountId != requestedAcc {
                self.fetch(force: force, interruptInFlight: true)
                return
            }
            switch response {
            case .failure(let error):
                // 失败同样进入 15s 退避，避免每个 3s tick 反复请求。
                self.metricsKey = requestKey
                let sameScope = self.latestReportIdentity?.environmentId == requestedEnv
                    && self.latestReportIdentity?.accountId == requestedAcc
                let rawOldPeriod = (self.latestReport["period"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                self.rawReadErrorMessage = error.localizedDescription
                if sameScope, !self.latestReport.isEmpty, !rawOldPeriod.isEmpty {
                    self.rawReadErrorFallbackPeriod = rawOldPeriod
                    self.rawReadErrorLastOk = self.lastSuccessfulFetchAt
                } else {
                    self.rawReadErrorFallbackPeriod = nil
                    self.rawReadErrorLastOk = nil
                    self.clearDisplayedUsageState(resetIdentity: true)
                }
                self.applyReadErrorBannerText()
                self.syncExportButtonState(for: period, environmentId: requestedEnv, accountId: requestedAcc)
                self.readErrorBannerLabel.textColor = accessibleWarningColor()
                self.readErrorRetryButton.title = L10n.t("usage.error.retry")
                self.readErrorRetryButton.isEnabled = self.app.reachable
                self.readErrorBannerBox.isHidden = false
            case .success(let value):
                self.applyUsagePayload(value, period: period, segIdx: segIdx, requestKey: requestKey, environmentId: requestedEnv, accountId: requestedAcc)
            }
        }
    }

    @discardableResult
    private func updateFilterBar(from value: [String: Any]) -> Bool {
        let prevEnv = selectedEnvironmentId
        let prevAcc = selectedAccountId
        app.syncUsageEnvironmentsFromReport(value)
        let envs = UsageFilterSupport.extractAvailableEnvironments(from: value)
        let accounts = UsageFilterSupport.extractAvailableAccounts(from: value)
        let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: value)
        self.availableEnvironments = envs
        self.availableAccounts = accounts
        let hasSsh = UsageFilterSupport.hasSshEnvironment(environments: envs, breakdown: breakdown)
            || !app.canonicalAllEnvironments(includeLocal: false, includeHistorical: true).isEmpty
        if !hasSsh && selectedEnvironmentId != "all" {
            let stillExists = envs.contains { ($0["id"] as? String) == selectedEnvironmentId }
            if (!stillExists || selectedEnvironmentId == "local") && !envs.isEmpty {
                selectedEnvironmentId = "all"
                app.setUsageFilterScope(
                    .all,
                    persist: true,
                    syncOverview: true,
                    syncUsagePage: false,
                    syncMenuPanel: true
                )
            }
        }
        let pillItems = refreshEnvironmentContextBarFromCurrentState()
        let normalizedAcc = UsageFilterSupport.syncAccountPopup(
            accountPopup,
            accounts: accounts,
            cachedAccounts: app.cachedAccounts,
            selectedId: selectedAccountId,
            allTitle: L10n.t("usage.account.all"),
            maxWidth: 210,
            fitsSelectedTitleOnly: true
        )
        let keepQuotaCycleTargetAccount = activeQuotaCycle != nil
            && selectedAccountId == activeQuotaCycle?.targetAccountId
            && !selectedAccountId.isEmpty
        if !keepQuotaCycleTargetAccount
            && (selectedAccountId == "unattributed"
                || (!(accounts.isEmpty && app.cachedAccounts.isEmpty) && normalizedAcc != selectedAccountId)) {
            selectedAccountId = normalizedAcc
            app.usageSelectedAccount = normalizedAcc
        }
        accountPopup.toolTip = nil
        syncContextBarVisibility()
        let summaryDict = value["summary"] as? [String: Any] ?? [:]
        let isAvailable = (summaryDict["availability"] as? String) != "unavailable"
        syncHistoricalEnvNotice(items: pillItems, available: isAvailable)

        let didFallback = (selectedEnvironmentId != prevEnv) || (selectedAccountId != prevAcc)
        guard didFallback else { return false }
        let reportPeriod = (value["period"] as? String) ?? currentPeriod
        return !UsageQueryIdentity(
            period: reportPeriod,
            environmentId: selectedEnvironmentId,
            accountId: selectedAccountId,
            customStartDate: customStartDate,
            customEndDate: customEndDate,
            customStartSec: customStartSec,
            customEndExclusiveSec: customEndExclusiveSec
        ).matches(value)
    }

    private func syncHistoricalEnvNotice(items: [EnvironmentContextPill.Item], available: Bool) {
        guard available,
              selectedEnvironmentId != "all",
              selectedEnvironmentId != "local",
              let selectedItem = items.first(where: { $0.id == selectedEnvironmentId }) else {
            historicalEnvNoticeBox.isHidden = true
            return
        }
        switch selectedItem.state {
        case .historicalOnly:
            historicalEnvNoticeLabel.stringValue = L10n.t(
                "usage.env.historical_notice",
                ["host": selectedItem.hostLabel],
                fallback: "\(selectedItem.hostLabel) 当前未连接，以下为已同步的历史用量记录。"
            )
            historicalEnvBadge.title = L10n.t("usage.env.historical_badge", fallback: "历史已归档")
            historicalEnvBadge.isHidden = false
            historicalEnvNoticeBox.isHidden = false
        case .offlineRecent:
            historicalEnvNoticeLabel.stringValue = L10n.t(
                "usage.env.offline_recent_notice",
                ["host": selectedItem.hostLabel],
                fallback: "\(selectedItem.hostLabel) 刚刚断开连接，以下为已同步的近期与历史用量。"
            )
            historicalEnvBadge.isHidden = true
            historicalEnvNoticeBox.isHidden = false
        case .online, .authExpired:
            historicalEnvNoticeBox.isHidden = true
        }
    }

    func clearDisplayedUsageState(resetIdentity: Bool) {
        if resetIdentity {
            latestReport = [:]
            latestReportIdentity = nil
            renderedSnapshotKey = ""
            historicalEnvNoticeBox.isHidden = true
        }
        for label in [totalTokensMetric, usdMetric, cacheRateMetric] { label.stringValue = "—" }
        Self.applyRequestsMetricValue(requestsMetric, requests: nil)
        Self.applySpeedMetricValue(speedMetric, tps: nil)
        requestsSubcardBox?.setAccessibilityHelp(nil)
        speedSubcardBox?.setAccessibilityHelp(nil)
        speedDetail.stringValue = L10n.t("usage.speed.no_samples")
        costStatusBadge.isHidden = true
        tokensDetail.stringValue = L10n.t("usage.unavailable.tokens")
        usdDetail.stringValue = L10n.t("usage.unavailable.cost")
        usdDetail.textColor = .secondaryLabelColor
        usdDetail.isHidden = false
        requestsDetail.stringValue = L10n.t("usage.unavailable.requests")
        cacheRateDetail.stringValue = L10n.t("usage.unavailable.cache")
        cacheTrack.update(percent: .nan)
        modelRows = []; effortModelRows = []; hasThinkingEffortVariants = false
        syncContextBarVisibility()
        trendChart.points = []; donutChart.slices = []
        donutChart.isHidden = true
        donutLegendStack.arrangedSubviews.forEach { donutLegendStack.removeArrangedSubview($0); $0.removeFromSuperview() }
        modelsCountLabel.stringValue = ""
        modelsBreakdownStack.arrangedSubviews.forEach { modelsBreakdownStack.removeArrangedSubview($0); $0.removeFromSuperview() }
    }

    func applyUsagePayload(_ value: [String: Any], period: String, segIdx: Int, requestKey: String, environmentId: String? = nil, accountId: String? = nil) {
        let expectedEnv = environmentId ?? selectedEnvironmentId
        let expectedAcc = accountId ?? selectedAccountId
        let identity = UsageQueryIdentity(
            period: period,
            environmentId: expectedEnv,
            accountId: expectedAcc,
            customStartDate: customStartDate,
            customEndDate: customEndDate,
            customStartSec: customStartSec,
            customEndExclusiveSec: customEndExclusiveSec
        )
        guard identity.matches(value) else {
            self.rawReadErrorMessage = nil
            self.rawReadErrorFallbackPeriod = nil
            self.rawReadErrorLastOk = nil
            self.readErrorBannerLabel.stringValue = L10n.t("usage.error.period_mismatch")
            self.readErrorBannerLabel.textColor = accessibleWarningColor()
            self.readErrorRetryButton.title = L10n.t("usage.error.retry")
            self.readErrorRetryButton.isEnabled = self.app.reachable
            self.readErrorBannerBox.isHidden = false
            self.exportButton.isEnabled = false
            self.historicalEnvNoticeBox.isHidden = true
            return
        }
        self.rawReadErrorMessage = nil
        self.rawReadErrorFallbackPeriod = nil
        self.rawReadErrorLastOk = nil
        self.readErrorBannerBox.isHidden = true
        self.readErrorBannerLabel.stringValue = ""
        self.lastSuccessfulFetchAt = Date()
        self.metricsKey = requestKey
        self.latestReport = value
        self.latestReportIdentity = identity
        let summary = value["summary"] as? [String: Any] ?? [:]
        // Request state is independent of chart identity: a successful retry must
        // clear the old error even when the data snapshot itself did not change.
        self.updateReadStatus(summary)
        let didFallbackFilter = self.updateFilterBar(from: value)
        if didFallbackFilter {
            let fallbackKey = "\(period)|\(expectedEnv)|\(expectedAcc)->\(self.selectedEnvironmentId)|\(self.selectedAccountId)"
            if self.lastFallbackRefetchKey != fallbackKey {
                self.lastFallbackRefetchKey = fallbackKey
                self.renderedSnapshotKey = ""
                self.metricsKey = ""
                self.fetch(force: false, interruptInFlight: true)
                return
            }
        } else {
            self.lastFallbackRefetchKey = ""
        }
        let envs = UsageFilterSupport.extractAvailableEnvironments(from: value)
        let breakdown = UsageFilterSupport.extractEnvironmentBreakdown(from: value)
        let total = intVal(summary, "totalTokens")
        let isUnavailable = (summary["availability"] as? String) == "unavailable"
        let envFingerprint = UsageFilterSupport.breakdownFingerprint(breakdown, environments: envs)
        let rawTpsKey = (Self.optionalPositiveDoubleVal(summary, keys: ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps"])
            ?? Self.optionalPositiveDoubleVal(value, keys: ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps"])).map { String(format: "%.1f", $0) } ?? "nil"
        let speedCountKey = intVal(summary, "speedSampleCount", fallback: intVal(summary, "speed_sample_count", fallback: intVal(value, "speedSampleCount", fallback: intVal(value, "speed_sample_count"))))
        let speedOutKey = intVal(summary, "speedOutputTokens", fallback: intVal(summary, "speed_output_tokens", fallback: intVal(value, "speedOutputTokens", fallback: intVal(value, "speed_output_tokens"))))
        let customRangeKey: String
        if period == "custom" {
            if let sSec = customStartSec, let eSec = customEndExclusiveSec {
                customRangeKey = ":ts:\(sSec)..\(eSec)"
            } else {
                customRangeKey = ":\(customStartDate)..\(customEndDate)"
            }
        } else {
            customRangeKey = ""
        }
        let rawHasEffortFlag = (value["hasThinkingEffortVariants"] as? Bool) ?? (value["has_thinking_effort_variants"] as? Bool)
        let snapshotKey = "\(value["snapshotId"] ?? ""):\(period)\(customRangeKey):\(expectedEnv):\(expectedAcc):\(summary["availability"] ?? ""):\(summary["failedDatabasesCount"] ?? 0):\(summary["skippedLargeRecords"] ?? 0):\(summary["unknownTimeRecords"] ?? 0):\(total):\(rawTpsKey):\(speedCountKey):\(speedOutKey):\(rawHasEffortFlag ?? false):\(envFingerprint)"
        if !snapshotKey.hasPrefix(":") && snapshotKey == self.renderedSnapshotKey {
            self.syncExportButtonState(for: period, environmentId: expectedEnv, accountId: expectedAcc)
            return
        }
        self.renderedSnapshotKey = snapshotKey
        self.syncExportButtonState(for: period, environmentId: expectedEnv, accountId: expectedAcc)
        if isUnavailable {
            self.clearDisplayedUsageState(resetIdentity: false)
            self.statusSummary.stringValue = L10n.t("usage.unavailable.banner"); self.statusSummary.textColor = accessibleWarningColor(); self.footerBox.isHidden = false
            return
        }
        let prompt = intVal(summary, "promptTokens")
        let output = intVal(summary, "candidatesTokens")
        let cached = intVal(summary, "cachedTokens")
        let cacheWrite = intVal(summary, "cacheWriteTokens", fallback: intVal(summary, "cache_write_tokens"))
        let requests = intVal(summary, "requestCount")
        let usd = doubleVal(summary, "estimatedUsd")
        let cacheDenom = prompt + cached + cacheWrite
        let cacheHit = doubleVal(summary, "cacheHitRate", fallback: cacheDenom > 0 ? (Double(cached) / Double(cacheDenom)) * 100.0 : 0.0)

        self.totalTokensMetric.stringValue = self.formatCompactTokens(total)
        let cacheWritePart = cacheWrite > 0 ? L10n.t("usage.tokens.cache_write_part", ["count": self.formatCompactTokens(cacheWrite)]) : ""
        let baseTokensSummary = L10n.t("usage.tokens.summary", [
            "input": self.formatCompactTokens(prompt),
            "cached": self.formatCompactTokens(cached),
            "cacheWrite": cacheWritePart,
            "output": self.formatCompactTokens(output)
        ])
        self.tokensDetail.stringValue = baseTokensSummary
        let rawRows = (value["byModel"] as? [[String: Any]]) ?? (value["models"] as? [[String: Any]]) ?? []
        let rows = ModelUsageFold.sortByUsage(ModelUsageFold.foldThinkingVariants(rawRows))
        let rawEffortRows = (value["byModelEffort"] as? [[String: Any]]) ?? (value["by_model_effort"] as? [[String: Any]]) ?? []
        let detectedVariants = rawEffortRows.contains {
            UsageMetricsPresentation.thinkingEffortDisplayLabel(($0["thinkingEffort"] as? String) ?? ($0["thinking_effort"] as? String)) != nil
        }
        self.hasThinkingEffortVariants = rawHasEffortFlag ?? detectedVariants
        self.effortModelRows = rawEffortRows.isEmpty ? rows : ModelUsageFold.sortByUsage(rawEffortRows)
        self.effortModeSegment.selectedSegment = self.isEffortSplitMode ? 1 : 0
        self.syncContextBarVisibility()
        let pricedCount = (summary["pricedModels"] as? Int) ?? (summary["priced_models"] as? Int) ?? (value["pricedModels"] as? Int) ?? 0
        let unpricedCount = (summary["unpricedModels"] as? Int) ?? (summary["unpriced_models"] as? Int) ?? (value["unpricedModels"] as? Int) ?? 0
        let costSummary = UsageMetricsPresentation.evaluateCost(
            foldedModels: rows,
            pricedCount: pricedCount,
            unpricedCount: unpricedCount,
            usd: usd
        )
        let effectiveUnpricedCount = costSummary.effectiveUnpricedCount
        self.costTitle.stringValue = L10n.t("usage.section.cost")
        let isAllUnpriced = costSummary.isAllUnpriced
        let isPartialCost = costSummary.isPartialCost
        self.usdMetric.stringValue = isAllUnpriced ? L10n.t("menu_panel.usage.unpriced") : self.formatUsd(usd)
        self.costStatusBadge.isHidden = !isPartialCost
        if isPartialCost {
            self.costStatusBadge.title = L10n.t("usage.cost.partial_badge")
            self.costStatusBadge.tint = accessibleWarningColor()
        }
        self.usdDetail.stringValue = ""
        self.usdDetail.isHidden = true

        self.cacheRateMetric.stringValue = UsageMetricsPresentation.formatCacheHitRate(denom: cacheDenom, cacheHitRate: cacheHit)
        self.cacheTrack.update(percent: cacheDenom > 0 ? cacheHit : 0)
        self.cacheRateDetail.stringValue = L10n.t("usage.cache.read_detail", ["count": self.formatCompactTokens(cached)])

        Self.applyRequestsMetricValue(self.requestsMetric, requests: requests)
        let avgIn = requests > 0 ? total / requests : 0
        self.requestsDetail.stringValue = requests > 0 ? L10n.t("usage.requests.avg_per_call", ["count": self.formatCompactTokens(avgIn)]) : L10n.t("usage.requests.none")
        let reqHelp: String? = requests > 0
            ? L10n.t("usage.requests.subcard_tooltip", [
                "count": InterfaceText.formatInteger(requests),
                "avg": self.formatCompactTokens(avgIn)
            ])
            : nil
        self.requestsSubcardBox?.setAccessibilityHelp(reqHelp)
        self.requestsMetric.setAccessibilityHelp(reqHelp)
        self.requestsDetail.setAccessibilityHelp(reqHelp)

        let avgTps = Self.optionalPositiveDoubleVal(summary, keys: ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps"])
            ?? Self.optionalPositiveDoubleVal(value, keys: ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps"])
        let speedSamples = intVal(
            summary,
            "speedSampleCount",
            fallback: intVal(summary, "speed_sample_count", fallback: intVal(value, "speedSampleCount", fallback: intVal(value, "speed_sample_count")))
        )
        let speedOutputTokens = intVal(
            summary,
            "speedOutputTokens",
            fallback: intVal(summary, "speed_output_tokens", fallback: intVal(value, "speedOutputTokens", fallback: intVal(value, "speed_output_tokens")))
        )
        Self.applySpeedMetricValue(self.speedMetric, tps: avgTps)
        if UsageMetricsPresentation.formatOutputTps(avgTps) != nil {
            self.speedDetail.stringValue = speedSamples > 0
                ? L10n.t("usage.speed.weighted_desc", ["count": InterfaceText.formatCompactCount(speedSamples, compactThreshold: 10_000)])
                : ""
            let speedHelp: String? = speedSamples > 0
                ? (speedOutputTokens > 0
                    ? L10n.t("usage.speed.subcard_tooltip_tokens", [
                        "count": InterfaceText.formatInteger(speedSamples),
                        "tokens": self.formatCompactTokens(speedOutputTokens)
                    ])
                    : L10n.t("usage.speed.subcard_tooltip", ["count": InterfaceText.formatInteger(speedSamples)]))
                : nil
            self.speedSubcardBox?.setAccessibilityHelp(speedHelp)
            self.speedMetric.setAccessibilityHelp(speedHelp)
            self.speedDetail.setAccessibilityHelp(speedHelp)
        } else {
            self.speedDetail.stringValue = L10n.t("usage.speed.no_samples")
            self.speedSubcardBox?.setAccessibilityHelp(nil)
            self.speedMetric.setAccessibilityHelp(nil)
            self.speedDetail.setAccessibilityHelp(nil)
        }

        self.updateReadStatus(summary, foldedUnpricedCount: effectiveUnpricedCount)

        let outdated = rows.filter { ($0["pricingStatus"] as? String ?? "") == "expired" }.count
        var costNotes: [String] = []
        if effectiveUnpricedCount > 0 {
            costNotes.append(L10n.t("usage.cost.unpriced_models_note", ["count": effectiveUnpricedCount]))
        }
        if outdated > 0 {
            costNotes.append(L10n.t("usage.cost.outdated_models", ["count": outdated]))
        }
        if !costNotes.isEmpty {
            self.usdDetail.stringValue = costNotes.joined(separator: " · ")
            self.usdDetail.textColor = accessibleWarningColor()
            self.usdDetail.isHidden = false
        } else {
            self.usdDetail.textColor = .secondaryLabelColor
            self.usdDetail.isHidden = true
        }
        self.modelRows = rows
        let scroll = self.view as? NSScrollView
        let preservedOrigin = self.restoreScroll ? self.app.usageScrollOrigin : (scroll?.contentView.bounds.origin ?? .zero)
        self.restoreScroll = false
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0
            ctx.allowsImplicitAnimation = false
            self.updateChartsAndBreakdown(summary: summary, value: value, segIdx: segIdx, totalTokens: total, totalUsd: usd)
            scroll?.layoutSubtreeIfNeeded()
            if let scroll {
                let maxY = max(0, (scroll.documentView?.bounds.height ?? 0) - scroll.contentView.bounds.height)
                let clampedY = max(0, min(preservedOrigin.y, maxY))
                scroll.contentView.scroll(to: NSPoint(x: 0, y: clampedY))
                scroll.reflectScrolledClipView(scroll.contentView)
            }
        }
    }

    func updateReadStatus(_ summary: [String: Any], foldedUnpricedCount: Int? = nil) {
        let failed = intVal(summary, "failedDatabasesCount", fallback: intVal(summary, "failed_databases_count"))
        let skipped = intVal(summary, "skippedLargeRecords", fallback: intVal(summary, "skipped_large_records"))
        let unknown = intVal(summary, "unknownTimeRecords")
        let scanned = intVal(summary, "databasesScanned")
        let discovered = intVal(summary, "databasesDiscovered", fallback: scanned)
        let unpriced = foldedUnpricedCount ?? intVal(summary, "unpricedModels", fallback: intVal(summary, "unpriced_models"))
        let scope = InterfaceText.usageScope(scanned: scanned, discovered: discovered, failed: failed, skipped: skipped, unknown: unknown)
        let cached = summary["availability"] as? String == "cached"
        let rawWarnings = summary["pricing_warnings"] as? [String] ?? []
        let warningCodes = summary["pricing_warning_codes"] as? [String]
        let suppressedCodes: Set<String> = ["legacy_json_migrated", "legacy_ledger_migrated", "historical_receipts_locked"]
        let isLegacyWarningText: (String) -> Bool = { text in
            text.hasPrefix("旧JSON")
                || text.hasPrefix("旧账本")
                || text.hasPrefix("历史金额凭据")
                || text.hasPrefix("Legacy JSON")
                || text.hasPrefix("Legacy ledger")
                || text.hasPrefix("Historical cost")
        }
        let warnings: [String]
        if let warningCodes, warningCodes.count == rawWarnings.count {
            warnings = zip(warningCodes, rawWarnings).compactMap { code, text in
                guard !suppressedCodes.contains(code), !isLegacyWarningText(text) else { return nil }
                return text
            }
        } else {
            warnings = rawWarnings.filter { !isLegacyWarningText($0) }
        }
        var parts: [String] = []
        if cached { parts.append(L10n.t("usage.status.cached_record")) }
        let hasScopeIssue = failed > 0 || skipped > 0 || unknown > 0 || (discovered > 0 && scanned < discovered)
        if hasScopeIssue || cached {
            parts.append(scope)
        }
        if unpriced > 0 {
            parts.append(L10n.t("usage.status.unpriced_models", ["count": unpriced]))
        }
        if !warnings.isEmpty {
            parts.append(warnings.joined(separator: L10n.shared.isEnglish ? "; " : "；"))
        }
        statusSummary.stringValue = parts.joined(separator: " · ")
        let hasWarning = hasScopeIssue || cached || unpriced > 0 || !warnings.isEmpty
        statusSummary.textColor = hasWarning ? accessibleWarningColor() : .secondaryLabelColor
        footerBox.isHidden = !hasWarning
    }

    private func applyReadErrorBannerText() {
        guard !readErrorBannerBox.isHidden || rawReadErrorMessage != nil else { return }
        guard let rawErr = rawReadErrorMessage else { return }
        let safeError = app.maskSensitiveText(rawErr)
        if let rawOldPeriod = rawReadErrorFallbackPeriod {
            let localizedOldPeriod: String
            switch rawOldPeriod {
            case "today": localizedOldPeriod = L10n.t("usage.period.today")
            case "7d": localizedOldPeriod = L10n.t("usage.period.7d")
            case "30d": localizedOldPeriod = L10n.t("usage.period.30d")
            case "all": localizedOldPeriod = L10n.t("usage.period.all")
            case "custom": localizedOldPeriod = L10n.t("usage.period.custom")
            default: localizedOldPeriod = rawOldPeriod
            }
            if let lastOk = rawReadErrorLastOk {
                let timeStr = Self.snapshotTimeFormatter.string(from: lastOk)
                readErrorBannerLabel.stringValue = L10n.t(
                    "usage.error.read_keep_cached_time",
                    ["period": localizedOldPeriod, "time": timeStr, "error": safeError]
                )
            } else {
                readErrorBannerLabel.stringValue = L10n.t(
                    "usage.error.read_keep_cached",
                    ["period": localizedOldPeriod, "error": safeError]
                )
            }
        } else {
            readErrorBannerLabel.stringValue = L10n.t(
                "menu_panel.usage.read_failed",
                ["error": safeError],
                fallback: "读取失败：\(safeError)"
            )
        }
    }

    func updateChartsAndBreakdown(summary: [String: Any], value: [String: Any], segIdx: Int, totalTokens: Int, totalUsd: Double) {
        let signpost = PerformanceSignpost.begin("UsageChartsAndBreakdown")
        defer { PerformanceSignpost.end("UsageChartsAndBreakdown", signpost) }
        if let rows = (value["byModel"] as? [[String: Any]]) ?? (value["models"] as? [[String: Any]]) {
            self.modelRows = ModelUsageFold.sortByUsage(ModelUsageFold.foldThinkingVariants(rows))
        }
        if let rawEffort = (value["byModelEffort"] as? [[String: Any]]) ?? (value["by_model_effort"] as? [[String: Any]]) {
            let detected = rawEffort.contains {
                UsageMetricsPresentation.thinkingEffortDisplayLabel(($0["thinkingEffort"] as? String) ?? ($0["thinking_effort"] as? String)) != nil
            }
            let backendFlag = (value["hasThinkingEffortVariants"] as? Bool) ?? (value["has_thinking_effort_variants"] as? Bool)
            self.hasThinkingEffortVariants = backendFlag ?? detected
            self.effortModelRows = rawEffort.isEmpty ? self.modelRows : ModelUsageFold.sortByUsage(rawEffort)
            self.syncContextBarVisibility()
        }
        let showEffortSplit = hasThinkingEffortVariants && isEffortSplitMode
        let activeRows = showEffortSplit ? effortModelRows : modelRows

        // 1. 更新趋势柱状图
        let resolvedPeriod = periods[max(0, min(periods.count - 1, segIdx))]
        if resolvedPeriod == "today" {
            let hourly = (value["todayHourly"] as? [[String: Any]]) ?? (summary["today_hourly"] as? [[String: Any]]) ?? []
            let pts = UsageTrendChartView.todayPoints(hourly)
            trendChart.points = pts
        } else if resolvedPeriod == "custom" {
            let customRange = (value["customRange"] as? [String: Any]) ?? (value["custom_range"] as? [String: Any])
            let resolvedStart = ((customRange?["startDate"] as? String) ?? (customRange?["start_date"] as? String) ?? customStartDate)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let isExactTimestamp = (customRange?["isExactTimestamp"] as? Bool)
                ?? (customRange?["is_exact_timestamp"] as? Bool)
                ?? (customStartSec != nil)
            let useHourly = (customRange?["useHourly"] as? Bool)
                ?? (customRange?["use_hourly"] as? Bool)
                ?? false
            let isSingleDay = (customRange?["isSingleDay"] as? Bool)
                ?? (customRange?["is_single_day"] as? Bool)
                ?? (!customStartDate.isEmpty && customStartDate == customEndDate)
            if isExactTimestamp && useHourly {
                let hourly = (value["todayHourly"] as? [[String: Any]]) ?? (summary["today_hourly"] as? [[String: Any]]) ?? []
                trendChart.points = UsageTrendChartView.exactHourlyPoints(hourly)
            } else if isSingleDay && !isExactTimestamp {
                let hourly = (value["todayHourly"] as? [[String: Any]]) ?? (summary["today_hourly"] as? [[String: Any]]) ?? []
                let isToday = resolvedStart == Self.isoDayString(from: Date())
                trendChart.points = UsageTrendChartView.hourlyPoints(hourly, isToday: isToday, datePrefix: resolvedStart.isEmpty ? nil : resolvedStart)
            } else {
                let daily = (value["dailyTrends"] as? [[String: Any]]) ?? (summary["daily_trends"] as? [[String: Any]]) ?? []
                let todayIso = isExactTimestamp ? Self.isoDayString(from: Date()) : nil
                trendChart.points = UsageTrendChartView.dailyPoints(daily, markFutureAfter: todayIso)
            }
        } else {
            let daily = (value["dailyTrends"] as? [[String: Any]]) ?? (summary["daily_trends"] as? [[String: Any]]) ?? []
            // segIdx == 1: 7天; segIdx == 2: 30天; segIdx == 3: 全部 (展示完整 30 天或更长历史，长跨度由 dailyPoints 自动周/月聚合)
            let count = segIdx == 1 ? 7 : (segIdx == 2 ? 30 : max(30, daily.count))
            let slice = Array(daily.suffix(count))
            trendChart.points = UsageTrendChartView.dailyPoints(slice)
        }
        let maxPoint = trendChart.points.max(by: { $0.tokens < $1.tokens })
        let peakText = (maxPoint != nil && maxPoint!.tokens > 0) ? L10n.t("usage.chart.peak_suffix", ["label": maxPoint!.label, "tokens": formatCompactTokens(maxPoint!.tokens)]) : ""
        trendChart.setAccessibilityElement(true)
        trendChart.setAccessibilityLabel("\(trendTitleLabel.stringValue)\(peakText)")

        // 2. 更新环图与图例（始终按模型基座汇总，避免底部思考档切换反向联动上方费用卡；超出项合并为「其他」）
        donutLegendStack.arrangedSubviews.forEach {
            donutLegendStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        var slices: [ModelDonutChartView.Slice] = []

        // 先筛选已计价且有费用的模型，按费用降序排序
        let pricedModels = modelRows.filter {
            let mUsd = doubleVal($0, "estimatedUsd", fallback: doubleVal($0, "estimated_usd"))
            let isPriced = (($0["priced"] as? Bool) ?? (mUsd > 0)) || ($0["partiallyPriced"] as? Bool == true)
            return isPriced && mUsd > 0
        }.sorted {
            let u1 = doubleVal($0, "estimatedUsd", fallback: doubleVal($0, "estimated_usd"))
            let u2 = doubleVal($1, "estimatedUsd", fallback: doubleVal($1, "estimated_usd"))
            return u1 > u2
        }

        let totalPricedUsd = pricedModels.reduce(0.0) { $0 + doubleVal($1, "estimatedUsd", fallback: doubleVal($1, "estimated_usd")) }
        let effectiveTotalUsd = max(totalUsd, totalPricedUsd)

        let topCount = 4
        var topSlices: [(name: String, usd: Double, tokens: Int, color: NSColor, accessibilityDetail: String?)] = []
        var otherUsd = 0.0
        var otherTokens = 0
        var otherCount = 0
        var otherItems: [(name: String, usd: Double)] = []

        for (idx, item) in pricedModels.enumerated() {
            let name = InterfaceText.localizedModelLabel(item["model"] as? String)
            let mUsd = doubleVal(item, "estimatedUsd", fallback: doubleVal(item, "estimated_usd"))
            let mTokens = intVal(item, "totalTokens", fallback: intVal(item, "total_tokens"))
            if idx < topCount || pricedModels.count <= 5 {
                let color = palette[idx % palette.count]
                topSlices.append((name: name, usd: mUsd, tokens: mTokens, color: color, accessibilityDetail: nil))
            } else {
                otherUsd += mUsd
                otherTokens += mTokens
                otherCount += 1
                otherItems.append((name: name, usd: mUsd))
            }
        }

        if otherCount > 0 && otherUsd > 0 {
            let sep = L10n.shared.isEnglish ? ", " : "、"
            let preview = otherItems.prefix(6).map { "\($0.name) (\(self.formatUsd($0.usd)))" }.joined(separator: sep)
            let tip = otherItems.count > 6 ? "\(preview)…" : preview
            topSlices.append((
                name: L10n.t("usage.donut.other_models", ["count": otherCount]),
                usd: otherUsd,
                tokens: otherTokens,
                color: Design.color(0x94A3B8, 0x64748B),
                accessibilityDetail: tip
            ))
        }

        let allocatedPcts = ModelDonutChartView.allocateRoundedPercentages(
            values: topSlices.map(\.usd),
            total: effectiveTotalUsd
        )

        for (idx, slice) in topSlices.enumerated() {
            slices.append(.init(model: slice.name, usd: slice.usd, tokens: slice.tokens, color: slice.color))

            let dot = NSBox()
            dot.boxType = .custom; dot.borderWidth = 0; dot.cornerRadius = 4; dot.fillColor = slice.color
            dot.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([dot.widthAnchor.constraint(equalToConstant: 8), dot.heightAnchor.constraint(equalToConstant: 8)])

            let pct = allocatedPcts.indices.contains(idx) ? allocatedPcts[idx] : 0
            let pctText = (slice.usd > 0 && pct == 0) ? "<1%" : "\(pct)%"
            let nameLbl = text(slice.name, size: 12, weight: .medium, wrap: false)
            nameLbl.maximumNumberOfLines = 1
            nameLbl.lineBreakMode = .byTruncatingTail
            nameLbl.cell?.wraps = false
            nameLbl.cell?.truncatesLastVisibleLine = true
            nameLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            let usdDisplay = self.formatUsd(slice.usd)
            let valLbl = text(L10n.t("usage.donut.value_share", ["usd": usdDisplay, "pct": pctText]), size: 10.5, weight: .regular, color: .secondaryLabelColor)
            valLbl.lineBreakMode = .byTruncatingTail
            valLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            valLbl.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
            let details = vertical([nameLbl, valLbl], spacing: 1.5)
            fillWidth(nameLbl, in: details); fillWidth(valLbl, in: details)
            let dotWrap = NSView()
            dotWrap.translatesAutoresizingMaskIntoConstraints = false
            dotWrap.addSubview(dot)
            NSLayoutConstraint.activate([
                dotWrap.widthAnchor.constraint(equalToConstant: 8),
                dotWrap.heightAnchor.constraint(equalToConstant: 14),
                dot.centerXAnchor.constraint(equalTo: dotWrap.centerXAnchor),
                dot.centerYAnchor.constraint(equalTo: dotWrap.centerYAnchor)
            ])
            let row = horizontal([dotWrap, details], spacing: 7)
            row.alignment = .top
            row.setAccessibilityHelp(slice.accessibilityDetail)
            nameLbl.setAccessibilityHelp(slice.accessibilityDetail)
            valLbl.setAccessibilityHelp(slice.accessibilityDetail)
            details.translatesAutoresizingMaskIntoConstraints = false
            details.widthAnchor.constraint(equalTo: row.widthAnchor, constant: -15).isActive = true
            donutLegendStack.addArrangedSubview(row)
            fillWidth(row, in: donutLegendStack)
        }

        if slices.isEmpty {
            let zeroHint = activeRows.isEmpty ? L10n.t("usage.donut.empty_calls") : activeRows.contains(where: { $0["priced"] as? Bool == true }) ? L10n.t("usage.donut.zero_cost") : L10n.t("usage.donut.no_pricing")
            let hintLbl = text(zeroHint, size: 12, color: .secondaryLabelColor, wrap: true)
            donutLegendStack.addArrangedSubview(hintLbl)
            fillWidth(hintLbl, in: donutLegendStack)
        }
        donutChart.isHidden = slices.isEmpty
        donutChart.slices = slices
        donutChart.totalUsd = effectiveTotalUsd
        let topModelName = topSlices.first?.name ?? L10n.t("usage.donut.none_model")
        let topPct = topSlices.first.map { slice in effectiveTotalUsd > 0 ? Int(round((slice.usd / effectiveTotalUsd) * 100)) : 0 } ?? 0
        donutChart.setAccessibilityElement(true)
        donutChart.setAccessibilityLabel(pricedModels.isEmpty && !activeRows.isEmpty ? L10n.t("usage.donut.a11y_unpriced") : L10n.t("usage.donut.a11y_summary", ["total": self.formatUsd(effectiveTotalUsd), "model": topModelName, "pct": topPct]))

        // Visible summaries use real model metrics.
        modelsBreakdownStack.arrangedSubviews.forEach {
            modelsBreakdownStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        if activeRows.isEmpty {
            modelsCountLabel.stringValue = ""
        } else if showEffortSplit {
            modelsCountLabel.stringValue = activeRows.count == 1
                ? L10n.t("usage.models.entry_single")
                : L10n.t("usage.models.entries_count", ["count": activeRows.count])
        } else {
            modelsCountLabel.stringValue = L10n.t("usage.models.count", ["count": activeRows.count])
        }

        guard !activeRows.isEmpty else {
            let empty = vertical([symbol("chart.bar.doc.horizontal", size: 22, color: Design.secondary), text(L10n.t("usage.models.empty"), size: 13, color: Design.secondary)], spacing: 10)
            empty.alignment = .centerX; empty.heightAnchor.constraint(greaterThanOrEqualToConstant: 90).isActive = true
            modelsBreakdownStack.addArrangedSubview(empty); fillWidth(empty, in: modelsBreakdownStack)
            return
        }

        for item in activeRows {
            let name = InterfaceText.localizedModelLabel(item["model"] as? String)
            let rawModelId = (item["modelId"] as? String) ?? (item["model_id"] as? String)
            let effortRaw = showEffortSplit ? ((item["thinkingEffort"] as? String) ?? (item["thinking_effort"] as? String)) : nil
            let itemTps = Self.optionalPositiveDoubleVal(item, keys: ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps", "outputTps", "output_tps"])
            let mTokens = intVal(item, "totalTokens", fallback: intVal(item, "total_tokens"))
            let mIn = intVal(item, "promptTokens", fallback: intVal(item, "input_tokens"))
            let mOut = intVal(item, "candidatesTokens", fallback: intVal(item, "output_tokens"))
            let mReq = intVal(item, "requestCount", fallback: intVal(item, "request_count"))
            let mUsd = doubleVal(item, "estimatedUsd", fallback: doubleVal(item, "estimated_usd"))
            let rawRatio = totalTokens > 0 ? (Double(mTokens) / Double(totalTokens)) * 100.0 : 0.0
            let sharePct = totalTokens > 0 ? max(0, min(100, Int(round(rawRatio)))) : 0
            let shareText = (mTokens > 0 && sharePct == 0) ? "<1%" : "\(sharePct)%"
            let isItemPriced = UsageMetricsPresentation.isModelRowPriced(item)
            var usdStr: String
            let isItemUnpriced = !(isItemPriced || (item["partiallyPriced"] as? Bool == true)) && mTokens > 0
            if isItemPriced || (item["partiallyPriced"] as? Bool == true) {
                usdStr = self.formatUsd(mUsd)
            } else {
                usdStr = mTokens > 0 ? L10n.t("menu_panel.usage.unpriced") : "$0.00"
            }
            if item["partiallyPriced"] as? Bool == true { usdStr = L10n.t("usage.models.partial_prefix") + usdStr }
            let row = ModelUsageRow(
                name: name,
                rawModelId: rawModelId,
                tokens: formatCompactTokens(mTokens),
                input: formatCompactTokens(mIn),
                output: formatCompactTokens(mOut),
                requests: mReq,
                cost: usdStr,
                share: sharePct,
                shareText: shareText,
                isUnpriced: isItemUnpriced,
                thinkingEffort: effortRaw,
                medianOutputTps: itemTps
            )
            if !modelsBreakdownStack.arrangedSubviews.isEmpty {
                let line = divider(); modelsBreakdownStack.addArrangedSubview(line); fillWidth(line, in: modelsBreakdownStack)
            }
            modelsBreakdownStack.addArrangedSubview(row); fillWidth(row, in: modelsBreakdownStack)
        }
    }

    @objc func showLog() {
        guard let window = app.window, window.activeSheetWindow == nil else { return }
        let selectedPeriod = currentPeriod
        if selectedPeriod == "custom" && !isCustomDateRangeValid() {
            syncCustomDateControls()
            return
        }
        let selectedCycle = (selectedPeriod == "custom") ? activeQuotaCycle : nil
        let customLabel: String? = selectedCycle.map { "\($0.buttonShortTitle) · \($0.rangeSummaryText)" }
        let localizedLabelProvider: (() -> String?)? = selectedCycle.map { cyc in
            { [weak self] in
                guard let self else { return nil }
                let resolved = self.resolveQuotaCycleCatalog().first(where: { $0.id == cyc.id && $0.isAvailable })
                if let resolved {
                    return "\(resolved.buttonShortTitle) · \(resolved.rangeSummaryText)"
                }
                let is5h = cyc.window == "5h"
                let shortTitle: String
                if cyc.familyKey == "all" {
                    shortTitle = L10n.t(is5h ? "usage.custom.cycle.5h" : "usage.custom.cycle.weekly")
                } else {
                    let fShort = cyc.familyTitle == "Claude/GPT"
                        ? "Claude"
                        : (cyc.familyTitle.count > 10
                            ? String(cyc.familyTitle.prefix(10))
                            : (cyc.familyTitle.isEmpty ? cyc.familyKey : cyc.familyTitle))
                    shortTitle = L10n.t(
                        is5h ? "usage.custom.cycle.family_5h_short" : "usage.custom.cycle.family_weekly_short",
                        ["family": fShort]
                    )
                }
                return "\(shortTitle) · \(cyc.rangeSummaryText)"
            }
        }
        let controller = UsageLogController(
            app: app,
            period: selectedPeriod,
            environmentId: selectedEnvironmentId,
            accountId: selectedAccountId,
            customStartDate: selectedPeriod == "custom" ? customStartDate : nil,
            customEndDate: selectedPeriod == "custom" ? customEndDate : nil,
            customStartSec: selectedPeriod == "custom" ? customStartSec : nil,
            customEndExclusiveSec: selectedPeriod == "custom" ? customEndExclusiveSec : nil,
            customRangeLabel: customLabel,
            localizedCustomRangeLabelProvider: localizedLabelProvider
        )
        logController = controller; controller.show(in: window) { [weak self] in self?.logController = nil }
    }
    @objc func showExportMenu() {
        guard !loading, exportButton.isEnabled else { return }
        let menu = NSMenu()
        let jsonItem = NSMenuItem(title: L10n.t("usage.export.json"), action: #selector(exportUsageAsJSON), keyEquivalent: "")
        jsonItem.target = self
        menu.addItem(jsonItem)
        let csvItem = NSMenuItem(title: L10n.t("usage.export.csv"), action: #selector(exportUsageAsCSV), keyEquivalent: "")
        csvItem.target = self
        menu.addItem(csvItem)
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: exportButton.bounds.height + 4), in: exportButton)
    }

    @objc func exportUsage() {
        performExportUsage(format: .json)
    }

    @objc func exportUsageAsJSON() {
        performExportUsage(format: .json)
    }

    @objc func exportUsageAsCSV() {
        performExportUsage(format: .csv)
    }

    func performExportUsage(format: UsageExportFormat) {
        let selected = currentPeriod
        let identity = UsageQueryIdentity(
            period: selected,
            environmentId: selectedEnvironmentId,
            accountId: selectedAccountId,
            customStartDate: customStartDate,
            customEndDate: customEndDate,
            customStartSec: customStartSec,
            customEndExclusiveSec: customEndExclusiveSec
        )
        guard !loading, exportButton.isEnabled, identity.matches(latestReport), latestReport["snapshotId"] != nil, let window = app.window else { return }
        var snapshot = latestReport
        if snapshot["environmentId"] == nil { snapshot["environmentId"] = selectedEnvironmentId }
        if snapshot["accountId"] == nil { snapshot["accountId"] = selectedAccountId }
        if snapshot["selectedEnvironmentId"] == nil && snapshot["selected_environment_id"] == nil {
            snapshot["selectedEnvironmentId"] = selectedEnvironmentId
        }
        if snapshot["selectedAccountId"] == nil && snapshot["selected_account_id"] == nil {
            snapshot["selectedAccountId"] = selectedAccountId
        }
        if selected == "custom", snapshot["customRange"] == nil && snapshot["custom_range"] == nil {
            var rangeDict: [String: Any] = ["startDate": customStartDate, "endDate": customEndDate]
            if let s = customStartSec, let e = customEndExclusiveSec {
                rangeDict["startSec"] = s
                rangeDict["endExclusiveSec"] = e
                rangeDict["isExactTimestamp"] = true
            }
            snapshot["customRange"] = rangeDict
        }
        let exportPeriodSlug: String
        if selected == "custom", let cyc = activeQuotaCycle {
            exportPeriodSlug = cyc.familyKey == "all" ? "cycle-\(cyc.window)" : "cycle-\(cyc.familyKey)-\(cyc.window)"
        } else if selected == "custom", !customStartDate.isEmpty, !customEndDate.isEmpty {
            exportPeriodSlug = "custom-\(customStartDate)-to-\(customEndDate)"
        } else {
            exportPeriodSlug = selected
        }
        let privacy = AccountIdentity.isPrivacyMaskEnabled
            ? UsageExportPrivacy(accounts: UsageFilterSupport.extractAvailableAccounts(from: snapshot) + app.cachedAccounts + app.remoteSessions, accountId: selectedAccountId)
            : nil
        switch format {
        case .json:
            saveUsageJSON(privacy?.record(snapshot) ?? snapshot, name: L10n.t("usage.models.export_filename", ["period": exportPeriodSlug]), window: window, app: app)
        case .csv:
            let csv = UsageCsvExporter.buildUsageSummaryCsv(
                report: snapshot,
                period: selected,
                startDate: selected == "custom" ? customStartDate : "",
                endDate: selected == "custom" ? customEndDate : "",
                environmentId: selectedEnvironmentId,
                accountId: selectedAccountId,
                effortSplit: hasThinkingEffortVariants && isEffortSplitMode,
                maskPrivacy: privacy != nil,
                privacy: privacy
            )
            saveUsageCSV(csv, name: L10n.t("usage.models.export_csv_filename", ["period": exportPeriodSlug]), window: window, app: app)
        }
    }

}
