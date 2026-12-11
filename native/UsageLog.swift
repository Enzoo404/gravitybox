import Cocoa
import UniformTypeIdentifiers

#if NATIVE_UI_TEST
var saveUsageJSONTestHook: (([String: Any], String) -> Bool)?
var saveUsageCSVTestHook: ((String, String) -> Bool)?
#endif

enum UsageExportFormat {
    case json
    case csv
}

struct UsageExportPrivacy {
    private final class AliasBox {
        var envAliases: [String: String] = [:]
        var envLabelAliases: [String: String] = [:]
        var customModelAliases: [String: Int] = [:]
    }

    private static let emailPattern = "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}"
    private static let pathOrPrivatePattern = #"(?:https?://\S+|file://\S+|(?:~|/)[A-Za-z0-9._@/-]{2,}|[A-Za-z]:\\[^\s]+|\bssh:[^\s]+|(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9][A-Za-z0-9._-]*|\b[A-Za-z0-9.-]+\.(?:local|internal|corp|lan|home|test|invalid|localhost)\b|(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.]))"#
    private static let publicModelRegex = try? NSRegularExpression(
        pattern: #"^(?:gemini|claude|gpt|o1|o3|o4|deepseek|qwen|llama|mistral|mixtral|codestral|grok|command|sonnet|opus|haiku|imagen|veo|palm|bison|unicorn|text-embedding|embedding|whisper|tts|dall-e|sora|model_placeholder_m\d+|unknown|total|custom\s+model(?:\s+\d+)?|custom-model-\d+)(?:[-_\s.][a-z0-9.]+)*(?:\s*[（(]\s*(?:low|medium|high|minimal|xhigh|max)\s*[)）])?$"#,
        options: [.caseInsensitive]
    )
    private static let identityKeys: Set<String> = [
        "accountId", "account_id", "selectedAccountId", "selected_account_id",
        "matchedLocalAccountId", "accountEmail", "account_email", "email",
        "accountName", "account_name", "accountNickname", "account_nickname", "ownerEmail"
    ]
    private static let accountObjectMarkers: Set<String> = [
        "email", "accountEmail", "account_email", "accountName", "account_name",
        "accountNickname", "account_nickname", "ownerEmail"
    ]
    private static let accountExtraKeys: Set<String> = ["id", "name", "nickname", "displayName", "label"]
    private static let envIdKeys: Set<String> = [
        "environmentId", "environment_id", "selectedEnvironmentId", "selected_environment_id"
    ]
    private static let envLabelKeys: Set<String> = [
        "environmentLabel", "environment_label", "hostLabel", "host_label", "remoteHostLabel", "remote_host_label"
    ]
    private static let offlineHostListKeys: Set<String> = ["offlineSshHosts", "offline_ssh_hosts"]
    private static let availableEnvListKeys: Set<String> = ["availableEnvironments", "available_environments"]
    private static let modelIdKeys: Set<String> = ["model", "modelId", "model_id", "rawModel", "raw_model"]
    private static let modelDisplayKeys: Set<String> = ["displayName", "display_name"]
    private static let scopeOrPathKeys: Set<String> = [
        "scope", "scanScopeDescription", "scan_scope_description",
        "sourceId", "source_id", "dbFile", "db_file", "trajectoryId", "trajectory_id", "conversationId", "conversation_id"
    ]
    private static let technicalFields: Set<String> = [
        "timestamp", "createdAt", "created_at", "timeLabel", "period",
        "startDate", "endDate", "start_date", "end_date", "startUtc", "endExclusiveUtc", "cycleWindow",
        "snapshotId", "snapshot_id", "thinkingEffort", "thinking_effort", "pricingKey", "pricing_key",
        "pricingStatus", "pricingProvenance", "availability", "view_mode"
    ]
    private static let replacement = "•••"
    private static let sentinels: Set<String> = ["", "all", "unattributed", "local"]
    private static let envSentinels: Set<String> = ["", "all", "local", "ssh"]
    private let pattern: String
    private let aliasBox = AliasBox()

    init(accounts: [[String: Any]], accountId: String = "") {
        let keys = ["id", "email", "name", "label", "accountId", "accountEmail", "accountName", "displayName", "nickname", "account_id", "account_email", "account_name"]
        let filteredAccounts = accounts.filter { account in
            let typeLower = (account["type"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            let idLower = (account["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            return typeLower != "all" && idLower != "all"
        }
        let tokens: [String] = Set([accountId] + filteredAccounts.flatMap { account in keys.compactMap { account[$0] as? String } })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { token in
                guard !Self.sentinels.contains(token.lowercased()) else { return false }
                let ascii = token.unicodeScalars.allSatisfy { $0.isASCII }
                return ascii ? token.count >= 3 : token.count >= 2
            }
            .sorted { $0.count > $1.count }
            .map { token in
                let escaped = NSRegularExpression.escapedPattern(for: token)
                let asciiId = token.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil
                return asciiId ? "(?<![A-Za-z0-9_-])\(escaped)(?![A-Za-z0-9_-])" : escaped
            }
        pattern = ([Self.emailPattern] + tokens).joined(separator: "|")
    }

    func text(_ raw: String) -> String {
        raw.replacingOccurrences(of: pattern, with: Self.replacement, options: [.regularExpression, .caseInsensitive])
    }

    private func emailOnly(_ raw: String) -> String {
        raw.replacingOccurrences(of: Self.emailPattern, with: Self.replacement, options: [.regularExpression, .caseInsensitive])
    }

    func scrubScopeOrPathText(_ raw: String) -> String {
        let afterAccounts = text(raw)
        return afterAccounts.replacingOccurrences(of: Self.pathOrPrivatePattern, with: Self.replacement, options: [.regularExpression, .caseInsensitive])
    }

    func account(_ raw: String) -> String {
        Self.sentinels.contains(raw) ? raw : Self.replacement
    }

    func environmentId(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        if Self.envSentinels.contains(lower) { return lower.isEmpty ? trimmed : lower }
        if let existing = aliasBox.envAliases[lower] { return existing }
        let next = "ssh-\(aliasBox.envAliases.count + 1)"
        aliasBox.envAliases[lower] = next
        return next
    }

    func environmentLabel(_ raw: String, linkedEnvId: String? = nil) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        if trimmed.isEmpty { return trimmed }
        if lower == "local" || trimmed == "本机" || trimmed == "Local" { return "local" }
        if lower == "all" { return "all" }
        if let envId = linkedEnvId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !Self.envSentinels.contains(envId.lowercased()) {
            let safeEnv = environmentId(envId)
            if safeEnv.hasPrefix("ssh-") {
                return "SSH Remote \(safeEnv.dropFirst(4))"
            }
        }
        if let existing = aliasBox.envLabelAliases[lower] { return existing }
        let next = "SSH Remote \(aliasBox.envLabelAliases.count + 1)"
        aliasBox.envLabelAliases[lower] = next
        return next
    }

    private func isSafePublicModelString(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("~"),
              !trimmed.contains(":"),
              !trimmed.contains("@"),
              trimmed.range(of: Self.emailPattern, options: .regularExpression) == nil,
              trimmed.range(of: Self.pathOrPrivatePattern, options: [.regularExpression, .caseInsensitive]) == nil,
              let regex = Self.publicModelRegex else {
            return false
        }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        return regex.firstMatch(in: trimmed, options: [], range: range) != nil
    }

    private func customModelOrdinal(for raw: String) -> Int {
        let key = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let idx = aliasBox.customModelAliases[key] { return idx }
        let idx = aliasBox.customModelAliases.count + 1
        aliasBox.customModelAliases[key] = idx
        return idx
    }

    func redactModelId(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return trimmed }
        let afterAccounts = text(trimmed)
        if afterAccounts != trimmed { return "custom-model-\(customModelOrdinal(for: trimmed))" }
        if isSafePublicModelString(trimmed) { return trimmed }
        return "custom-model-\(customModelOrdinal(for: trimmed))"
    }

    func redactModelDisplayName(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return trimmed }
        let afterAccounts = text(trimmed)
        if afterAccounts != trimmed { return "Custom Model \(customModelOrdinal(for: trimmed))" }
        if isSafePublicModelString(trimmed) { return trimmed }
        return "Custom Model \(customModelOrdinal(for: trimmed))"
    }

    func record(_ raw: [String: Any], inAvailableAccounts: Bool = false, inAvailableEnvironments: Bool = false) -> [String: Any] {
        var safe: [String: Any] = [:]
        let typeLower = (raw["type"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let hasEventOrModelFields = raw.keys.contains { key in
            Self.modelIdKeys.contains(key)
                || key == "total_tokens"
                || key == "totalTokens"
                || key == "timestamp"
                || key == "created_at"
                || key == "createdAt"
        }
        let isAccountObject = typeLower == "account"
            || (inAvailableAccounts && typeLower != "all")
            || (!hasEventOrModelFields && raw.keys.contains { Self.accountObjectMarkers.contains($0) })
        let rawRowEnvId = (raw["environmentId"] as? String) ?? (raw["environment_id"] as? String)
        let isEnvObject = inAvailableEnvironments || ((raw["kind"] as? String)?.lowercased() == "ssh")
        for (key, value) in raw {
            let nextInAccounts = key == "availableAccounts" || key == "available_accounts"
            let nextInEnvs = Self.availableEnvListKeys.contains(key)
            if let string = value as? String,
               Self.identityKeys.contains(key) || (isAccountObject && Self.accountExtraKeys.contains(key)) {
                safe[key] = account(string)
            } else if key == "query", let string = value as? String {
                safe[key] = string.isEmpty ? string : Self.replacement
            } else if let string = value as? String,
                      Self.envIdKeys.contains(key) || (isEnvObject && key == "id") {
                safe[key] = environmentId(string)
            } else if let string = value as? String,
                      Self.envLabelKeys.contains(key) || (isEnvObject && key == "label") {
                safe[key] = environmentLabel(string, linkedEnvId: rawRowEnvId ?? (raw["id"] as? String))
            } else if let list = value as? [Any], Self.offlineHostListKeys.contains(key) {
                safe[key] = list.map { entry -> Any in
                    if let s = entry as? String { return environmentLabel(s) }
                    return redact(entry, inAvailableAccounts: false, inAvailableEnvironments: false)
                }
            } else if let string = value as? String, !isAccountObject, Self.modelIdKeys.contains(key) {
                safe[key] = redactModelId(string)
            } else if let string = value as? String, !isAccountObject, Self.modelDisplayKeys.contains(key) {
                safe[key] = redactModelDisplayName(string)
            } else if let string = value as? String, Self.scopeOrPathKeys.contains(key) {
                safe[key] = scrubScopeOrPathText(string)
            } else if let string = value as? String, Self.technicalFields.contains(key) {
                safe[key] = emailOnly(string)
            } else {
                safe[key] = redact(value, inAvailableAccounts: nextInAccounts, inAvailableEnvironments: nextInEnvs)
            }
        }
        return safe
    }

    private func redact(_ value: Any, inAvailableAccounts: Bool = false, inAvailableEnvironments: Bool = false) -> Any {
        if let string = value as? String { return scrubScopeOrPathText(string) }
        if let record = value as? [String: Any] {
            return self.record(record, inAvailableAccounts: inAvailableAccounts, inAvailableEnvironments: inAvailableEnvironments)
        }
        if let list = value as? [Any] {
            return list.map { redact($0, inAvailableAccounts: inAvailableAccounts, inAvailableEnvironments: inAvailableEnvironments) }
        }
        return value
    }
}

enum UsageCsvExporter {
    private static let utf8Bom = "\u{FEFF}"
    private static let formulaLeadingChars: Set<Unicode.Scalar> = ["=", "+", "-", "@"]
    private static let controlLeadingChars: Set<Unicode.Scalar> = ["\t", "\r", "\n"]

    static func escapeCell(_ raw: String, numeric: Bool = false) -> String {
        var value = raw
        if !numeric {
            let startsWithControl = value.unicodeScalars.first.map { controlLeadingChars.contains($0) } ?? false
            let firstNonWs = value.unicodeScalars.first { scalar in
                !scalar.properties.isWhitespace && scalar.value != 0x00A0 && scalar.value != 0xFEFF
            }
            if startsWithControl || (firstNonWs.map { formulaLeadingChars.contains($0) } ?? false) {
                value = "'" + value
            }
        }
        let needsQuotes = value.unicodeScalars.contains { $0 == "," || $0 == "\"" || $0 == "\n" || $0 == "\r" }
        if needsQuotes {
            return "\"" + value.replacingOccurrences(of: "\"", with: "\"\"") + "\""
        }
        return value
    }

    private static func stringField(_ dict: [String: Any], _ keys: [String]) -> String {
        for key in keys {
            if let s = dict[key] as? String, !s.isEmpty { return s }
        }
        return ""
    }

    private static func intField(_ dict: [String: Any], _ keys: [String]) -> Int {
        for key in keys {
            if dict[key] != nil { return intVal(dict, key) }
        }
        return 0
    }

    private static func doubleFieldOptional(_ dict: [String: Any], _ keys: [String]) -> Double? {
        for key in keys {
            if let raw = dict[key] {
                if let n = raw as? NSNumber {
                    let v = n.doubleValue
                    if v.isFinite { return v }
                } else if let s = raw as? String, let v = Double(s), v.isFinite {
                    return v
                }
            }
        }
        return nil
    }

    private static func formatDecimal(_ value: Double?, places: Int) -> String {
        guard let v = value, v.isFinite else { return "" }
        return String(format: "%.\(places)f", locale: Locale(identifier: "en_US_POSIX"), v)
    }

    static func buildUsageSummaryCsv(
        report: [String: Any],
        period: String,
        startDate: String,
        endDate: String,
        environmentId: String,
        accountId: String,
        effortSplit: Bool,
        maskPrivacy: Bool,
        privacy: UsageExportPrivacy? = nil,
        startSec: Int? = nil,
        endExclusiveSec: Int? = nil,
        cycleWindow: String? = nil
    ) -> String {
        let redactor = privacy ?? (maskPrivacy ? UsageExportPrivacy(accounts: UsageFilterSupport.extractAvailableAccounts(from: report), accountId: accountId) : nil)
        let report = redactor?.record(report) ?? report
        let environmentId = redactor?.text(environmentId) ?? environmentId
        let periodCell = UsageStreamingExportWriter.formatExactPeriodCell(
            period: period,
            startSec: startSec,
            endExclusiveSec: endExclusiveSec,
            cycleWindow: cycleWindow
        )
        let summary = report["summary"] as? [String: Any] ?? [:]
        let rawByEffort = (report["byModelEffort"] as? [[String: Any]])
            ?? (report["by_model_effort"] as? [[String: Any]])
            ?? (summary["byModelEffort"] as? [[String: Any]])
            ?? []
        let rawFolded = (report["byModel"] as? [[String: Any]])
            ?? (report["models"] as? [[String: Any]])
            ?? (summary["byModel"] as? [[String: Any]])
            ?? []
        let useEffort = effortSplit && !rawByEffort.isEmpty
        let rows = useEffort ? rawByEffort : rawFolded
        let viewMode = useEffort ? "by_effort" : "folded"
        let safeAccount = redactor?.account(accountId) ?? accountId

        let header = [
            "period", "start_date", "end_date", "environment_id", "account_id", "view_mode",
            "model_id", "model_name", "thinking_effort", "requests",
            "input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "total_tokens",
            "cache_hit_rate_pct", "output_tok_per_sec", "estimated_usd", "pricing_status"
        ].joined(separator: ",")

        var lines: [String] = [header]
        for item in rows {
            let modelId = stringField(item, ["modelId", "model_id", "model"])
            let modelName = stringField(item, ["displayName", "display_name", "model"]).isEmpty
                ? modelId
                : stringField(item, ["displayName", "display_name", "model"])
            let effort = stringField(item, ["thinkingEffort", "thinking_effort"])
            let requests = intField(item, ["requestCount", "request_count", "requests", "count"])
            let inputTokens = intField(item, ["promptTokens", "input_tokens", "inputTokens"])
            let cacheRead = intField(item, ["cachedTokens", "cached_tokens", "cacheReadTokens", "cache_read_tokens"])
            let cacheWrite = intField(item, ["cacheWriteTokens", "cache_write_tokens"])
            let outputTokens = intField(item, ["candidatesTokens", "output_tokens", "outputTokens"])
            let totalTokens = intField(item, ["totalTokens", "total_tokens"])
            let hitDenom = inputTokens + cacheRead + cacheWrite
            let hitRate = hitDenom > 0 ? (Double(cacheRead) * 100.0 / Double(hitDenom)) : nil
            let tps = doubleFieldOptional(item, ["avgOutputTps", "avg_output_tps", "outputTps", "output_tps", "medianOutputTps", "median_output_tps"])
            let usd = doubleFieldOptional(item, ["estimatedUsd", "estimated_usd"])
            var pricingStatus = stringField(item, ["pricingStatus", "pricing_status"])
            if pricingStatus.isEmpty {
                if item["partiallyPriced"] as? Bool == true {
                    pricingStatus = "partial"
                } else if item["priced"] as? Bool == false {
                    pricingStatus = "unpriced"
                } else if item["priced"] as? Bool == true {
                    pricingStatus = "priced"
                }
            }

            let cols = [
                escapeCell(periodCell),
                escapeCell(startDate),
                escapeCell(endDate),
                escapeCell(environmentId),
                escapeCell(safeAccount),
                escapeCell(viewMode),
                escapeCell(modelId),
                escapeCell(modelName),
                escapeCell(effort),
                escapeCell(String(requests), numeric: true),
                escapeCell(String(inputTokens), numeric: true),
                escapeCell(String(cacheRead), numeric: true),
                escapeCell(String(cacheWrite), numeric: true),
                escapeCell(String(outputTokens), numeric: true),
                escapeCell(String(totalTokens), numeric: true),
                escapeCell(formatDecimal(hitRate, places: 1), numeric: true),
                escapeCell(formatDecimal(tps, places: 1), numeric: true),
                escapeCell(formatDecimal(usd, places: 6), numeric: true),
                escapeCell(pricingStatus)
            ]
            lines.append(cols.joined(separator: ","))
        }

        let totalRequests = intField(summary, ["requestCount", "request_count", "requests", "totalRequests", "total_requests"])
        let totalInput = intField(summary, ["promptTokens", "input_tokens", "inputTokens"])
        let totalCacheRead = intField(summary, ["cachedTokens", "cached_tokens", "cacheReadTokens", "cache_read_tokens"])
        let totalCacheWrite = intField(summary, ["cacheWriteTokens", "cache_write_tokens"])
        let totalOutput = intField(summary, ["candidatesTokens", "output_tokens", "outputTokens"])
        let totalAll = intField(summary, ["totalTokens", "total_tokens"])
        let totalHitDenom = totalInput + totalCacheRead + totalCacheWrite
        let totalHitRate = totalHitDenom > 0 ? (Double(totalCacheRead) * 100.0 / Double(totalHitDenom)) : nil
        let totalTps = doubleFieldOptional(summary, ["avgOutputTps", "avg_output_tps", "outputTps", "output_tps", "medianOutputTps", "median_output_tps"])
            ?? doubleFieldOptional(report, ["avgOutputTps", "avg_output_tps", "medianOutputTps", "median_output_tps"])
        let totalUsd = doubleFieldOptional(summary, ["estimatedUsd", "estimated_usd"])
        let totalStatus = stringField(summary, ["availability"])

        lines.append([
            escapeCell(periodCell),
            escapeCell(startDate),
            escapeCell(endDate),
            escapeCell(environmentId),
            escapeCell(safeAccount),
            escapeCell(viewMode),
            escapeCell("TOTAL"),
            escapeCell("TOTAL"),
            escapeCell(""),
            escapeCell(String(totalRequests), numeric: true),
            escapeCell(String(totalInput), numeric: true),
            escapeCell(String(totalCacheRead), numeric: true),
            escapeCell(String(totalCacheWrite), numeric: true),
            escapeCell(String(totalOutput), numeric: true),
            escapeCell(String(totalAll), numeric: true),
            escapeCell(formatDecimal(totalHitRate, places: 1), numeric: true),
            escapeCell(formatDecimal(totalTps, places: 1), numeric: true),
            escapeCell(formatDecimal(totalUsd, places: 6), numeric: true),
            escapeCell(totalStatus)
        ].joined(separator: ","))

        return utf8Bom + lines.joined(separator: "\r\n") + "\r\n"
    }

    static let usageEventsCsvHeader = [
        "timestamp", "period", "environment_id", "environment_label", "account_id",
        "model_id", "model_name", "thinking_effort",
        "input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "total_tokens",
        "output_tok_per_sec", "estimated_usd", "pricing_status", "trajectory_id"
    ].joined(separator: ",")

    static func formatUsageEventCsvRow(
        _ row: [String: Any],
        period: String,
        environmentId: String,
        accountId: String,
        maskPrivacy: Bool,
        isoFormatter: ISO8601DateFormatter,
        privacy: UsageExportPrivacy? = nil
    ) -> String {
        let redactor = privacy ?? (maskPrivacy ? UsageExportPrivacy(accounts: [], accountId: accountId) : nil)
        let row = redactor?.record(row) ?? row
        let environmentId = redactor?.environmentId(environmentId) ?? environmentId
        let ts: String
        if let iso = row["timestamp"] as? String, !iso.isEmpty {
            ts = iso
        } else if let rawTs = doubleFieldOptional(row, ["timestamp", "timestamp_seconds", "timestampMs", "timestamp_ms", "createdAtMs", "created_at_ms", "time"]), rawTs > 0 {
            let sec = rawTs > 1e11 ? rawTs / 1000.0 : rawTs
            ts = isoFormatter.string(from: Date(timeIntervalSince1970: sec))
        } else {
            ts = stringField(row, ["createdAt", "created_at", "timeLabel"])
        }
        let rawRowEnv = stringField(row, ["environmentId", "environment_id"])
        let rowEnv = rawRowEnv.isEmpty ? environmentId : (redactor?.environmentId(rawRowEnv) ?? rawRowEnv)
        let rawRowEnvLabel = stringField(row, ["environmentLabel", "environment_label", "hostLabel", "host_label", "remoteHostLabel", "remote_host_label"])
        let rowEnvLabel = rawRowEnvLabel.isEmpty ? "" : (redactor?.environmentLabel(rawRowEnvLabel, linkedEnvId: rowEnv) ?? rawRowEnvLabel)
        let rawAcc = stringField(row, ["accountEmail", "account_email", "accountId", "account_id"]).isEmpty
            ? accountId
            : stringField(row, ["accountEmail", "account_email", "accountId", "account_id"])
        let safeAcc = redactor?.account(rawAcc) ?? rawAcc
        let rawModelId = stringField(row, ["modelId", "model_id", "model", "rawModel", "raw_model"])
        let modelId = rawModelId.isEmpty ? "" : (redactor?.redactModelId(rawModelId) ?? rawModelId)
        let rawModelName = stringField(row, ["displayName", "display_name", "model"])
        let modelName = rawModelName.isEmpty
            ? modelId
            : (redactor?.redactModelDisplayName(rawModelName) ?? rawModelName)
        let effort = stringField(row, ["thinkingEffort", "thinking_effort"])
        let inputTokens = intField(row, ["inputTokens", "input_tokens", "promptTokens"])
        let cacheRead = intField(row, ["cachedTokens", "cached_tokens", "cacheReadTokens", "cache_read_tokens"])
        let cacheWrite = intField(row, ["cacheWriteTokens", "cache_write_tokens"])
        let outputTokens = intField(row, ["outputTokens", "output_tokens", "candidatesTokens"])
        let totalTokens = intField(row, ["totalTokens", "total_tokens"])
        let tps = doubleFieldOptional(row, ["outputTps", "output_tps", "tokensPerSecond", "tokens_per_second"])
        let usd = doubleFieldOptional(row, ["estimatedUsd", "estimated_usd", "costUsd", "cost_usd"])
        var pricingStatus = stringField(row, ["pricingStatus", "pricing_status"])
        if pricingStatus.isEmpty {
            if row["priced"] as? Bool == false {
                pricingStatus = "unpriced"
            } else if row["priced"] as? Bool == true {
                pricingStatus = "priced"
            }
        }
        let rawTrajectoryId = stringField(row, ["trajectoryId", "trajectory_id", "conversationId", "conversation_id", "id"])
        let trajectoryId = rawTrajectoryId.isEmpty ? "" : (redactor?.scrubScopeOrPathText(rawTrajectoryId) ?? rawTrajectoryId)

        return [
            escapeCell(ts),
            escapeCell(period),
            escapeCell(rowEnv),
            escapeCell(rowEnvLabel),
            escapeCell(safeAcc),
            escapeCell(modelId),
            escapeCell(modelName),
            escapeCell(effort),
            escapeCell(String(inputTokens), numeric: true),
            escapeCell(String(cacheRead), numeric: true),
            escapeCell(String(cacheWrite), numeric: true),
            escapeCell(String(outputTokens), numeric: true),
            escapeCell(String(totalTokens), numeric: true),
            escapeCell(formatDecimal(tps, places: 1), numeric: true),
            escapeCell(formatDecimal(usd, places: 6), numeric: true),
            escapeCell(pricingStatus),
            escapeCell(trajectoryId)
        ].joined(separator: ",")
    }

    static func buildUsageEventsCsv(
        rows: [[String: Any]],
        period: String,
        environmentId: String,
        accountId: String,
        maskPrivacy: Bool,
        privacy: UsageExportPrivacy? = nil
    ) -> String {
        let isoFormatter = ISO8601DateFormatter()
        var lines: [String] = [usageEventsCsvHeader]
        lines.reserveCapacity(rows.count + 1)
        for row in rows {
            lines.append(formatUsageEventCsvRow(row, period: period, environmentId: environmentId, accountId: accountId, maskPrivacy: maskPrivacy, isoFormatter: isoFormatter, privacy: privacy))
        }
        return utf8Bom + lines.joined(separator: "\r\n") + "\r\n"
    }
}

private func canonicalPath(_ url: URL) -> URL {
    let normalized = url.standardizedFileURL
    // Resolve the existing parent even when the save destination does not exist yet.
    let parent = normalized.deletingLastPathComponent().resolvingSymlinksInPath()
    return parent.appendingPathComponent(normalized.lastPathComponent).resolvingSymlinksInPath().standardizedFileURL
}

func validateUsageExportDestination(_ target: URL, outside directories: [URL]) throws -> URL {
    let canonical = canonicalPath(target)
    let targetComponents = canonical.pathComponents.map { $0.lowercased() }
    for dir in directories {
        let protected = canonicalPath(dir).pathComponents.map { $0.lowercased() }
        if targetComponents.starts(with: protected) {
            throw NSError(domain: "GravityBoxExport", code: 3, userInfo: [
                NSLocalizedDescriptionKey: L10n.t("usage_log.export.protected_path")
            ])
        }
    }
    return canonical
}

private func usageExportProtectedDirectories(state: URL) -> [URL] {
    [state, FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/GravityBox")]
}

final class UsageStreamingExportWriter {
    let targetURL: URL
    let tempURL: URL
    let format: UsageExportFormat
    private var handle: FileHandle?
    private var headerWritten = false
    private var rowsWritten = 0
    private enum State { case open, committing, finished, cancelled }
    private let cancelLock = NSLock()
    private var state = State.open
    private let protectedDirectories: [URL]
    private let requestedTargetURL: URL
    private let isoFormatter = ISO8601DateFormatter()

    func requestCancel() {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        if state == .open { state = .cancelled }
    }

    private var isOpen: Bool {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        return state == .open
    }

    private static func closedError() -> NSError {
        NSError(domain: "GravityBoxExport", code: 2, userInfo: [NSLocalizedDescriptionKey: L10n.t("usage_log.export.snapshot_changed")])
    }

    init(targetURL: URL, format: UsageExportFormat, protectedDirectories: [URL]) throws {
        self.requestedTargetURL = targetURL
        self.targetURL = try validateUsageExportDestination(targetURL, outside: protectedDirectories)
        self.protectedDirectories = protectedDirectories
        self.format = format
        let parent = self.targetURL.deletingLastPathComponent()
        let baseName = self.targetURL.lastPathComponent
        self.tempURL = parent.appendingPathComponent(".\(baseName).tmp.\(ProcessInfo.processInfo.processIdentifier).\(UUID().uuidString)")
        FileManager.default.createFile(atPath: tempURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        do {
            self.handle = try FileHandle(forWritingTo: tempURL)
        } catch {
            try? FileManager.default.removeItem(at: tempURL)
            throw error
        }
    }

    private func writeUTF8(_ text: String) throws {
        try writeData(Data(text.utf8))
    }

    private func writeData(_ data: Data) throws {
        guard isOpen, let handle else { throw Self.closedError() }
        try handle.write(contentsOf: data)
    }

    private static func jsonString(_ value: String) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: [value], options: [])
        guard let arr = String(data: data, encoding: .utf8), arr.count >= 2 else {
            return "\"\""
        }
        return String(arr.dropFirst().dropLast())
    }

    static func formatExactPeriodCell(period: String, startSec: Int?, endExclusiveSec: Int?, cycleWindow: String? = nil) -> String {
        guard period == "custom", let sSec = startSec, let eSec = endExclusiveSec, eSec > sSec else {
            return period
        }
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime]
        let startUtc = iso.string(from: Date(timeIntervalSince1970: TimeInterval(sSec)))
        let endUtc = iso.string(from: Date(timeIntervalSince1970: TimeInterval(eSec)))
        let inferredWindow = cycleWindow ?? Self.inferCycleWindow(startSec: sSec, endExclusiveSec: eSec)
        if let w = inferredWindow, !w.isEmpty {
            return "custom:\(startUtc)..\(endUtc)|\(w)"
        }
        return "custom:\(startUtc)..\(endUtc)"
    }

    static func inferCycleWindow(startSec: Int?, endExclusiveSec: Int?) -> String? {
        guard let s = startSec, let e = endExclusiveSec, e > s else { return nil }
        let span = e - s
        if abs(span - 5 * 3600) <= 60 { return "5h" }
        if abs(span - 7 * 86400) <= 3600 { return "weekly" }
        return nil
    }

    func writeHeaderIfNeeded(
        period: String,
        startDate: String?,
        endDate: String?,
        query: String,
        environmentId: String,
        accountId: String,
        scope: String,
        generatedAt: Int,
        snapshotId: String,
        total: Int,
        privacy: UsageExportPrivacy? = nil,
        startSec: Int? = nil,
        endExclusiveSec: Int? = nil,
        cycleWindow: String? = nil
    ) throws {
        guard !headerWritten else { return }
        headerWritten = true
        switch format {
        case .csv:
            try writeUTF8("\u{FEFF}\(UsageCsvExporter.usageEventsCsvHeader)\r\n")
        case .json:
            let effectiveEnv = privacy?.environmentId(environmentId) ?? environmentId
            let effectiveScope = privacy?.scrubScopeOrPathText(scope) ?? scope
            var parts: [String] = [
                "\"accountId\":\(try Self.jsonString(privacy?.account(accountId) ?? accountId))",
                "\"environmentId\":\(try Self.jsonString(effectiveEnv))",
                "\"generatedAt\":\(generatedAt)",
                "\"period\":\(try Self.jsonString(period))",
                "\"query\":\(try Self.jsonString(privacy == nil || query.isEmpty ? query : "•••"))",
                "\"scope\":\(try Self.jsonString(effectiveScope))",
                "\"snapshotId\":\(try Self.jsonString(snapshotId))",
                "\"total\":\(total)"
            ]
            if let s = startDate, !s.isEmpty, let e = endDate, !e.isEmpty {
                parts.append("\"startDate\":\(try Self.jsonString(s))")
                parts.append("\"endDate\":\(try Self.jsonString(e))")
            }
            if period == "custom", let sSec = startSec, let eSec = endExclusiveSec, eSec > sSec {
                let startUtc = isoFormatter.string(from: Date(timeIntervalSince1970: TimeInterval(sSec)))
                let endUtc = isoFormatter.string(from: Date(timeIntervalSince1970: TimeInterval(eSec)))
                parts.append("\"startSec\":\(sSec)")
                parts.append("\"endExclusiveSec\":\(eSec)")
                parts.append("\"startUtc\":\(try Self.jsonString(startUtc))")
                parts.append("\"endExclusiveUtc\":\(try Self.jsonString(endUtc))")
                if let w = cycleWindow ?? Self.inferCycleWindow(startSec: sSec, endExclusiveSec: eSec), !w.isEmpty {
                    parts.append("\"cycleWindow\":\(try Self.jsonString(w))")
                }
            }
            try writeUTF8("{\n  \(parts.joined(separator: ",\n  ")),\n  \"rows\": [\n")
        }
    }

    func appendRows(
        _ batch: [[String: Any]],
        period: String,
        environmentId: String,
        accountId: String,
        maskPrivacy: Bool,
        privacy: UsageExportPrivacy? = nil,
        startSec: Int? = nil,
        endExclusiveSec: Int? = nil,
        cycleWindow: String? = nil
    ) throws {
        guard !batch.isEmpty else { return }
        let redactor = privacy ?? (maskPrivacy ? UsageExportPrivacy(accounts: [], accountId: accountId) : nil)
        switch format {
        case .csv:
            let effectivePeriod = Self.formatExactPeriodCell(period: period, startSec: startSec, endExclusiveSec: endExclusiveSec, cycleWindow: cycleWindow)
            var chunk = ""
            chunk.reserveCapacity(batch.count * 160)
            for row in batch {
                chunk += UsageCsvExporter.formatUsageEventCsvRow(
                    row,
                    period: effectivePeriod,
                    environmentId: environmentId,
                    accountId: accountId,
                    maskPrivacy: maskPrivacy,
                    isoFormatter: isoFormatter,
                    privacy: redactor
                )
                chunk += "\r\n"
            }
            try writeUTF8(chunk)
            rowsWritten += batch.count
        case .json:
            var chunk = Data()
            for row in batch {
                if rowsWritten > 0 {
                    chunk.append(contentsOf: ",\n".utf8)
                }
                chunk.append(contentsOf: "    ".utf8)
                let exportRow = redactor?.record(row) ?? row
                let rowData = try JSONSerialization.data(withJSONObject: exportRow, options: [.sortedKeys])
                chunk.append(rowData)
                rowsWritten += 1
            }
            try writeData(chunk)
        }
    }

    fileprivate static func save(_ data: Data, to url: URL, format: UsageExportFormat, protectedDirectories: [URL]) throws {
        let writer = try UsageStreamingExportWriter(targetURL: url, format: format, protectedDirectories: protectedDirectories)
        do {
            try writer.writeData(data)
            try writer.commit()
        } catch {
            writer.abort()
            throw error
        }
    }

    func commit(beforePublish: (() -> Void)? = nil) throws {
        do {
            guard isOpen else { throw Self.closedError() }
            if format == .json && headerWritten {
                try writeUTF8(rowsWritten > 0 ? "\n  ]\n}\n" : "  ]\n}\n")
            }
            try handle?.synchronize()
            try handle?.close()
            handle = nil
            beforePublish?()
            try publish()
        } catch {
            abort()
            throw error
        }
    }

    private func publish() throws {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        guard state == .open else { throw Self.closedError() }
        let resolved = try validateUsageExportDestination(requestedTargetURL, outside: protectedDirectories)
        guard resolved == targetURL else { throw Self.closedError() }
        state = .committing
        do {
            _ = try FileManager.default.replaceItemAt(
                targetURL, withItemAt: tempURL, backupItemName: nil, options: [.usingNewMetadataOnly]
            )
            state = .finished
        } catch {
            state = .cancelled
            throw error
        }
    }

    func abort() {
        requestCancel()
        cancelLock.lock()
        let shouldClean = state == .cancelled
        cancelLock.unlock()
        guard shouldClean else { return }
        try? handle?.close()
        handle = nil
        try? FileManager.default.removeItem(at: tempURL)
    }

}

func saveUsageCSV(_ csv: String, to url: URL, protectedDirectories: [URL]) throws {
    try UsageStreamingExportWriter.save(Data(csv.utf8), to: url, format: .csv, protectedDirectories: protectedDirectories)
}

func saveUsageJSON(_ report: [String: Any], to url: URL, protectedDirectories: [URL]) throws {
    let data = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
    try UsageStreamingExportWriter.save(data, to: url, format: .json, protectedDirectories: protectedDirectories)
}

func saveUsageCSV(_ csv: String, name: String, window: NSWindow, app: Assistant, onCompletion: ((Bool) -> Void)? = nil) {
    #if NATIVE_UI_TEST
    if let hook = saveUsageCSVTestHook {
        let ok = hook(csv, name)
        onCompletion?(ok)
        return
    }
    #endif
    let panel = NSSavePanel()
    panel.allowedContentTypes = [.commaSeparatedText]
    panel.nameFieldStringValue = name
    panel.beginSheetModal(for: window) { response in
        guard response == .OK, let url = panel.url else {
            onCompletion?(false)
            return
        }
        let protectedDirectories = usageExportProtectedDirectories(state: app.state)
        DispatchQueue.global(qos: .userInitiated).async {
            let state = PerformanceSignpost.begin("UsageExportCsvWrite")
            let result = Result {
                try saveUsageCSV(csv, to: url, protectedDirectories: protectedDirectories)
            }
            PerformanceSignpost.end("UsageExportCsvWrite", state)
            DispatchQueue.main.async {
                switch result {
                case .success:
                    app.showMessage(L10n.t("usage_log.export.done"))
                    onCompletion?(true)
                case .failure(let error):
                    app.showMessage(L10n.t("usage_log.export.failed", ["error": error.localizedDescription]), error: true)
                    onCompletion?(false)
                }
            }
        }
    }
}

func saveUsageJSON(_ report: [String: Any], name: String, window: NSWindow, app: Assistant, onCompletion: ((Bool) -> Void)? = nil) {
    #if NATIVE_UI_TEST
    if let hook = saveUsageJSONTestHook {
        let ok = hook(report, name)
        onCompletion?(ok)
        return
    }
    #endif
    let panel = NSSavePanel(); panel.allowedContentTypes = [.json]; panel.nameFieldStringValue = name
    panel.beginSheetModal(for: window) { response in
        guard response == .OK, let url = panel.url else {
            onCompletion?(false)
            return
        }
        let protectedDirectories = usageExportProtectedDirectories(state: app.state)
        DispatchQueue.global(qos: .userInitiated).async {
            let state = PerformanceSignpost.begin("UsageExportWrite")
            let result = Result {
                try saveUsageJSON(report, to: url, protectedDirectories: protectedDirectories)
            }
            PerformanceSignpost.end("UsageExportWrite", state)
            DispatchQueue.main.async {
                switch result {
                case .success:
                    app.showMessage(L10n.t("usage_log.export.done"))
                    onCompletion?(true)
                case .failure(let error):
                    app.showMessage(L10n.t("usage_log.export.failed", ["error": error.localizedDescription]), error: true)
                    onCompletion?(false)
                }
            }
        }
    }
}

typealias PageNumberField = PolicyNumberField

private final class BorderlessSearchFieldCell: NSSearchFieldCell {
    override func searchButtonRect(forBounds rect: NSRect) -> NSRect {
        let size: CGFloat = 14
        let y = rect.minY + floor((rect.height - size) / 2)
        return NSRect(x: rect.minX + 3, y: y, width: size, height: size)
    }

    override func cancelButtonRect(forBounds rect: NSRect) -> NSRect {
        let size: CGFloat = 14
        let y = rect.minY + floor((rect.height - size) / 2)
        return NSRect(x: max(rect.minX + 24, rect.maxX - size - 3), y: y, width: size, height: size)
    }

    override func searchTextRect(forBounds rect: NSRect) -> NSRect {
        let btnRect = searchButtonRect(forBounds: rect)
        let cancelRect = cancelButtonRect(forBounds: rect)
        let textMinX = btnRect.maxX + 6
        let textMaxX = max(textMinX + 8, cancelRect.minX - 4)
        let textHeight: CGFloat
        if let f = font {
            textHeight = min(rect.height, ceil(f.ascender - f.descender + f.leading) + 2)
        } else {
            textHeight = min(rect.height, 17)
        }
        let textY = rect.minY + floor((rect.height - textHeight) / 2)
        return NSRect(x: textMinX, y: textY, width: textMaxX - textMinX, height: textHeight)
    }

    override func edit(withFrame rect: NSRect, in controlView: NSView, editor textObj: NSText, delegate: Any?, event: NSEvent?) {
        if let tv = textObj as? NSTextView {
            tv.drawsBackground = false
        }
        super.edit(withFrame: searchTextRect(forBounds: rect), in: controlView, editor: textObj, delegate: delegate, event: event)
    }

    override func select(withFrame rect: NSRect, in controlView: NSView, editor textObj: NSText, delegate: Any?, start selStart: Int, length selLength: Int) {
        if let tv = textObj as? NSTextView {
            tv.drawsBackground = false
        }
        super.select(withFrame: searchTextRect(forBounds: rect), in: controlView, editor: textObj, delegate: delegate, start: selStart, length: selLength)
    }
}

private final class BorderlessSearchField: NSSearchField {
    override class var cellClass: AnyClass? {
        get { BorderlessSearchFieldCell.self }
        set {}
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        if !(cell is BorderlessSearchFieldCell) {
            let customCell = BorderlessSearchFieldCell(textCell: "")
            customCell.isEditable = true
            customCell.isSelectable = true
            customCell.isScrollable = true
            customCell.usesSingleLineMode = true
            customCell.wraps = false
            customCell.sendsWholeSearchString = false
            customCell.sendsSearchStringImmediately = false
            cell = customCell
        }
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
    }
}

final class UsageLogController: NSObject, NSTableViewDataSource, NSTableViewDelegate, NSSearchFieldDelegate, NSTextFieldDelegate {
    weak var app: Assistant?
    let sheet = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 700, height: 540), styleMask: [.titled], backing: .buffered, defer: false)
    let search: NSSearchField = BorderlessSearchField()
    let searchSpinner = NSProgressIndicator()
    let table = NSTableView()
    let listHost = NSView()
    let scroll = TableScrollView()
    let emptyTitle = text(L10n.t("usage_log.loading_rows"), size: 13, weight: .medium, color: Design.secondary)
    let emptyIcon = NSImageView()
    // F08: filtered/searched empty results get an explicit way back instead of a contradictory footer.
    let clearSearchButton = button(L10n.t("usage_log.clear_search"), target: nil, action: #selector(clearSearchOnly))
    let clearFiltersButton = button(L10n.t("usage_log.clear_all_filters"), target: nil, action: #selector(clearFilters))
    let emptyActionsRow = NSStackView()
    let emptyView = NSView()
    var snapshotID: String?
    var loading = false
    var closed = false
    private var activeExportWriter: UsageStreamingExportWriter?
    private let exportWriteQueue = DispatchQueue(label: "com.gravitybox.usage-export-stream", qos: .userInitiated)
    private var handlingJumpToPage = false
    var searchDebounce: DispatchWorkItem?
    let period = DesignSegmentedControl(labels: [L10n.t("usage.period.today"), L10n.t("usage.period.7d"), L10n.t("usage.period.30d"), L10n.t("usage.period.all")], trackingMode: .selectOne, target: nil, action: nil)
    let customRangeBadge = pillBadge("", color: Design.blue)
    let environmentPill = EnvironmentContextPill(style: .headerPill, compact: false, minWidth: 68, maxWidth: 180, height: 26)
    let accountPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    let filterRow: NSStackView
    var selectedEnvironmentId: String
    var selectedAccountId: String
    var customStartDate: String?
    var customEndDate: String?
    var customStartSec: Int?
    var customEndExclusiveSec: Int?
    var customRangeLabel: String?
    var localizedCustomRangeLabelProvider: (() -> String?)?
    var hasInheritedCustomRange = false
    var usingCustomRange = false
    private var availableEnvironments: [[String: Any]] = []
    private var availableAccounts: [[String: Any]] = []
    let status = text(L10n.t("usage_log.loading"), size: 11, color: Design.secondary, wrap: true)
    let previous = button(L10n.t("usage_log.prev_page"), target: nil, action: #selector(previousPage))
    let next = button(L10n.t("usage_log.next_page"), target: nil, action: #selector(nextPage))
    let pageNumber = PageNumberField(string: "1")
    let pageCount = text(L10n.t("usage_log.page_count", ["pages": 1]), size: 11, color: Design.secondary)
    var listScope = ""
    private var listScopeFromBackend = false
    private var lastReadErrorMessage: String?
    let refreshButton = InlineRefreshButton(L10n.t("common.refresh"), width: 76, target: nil, action: #selector(reloadSnapshot))
    let exportButton = button(L10n.t("usage.export_btn"), target: nil, action: #selector(showExportMenu))
    private let headerTitleLabel = text(L10n.t("usage_log.title"), size: 18, weight: .semibold)
    private var closeButtonRef: NSButton!
    private var languageObserver: NSObjectProtocol?
    private var privacyMaskObserver: NSObjectProtocol?
    private var cachedHasSshRows = false
    private var cachedRemoteHosts: [CanonicalHostEnvironment] = []
    var rows: [[String: Any]] = [] {
        didSet {
            cachedHasSshRows = rows.contains(where: Self.isSshEventRow)
            cachedRemoteHosts = app?.canonicalRemoteHosts() ?? []
        }
    }
    var offset = 0; var total = 0; var requestRevision = 0
    var onDismiss: (() -> Void)?
    let periods = ["today", "7d", "30d", "all"]

    deinit {
        if let writer = activeExportWriter {
            activeExportWriter = nil
            writer.requestCancel()
            exportWriteQueue.async {
                writer.abort()
            }
        }
        searchDebounce?.cancel()
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
        }
        if let privacyMaskObserver {
            NotificationCenter.default.removeObserver(privacyMaskObserver)
        }
    }
    init(
        app: Assistant,
        period selected: String,
        environmentId: String? = nil,
        accountId: String? = nil,
        customStartDate: String? = nil,
        customEndDate: String? = nil,
        customStartSec: Int? = nil,
        customEndExclusiveSec: Int? = nil,
        customRangeLabel: String? = nil,
        localizedCustomRangeLabelProvider: (() -> String?)? = nil
    ) {
        self.app = app
        self.localizedCustomRangeLabelProvider = localizedCustomRangeLabelProvider
        let inheritedEnv = environmentId ?? (app.usagePage?.selectedEnvironmentId ?? app.usageFilterScope.rawEnvironmentId)
        let trimmedEnv = inheritedEnv.trimmingCharacters(in: .whitespacesAndNewlines)
        self.selectedEnvironmentId = trimmedEnv.isEmpty ? "all" : trimmedEnv
        let inheritedAcc = accountId ?? (app.usagePage?.selectedAccountId ?? app.usageSelectedAccount)
        let trimmedAcc = inheritedAcc.trimmingCharacters(in: .whitespacesAndNewlines)
        self.selectedAccountId = (trimmedAcc.isEmpty || trimmedAcc == "unattributed") ? "all" : trimmedAcc
        let s = (customStartDate ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let e = (customEndDate ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let labelTrimmed = (customRangeLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if selected == "custom", let sSec = customStartSec, let eSec = customEndExclusiveSec, eSec > sSec {
            self.customStartDate = s.isEmpty ? nil : s
            self.customEndDate = e.isEmpty ? nil : e
            self.customStartSec = sSec
            self.customEndExclusiveSec = eSec
            self.customRangeLabel = labelTrimmed.isEmpty ? nil : labelTrimmed
            self.hasInheritedCustomRange = true
            self.usingCustomRange = true
            customRangeBadge.title = !labelTrimmed.isEmpty ? labelTrimmed : "\(s) – \(e)"
            customRangeBadge.isHidden = false
        } else if selected == "custom", !s.isEmpty, !e.isEmpty {
            self.customStartDate = s
            self.customEndDate = e
            self.hasInheritedCustomRange = true
            self.usingCustomRange = true
            customRangeBadge.title = "\(s) – \(e)"
            customRangeBadge.isHidden = false
        } else {
            self.hasInheritedCustomRange = false
            self.usingCustomRange = false
            customRangeBadge.isHidden = true
        }
        customRangeBadge.identifier = NSUserInterfaceItemIdentifier("usage-log-custom-range-badge")
        customRangeBadge.label.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        customRangeBadge.translatesAutoresizingMaskIntoConstraints = false
        customRangeBadge.heightAnchor.constraint(equalToConstant: 26).isActive = true
        if let latest = app.usagePage?.latestReport {
            self.availableEnvironments = UsageFilterSupport.extractAvailableEnvironments(from: latest)
            self.availableAccounts = UsageFilterSupport.extractAvailableAccounts(from: latest)
        }
        environmentPill.setAccessibilityLabel(L10n.t("usage_log.env.a11y"))
        accountPopup.controlSize = .regular
        accountPopup.toolTip = nil
        accountPopup.setAccessibilityLabel(L10n.t("usage_log.account.a11y"))
        accountPopup.setContentHuggingPriority(.required, for: .horizontal)
        accountPopup.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        filterRow = horizontal([customRangeBadge, environmentPill, accountPopup, flexibleSpace()], spacing: 8)
        filterRow.alignment = .centerY
        filterRow.detachesHiddenViews = true
        filterRow.identifier = NSUserInterfaceItemIdentifier("usage-log-filter-row")
        super.init()
        environmentPill.onSelectScope = { [weak self] scope in
            self?.applyEnvironmentSelection(scope.rawEnvironmentId)
        }
        accountPopup.target = self
        accountPopup.action = #selector(accountChanged(_:))
        sheet.title = L10n.t("usage_log.title"); sheet.isReleasedWhenClosed = false; table.rowHeight = 64; table.backgroundColor = .clear
        search.placeholderString = L10n.t("usage_log.search_placeholder"); search.delegate = self; search.setAccessibilityLabel(L10n.t("usage_log.search_a11y"))
        search.isBezeled = false
        search.isBordered = false
        search.drawsBackground = false
        search.focusRingType = .none
        search.font = .systemFont(ofSize: 12)
        search.translatesAutoresizingMaskIntoConstraints = false
        let searchBox = DesignCardBox()
        searchBox.boxType = .custom
        searchBox.cornerRadius = Design.Radius.control
        searchBox.borderWidth = 0.5
        searchBox.borderColor = Design.border
        searchBox.fillColor = Design.subcard
        searchBox.enablesHoverHighlight = false
        searchBox.translatesAutoresizingMaskIntoConstraints = false
        searchBox.addSubview(search)
        NSLayoutConstraint.activate([
            searchBox.heightAnchor.constraint(equalToConstant: 28),
            searchBox.widthAnchor.constraint(greaterThanOrEqualToConstant: 220),
            search.leadingAnchor.constraint(equalTo: searchBox.leadingAnchor, constant: 6),
            search.trailingAnchor.constraint(equalTo: searchBox.trailingAnchor, constant: -6),
            search.topAnchor.constraint(equalTo: searchBox.topAnchor, constant: 2),
            search.bottomAnchor.constraint(equalTo: searchBox.bottomAnchor, constant: -2)
        ])
        if usingCustomRange {
            period.updateSegments(
                labels: [
                    L10n.t("usage.period.today"),
                    L10n.t("usage.period.7d"),
                    L10n.t("usage.period.30d"),
                    L10n.t("usage.period.all"),
                    L10n.t("usage.period.custom")
                ],
                selectedIndex: 4,
                animated: false
            )
        } else {
            period.selectedSegment = periods.firstIndex(of: selected) ?? 0
        }
        period.controlSize = .regular; period.target = self; period.action = #selector(periodChanged)
        period.translatesAutoresizingMaskIntoConstraints = false; period.heightAnchor.constraint(equalToConstant: 28).isActive = true
        table.headerView = nil; table.gridStyleMask = []; table.intercellSpacing = NSSize(width: 0, height: 8)
        table.selectionHighlightStyle = .none; table.focusRingType = .none
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("request")); column.width = 640; column.minWidth = 400; table.addTableColumn(column)
        table.dataSource = self; table.delegate = self
        scroll.tableStyle = .plain; table.style = .plain
        scroll.drawsBackground = false; scroll.hasVerticalScroller = true; scroll.autohidesScrollers = true; scroll.documentView = table
        scroll.automaticallyAdjustsContentInsets = false
        listHost.addSubview(scroll); pin(scroll,to:listHost)
        emptyIcon.image = NSImage(systemSymbolName: "magnifyingglass", accessibilityDescription: nil)
        emptyIcon.contentTintColor = Design.secondary
        emptyIcon.imageScaling = .scaleProportionallyUpOrDown
        emptyIcon.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([emptyIcon.widthAnchor.constraint(equalToConstant: 24), emptyIcon.heightAnchor.constraint(equalToConstant: 24)])
        emptyTitle.alignment = .center
        clearSearchButton.target = self
        clearSearchButton.setAccessibilityLabel(L10n.t("usage_log.clear_search"))
        clearSearchButton.isHidden = true
        clearFiltersButton.target = self
        clearFiltersButton.setAccessibilityLabel(L10n.t("usage_log.clear_all_filters"))
        clearFiltersButton.isHidden = true
        emptyActionsRow.orientation = .horizontal
        emptyActionsRow.alignment = .centerY
        emptyActionsRow.spacing = 8
        emptyActionsRow.detachesHiddenViews = true
        emptyActionsRow.translatesAutoresizingMaskIntoConstraints = false
        emptyActionsRow.addArrangedSubview(clearSearchButton)
        emptyActionsRow.addArrangedSubview(clearFiltersButton)
        emptyActionsRow.isHidden = true
        let empty = vertical([emptyIcon, emptyTitle, emptyActionsRow], spacing: 10); empty.alignment = .centerX
        emptyView.addSubview(empty); empty.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([empty.centerXAnchor.constraint(equalTo:emptyView.centerXAnchor),empty.centerYAnchor.constraint(equalTo:emptyView.centerYAnchor),empty.leadingAnchor.constraint(greaterThanOrEqualTo:emptyView.leadingAnchor,constant:20),empty.trailingAnchor.constraint(lessThanOrEqualTo:emptyView.trailingAnchor,constant:-20)])
        listHost.addSubview(emptyView); pin(emptyView,to:listHost)
        listHost.heightAnchor.constraint(greaterThanOrEqualToConstant: 240).isActive = true
        listHost.setContentHuggingPriority(.defaultLow, for:.vertical)
        previous.target = self; next.target = self; refreshButton.target = self; exportButton.target = self
        previous.isEnabled = false; next.isEnabled = false; exportButton.isEnabled = false
        pageNumber.alignment = .center
        pageNumber.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        pageNumber.focusRingType = .none
        pageNumber.isBezeled = false
        pageNumber.drawsBackground = false
        pageNumber.delegate = self
        pageNumber.setAccessibilityLabel(L10n.t("usage_log.page_a11y"))
        pageNumber.target = self
        pageNumber.action = #selector(jumpToPage)
        pageNumber.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            pageNumber.widthAnchor.constraint(equalToConstant: 46),
            pageNumber.heightAnchor.constraint(equalToConstant: 28)
        ])
        let close = button(L10n.t("usage_log.done"), target: self, action: #selector(closeSheet)); close.bezelColor = Design.blue; close.keyEquivalent = "\u{1b}"
        closeButtonRef = close
        searchSpinner.style = .spinning; searchSpinner.controlSize = .small; searchSpinner.isDisplayedWhenStopped = false
        searchSpinner.translatesAutoresizingMaskIntoConstraints = false; searchSpinner.isHidden = true
        NSLayoutConstraint.activate([searchSpinner.widthAnchor.constraint(equalToConstant: 16), searchSpinner.heightAnchor.constraint(equalToConstant: 16)])
        let searchRow = horizontal([searchBox, searchSpinner], spacing: 6); searchRow.alignment = .centerY
        period.setContentHuggingPriority(.required,for:.horizontal); period.setContentCompressionResistancePriority(.required,for:.horizontal)
        let headerActions = horizontal([refreshButton, exportButton], spacing: 8)
        headerActions.alignment = .centerY
        let root = vertical([
            horizontal([headerTitleLabel, flexibleSpace(), headerActions]),
            horizontal([searchRow, period], spacing: 12),
            filterRow,
            listHost,
            status,
            horizontal([previous, next, pageNumber, pageCount, flexibleSpace(), close])
        ], spacing: 12)
        root.detachesHiddenViews = true
        let surface = SheetVisualEffectView(); sheet.isOpaque = false; sheet.backgroundColor = .clear; sheet.contentView = surface
        let content = fixedPage(root); surface.addSubview(content); pin(content, to: surface); Design.applyControls(surface)
        syncFilterControls()
        languageObserver = NotificationCenter.default.addObserver(
            forName: L10n.didChangeNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            if Thread.isMainThread {
                self?.syncLocalizedChrome()
            } else {
                DispatchQueue.main.async { [weak self] in self?.syncLocalizedChrome() }
            }
        }
        privacyMaskObserver = NotificationCenter.default.addObserver(
            forName: Assistant.privacyMaskDidChangeNotification,
            object: app,
            queue: nil
        ) { [weak self] _ in
            let refresh = {
                guard let self, !self.closed else { return }
                self.syncFilterControls()
                if let err = self.lastReadErrorMessage {
                    let safeErr = self.app?.maskSensitiveText(err) ?? AccountIdentity.maskEmailsInText(err, knownEmails: [], masked: AccountIdentity.isPrivacyMaskEnabled)
                    self.status.stringValue = L10n.t("usage_log.status.read_failed", ["error": safeErr])
                }
                self.table.reloadData()
            }
            if Thread.isMainThread { refresh() } else { DispatchQueue.main.async(execute: refresh) }
        }
    }

    private func syncLocalizedChrome() {
        guard !closed, app != nil else { return }
        let title = L10n.t("usage_log.title")
        sheet.title = title
        headerTitleLabel.stringValue = title
        search.placeholderString = L10n.t("usage_log.search_placeholder")
        search.setAccessibilityLabel(L10n.t("usage_log.search_a11y"))
        var labels = [L10n.t("usage.period.today"), L10n.t("usage.period.7d"), L10n.t("usage.period.30d"), L10n.t("usage.period.all")]
        if hasInheritedCustomRange {
            labels.append(L10n.t("usage.period.custom"))
        }
        for (idx, lbl) in labels.enumerated() where idx < period.segmentCount {
            period.setLabel(lbl, forSegment: idx)
        }
        if hasInheritedCustomRange {
            if let refreshed = localizedCustomRangeLabelProvider?()?.trimmingCharacters(in: .whitespacesAndNewlines),
               !refreshed.isEmpty {
                customRangeLabel = refreshed
                customRangeBadge.title = refreshed
            } else if let s = customStartDate, let e = customEndDate, !s.isEmpty, !e.isEmpty,
                      (customRangeLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                customRangeBadge.title = "\(s) – \(e)"
            }
            customRangeBadge.invalidateIntrinsicContentSize()
        }
        refreshButton.title = L10n.t("common.refresh")
        refreshButton.invalidateIntrinsicContentSize()
        refreshButton.setAccessibilityLabel(
            refreshButton.isBusy
                ? L10n.t("design.inline_refresh.busy", ["title": refreshButton.title], fallback: "\(refreshButton.title)，刷新中")
                : refreshButton.title
        )
        exportButton.title = L10n.t("usage.export_btn")
        previous.title = L10n.t("usage_log.prev_page")
        next.title = L10n.t("usage_log.next_page")
        closeButtonRef.title = L10n.t("usage_log.done")
        clearSearchButton.title = L10n.t("usage_log.clear_search")
        clearSearchButton.setAccessibilityLabel(L10n.t("usage_log.clear_search"))
        clearFiltersButton.title = L10n.t("usage_log.clear_all_filters")
        clearFiltersButton.setAccessibilityLabel(L10n.t("usage_log.clear_all_filters"))
        pageNumber.setAccessibilityLabel(L10n.t("usage_log.page_a11y"))
        if !listScopeFromBackend && !listScope.isEmpty {
            listScope = L10n.t("usage_log.scope.default")
        }
        let pages = max(1, (total + 199) / 200)
        pageCount.stringValue = L10n.t("usage_log.page_count", ["pages": InterfaceText.formatInteger(pages)])
        if loading {
            status.stringValue = L10n.t("usage_log.loading")
        } else if let err = lastReadErrorMessage {
            let safeErr = app?.maskSensitiveText(err) ?? AccountIdentity.maskEmailsInText(err, knownEmails: [], masked: AccountIdentity.isPrivacyMaskEnabled)
            status.stringValue = L10n.t("usage_log.status.read_failed", ["error": safeErr])
        } else if rows.isEmpty {
            if filterActive {
                status.stringValue = L10n.t("usage_log.status.no_match")
            } else if total == 0 {
                status.stringValue = L10n.t("usage_log.status.no_records_period")
            } else if offset > 0 {
                status.stringValue = L10n.t("usage_log.status.page_empty", ["total": InterfaceText.formatInteger(total)])
            } else {
                status.stringValue = L10n.t("usage_log.status.total", ["total": InterfaceText.formatInteger(total)])
            }
        } else {
            status.stringValue = pageStatus()
        }
        updateEmptyState(failed: lastReadErrorMessage != nil)
        environmentPill.setAccessibilityLabel(L10n.t("usage_log.env.a11y"))
        accountPopup.setAccessibilityLabel(L10n.t("usage_log.account.a11y"))
        syncFilterControls()
        table.reloadData()
    }

    private func buildEnvironmentPillItems() -> [EnvironmentContextPill.Item] {
        var items = app?.buildContextPillItems(includeAll: true, includeHistorical: true, includeSharePct: false) ?? [
            EnvironmentContextPill.Item(scope: .all, hostLabel: L10n.t("ssh.scope.all", fallback: "全部")),
            EnvironmentContextPill.Item(scope: .local, hostLabel: L10n.t("ssh.scope.local", fallback: "本机"))
        ]
        var seenIds = Set(items.map(\.id))

        for env in availableEnvironments {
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

        for row in rows where Self.isSshEventRow(row) {
            let envId = ((row["environment_id"] as? String) ?? (row["environmentId"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !envId.isEmpty, !seenIds.contains(envId) else { continue }
            seenIds.insert(envId)
            let hostLabel = UsageFilterSupport.cleanedHostLabel(
                from: row,
                environments: availableEnvironments,
                canonicalHosts: app?.canonicalRemoteHosts() ?? []
            )
            items.append(EnvironmentContextPill.Item(
                scope: .remote(environmentId: envId),
                hostLabel: hostLabel,
                state: .historicalOnly,
                windowCount: 0
            ))
        }

        let currentScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        if case .remote(let remoteEnvId) = currentScope, !seenIds.contains(currentScope.rawEnvironmentId) {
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
        return items
    }

    func syncFilterControls() {
        let pillItems = buildEnvironmentPillItems()
        let selectedScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        environmentPill.update(items: pillItems, selectedScope: selectedScope)

        let normalizedAcc = UsageFilterSupport.syncAccountPopup(
            accountPopup,
            accounts: availableAccounts,
            cachedAccounts: app?.cachedAccounts ?? [],
            selectedId: selectedAccountId,
            allTitle: L10n.t("usage_log.account.all"),
            maxWidth: 210,
            fitsSelectedTitleOnly: true
        )
        if selectedAccountId == "unattributed"
            || (!(availableAccounts.isEmpty && (app?.cachedAccounts ?? []).isEmpty) && normalizedAcc != selectedAccountId) {
            selectedAccountId = normalizedAcc
        }
        accountPopup.toolTip = nil
        let realAccountIds = Set(
            (accountPopup.menu?.items ?? [])
                .compactMap { $0.representedObject as? String }
                .filter { !$0.isEmpty && $0 != "all" && $0 != "unattributed" }
        )
        accountPopup.isHidden = !(realAccountIds.count > 1 || selectedAccountId != "all")
        filterRow.isHidden = customRangeBadge.isHidden && environmentPill.isHidden && accountPopup.isHidden
    }
    func show(in window: NSWindow, onDismiss: @escaping () -> Void) {
        self.onDismiss = onDismiss
        guard let app else { return }
        app.presentRetainedSheet(controller: self, sheet: sheet, in: window) { [weak self] _ in
            self?.onDismiss?()
        }
        fetch()
    }
    @objc func reloadSnapshot() {
        guard !loading, !exporting else { return }
        if let snapshotID { app?.bridge.send(["command":"usage_snapshot_release","snapshotId":snapshotID]) { _ in } }
        snapshotID = nil; offset = 0; fetch(force: true)
    }
    @objc func closeSheet() {
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
            self.languageObserver = nil
        }
        if let privacyMaskObserver {
            NotificationCenter.default.removeObserver(privacyMaskObserver)
            self.privacyMaskObserver = nil
        }
        if let snapshotID { app?.bridge.send(["command":"usage_snapshot_release","snapshotId":snapshotID]) { _ in } }
        if let writer = activeExportWriter {
            activeExportWriter = nil
            writer.requestCancel()
            exportWriteQueue.async {
                writer.abort()
            }
        }
        snapshotID = nil; closed = true; requestRevision += 1; searchDebounce?.cancel(); sheet.sheetParent?.endSheet(sheet) }
    @objc func periodChanged() {
        let selectedIdx = period.selectedSegment
        let nextUsingCustom = hasInheritedCustomRange && selectedIdx == 4
        if nextUsingCustom {
            guard !usingCustomRange else { return }
            usingCustomRange = true
            customRangeBadge.isHidden = false
            if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
            snapshotID = nil
            syncFilterControls()
        } else if usingCustomRange {
            usingCustomRange = false
            customRangeBadge.isHidden = true
            if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
            snapshotID = nil
            syncFilterControls()
        } else {
            if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
            snapshotID = nil
        }
        offset = 0
        fetch()
    }
    private func applyEnvironmentSelection(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.isEmpty ? "all" : trimmed
        guard normalized != selectedEnvironmentId else { return }
        if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
        snapshotID = nil
        selectedEnvironmentId = normalized
        offset = 0
        fetch()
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
        if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
        snapshotID = nil
        selectedAccountId = normalized
        offset = 0
        fetch()
    }
    func controlTextDidChange(_ obj: Notification) {
        guard obj.object as? NSSearchField === search else { return }
        searchDebounce?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.offset = 0; self?.fetch(fromSearch: true) }
        searchDebounce = work; DispatchQueue.main.asyncAfter(deadline:.now()+0.18,execute:work)
    }
    func controlTextDidBeginEditing(_ obj: Notification) {
        if obj.object as? NSTextField === pageNumber {
            pageNumber.needsDisplay = true
        }
    }
    func controlTextDidEndEditing(_ obj: Notification) {
        guard !handlingJumpToPage, !loading, !exporting, obj.object as? NSTextField === pageNumber else { return }
        pageNumber.needsDisplay = true
        let pages = max(1, (total + 199) / 200)
        let current = offset / 200 + 1
        let raw = pageNumber.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let number = Int(raw), (1...pages).contains(number) else {
            pageNumber.stringValue = "\(current)"
            return
        }
        pageNumber.stringValue = "\(number)"
        if number != current {
            offset = (number - 1) * 200
            fetch()
        }
    }
    @objc func jumpToPage() {
        guard !handlingJumpToPage, !loading, !exporting else { return }
        handlingJumpToPage = true
        defer { handlingJumpToPage = false }
        let pages = max(1, (total + 199) / 200)
        let current = offset / 200 + 1
        let raw = pageNumber.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let number = Int(raw), (1...pages).contains(number) else {
            status.stringValue = L10n.t("usage_log.page_range_error", ["pages": InterfaceText.formatInteger(pages)])
            pageNumber.stringValue = "\(current)"
            pageNumber.needsDisplay = true
            return
        }
        pageNumber.stringValue = "\(number)"
        pageNumber.needsDisplay = true
        if number == current {
            sheet.makeFirstResponder(nil)
            return
        }
        offset = (number - 1) * 200
        sheet.makeFirstResponder(nil)
        fetch()
    }
    func pageStatus() -> String {
        rows.isEmpty
            ? L10n.t("usage_log.status.empty")
            : L10n.t("usage_log.status.page", [
                "scope": listScope,
                "total": InterfaceText.formatInteger(total),
                "start": InterfaceText.formatInteger(offset + 1),
                "end": InterfaceText.formatInteger(offset + rows.count)
            ])
    }
    @objc func previousPage() { offset = max(0, offset - 200); fetch() }
    @objc func nextPage() { offset += 200; fetch() }
    var hasSearchQuery: Bool {
        !search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var hasScopeFilter: Bool {
        selectedEnvironmentId != "all" || selectedAccountId != "all"
    }

    /// F08: true when a search term or scope filter is narrowing the list.
    var filterActive: Bool {
        hasSearchQuery || hasScopeFilter
    }

    /// 仅清除搜索词，保留当前账号和环境范围（防止误扩大列表与导出范围）。
    @objc func clearSearchOnly() {
        searchDebounce?.cancel()
        search.stringValue = ""
        offset = 0
        fetch()
    }

    @objc func clearFilters() {
        searchDebounce?.cancel()
        search.stringValue = ""
        if selectedEnvironmentId != "all" || selectedAccountId != "all" {
            if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
            snapshotID = nil
            selectedEnvironmentId = "all"
            selectedAccountId = "all"
            syncFilterControls()
        }
        offset = 0
        fetch()
    }

    func fetch(force: Bool = false, fromSearch: Bool = false) {
        guard let app else { return }
        searchDebounce?.cancel(); loading = true; pageNumber.isEnabled = false
        refreshButton.setBusy(true, available: app.reachable)
        if fromSearch {
            searchSpinner.isHidden = false; searchSpinner.startAnimation(nil)
        } else {
            searchSpinner.stopAnimation(nil); searchSpinner.isHidden = true
        }
        previous.isEnabled = false; next.isEnabled = false; exportButton.isEnabled = false
        status.stringValue = L10n.t("usage_log.loading"); status.textColor = Design.secondary; updateEmptyState()
        requestRevision += 1; let revision = requestRevision
        let requestedCustom = usingCustomRange
        let requestedPeriod = requestedCustom ? "custom" : periods[max(0, min(periods.count - 1, period.selectedSegment))]
        let requestedEnv = selectedEnvironmentId
        let requestedAcc = selectedAccountId
        var payload: [String:Any] = [
            "command": "usage_events",
            "period": requestedPeriod,
            "query": search.stringValue,
            "offset": offset,
            "limit": 200,
            "environmentId": requestedEnv,
            "accountId": requestedAcc
        ]
        if requestedCustom {
            if let sSec = customStartSec, let eSec = customEndExclusiveSec {
                payload["startSec"] = sSec
                payload["endExclusiveSec"] = eSec
            } else if let s = customStartDate, let e = customEndDate {
                payload["startDate"] = s
                payload["endDate"] = e
            }
        }
        if force {
            payload["force"] = true
            payload["pinSnapshot"] = true
        } else if let snapshotID {
            payload["snapshotId"] = snapshotID
        } else {
            payload["pinSnapshot"] = true
        }
        let acquiring = snapshotID == nil || force
        app.bridge.send(payload) { [weak self] response in
            guard let self else { return }
            let currentPeriod = self.usingCustomRange ? "custom" : self.periods[max(0, min(self.periods.count - 1, self.period.selectedSegment))]
            guard !self.closed,
                  let activeApp = self.app,
                  revision == self.requestRevision,
                  currentPeriod == requestedPeriod,
                  self.selectedEnvironmentId == requestedEnv,
                  self.selectedAccountId == requestedAcc else {
                if acquiring, case .success(let value) = response, let id = value["snapshot_id"] as? String { self.app?.bridge.send(["command":"usage_snapshot_release","snapshotId":id]) { _ in } }
                return
            }
            self.loading = false
            self.refreshButton.setBusy(false, available: activeApp.reachable)
            self.searchSpinner.stopAnimation(nil); self.searchSpinner.isHidden = true
            switch response {
            case .failure(let error):
                self.snapshotID = nil
                self.lastReadErrorMessage = error.localizedDescription
                let safeErr = activeApp.maskSensitiveText(error.localizedDescription)
                self.rows = []; self.table.reloadData(); self.status.stringValue = L10n.t("usage_log.status.read_failed", ["error": safeErr]); self.status.textColor = accessibleDangerColor(); self.emptyTitle.stringValue = L10n.t("usage_log.empty.failed"); self.updateEmptyState(failed:true)
            case .success(let value):
                let retPeriod = (value["period"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let retEnv = ((value["selectedEnvironmentId"] as? String) ?? (value["selected_environment_id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let retAcc = ((value["selectedAccountId"] as? String) ?? (value["selected_account_id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if (!retPeriod.isEmpty && retPeriod != requestedPeriod)
                    || (!retEnv.isEmpty && retEnv != requestedEnv)
                    || (!retAcc.isEmpty && retAcc != requestedAcc) {
                    if acquiring, let id = value["snapshot_id"] as? String {
                        activeApp.bridge.send(["command": "usage_snapshot_release", "snapshotId": id]) { _ in }
                    }
                    self.snapshotID = nil
                    self.lastReadErrorMessage = L10n.t("usage.error.period_mismatch")
                    self.rows = []
                    self.table.reloadData()
                    self.status.stringValue = L10n.t("usage.error.period_mismatch")
                    self.status.textColor = accessibleDangerColor()
                    self.emptyTitle.stringValue = L10n.t("usage_log.empty.failed")
                    self.updateEmptyState(failed: true)
                    return
                }
                self.lastReadErrorMessage = nil
                self.snapshotID = value["snapshot_id"] as? String
                self.rows = value["rows"] as? [[String: Any]] ?? []; self.total = intVal(value, "total")
                let respEnvs = UsageFilterSupport.extractAvailableEnvironments(from: value)
                if !respEnvs.isEmpty {
                    self.availableEnvironments = respEnvs
                    activeApp.syncUsageEnvironmentsFromReport(value)
                }
                self.cachedRemoteHosts = activeApp.canonicalRemoteHosts()
                let respAccounts = UsageFilterSupport.extractAvailableAccounts(from: value)
                if !respAccounts.isEmpty { self.availableAccounts = respAccounts }
                self.syncFilterControls()
                let animateTable = Design.shouldAnimate(in: self.table)
                if animateTable {
                    self.table.wantsLayer = true
                    self.table.alphaValue = 0.35
                } else {
                    self.table.alphaValue = 1.0
                }
                self.table.reloadData()
                if animateTable {
                    NSAnimationContext.runAnimationGroup { ctx in
                        ctx.duration = 0.14
                        ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                        self.table.animator().alphaValue = 1.0
                    }
                }
                self.previous.isEnabled = self.offset > 0; self.next.isEnabled = self.offset + self.rows.count < self.total
                self.status.textColor = Design.secondary
                let rawScope = (value["scope"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                self.listScopeFromBackend = !rawScope.isEmpty
                let scope = rawScope.isEmpty ? L10n.t("usage_log.scope.default") : rawScope
                self.listScope = scope; self.pageNumber.stringValue = "\(self.offset / 200 + 1)"; self.pageNumber.isEnabled = self.total > 0; self.pageNumber.needsDisplay = true; self.pageCount.stringValue = L10n.t("usage_log.page_count", ["pages": InterfaceText.formatInteger(max(1, (self.total + 199) / 200))])
                if self.rows.isEmpty {
                    // F08: never print "N 个 · 0 条 · 当前 0–0"; the footer must match the empty state.
                    if self.filterActive {
                        self.status.stringValue = L10n.t("usage_log.status.no_match")
                    } else if self.total == 0 {
                        self.status.stringValue = L10n.t("usage_log.status.no_records_period")
                    } else if self.offset > 0 {
                        self.status.stringValue = L10n.t("usage_log.status.page_empty", ["total": InterfaceText.formatInteger(self.total)])
                    } else {
                        self.status.stringValue = L10n.t("usage_log.status.total", ["total": InterfaceText.formatInteger(self.total)])
                    }
                } else {
                    self.status.stringValue = self.pageStatus()
                }
                self.exportButton.isEnabled = self.total > 0 && self.snapshotID != nil && (value["availability"] as? String) != "unavailable"
                self.updateEmptyState(); self.scroll.contentView.scroll(to:.zero); self.scroll.reflectScrolledClipView(self.scroll.contentView)
                if force {
                    activeApp.usagePage?.update(force: false)
                }
            }
        }
    }
    private var exporting = false

    @objc func showExportMenu() {
        guard !exporting, !loading, total > 0, app != nil else { return }
        let menu = NSMenu()
        let jsonItem = NSMenuItem(title: L10n.t("usage.export.json"), action: #selector(exportRowsAsJSON), keyEquivalent: "")
        jsonItem.target = self
        menu.addItem(jsonItem)
        let csvItem = NSMenuItem(title: L10n.t("usage.export.csv"), action: #selector(exportRowsAsCSV), keyEquivalent: "")
        csvItem.target = self
        menu.addItem(csvItem)
        Design.popUpMenu(menu, below: exportButton, spacing: 4)
    }

    @objc func exportRows() {
        performExportRows(format: .json)
    }

    @objc func exportRowsAsJSON() {
        performExportRows(format: .json)
    }

    @objc func exportRowsAsCSV() {
        performExportRows(format: .csv)
    }

    func performExportRows(format: UsageExportFormat) {
        guard !exporting, !loading, total > 0, app != nil else { return }
        let chosenCustom = usingCustomRange
        let chosenPeriod = chosenCustom ? "custom" : periods[max(0, min(periods.count - 1, period.selectedSegment))]
        let chosenEnv = selectedEnvironmentId
        let chosenAcc = selectedAccountId
        let query = search.stringValue
        var exportPeriodSlug = chosenPeriod
        if chosenCustom, let s = customStartDate, let e = customEndDate, !s.isEmpty, !e.isEmpty {
            exportPeriodSlug = "custom-\(s)-to-\(e)"
        }
        let defaultFilename = format == .csv
            ? L10n.t("usage_log.export.csv_filename", ["period": exportPeriodSlug])
            : L10n.t("usage_log.export.filename", ["period": exportPeriodSlug])

        var useTestHook = false
        #if NATIVE_UI_TEST
        useTestHook = (format == .json && saveUsageJSONTestHook != nil) || (format == .csv && saveUsageCSVTestHook != nil)
        #endif

        func startExport(targetURL: URL?) {
            guard !self.closed, !self.exporting, let currentApp = self.app else { return }
            let writer: UsageStreamingExportWriter?
            if let targetURL {
                do {
                    let created = try UsageStreamingExportWriter(
                        targetURL: targetURL, format: format, protectedDirectories: usageExportProtectedDirectories(state: currentApp.state)
                    )
                    writer = created
                    self.activeExportWriter = created
                } catch {
                    let safeErr = currentApp.maskSensitiveText(error.localizedDescription)
                    self.status.stringValue = L10n.t("usage_log.export.failed", ["error": safeErr])
                    self.status.textColor = accessibleDangerColor()
                    return
                }
            } else {
                writer = nil
            }
            exporting = true
            status.textColor = Design.secondary
            refreshButton.isEnabled = false
            exportButton.isEnabled = false
            pageNumber.isEnabled = false
            period.isEnabled = false
            environmentPill.isEnabled = false
            accountPopup.isEnabled = false
            search.isEnabled = false
            previous.isEnabled = false
            next.isEnabled = false

            let exportPageSize = 500
            let maskPrivacy = AccountIdentity.isPrivacyMaskEnabled
            let privacy = maskPrivacy ? UsageExportPrivacy(accounts: availableAccounts + currentApp.cachedAccounts + currentApp.remoteSessions, accountId: chosenAcc) : nil
            var collectedForTestHook: [[String: Any]] = []
            var writtenCount = 0
            var expectedTotal: Int?
            var generation: Int?
            var snapshotID: String? = self.snapshotID
            var nextCursor: String?
            var scope = ""

            func finishExport(errorMsg: String? = nil, abortStream: Bool = false) {
                if abortStream, let writer {
                    writer.requestCancel()
                    exportWriteQueue.async {
                        writer.abort()
                    }
                }
                if let writer, self.activeExportWriter === writer {
                    self.activeExportWriter = nil
                }
                exporting = false
                refreshButton.setBusy(false, available: app?.reachable ?? false)
                exportButton.isEnabled = total > 0 && self.snapshotID != nil
                pageNumber.isEnabled = total > 0
                period.isEnabled = true
                environmentPill.isEnabled = true
                accountPopup.isEnabled = true
                search.isEnabled = true
                previous.isEnabled = offset > 0
                next.isEnabled = offset + rows.count < total
                if let errorMsg {
                    status.stringValue = errorMsg
                    status.textColor = accessibleDangerColor()
                    currentApp.showMessage(errorMsg, error: true)
                } else {
                    status.textColor = Design.secondary
                }
            }

            func readPage() {
                guard !self.closed, let activeApp = app else {
                    if let writer {
                        writer.requestCancel()
                        exportWriteQueue.async {
                            writer.abort()
                        }
                    }
                    if !self.closed {
                        finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                    }
                    return
                }
                var payload: [String: Any] = [
                    "command": "usage_events",
                    "period": chosenPeriod,
                    "query": query,
                    "environmentId": chosenEnv,
                    "accountId": chosenAcc,
                    "offset": writtenCount,
                    "limit": exportPageSize
                ]
                if let cursor = nextCursor, !cursor.isEmpty {
                    payload["cursor"] = cursor
                }
                if chosenCustom {
                    if let sSec = customStartSec, let eSec = customEndExclusiveSec {
                        payload["startSec"] = sSec
                        payload["endExclusiveSec"] = eSec
                    } else if let s = customStartDate, let e = customEndDate {
                        payload["startDate"] = s
                        payload["endDate"] = e
                    }
                }
                if let snapshotID { payload["snapshotId"] = snapshotID }
                let writeQueue = self.exportWriteQueue
                activeApp.bridge.send(payload) { [weak self] result in
                    guard let self else {
                        if let writer {
                            writer.requestCancel()
                            writeQueue.async { writer.abort() }
                        }
                        return
                    }
                    guard !self.closed else {
                        if let writer {
                            writer.requestCancel()
                            writeQueue.async { writer.abort() }
                        }
                        return
                    }
                    guard self.selectedEnvironmentId == chosenEnv, self.selectedAccountId == chosenAcc, let liveApp = self.app else {
                        finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                        return
                    }
                    switch result {
                    case .failure(let error):
                        let safeErr = liveApp.maskSensitiveText(error.localizedDescription)
                        finishExport(errorMsg: L10n.t("usage_log.export.failed", ["error": safeErr]), abortStream: true)
                    case .success(let value):
                        let retPeriod = (value["period"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        let retEnv = ((value["selectedEnvironmentId"] as? String) ?? (value["selected_environment_id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        let retAcc = ((value["selectedAccountId"] as? String) ?? (value["selected_account_id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        if (!retPeriod.isEmpty && retPeriod != chosenPeriod)
                            || (!retEnv.isEmpty && retEnv != chosenEnv)
                            || (!retAcc.isEmpty && retAcc != chosenAcc) {
                            finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                            return
                        }
                        let returnedID = value["snapshot_id"] as? String
                        guard let returnedID, !returnedID.isEmpty, snapshotID == nil || snapshotID == returnedID else {
                            finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                            return
                        }
                        snapshotID = returnedID
                        let stamp = intVal(value, "generated_at")
                        if let old = generation, old != stamp {
                            finishExport(errorMsg: L10n.t("usage_log.export.records_updated"), abortStream: true)
                            return
                        }
                        generation = stamp
                        if let retScope = value["scope"] as? String, !retScope.isEmpty {
                            scope = retScope
                        }
                        let pageTotal = intVal(value, "total")
                        if let locked = expectedTotal {
                            if pageTotal != locked {
                                finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                                return
                            }
                        } else {
                            if pageTotal < 0 {
                                finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                                return
                            }
                            expectedTotal = pageTotal
                        }
                        let lockedTotal = expectedTotal ?? 0
                        let batch = value["rows"] as? [[String: Any]] ?? []
                        let nextCount = writtenCount + batch.count
                        if nextCount > lockedTotal {
                            finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                            return
                        }
                        if lockedTotal > 0 && batch.isEmpty && writtenCount < lockedTotal {
                            finishExport(
                                errorMsg: L10n.t("usage_log.export.incomplete", [
                                    "loaded": InterfaceText.formatInteger(writtenCount),
                                    "total": InterfaceText.formatInteger(lockedTotal)
                                ]),
                                abortStream: true
                            )
                            return
                        }
                        if nextCount < lockedTotal && batch.count < exportPageSize {
                            finishExport(
                                errorMsg: L10n.t("usage_log.export.incomplete", [
                                    "loaded": InterfaceText.formatInteger(nextCount),
                                    "total": InterfaceText.formatInteger(lockedTotal)
                                ]),
                                abortStream: true
                            )
                            return
                        }
                        nextCursor = (value["next_cursor"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)

                        let isFinalPage = nextCount == lockedTotal
                        let fallbackScope = scope.isEmpty ? L10n.t("usage_log.scope.default") : scope

                        if let writer {
                            let startStr = chosenCustom ? customStartDate : nil
                            let endStr = chosenCustom ? customEndDate : nil
                            let sSecCopy = chosenCustom ? customStartSec : nil
                            let eSecCopy = chosenCustom ? customEndExclusiveSec : nil
                            let snapStr = snapshotID ?? ""
                            let scopeCopy = scope
                            exportWriteQueue.async {
                                let writeResult = Result {
                                    try writer.writeHeaderIfNeeded(
                                        period: chosenPeriod,
                                        startDate: startStr,
                                        endDate: endStr,
                                        query: query,
                                        environmentId: chosenEnv,
                                        accountId: chosenAcc,
                                        scope: scopeCopy,
                                        generatedAt: stamp,
                                        snapshotId: snapStr,
                                        total: lockedTotal,
                                        privacy: privacy,
                                        startSec: sSecCopy,
                                        endExclusiveSec: eSecCopy
                                    )
                                    try writer.appendRows(
                                        batch,
                                        period: chosenPeriod,
                                        environmentId: chosenEnv,
                                        accountId: chosenAcc,
                                        maskPrivacy: maskPrivacy,
                                        privacy: privacy,
                                        startSec: sSecCopy,
                                        endExclusiveSec: eSecCopy
                                    )
                                    if isFinalPage {
                                        try writer.commit()
                                    }
                                }
                                DispatchQueue.main.async { [weak self] in
                                    guard let self else {
                                        writer.requestCancel()
                                        writeQueue.async { writer.abort() }
                                        return
                                    }
                                    guard !self.closed else {
                                        writer.requestCancel()
                                        writeQueue.async { writer.abort() }
                                        return
                                    }
                                    switch writeResult {
                                    case .failure(let err):
                                        let safeErr = liveApp.maskSensitiveText(err.localizedDescription)
                                        finishExport(errorMsg: L10n.t("usage_log.export.failed", ["error": safeErr]), abortStream: true)
                                    case .success:
                                        writtenCount = nextCount
                                        self.status.stringValue = L10n.t("usage_log.export.progress", [
                                            "loaded": InterfaceText.formatInteger(writtenCount),
                                            "total": InterfaceText.formatInteger(lockedTotal)
                                        ])
                                        if isFinalPage {
                                            finishExport()
                                            liveApp.showMessage(L10n.t("usage_log.export.done"))
                                            self.status.stringValue = L10n.t("usage_log.export.saved", [
                                                "count": InterfaceText.formatInteger(writtenCount),
                                                "scope": fallbackScope
                                            ])
                                        } else {
                                            readPage()
                                        }
                                    }
                                }
                            }
                        } else {
                            collectedForTestHook += batch
                            writtenCount = nextCount
                            self.status.stringValue = L10n.t("usage_log.export.progress", [
                                "loaded": InterfaceText.formatInteger(writtenCount),
                                "total": InterfaceText.formatInteger(lockedTotal)
                            ])
                            if !isFinalPage {
                                readPage()
                            } else {
                                let exportedCount = collectedForTestHook.count
                                var exportDoc: [String: Any] = [
                                    "period": chosenPeriod,
                                    "query": query,
                                    "environmentId": chosenEnv,
                                    "accountId": chosenAcc,
                                    "scope": scope,
                                    "generatedAt": stamp,
                                    "snapshotId": snapshotID ?? "",
                                    "total": exportedCount,
                                    "rows": collectedForTestHook
                                ]
                                if chosenCustom, let s = customStartDate, let e = customEndDate {
                                    exportDoc["startDate"] = s
                                    exportDoc["endDate"] = e
                                }
                                let onSaveDone: (Bool) -> Void = { [weak self] saved in
                                    guard let self, !self.closed else { return }
                                    finishExport()
                                    if saved {
                                        self.status.stringValue = L10n.t("usage_log.export.saved", [
                                            "count": InterfaceText.formatInteger(exportedCount),
                                            "scope": fallbackScope
                                        ])
                                    } else {
                                        self.status.stringValue = self.pageStatus()
                                    }
                                }
                                switch format {
                                case .json:
                                    saveUsageJSON(privacy?.record(exportDoc) ?? exportDoc, name: defaultFilename, window: self.sheet, app: liveApp, onCompletion: onSaveDone)
                                case .csv:
                                    let csv = UsageCsvExporter.buildUsageEventsCsv(
                                        rows: collectedForTestHook,
                                        period: chosenPeriod,
                                        environmentId: chosenEnv,
                                        accountId: chosenAcc,
                                        maskPrivacy: maskPrivacy,
                                        privacy: privacy
                                    )
                                    saveUsageCSV(csv, name: defaultFilename, window: self.sheet, app: liveApp, onCompletion: onSaveDone)
                                }
                            }
                        }
                    }
                }
            }
            readPage()
        }

        if useTestHook {
            startExport(targetURL: nil)
            return
        }
        let panel = NSSavePanel()
        panel.allowedContentTypes = format == .csv ? [.commaSeparatedText] : [.json]
        panel.nameFieldStringValue = defaultFilename
        panel.beginSheetModal(for: self.sheet) { [weak self] response in
            guard let self, !self.closed, response == .OK, let url = panel.url else { return }
            startExport(targetURL: url)
        }
    }
    func updateEmptyState(failed: Bool = false) {
        emptyView.isHidden = !rows.isEmpty; scroll.isHidden = rows.isEmpty
        let symbolName: String
        if failed {
            symbolName = "exclamationmark.triangle"
            emptyIcon.contentTintColor = accessibleWarningColor()
            emptyTitle.stringValue = L10n.t("usage_log.empty.failed")
        } else if loading {
            symbolName = "magnifyingglass"
            emptyIcon.contentTintColor = Design.secondary
            emptyTitle.stringValue = L10n.t("usage_log.loading_rows")
        } else if filterActive {
            symbolName = "line.3.horizontal.decrease.circle"
            emptyIcon.contentTintColor = .secondaryLabelColor
            emptyTitle.stringValue = L10n.t("usage_log.status.no_match")
        } else {
            symbolName = "magnifyingglass"
            emptyIcon.contentTintColor = Design.secondary
            emptyTitle.stringValue = L10n.t("usage_log.empty.none")
        }
        emptyIcon.image = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)
        let showActions = filterActive && !failed && !loading
        let showClearSearch = showActions && hasSearchQuery
        let showClearAll = showActions && hasScopeFilter
        clearSearchButton.isHidden = !showClearSearch
        clearFiltersButton.isHidden = !showClearAll
        emptyActionsRow.isHidden = !showActions
    }
    private static func isSshEventRow(_ row: [String: Any]) -> Bool {
        let rawEnvKind = ((row["environment_kind"] as? String) ?? (row["environmentKind"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawEnvId = ((row["environment_id"] as? String) ?? (row["environmentId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return rawEnvKind == "ssh" || rawEnvId.hasPrefix("ssh:") || rawEnvId.hasPrefix("host:")
    }

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }
    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat { 64 }
    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { false }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard rows.indices.contains(row) else { return nil }
        let card = (tableView.makeView(withIdentifier:NSUserInterfaceItemIdentifier("usage-event-card"),owner:self) as? UsageEventCard) ?? UsageEventCard(frame:.zero)
        let showLocalBadge = selectedEnvironmentId != "local" && cachedHasSshRows
        var rowPayload = rows[row]
        if Self.isSshEventRow(rowPayload) {
            let cleanHost = UsageFilterSupport.cleanedHostLabel(
                from: rowPayload,
                environments: availableEnvironments,
                canonicalHosts: cachedRemoteHosts
            )
            let stripped = SshEnvironmentResolver.cleanHostLabel(cleanHost)
            let resolvedCleanHost = stripped.isEmpty ? cleanHost : stripped
            rowPayload["environment_kind"] = "ssh"
            rowPayload["environment_label"] = resolvedCleanHost
        }
        card.configure(rowPayload, highlight: search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines), showLocalEnvironmentBadge: showLocalBadge)
        return card
    }
}
