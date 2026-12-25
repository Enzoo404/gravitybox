import Cocoa

/// Shared identity DTO. Quota interpretation stays in QuotaPresentation.
struct AccountIdentity {
    static var isPrivacyMaskEnabled: Bool = false

    let id: String
    let name: String
    let email: String
    let tier: String
    let selectable: Bool

    var displayName: String {
        Self.displayName(name: name, email: email)
    }

    private static func hasTierWord(_ tokenized: String, _ pattern: String) -> Bool {
        tokenized.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    static func normalizeTier(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let tokenized = trimmed.replacingOccurrences(of: "[_-]+", with: " ", options: .regularExpression)
        if hasTierWord(tokenized, "\\bULTRA\\b") { return "ULTRA" }
        if hasTierWord(tokenized, "\\bMAX\\b") { return "MAX" }
        if hasTierWord(tokenized, "\\bENTERPRISE\\b") { return "ENTERPRISE" }
        if hasTierWord(tokenized, "\\b(?:TEAM|TEAMS|BUSINESS|WORKSPACE)\\b") { return "TEAM" }
        if hasTierWord(tokenized, "\\bPLUS\\b") { return "PLUS" }
        if hasTierWord(tokenized, "\\b(?:PRO|AI\\s+PREMIUM)\\b") { return "PRO" }
        if hasTierWord(tokenized, "\\b(?:FREE|STARTER|TRIAL)\\b") { return "FREE" }
        return ""
    }

    static func maskLocalSegment(_ segment: String) -> String {
        let trimmed = segment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let chars = Array(trimmed)
        switch chars.count {
        case 1: return "•••"
        case 2, 3: return "\(chars[0])•••"
        default: return "\(chars[0])\(chars[1])•••\(chars[chars.count - 1])"
        }
    }

    static func maskEmail(_ email: String) -> String {
        let trimmed = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        guard let atIdx = trimmed.firstIndex(of: "@") else {
            return maskLocalSegment(trimmed)
        }
        let local = String(trimmed[..<atIdx])
        let domain = String(trimmed[trimmed.index(after: atIdx)...])
        if local.isEmpty {
            return maskLocalSegment(trimmed)
        }
        let maskedLocal = maskLocalSegment(local)
        guard !domain.isEmpty else { return "\(maskedLocal)@•••" }
        let parts = domain.split(separator: ".").map(String.init).filter { !$0.isEmpty }
        let maskedDomain: String
        if parts.count >= 2, let first = parts.first, let last = parts.last, let firstChar = Array(first).first {
            maskedDomain = "\(firstChar)•••.\(last)"
        } else {
            let dChars = Array(domain)
            maskedDomain = dChars.count <= 1 ? "•" : "\(dChars[0])•••"
        }
        return "\(maskedLocal)@\(maskedDomain)"
    }

    static func maskDisplayName(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if trimmed.contains("@") {
            return maskEmail(trimmed)
        }
        let chars = Array(trimmed)
        switch chars.count {
        case 1: return "••••"
        default: return "\(chars[0])•••"
        }
    }

    static func displayEmail(_ email: String?, masked: Bool = isPrivacyMaskEnabled) -> String {
        let clean = (email ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return "" }
        return masked ? maskEmail(clean) : clean
    }

    static func displayName(name: String?, email: String) -> String {
        displayName(name: name, email: email, masked: false)
    }

    static func displayName(name: String?, email: String, masked: Bool) -> String {
        let trimmed = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            return masked ? maskDisplayName(trimmed) : trimmed
        }
        let cleanEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanEmail.isEmpty else { return "" }
        let localPart = cleanEmail.components(separatedBy: "@").first ?? cleanEmail
        return masked ? maskLocalSegment(localPart) : localPart
    }

    static func displayTarget(
        name: String?,
        email: String,
        masked: Bool = isPrivacyMaskEnabled,
        isEnglish: Bool = L10n.shared.isEnglish
    ) -> String {
        let cleanName = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        let shownName = masked ? maskDisplayName(cleanName) : cleanName
        let shownEmail = displayEmail(cleanEmail, masked: masked)
        if !shownName.isEmpty && !shownEmail.isEmpty && cleanName.caseInsensitiveCompare(cleanEmail) != .orderedSame {
            return isEnglish ? "\(shownName) (\(shownEmail))" : "\(shownName)（\(shownEmail)）"
        }
        return !shownEmail.isEmpty ? shownEmail : shownName
    }

    private static let emailRegex = try? NSRegularExpression(pattern: "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}")
    private static let posixHomePathRegex = try? NSRegularExpression(pattern: "(/(?:Users|home)/)([^/\\s\"'<>()\\[\\]{},;:]+)")
    private static let windowsHomePathRegex = try? NSRegularExpression(pattern: "([A-Za-z]:\\\\Users\\\\)([^\\\\/\\s\"'<>()\\[\\]{},;:]+)", options: [.caseInsensitive])

    static func maskUserPathsInText(
        _ text: String,
        homePath: String = FileManager.default.homeDirectoryForCurrentUser.path
    ) -> String {
        guard !text.isEmpty else { return text }
        var output = text
        let trimmedHome = homePath.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedHome.isEmpty && trimmedHome != "/" {
            output = output.replacingOccurrences(of: trimmedHome, with: "~")
        }
        if let regex = posixHomePathRegex {
            let range = NSRange(output.startIndex..<output.endIndex, in: output)
            output = regex.stringByReplacingMatches(in: output, options: [], range: range, withTemplate: "$1***")
        }
        if let regex = windowsHomePathRegex {
            let range = NSRange(output.startIndex..<output.endIndex, in: output)
            output = regex.stringByReplacingMatches(in: output, options: [], range: range, withTemplate: "$1***")
        }
        return output
    }

    static func maskEmailsInText(
        _ text: String,
        knownEmails: [String] = [],
        masked: Bool = isPrivacyMaskEnabled
    ) -> String {
        guard masked, !text.isEmpty else { return text }
        var output = text
        let sortedKnown = Array(Set(knownEmails.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }))
            .sorted { $0.count > $1.count }
        for email in sortedKnown {
            output = output.replacingOccurrences(of: email, with: maskEmail(email), options: .caseInsensitive)
        }
        guard let regex = emailRegex else { return maskUserPathsInText(output) }
        let nsRange = NSRange(output.startIndex..<output.endIndex, in: output)
        let matches = regex.matches(in: output, range: nsRange)
        guard !matches.isEmpty else { return maskUserPathsInText(output) }
        var mutable = output
        for match in matches.reversed() {
            guard let range = Range(match.range, in: mutable) else { continue }
            let found = String(mutable[range])
            mutable.replaceSubrange(range, with: maskEmail(found))
        }
        return maskUserPathsInText(mutable)
    }

    static func maskSensitiveText(
        _ text: String,
        knownEmails: [String] = [],
        hostReplacements: [(token: String, replacement: String)] = [],
        masked: Bool = isPrivacyMaskEnabled,
        homePath: String = FileManager.default.homeDirectoryForCurrentUser.path
    ) -> String {
        guard masked, !text.isEmpty else { return text }
        var output = maskEmailsInText(text, knownEmails: knownEmails, masked: true)
        var seenHostTokens: Set<String> = []
        var uniqueHosts: [(token: String, replacement: String)] = []
        for entry in hostReplacements {
            let token = entry.token.trimmingCharacters(in: .whitespacesAndNewlines)
            guard token.count >= 2 else { continue }
            let lower = token.lowercased()
            guard lower != "local", lower != "ssh", !lower.hasPrefix("ssh 环境 "), !lower.hasPrefix("ssh host ") else { continue }
            guard seenHostTokens.insert(lower).inserted else { continue }
            uniqueHosts.append((token: token, replacement: entry.replacement))
        }
        uniqueHosts.sort { $0.token.count > $1.token.count }
        for item in uniqueHosts {
            let escaped = NSRegularExpression.escapedPattern(for: item.token)
            let pattern = "(?<![A-Za-z0-9._-])\(escaped)(?![A-Za-z0-9._-])"
            if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
                let nsRange = NSRange(output.startIndex..<output.endIndex, in: output)
                let escapedRepl = NSRegularExpression.escapedTemplate(for: item.replacement)
                output = regex.stringByReplacingMatches(in: output, options: [], range: nsRange, withTemplate: escapedRepl)
            }
        }
        return maskUserPathsInText(output, homePath: homePath)
    }

    init(_ raw: [String: Any]) {
        id = raw["id"] as? String ?? ""
        name = (raw["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        email = raw["email"] as? String ?? ""
        tier = Self.normalizeTier(raw["subscription_tier"] as? String)
        selectable = raw["disabled"] as? Bool != true
            && raw["validation_blocked"] as? Bool != true
            && (raw["credentialReadiness"] as? [String: Any])?["state"] as? String != "needs_authorization"
    }
}
