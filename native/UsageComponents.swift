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

    static func appendRemoteEnvironmentItems(
        to items: inout [EnvironmentContextPill.Item],
        seenIds: inout Set<String>,
        environments: [[String: Any]]
    ) {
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
            let hostLabel = SshEnvironmentResolver.displayHostLabel(
                rawHost,
                environmentId: id,
                masked: AccountIdentity.isPrivacyMaskEnabled
            )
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
            items.append(EnvironmentContextPill.Item(
                scope: .remote(environmentId: id),
                hostLabel: hostLabel,
                state: state,
                windowCount: winCount
            ))
        }
    }

    static func appendFallbackSelectedRemoteItem(
        to items: inout [EnvironmentContextPill.Item],
        seenIds: inout Set<String>,
        selectedEnvironmentId: String
    ) {
        let currentScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        if case .remote(let remoteEnvId) = currentScope, !seenIds.contains(currentScope.rawEnvironmentId) {
            seenIds.insert(currentScope.rawEnvironmentId)
            let fallbackHost = SshEnvironmentResolver.displayHostLabel(
                remoteEnvId,
                environmentId: remoteEnvId,
                masked: AccountIdentity.isPrivacyMaskEnabled
            )
            items.append(EnvironmentContextPill.Item(
                scope: currentScope,
                hostLabel: fallbackHost,
                state: .historicalOnly,
                windowCount: 0
            ))
        }
    }

    static func resolvedEnvironmentPillItems(
        app: Assistant,
        environments: [[String: Any]],
        breakdown: [String: Any]?,
        selectedEnvironmentId: String
    ) -> [EnvironmentContextPill.Item] {
        var baseItems = app.buildContextPillItems(
            includeAll: true,
            includeHistorical: true,
            includeSharePct: true
        )
        var seenIds = Set(baseItems.map(\.id))

        appendRemoteEnvironmentItems(to: &baseItems, seenIds: &seenIds, environments: environments)
        appendFallbackSelectedRemoteItem(
            to: &baseItems,
            seenIds: &seenIds,
            selectedEnvironmentId: selectedEnvironmentId
        )

        let sshItemsCount = max(
            baseItems.filter { $0.kind == .ssh }.count,
            environments.filter { (($0["kind"] as? String) ?? "") == "ssh" || (($0["id"] as? String) ?? "").hasPrefix("ssh:") }.count
        )
        let localSharePct = localSharePercent(environments: environments, breakdown: breakdown)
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
                    reportSecondary = sshSharePercentText(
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

    // MARK: - Merged Scope Pill Helpers (Environment · Account)

    static func realAccountIds(in accountPopup: NSPopUpButton) -> Set<String> {
        Set(
            (accountPopup.menu?.items ?? [])
                .compactMap { $0.representedObject as? String }
                .filter { !$0.isEmpty && $0 != "all" && $0 != "unattributed" }
        )
    }

    static func shouldShowAccountScope(in accountPopup: NSPopUpButton, selectedAccountId: String) -> Bool {
        realAccountIds(in: accountPopup).count > 1 || selectedAccountId != "all"
    }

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

    static func scopeAccountTitles(
        in accountPopup: NSPopUpButton,
        selectedAccountId: String
    ) -> (selected: String?, others: [String]) {
        let items = (accountPopup.menu?.items ?? []).filter { item in
            guard let id = item.representedObject as? String else { return false }
            return !id.isEmpty && id != "all" && id != "unattributed"
        }
        let selected = items.first { ($0.representedObject as? String) == selectedAccountId }?.title
        let others = items.filter { ($0.representedObject as? String) != selectedAccountId }.map(\.title)
        return (selected, others)
    }

    static func syncScopeButton(
        _ scopeButton: UsageCustomTriggerButton,
        environmentPill: EnvironmentContextPill,
        accountPopup: NSPopUpButton,
        envVisible: Bool,
        selectedEnvironmentId: String,
        selectedAccountId: String,
        accessibilityLabel: String,
        allAccountsTitle: String = L10n.t("usage.scope.all_accounts_short", fallback: "全部账号")
    ) {
        let titles = scopeAccountTitles(in: accountPopup, selectedAccountId: selectedAccountId)
        let accountShort: String? = (selectedAccountId == "all") ? nil
            : titles.selected.map { scopeAccountShortLabel($0, others: titles.others) }
        let envActive = envVisible && !EnvironmentScope(rawEnvironmentId: selectedEnvironmentId).isAll
        let nextTitle: String
        if envVisible {
            scopeButton.iconName = "square.3.layers.3d"
            let envTitle = scopeEnvironmentShortLabel(environmentPill.displayTitle)
            nextTitle = accountShort.map { "\(envTitle) · \($0)" } ?? envTitle
        } else {
            scopeButton.iconName = "person.crop.circle"
            nextTitle = accountShort ?? allAccountsTitle
        }
        if scopeButton.title != nextTitle { scopeButton.title = nextTitle }
        scopeButton.isActiveState = envActive || selectedAccountId != "all"
        scopeButton.setAccessibilityLabel(accessibilityLabel)
        scopeButton.setAccessibilityValue(nextTitle)
    }

    /// 分组原生菜单：「环境」（含各环境 Token 占比）+「账号」，各组当前项打勾。
    static func buildScopeMenu(
        environmentPill: EnvironmentContextPill,
        accountPopup: NSPopUpButton,
        envVisible: Bool,
        accountVisible: Bool,
        target: AnyObject?,
        environmentAction: Selector,
        accountAction: Selector
    ) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        if envVisible {
            if accountVisible {
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.environment", fallback: "环境")))
            }
            let envMenu = environmentPill.buildMenu()
            let envItems = envMenu.items
            envMenu.removeAllItems()
            for item in envItems {
                if item.representedObject is String {
                    item.target = target
                    item.action = environmentAction
                    item.isEnabled = true
                }
                menu.addItem(item)
            }
        }
        if accountVisible {
            if envVisible {
                menu.addItem(.separator())
                menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("usage.scope.section.account", fallback: "账号")))
            }
            for (idx, source) in (accountPopup.menu?.items ?? []).enumerated() where !source.isSeparatorItem {
                let item = NSMenuItem(title: source.title, action: accountAction, keyEquivalent: "")
                item.target = target
                item.tag = idx
                item.representedObject = source.representedObject
                item.isEnabled = true
                item.state = (accountPopup.indexOfSelectedItem == idx) ? .on : .off
                menu.addItem(item)
            }
        }
        return menu
    }
}

typealias UsageCardActionPillButton = DesignDisclosureButton
