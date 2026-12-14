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
}
