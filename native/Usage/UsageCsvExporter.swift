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
        let environmentId = redactor?.environmentId(environmentId) ?? environmentId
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
