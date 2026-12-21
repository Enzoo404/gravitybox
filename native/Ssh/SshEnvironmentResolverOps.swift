import Cocoa

extension SshEnvironmentResolver {

    static func displayHostLabel(
        _ rawHost: String,
        environmentId: String? = nil,
        masked: Bool = AccountIdentity.isPrivacyMaskEnabled
    ) -> String {
        let trimmedEnv = (environmentId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedEnv == "local" {
            return L10n.t("ssh.scope.local", fallback: "本机")
        }
        let cleaned = cleanHostLabel(rawHost)
        if masked {
            if cleaned.hasPrefix("SSH 环境 ") || cleaned.hasPrefix("SSH Host ") {
                return cleaned
            }
            let idx = stableMaskedHostIndex(environmentId: trimmedEnv.isEmpty ? nil : trimmedEnv, rawHost: cleaned.isEmpty ? rawHost : cleaned)
            return L10n.t("ssh.privacy.masked_host", ["index": idx], fallback: "SSH 环境 \(idx)")
        }
        if !cleaned.isEmpty {
            return cleaned
        }
        let cleanedId = cleanHostLabel(trimmedEnv)
        if !cleanedId.isEmpty {
            return cleanedId
        }
        return L10n.t("ssh.remote_fallback", fallback: "远端")
    }

    static func cleanHostLabel(_ raw: String) -> String {
        var result = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for suffix in ["（离线）", " (Offline)", "(Offline)"] {
            if result.hasSuffix(suffix) {
                result = String(result.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        let prefixes = ["ssh: ", "ssh · ", "ssh:", "ssh ·", "host:"]
        var matched = true
        while matched {
            matched = false
            let lower = result.lowercased()
            for prefix in prefixes where lower.hasPrefix(prefix) {
                result = String(result.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                matched = true
                break
            }
        }
        if result.caseInsensitiveCompare("ssh") == .orderedSame {
            return ""
        }
        return result
    }

    static func hostMatchesAccount(
        _ host: CanonicalHostEnvironment,
        accountId: String,
        accountEmail: String
    ) -> Bool {
        if !accountId.isEmpty, let matchedId = host.matchedLocalAccountId, matchedId == accountId {
            return true
        }
        if !accountEmail.isEmpty, !host.email.isEmpty {
            return host.email.caseInsensitiveCompare(accountEmail) == .orderedSame
        }
        return false
    }

    static func extractQuotaTimestamp(forAccount account: [String: Any]) -> TimeInterval {
        let quota = account["quota"] as? [String: Any]
        var rawStamp = QuotaPresentation.number(quota?["last_updated"])
            ?? QuotaPresentation.number(account["quota_last_updated"])
            ?? QuotaPresentation.number(account["lastQuotaObservedAt"])
            ?? 0
        if rawStamp <= 0,
           let rawGroups = (account["quotaGroups"] as? [[String: Any]])
            ?? (quota?["quotaGroups"] as? [[String: Any]])
            ?? (quota?["quota_groups"] as? [[String: Any]]) {
            var latestObserved: Double = 0
            for group in rawGroups {
                if let windows = group["windows"] as? [[String: Any]] {
                    for win in windows {
                        if let obs = QuotaPresentation.number(win["observedAt"])
                            ?? QuotaPresentation.number(win["observed_at"]),
                           obs > latestObserved {
                            latestObserved = obs
                        }
                    }
                }
            }
            if latestObserved > 0 {
                rawStamp = latestObserved
            }
        }
        guard rawStamp > 0 else { return 0 }
        return rawStamp > 10_000_000_000 ? rawStamp / 1000.0 : rawStamp
    }

    static func resolveStandbyRefreshMode(
        forAccount account: [String: Any],
        matchingHosts: [CanonicalHostEnvironment] = [],
        sourceEnvironment: CanonicalHostEnvironment? = nil
    ) -> String? {
        let sourceEnvId = (account["quotaSourceEnvironmentId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasRemoteSourceEnvId = !sourceEnvId.isEmpty && sourceEnvId != "local"
        let resolvedSourceHost = sourceEnvironment
            ?? (hasRemoteSourceEnvId ? matchingHosts.first(where: { $0.environmentId == sourceEnvId }) : nil)
        let hasOnlineSshHost = matchingHosts.contains(where: { $0.state == .online })
        let hasActiveRemoteIds = (account["activeRemoteEnvIds"] as? [String] ?? [])
            .contains(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
        if resolvedSourceHost != nil || hasOnlineSshHost || hasRemoteSourceEnvId || hasActiveRemoteIds {
            return nil
        }
        guard let status = account["standbyRefreshStatus"] as? [String: Any],
              let mode = status["mode"] as? String else {
            return nil
        }
        let trimmed = mode.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    static func resolveAccountQuotaDisplayState(
        forAccount account: [String: Any],
        matchingHosts: [CanonicalHostEnvironment] = [],
        sourceEnvironment: CanonicalHostEnvironment? = nil,
        isCurrentLocalAccount: Bool = false,
        staleThresholdSeconds: TimeInterval,
        now: Date = Date()
    ) -> AccountQuotaDisplayState {
        let quota = account["quota"] as? [String: Any]
        let timestamp = extractQuotaTimestamp(forAccount: account)
        let freshness = resolveQuotaFreshness(
            forAccount: account,
            staleThresholdSeconds: staleThresholdSeconds,
            now: now
        )
        let explicitFreshness = QuotaFreshness(
            rawValueOrNil: (account["quotaFreshness"] as? String)
                ?? (quota?["quotaFreshness"] as? String)
        )
        let forceAllStale = freshness == .offlineSnapshot
            || freshness == .errorFallback
            || freshness == .authExpired
            || explicitFreshness == .stale
            || (timestamp > 0 && now.timeIntervalSince1970 - timestamp > staleThresholdSeconds)

        let sourceEnvId = (account["quotaSourceEnvironmentId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasRemoteSourceEnvId = !sourceEnvId.isEmpty && sourceEnvId != "local"
        let sourceHost = sourceEnvironment
            ?? (hasRemoteSourceEnvId ? matchingHosts.first(where: { $0.environmentId == sourceEnvId }) : nil)
        let hasOnlineSshHost = matchingHosts.contains(where: { $0.state == .online })
        let hasActiveRemoteIds = (account["activeRemoteEnvIds"] as? [String] ?? [])
            .contains(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
        let isRemoteActive = sourceHost != nil || hasOnlineSshHost || hasRemoteSourceEnvId || hasActiveRemoteIds
        let displayRemoteHost = sourceHost
            ?? (!isCurrentLocalAccount && sourceEnvId != "local"
                ? matchingHosts.first(where: { $0.state == .online })
                : nil)

        let standbyMode = resolveStandbyRefreshMode(
            forAccount: account,
            matchingHosts: matchingHosts,
            sourceEnvironment: sourceHost
        )
        let contractInput: [String: Any]
        if isRemoteActive, account["standbyRefreshStatus"] != nil {
            var sanitized = account
            sanitized.removeValue(forKey: "standbyRefreshStatus")
            contractInput = sanitized
        } else {
            contractInput = account
        }
        let contract = QuotaPresentation.contract(contractInput)

        return AccountQuotaDisplayState(
            timestamp: timestamp,
            freshness: freshness,
            forceAllStale: forceAllStale,
            sourceHost: sourceHost,
            displayRemoteHost: displayRemoteHost,
            hasOnlineSshHost: hasOnlineSshHost,
            isRemoteActive: isRemoteActive,
            standbyMode: standbyMode,
            contract: contract
        )
    }
}
