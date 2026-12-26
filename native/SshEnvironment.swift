import Cocoa


enum SshEnvironmentResolver {
    struct HostAccumulator {
        let firstIndex: Int
        var winningSession: [String: Any]
        var winningState: SshHostState
        var winningLastFocusedAt: Double
        var winningObservedAt: Double
        var hostLabel: String
        var primaryRemoteKey: String
        var windowCount: Int
        var focused: Bool
        var probing: Bool
    }

    /// Priority SSOT parser for backend-unified `environments: EnvironmentNode[]` payloads.
    static func parseEnvironments(from rawNodes: [[String: Any]]) -> [CanonicalHostEnvironment] {
        var parsed: [(index: Int, node: CanonicalHostEnvironment)] = []
        var seenIds = Set<String>()

        for (index, raw) in rawNodes.enumerated() {
            let envId = ((raw["environmentId"] as? String) ?? (raw["id"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !envId.isEmpty, !seenIds.contains(envId) else { continue }
            seenIds.insert(envId)

            let rawKind = ((raw["kind"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let kind = (rawKind == "local" || envId == "local") ? "local" : "ssh"

            let rawState = (raw["lifecycleState"] as? String)
                ?? (raw["state"] as? String)
                ?? ((raw["online"] as? Bool) == false ? "offline_recent" : "online")
            let state = SshHostState(rawSessionState: rawState)

            let rawHostLabel = ((raw["hostLabel"] as? String)
                ?? (raw["host_label"] as? String)
                ?? (raw["label"] as? String)
                ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanedHost = cleanHostLabel(rawHostLabel)
            let resolvedHostLabel: String
            if kind == "local" {
                resolvedHostLabel = cleanedHost.isEmpty ? L10n.t("ssh.scope.local", fallback: "本机") : cleanedHost
            } else {
                resolvedHostLabel = cleanedHost.isEmpty ? L10n.t("ssh.remote_fallback", fallback: "远端") : cleanedHost
            }

            let explicitWindowCount = (raw["windowCount"] as? Int)
                ?? (raw["windowCount"] as? NSNumber)?.intValue
            let windowCount = explicitWindowCount.map { max(0, $0) } ?? (state.isOfflineLike ? 0 : 1)

            let email = ((raw["accountEmail"] as? String) ?? (raw["email"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let name = ((raw["accountName"] as? String) ?? (raw["name"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let tierRaw = (raw["tier"] as? String)
                ?? (raw["subscription_tier"] as? String)
                ?? (raw["activeTier"] as? String)
            let tier = AccountIdentity.normalizeTier(tierRaw)

            let rawMatchedId = (raw["matchedLocalAccountId"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let matchedId = (rawMatchedId?.isEmpty == false) ? rawMatchedId : nil

            let primaryRemoteKey = ((raw["primaryRemoteKey"] as? String) ?? (raw["remoteKey"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let lastError = (raw["lastError"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

            let normalizeEpochSeconds: (Double) -> Double = { rawTs in
                rawTs > 10_000_000_000 ? rawTs / 1000.0 : rawTs
            }
            let quotaLastUpdated = normalizeEpochSeconds(
                QuotaPresentation.number(raw["lastQuotaObservedAt"])
                    ?? QuotaPresentation.number(raw["quotaLastUpdated"])
                    ?? QuotaPresentation.number((raw["quota"] as? [String: Any])?["last_updated"])
                    ?? 0
            )
            let observedAt = normalizeEpochSeconds(
                QuotaPresentation.number(raw["observedAt"])
                    ?? (quotaLastUpdated > 0 ? quotaLastUpdated : 0)
            )
            let lastFocusedAt = normalizeEpochSeconds(QuotaPresentation.number(raw["lastFocusedAt"]) ?? 0)
            let lastUsageSyncedAt = normalizeEpochSeconds(QuotaPresentation.number(raw["lastUsageSyncedAt"]) ?? 0)

            let focused = (raw["focused"] as? Bool) ?? false
            let probing = (raw["probing"] as? Bool) ?? false
            let freshness = QuotaFreshness(rawValueOrNil: raw["quotaFreshness"] as? String)
            let machineId = (raw["machineId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let sharePct = QuotaPresentation.number(raw["sharePct"])
                ?? QuotaPresentation.number(raw["usageSharePct"])

            var normalizedSession = raw
            if normalizedSession["environmentId"] == nil {
                normalizedSession["environmentId"] = envId
            }
            if normalizedSession["hostLabel"] == nil {
                normalizedSession["hostLabel"] = resolvedHostLabel
            }
            if normalizedSession["email"] == nil && !email.isEmpty {
                normalizedSession["email"] = email
            }
            if normalizedSession["name"] == nil && !name.isEmpty {
                normalizedSession["name"] = name
            }
            if normalizedSession["subscription_tier"] == nil && !tier.isEmpty {
                normalizedSession["subscription_tier"] = tier
            }
            if normalizedSession["quotaLastUpdated"] == nil && quotaLastUpdated > 0 {
                normalizedSession["quotaLastUpdated"] = quotaLastUpdated
            }
            if normalizedSession["observedAt"] == nil && observedAt > 0 {
                normalizedSession["observedAt"] = observedAt
            }
            if let quotaDict = raw["quota"] as? [String: Any] {
                for (k, v) in quotaDict where normalizedSession[k] == nil {
                    normalizedSession[k] = v
                }
            }

            let node = CanonicalHostEnvironment(
                environmentId: envId,
                hostLabel: resolvedHostLabel,
                primaryRemoteKey: primaryRemoteKey,
                windowCount: windowCount,
                state: state,
                email: email,
                name: name,
                tier: tier,
                matchedLocalAccountId: matchedId,
                lastError: lastError,
                quotaLastUpdated: quotaLastUpdated,
                observedAt: observedAt,
                lastFocusedAt: lastFocusedAt,
                rawSession: normalizedSession,
                kind: kind,
                focused: focused,
                probing: probing,
                quotaFreshness: freshness,
                lastUsageSyncedAt: lastUsageSyncedAt,
                machineId: (machineId?.isEmpty == false) ? machineId : nil,
                usageSharePct: sharePct
            )
            parsed.append((index: index, node: node))
        }

        return parsed.sorted { lhs, rhs in
            if lhs.node.isLocal != rhs.node.isLocal {
                return lhs.node.isLocal
            }
            if lhs.node.state.sortPriority != rhs.node.state.sortPriority {
                return lhs.node.state.sortPriority > rhs.node.state.sortPriority
            }
            if lhs.node.lastFocusedAt != rhs.node.lastFocusedAt {
                return lhs.node.lastFocusedAt > rhs.node.lastFocusedAt
            }
            if lhs.node.observedAt != rhs.node.observedAt {
                return lhs.node.observedAt > rhs.node.observedAt
            }
            return lhs.index < rhs.index
        }.map(\.node)
    }

    static func aggregateHosts(
        from remoteSessions: [[String: Any]],
        envIdProvider: ([String: Any]) -> String
    ) -> [CanonicalHostEnvironment] {
        var order: [String] = []
        var grouped: [String: HostAccumulator] = [:]

        for (index, row) in remoteSessions.enumerated() {
            let envId = envIdProvider(row).trimmingCharacters(in: .whitespacesAndNewlines)
            let rawHost = (row["hostLabel"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let cleanedHost = cleanHostLabel(rawHost)
            let fallbackId = cleanedHost.isEmpty ? "ssh:remote" : "ssh:\(cleanedHost.lowercased())"
            let resolvedEnvId = envId.isEmpty ? fallbackId : envId
            let rawState = (row["lifecycleState"] as? String) ?? (row["state"] as? String)
            let state = SshHostState(rawSessionState: rawState)
            let normalizeEpochSeconds: (Double) -> Double = { rawTs in
                rawTs > 10_000_000_000 ? rawTs / 1000.0 : rawTs
            }
            let lastFocusedAt = normalizeEpochSeconds(QuotaPresentation.number(row["lastFocusedAt"]) ?? 0)
            let observedAt = normalizeEpochSeconds(QuotaPresentation.number(row["observedAt"]) ?? 0)
            let rawRemoteKey = ((row["primaryRemoteKey"] as? String) ?? (row["remoteKey"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let explicitWindowCount = (row["windowCount"] as? Int)
                ?? (row["windowCount"] as? NSNumber)?.intValue
            let rowWindowCount = explicitWindowCount.map { max(0, $0) } ?? (state.isOfflineLike ? 0 : 1)
            let rowFocused = (row["focused"] as? Bool) ?? false
            let rowProbing = (row["probing"] as? Bool) ?? false
            let resolvedLabel = cleanedHost.isEmpty ? L10n.t("ssh.remote_fallback", fallback: "远端") : cleanedHost

            if var acc = grouped[resolvedEnvId] {
                acc.windowCount += rowWindowCount
                acc.focused = acc.focused || rowFocused
                let shouldReplace =
                    state.sortPriority > acc.winningState.sortPriority
                    || (state.sortPriority == acc.winningState.sortPriority && lastFocusedAt > acc.winningLastFocusedAt)
                    || (state.sortPriority == acc.winningState.sortPriority
                        && lastFocusedAt == acc.winningLastFocusedAt
                        && observedAt > acc.winningObservedAt)
                if shouldReplace {
                    acc.winningSession = row
                    acc.winningState = state
                    acc.winningLastFocusedAt = lastFocusedAt
                    acc.winningObservedAt = observedAt
                    acc.probing = rowProbing
                    if !cleanedHost.isEmpty {
                        acc.hostLabel = cleanedHost
                    }
                    if !rawRemoteKey.isEmpty {
                        acc.primaryRemoteKey = rawRemoteKey
                    }
                } else {
                    if acc.hostLabel == L10n.t("ssh.remote_fallback", fallback: "远端") && !cleanedHost.isEmpty {
                        acc.hostLabel = cleanedHost
                    }
                    if acc.primaryRemoteKey.isEmpty && !rawRemoteKey.isEmpty {
                        acc.primaryRemoteKey = rawRemoteKey
                    }
                    acc.probing = acc.probing && rowProbing
                }
                grouped[resolvedEnvId] = acc
            } else {
                order.append(resolvedEnvId)
                grouped[resolvedEnvId] = HostAccumulator(
                    firstIndex: index,
                    winningSession: row,
                    winningState: state,
                    winningLastFocusedAt: lastFocusedAt,
                    winningObservedAt: observedAt,
                    hostLabel: resolvedLabel,
                    primaryRemoteKey: rawRemoteKey,
                    windowCount: rowWindowCount,
                    focused: rowFocused,
                    probing: rowProbing
                )
            }
        }

        let sortedEntries = order.compactMap { envId -> (envId: String, acc: HostAccumulator)? in
            guard let acc = grouped[envId] else { return nil }
            return (envId, acc)
        }.sorted { lhs, rhs in
            if lhs.acc.winningState.sortPriority != rhs.acc.winningState.sortPriority {
                return lhs.acc.winningState.sortPriority > rhs.acc.winningState.sortPriority
            }
            if lhs.acc.winningLastFocusedAt != rhs.acc.winningLastFocusedAt {
                return lhs.acc.winningLastFocusedAt > rhs.acc.winningLastFocusedAt
            }
            if lhs.acc.winningObservedAt != rhs.acc.winningObservedAt {
                return lhs.acc.winningObservedAt > rhs.acc.winningObservedAt
            }
            return lhs.acc.firstIndex < rhs.acc.firstIndex
        }

        return sortedEntries.map { entry in
            let row = entry.acc.winningSession
            let email = ((row["accountEmail"] as? String) ?? (row["email"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let name = ((row["accountName"] as? String) ?? (row["name"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let tierRaw = (row["subscription_tier"] as? String)
                ?? (row["tier"] as? String)
                ?? (row["activeTier"] as? String)
            let tier = AccountIdentity.normalizeTier(tierRaw)
            let rawMatchedId = (row["matchedLocalAccountId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let matchedId = (rawMatchedId?.isEmpty == false) ? rawMatchedId : nil
            let lastError = (row["lastError"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let quotaLastUpdated = QuotaPresentation.number(row["lastQuotaObservedAt"])
                ?? QuotaPresentation.number(row["quotaLastUpdated"])
                ?? 0
            let freshness = QuotaFreshness(rawValueOrNil: row["quotaFreshness"] as? String)
            let lastUsageSyncedAt = QuotaPresentation.number(row["lastUsageSyncedAt"]) ?? 0
            let machineId = (row["machineId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)

            return CanonicalHostEnvironment(
                environmentId: entry.envId,
                hostLabel: entry.acc.hostLabel,
                primaryRemoteKey: entry.acc.primaryRemoteKey,
                windowCount: entry.acc.windowCount,
                state: entry.acc.winningState,
                email: email,
                name: name,
                tier: tier,
                matchedLocalAccountId: matchedId,
                lastError: lastError,
                quotaLastUpdated: quotaLastUpdated,
                observedAt: entry.acc.winningObservedAt,
                lastFocusedAt: entry.acc.winningLastFocusedAt,
                rawSession: row,
                kind: entry.envId == "local" ? "local" : "ssh",
                focused: entry.acc.focused,
                probing: entry.acc.probing,
                quotaFreshness: freshness,
                lastUsageSyncedAt: lastUsageSyncedAt,
                machineId: (machineId?.isEmpty == false) ? machineId : nil
            )
        }
    }

    static func mergeEnvironments(
        primaryNodes: [CanonicalHostEnvironment],
        legacyRemoteSessions: [[String: Any]],
        availableEnvironments: [[String: Any]],
        usageShareByEnvId: [String: Double] = [:]
    ) -> [CanonicalHostEnvironment] {
        var nodesById: [String: CanonicalHostEnvironment] = [:]
        var orderedIds: [String] = []

        func upsert(_ node: CanonicalHostEnvironment) {
            if nodesById[node.environmentId] == nil {
                orderedIds.append(node.environmentId)
                nodesById[node.environmentId] = node
            } else if let existing = nodesById[node.environmentId] {
                let resolvedShare = node.usageSharePct ?? existing.usageSharePct ?? usageShareByEnvId[node.environmentId]
                nodesById[node.environmentId] = CanonicalHostEnvironment(
                    environmentId: existing.environmentId,
                    hostLabel: existing.hostLabel,
                    primaryRemoteKey: existing.primaryRemoteKey.isEmpty ? node.primaryRemoteKey : existing.primaryRemoteKey,
                    windowCount: existing.windowCount > 0 ? existing.windowCount : node.windowCount,
                    state: existing.state.sortPriority >= node.state.sortPriority ? existing.state : node.state,
                    email: existing.email.isEmpty ? node.email : existing.email,
                    name: existing.name.isEmpty ? node.name : existing.name,
                    tier: existing.tier.isEmpty ? node.tier : existing.tier,
                    matchedLocalAccountId: existing.matchedLocalAccountId ?? node.matchedLocalAccountId,
                    lastError: existing.lastError.isEmpty ? node.lastError : existing.lastError,
                    quotaLastUpdated: max(existing.quotaLastUpdated, node.quotaLastUpdated),
                    observedAt: max(existing.observedAt, node.observedAt),
                    lastFocusedAt: max(existing.lastFocusedAt, node.lastFocusedAt),
                    rawSession: existing.rawSession,
                    kind: existing.kind,
                    focused: existing.focused || node.focused,
                    probing: existing.probing && node.probing,
                    quotaFreshness: existing.quotaFreshness != .unknown ? existing.quotaFreshness : node.quotaFreshness,
                    lastUsageSyncedAt: max(existing.lastUsageSyncedAt, node.lastUsageSyncedAt),
                    machineId: existing.machineId ?? node.machineId,
                    usageSharePct: resolvedShare
                )
            }
        }

        if !primaryNodes.isEmpty {
            for node in primaryNodes {
                let withShare = CanonicalHostEnvironment(
                    environmentId: node.environmentId,
                    hostLabel: node.hostLabel,
                    primaryRemoteKey: node.primaryRemoteKey,
                    windowCount: node.windowCount,
                    state: node.state,
                    email: node.email,
                    name: node.name,
                    tier: node.tier,
                    matchedLocalAccountId: node.matchedLocalAccountId,
                    lastError: node.lastError,
                    quotaLastUpdated: node.quotaLastUpdated,
                    observedAt: node.observedAt,
                    lastFocusedAt: node.lastFocusedAt,
                    rawSession: node.rawSession,
                    kind: node.kind,
                    focused: node.focused,
                    probing: node.probing,
                    quotaFreshness: node.quotaFreshness,
                    lastUsageSyncedAt: node.lastUsageSyncedAt,
                    machineId: node.machineId,
                    usageSharePct: node.usageSharePct ?? usageShareByEnvId[node.environmentId]
                )
                upsert(withShare)
            }
        } else {
            let aggregated = aggregateHosts(from: legacyRemoteSessions) { row in
                if let envId = (row["environmentId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !envId.isEmpty {
                    return envId
                }
                let rawHost = (row["hostLabel"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let cleaned = cleanHostLabel(rawHost)
                return cleaned.isEmpty ? "ssh:remote" : "ssh:\(cleaned.lowercased())"
            }
            for host in aggregated {
                upsert(host)
            }
        }

        // Merge any historical-only usage environments not present in primaryNodes / remoteSessions
        for env in availableEnvironments {
            let envId = ((env["environmentId"] as? String) ?? (env["id"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !envId.isEmpty else { continue }
            let kindStr = ((env["kind"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let isLocal = envId == "local" || kindStr == "local"
            if isLocal {
                if nodesById["local"] == nil {
                    upsert(CanonicalHostEnvironment(
                        environmentId: "local",
                        hostLabel: L10n.t("ssh.scope.local", fallback: "本机"),
                        primaryRemoteKey: "",
                        windowCount: 1,
                        state: .online,
                        email: "",
                        name: "",
                        tier: "",
                        matchedLocalAccountId: nil,
                        lastError: "",
                        quotaLastUpdated: 0,
                        observedAt: 0,
                        lastFocusedAt: 0,
                        rawSession: env,
                        kind: "local",
                        usageSharePct: usageShareByEnvId["local"]
                    ))
                }
                continue
            }
            guard kindStr == "ssh" || envId.hasPrefix("ssh:") || envId.hasPrefix("host:") else { continue }
            if nodesById[envId] != nil { continue }

            let rawHost = ((env["hostLabel"] as? String)
                ?? (env["host_label"] as? String)
                ?? (env["label"] as? String)
                ?? envId).trimmingCharacters(in: .whitespacesAndNewlines)
            let cleaned = cleanHostLabel(rawHost)
            let resolvedLabel = cleaned.isEmpty ? L10n.t("ssh.remote_fallback", fallback: "远端") : cleaned
            let rawState = (env["lifecycleState"] as? String) ?? (env["state"] as? String)
            let online = env["online"] as? Bool
            let state: SshHostState
            if let rawState, !rawState.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                state = SshHostState(rawSessionState: rawState)
            } else if online == true {
                state = .online
            } else {
                state = .historicalOnly
            }
            upsert(CanonicalHostEnvironment(
                environmentId: envId,
                hostLabel: resolvedLabel,
                primaryRemoteKey: (env["primaryRemoteKey"] as? String) ?? (env["remoteKey"] as? String) ?? "",
                windowCount: state.isOfflineLike ? 0 : ((env["windowCount"] as? Int) ?? 1),
                state: state,
                email: (env["accountEmail"] as? String) ?? (env["email"] as? String) ?? "",
                name: (env["accountName"] as? String) ?? (env["name"] as? String) ?? "",
                tier: AccountIdentity.normalizeTier(env["tier"] as? String ?? env["subscription_tier"] as? String),
                matchedLocalAccountId: nil,
                lastError: "",
                quotaLastUpdated: 0,
                observedAt: 0,
                lastFocusedAt: 0,
                rawSession: env,
                kind: "ssh",
                quotaFreshness: state == .offlineRecent || state == .historicalOnly ? .offlineSnapshot : .unknown,
                usageSharePct: usageShareByEnvId[envId]
            ))
        }

        return orderedIds.compactMap { nodesById[$0] }.sorted { lhs, rhs in
            if lhs.isLocal != rhs.isLocal { return lhs.isLocal }
            if lhs.state.sortPriority != rhs.state.sortPriority {
                return lhs.state.sortPriority > rhs.state.sortPriority
            }
            if lhs.lastFocusedAt != rhs.lastFocusedAt {
                return lhs.lastFocusedAt > rhs.lastFocusedAt
            }
            if lhs.observedAt != rhs.observedAt {
                return lhs.observedAt > rhs.observedAt
            }
            return lhs.unmaskedHostLabel.localizedCaseInsensitiveCompare(rhs.unmaskedHostLabel) == .orderedAscending
        }
    }

    static func resolveQuotaFreshness(
        forHost host: CanonicalHostEnvironment,
        staleThresholdSeconds: TimeInterval,
        now: Date = Date()
    ) -> QuotaFreshness {
        switch host.state {
        case .authExpired:
            return .authExpired
        case .offlineRecent, .historicalOnly:
            return .offlineSnapshot
        case .online:
            break
        }
        if host.quotaFreshness == .errorFallback || !host.lastError.isEmpty {
            return .errorFallback
        }
        if host.quotaFreshness == .stale {
            return .stale
        }
        let stamp = host.effectiveQuotaTimestamp
        if stamp > 0 && now.timeIntervalSince1970 - stamp > staleThresholdSeconds {
            return .stale
        }
        let contract = QuotaPresentation.contract(host.rawSession)
        if contract.displayGroups.contains(where: { grp in
            grp.windows.contains(where: { $0.effectiveStale(at: now) })
        }) {
            return .stale
        }
        if host.quotaFreshness != .unknown {
            return host.quotaFreshness
        }
        return stamp > 0 || !contract.displayGroups.isEmpty ? .fresh : .unknown
    }

    static func resolveQuotaFreshness(
        forAccount account: [String: Any],
        staleThresholdSeconds: TimeInterval,
        now: Date = Date()
    ) -> QuotaFreshness {
        if let readiness = account["credentialReadiness"] as? [String: Any],
           (readiness["state"] as? String) == "needs_authorization" {
            return .authExpired
        }
        if let err = (account["quota_refresh_error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !err.isEmpty,
           !InterfaceText.isInternalDualWindowError(err) {
            return .errorFallback
        }
        let explicit = QuotaFreshness(rawValueOrNil: (account["quotaFreshness"] as? String) ?? ((account["quota"] as? [String: Any])?["quotaFreshness"] as? String))
        if explicit == .authExpired || explicit == .errorFallback || explicit == .offlineSnapshot || explicit == .stale {
            return explicit
        }
        let quota = account["quota"] as? [String: Any]
        let stamp = extractQuotaTimestamp(forAccount: account)
        if stamp > 0 && now.timeIntervalSince1970 - stamp > staleThresholdSeconds {
            return .stale
        }
        if let staleGroups = quota?["stale_groups"] as? [[String: Any]], !staleGroups.isEmpty {
            return .stale
        }
        if explicit != .unknown {
            return explicit
        }
        return stamp > 0 ? .fresh : .unknown
    }

    /// Non-destructive display-time fusion: merges fresher online SSH quota into matching local accounts
    /// without mutating persisted local storage fields like `persisted_quota_last_updated`.
    static func fuseAccountQuota(
        account: [String: Any],
        hosts: [CanonicalHostEnvironment]
    ) -> [String: Any] {
        var result = account
        let matching = matchingHosts(forAccount: account, hosts: hosts)
        let activeRemoteIds = matching.filter { $0.state.isLiveOrRecent }.map(\.environmentId)
        if !activeRemoteIds.isEmpty {
            let existingIds = (account["activeRemoteEnvIds"] as? [String]) ?? []
            var mergedIds = existingIds
            for envId in activeRemoteIds where !mergedIds.contains(envId) {
                mergedIds.append(envId)
            }
            result["activeRemoteEnvIds"] = mergedIds
        }

        let hasOnlineRemote = matching.contains(where: { $0.state == .online })
        if hasOnlineRemote {
            // Live SSH observation supersedes local standby cooling notice for display.
            result.removeValue(forKey: "standbyRefreshStatus")
        }

        let quotaDict = account["quota"] as? [String: Any]
        let localStampRaw = QuotaPresentation.number(quotaDict?["last_updated"])
            ?? QuotaPresentation.number(account["quota_last_updated"])
            ?? 0
        let localStamp = localStampRaw > 10_000_000_000 ? localStampRaw / 1000.0 : localStampRaw

        let eligibleRemote = matching
            .filter { $0.state == .online && !$0.probing }
            .filter { !$0.rawSession.isEmpty && !QuotaPresentation.contract($0.rawSession).displayGroups.isEmpty }
            .max { lhs, rhs in lhs.effectiveQuotaTimestamp < rhs.effectiveQuotaTimestamp }

        guard let bestRemote = eligibleRemote else {
            return result
        }
        let remoteStamp = bestRemote.effectiveQuotaTimestamp
        let shouldAdoptRemote = remoteStamp > localStamp || (localStamp <= 0 && !QuotaPresentation.contract(bestRemote.rawSession).displayGroups.isEmpty)
        guard shouldAdoptRemote else {
            if remoteStamp == localStamp && remoteStamp > 0 {
                let existingSource = (result["quotaSourceEnvironmentId"] as? String)?
                    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if existingSource.isEmpty {
                    result["quotaSourceEnvironmentId"] = bestRemote.environmentId
                }
            }
            return result
        }

        let remoteRaw = bestRemote.rawSession
        let quotaKeys = [
            "quota",
            "quotaGroups",
            "familyWindows",
            "familyModelQuota",
            "argonStatus",
            "carbonStatus",
            "standaloneModels",
            "refreshState",
            "quotaWarnings"
        ]
        for key in quotaKeys {
            if let value = remoteRaw[key] {
                result[key] = value
            }
        }
        if remoteStamp > 0 {
            result["quota_last_updated"] = remoteStamp
            if var q = result["quota"] as? [String: Any] {
                q["last_updated"] = remoteStamp
                result["quota"] = q
            }
        }
        if !bestRemote.tier.isEmpty {
            result["subscription_tier"] = bestRemote.tier
        }
        result["quotaSourceEnvironmentId"] = bestRemote.environmentId
        if bestRemote.quotaFreshness != .unknown {
            result["quotaFreshness"] = bestRemote.quotaFreshness.rawValue
        } else {
            result["quotaFreshness"] = QuotaFreshness.fresh.rawValue
        }
        // Live SSH observation supersedes local standby cooling notice and stale local refresh errors.
        result.removeValue(forKey: "standbyRefreshStatus")
        result.removeValue(forKey: "quota_refresh_error")
        result.removeValue(forKey: "quotaRefreshError")
        result.removeValue(forKey: "stale_groups")
        result.removeValue(forKey: "staleGroups")
        if remoteRaw["quota"] == nil, var q = result["quota"] as? [String: Any] {
            q.removeValue(forKey: "stale_groups")
            q.removeValue(forKey: "staleGroups")
            result["quota"] = q
        }
        return result
    }

    static func fuseAccountsQuota(
        accounts: [[String: Any]],
        hosts: [CanonicalHostEnvironment]
    ) -> [[String: Any]] {
        guard !hosts.isEmpty else { return accounts }
        return accounts.map { fuseAccountQuota(account: $0, hosts: hosts) }
    }

    static func matchingHosts(
        forAccount account: [String: Any],
        hosts: [CanonicalHostEnvironment]
    ) -> [CanonicalHostEnvironment] {
        let accountId = (account["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let accountEmail = (account["email"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !accountId.isEmpty || !accountEmail.isEmpty else { return [] }
        return hosts.filter { hostMatchesAccount($0, accountId: accountId, accountEmail: accountEmail) }
    }

    static func unmanagedHosts(
        accounts: [[String: Any]],
        hosts: [CanonicalHostEnvironment]
    ) -> [CanonicalHostEnvironment] {
        let pairs: [(id: String, email: String)] = accounts.map { acc in
            let id = (acc["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let email = (acc["email"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return (id, email)
        }
        return hosts.filter { host in
            guard !host.isLocal else { return false }
            guard host.state == .online || host.state == .authExpired || host.state == .offlineRecent else {
                return false
            }
            if host.probing && host.email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return false
            }
            return !pairs.contains { pair in
                hostMatchesAccount(host, accountId: pair.id, accountEmail: pair.email)
            }
        }
    }

    static func isSameAccountAsLocal(host: CanonicalHostEnvironment, localEmail: String) -> Bool? {
        let trimmedHost = host.email.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedLocal = localEmail.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHost.isEmpty, !trimmedLocal.isEmpty else { return nil }
        return trimmedHost.caseInsensitiveCompare(trimmedLocal) == .orderedSame
    }

    static let maskedHostLock = NSLock()
    static var maskedHostIndexByKey: [String: Int] = [:]

    static func stableMaskedHostIndex(environmentId: String?, rawHost: String) -> Int {
        let envKey = (environmentId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanedHostKey = cleanHostLabel(rawHost).lowercased()
        let key = !envKey.isEmpty ? envKey : (!cleanedHostKey.isEmpty ? cleanedHostKey : "remote")
        maskedHostLock.lock()
        defer { maskedHostLock.unlock() }
        if let existing = maskedHostIndexByKey[key] {
            return existing
        }
        let next = maskedHostIndexByKey.count + 1
        maskedHostIndexByKey[key] = next
        return next
    }
}
