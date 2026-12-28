import Cocoa

struct DesktopApplicationTarget {
    static var applicationsDirectory = "/Applications"
    static var installedChannelsOverride: [String]? = nil

    static var allTargets: [DesktopApplicationTarget] { [DesktopApplicationTarget()] }

    static func installedChannels() -> [String] {
        if let override = installedChannelsOverride { return override.filter { $0 == "stable" } }
        return FileManager.default.fileExists(atPath: DesktopApplicationTarget().path) ? ["stable"] : []
    }

    static var bothInstalled: Bool { false }
    static func effectiveChannel(configured: String) -> String { "stable" }

    // Accept the old initializer shape for configuration migration, never select another app.
    init(channel: String = "stable") {}
    var channel: String { "stable" }
    var name: String { "Antigravity" }
    var label: String { "Antigravity" }
    var path: String { (Self.applicationsDirectory as NSString).appendingPathComponent("Antigravity.app") }
    var bundleIdentifier: String { "com.google.antigravity" }
    var supportsAccountSwitch: Bool { true }

    func matches(_ app: NSRunningApplication) -> Bool { matchesStrict(app) }
    func matchesStrict(_ app: NSRunningApplication) -> Bool {
        app.bundleIdentifier == bundleIdentifier
            && app.bundleURL?.resolvingSymlinksInPath().standardizedFileURL.path == URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
    }
    static func matchesAny(_ app: NSRunningApplication) -> Bool { DesktopApplicationTarget().matchesStrict(app) }
    static func isRegisteredRunning() -> Bool {
        NSRunningApplication.runningApplications(withBundleIdentifier: DesktopApplicationTarget().bundleIdentifier)
            .contains(where: matchesAny)
    }
    static func preferredLaunchPath(fallbackChannel: String = "stable") -> String { DesktopApplicationTarget().path }
}

struct AppConfiguration: Codable {
    var schema = 2
    var lastPage = 0
    var navigationVersion: Int?
    var quotaRefreshMinutes = 0
    var hudEnabled = true
    var autoPricingSyncEnabled = false
    var launchAntigravityOnStart = false
    var autoUpdateEnabled = false
    var lastCleanedVersion = ""
    var accountsCollapsed = false
    var menuSelectedTab = 0
    var menuUsagePeriod = 0
    var menuUsageEnvironmentId = "all"
    var menuTrendMetric = "tokens"
    var applicationChannel = "stable"
    var appLanguage: String? = nil
    var antigravityProxyMode = "off"
    var antigravityProxyManualUrl = ""
    var antigravityProxyAuthRef: String? = nil
    var privacyMaskAccounts = false
    var starPromptDismissed = false
    var starPromptShownVersions: [String] = []
    /// 内存态保守静默标志：若配置中的 Star 字段类型损坏或磁盘写入失败，则本会话隐藏 Star 入口防重复打扰。
    var starPromptStateUnavailable = false

    static let maxStarPromptVersions = 3

    enum CodingKeys: String, CodingKey {
        case autoPricingSyncEnabled, hudEnabled, quotaRefreshMinutes, schema, lastPage, navigationVersion, launchAntigravityOnStart, autoUpdateEnabled, lastCleanedVersion, accountsCollapsed, menuSelectedTab, menuUsagePeriod, menuUsageEnvironmentId, menuTrendMetric, applicationChannel, appLanguage, antigravityProxyMode, antigravityProxyManualUrl, antigravityProxyAuthRef, privacyMaskAccounts, starPromptDismissed, starPromptShownVersions
    }

    init() {}

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        autoPricingSyncEnabled = (try? container.decode(Bool.self, forKey: .autoPricingSyncEnabled)) ?? false
        hudEnabled = (try? container.decode(Bool.self, forKey: .hudEnabled)) ?? true
        quotaRefreshMinutes = (try? container.decode(Int.self, forKey: .quotaRefreshMinutes)) ?? 0
        schema = (try? container.decode(Int.self, forKey: .schema)) ?? 2
        lastPage = (try? container.decode(Int.self, forKey: .lastPage)) ?? 0
        navigationVersion = try? container.decode(Int.self, forKey: .navigationVersion)
        launchAntigravityOnStart = (try? container.decode(Bool.self, forKey: .launchAntigravityOnStart)) ?? false
        autoUpdateEnabled = (try? container.decode(Bool.self, forKey: .autoUpdateEnabled)) ?? false
        lastCleanedVersion = (try? container.decode(String.self, forKey: .lastCleanedVersion)) ?? ""
        accountsCollapsed = (try? container.decode(Bool.self, forKey: .accountsCollapsed)) ?? false
        if let channel = try container.decodeIfPresent(String.self, forKey: .applicationChannel) {
            guard ["stable", "insiders"].contains(channel) else { throw BackendFailure(message: L10n.t("config.error.invalid_channel")) }
            applicationChannel = "stable"
        }
        menuSelectedTab = max(0, min(2, (try? container.decode(Int.self, forKey: .menuSelectedTab)) ?? 0))
        menuUsagePeriod = max(0, min(3, (try? container.decode(Int.self, forKey: .menuUsagePeriod)) ?? 0))
        let rawMenuEnv = ((try? container.decodeIfPresent(String.self, forKey: .menuUsageEnvironmentId)) ?? "all").trimmingCharacters(in: .whitespacesAndNewlines)
        menuUsageEnvironmentId = rawMenuEnv.isEmpty ? "all" : rawMenuEnv
        if let rawMetric = try? container.decode(String.self, forKey: .menuTrendMetric), ["tokens", "requests"].contains(rawMetric) {
            menuTrendMetric = rawMetric
        } else {
            menuTrendMetric = "tokens"
        }
        if let rawLang = try? container.decodeIfPresent(String.self, forKey: .appLanguage) {
            let trimmed = rawLang.trimmingCharacters(in: .whitespacesAndNewlines)
            appLanguage = trimmed.isEmpty ? nil : trimmed
        }
        if let rawProxyMode = try? container.decodeIfPresent(String.self, forKey: .antigravityProxyMode) {
            let trimmedMode = rawProxyMode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            antigravityProxyMode = ["off", "system", "manual"].contains(trimmedMode) ? trimmedMode : "off"
        } else {
            antigravityProxyMode = "off"
        }
        antigravityProxyManualUrl = ((try? container.decodeIfPresent(String.self, forKey: .antigravityProxyManualUrl)) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let rawAuthRef = try? container.decodeIfPresent(String.self, forKey: .antigravityProxyAuthRef) {
            let trimmedRef = rawAuthRef.trimmingCharacters(in: .whitespacesAndNewlines)
            antigravityProxyAuthRef = trimmedRef.isEmpty ? nil : trimmedRef
        } else {
            antigravityProxyAuthRef = nil
        }
        privacyMaskAccounts = (try? container.decode(Bool.self, forKey: .privacyMaskAccounts)) ?? false
        if container.contains(.starPromptDismissed) {
            if let decoded = try? container.decode(Bool.self, forKey: .starPromptDismissed) {
                starPromptDismissed = decoded
            } else {
                starPromptDismissed = false
                starPromptStateUnavailable = true
            }
        } else {
            starPromptDismissed = false
        }
        let rawStarVersions: [String]
        if container.contains(.starPromptShownVersions) {
            if let decoded = try? container.decode([String].self, forKey: .starPromptShownVersions) {
                rawStarVersions = decoded
            } else {
                rawStarVersions = []
                starPromptStateUnavailable = true
            }
        } else {
            rawStarVersions = []
        }
        var normalizedStarVersions: [String] = []
        for item in rawStarVersions {
            let normalized = Self.normalizeStarVersionKey(item)
            if !normalized.isEmpty && !normalizedStarVersions.contains(normalized) {
                normalizedStarVersions.append(normalized)
            }
            if normalizedStarVersions.count >= Self.maxStarPromptVersions { break }
        }
        starPromptShownVersions = normalizedStarVersions
    }

    private static func normalizeStarVersionKey(_ raw: String) -> String {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("v") || cleaned.hasPrefix("V") {
            cleaned = String(cleaned.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return cleaned
    }

    func shouldShowUpdateSheetStar(forVersion rawVersion: String) -> Bool {
        if starPromptDismissed || starPromptStateUnavailable { return false }
        let key = Self.normalizeStarVersionKey(rawVersion)
        guard !key.isEmpty else { return false }
        if starPromptShownVersions.contains(key) { return true }
        return starPromptShownVersions.count < Self.maxStarPromptVersions
    }

    @discardableResult
    mutating func recordUpdateSheetStarShown(forVersion rawVersion: String) -> Bool {
        guard shouldShowUpdateSheetStar(forVersion: rawVersion) else { return false }
        let key = Self.normalizeStarVersionKey(rawVersion)
        guard !key.isEmpty, !starPromptShownVersions.contains(key) else { return false }
        starPromptShownVersions.append(key)
        return true
    }

    @discardableResult
    mutating func markStarPromptDismissed() -> Bool {
        guard !starPromptDismissed else { return false }
        starPromptDismissed = true
        return true
    }

    mutating func migrateNavigation() {
        guard navigationVersion != 6 else { return }
        if navigationVersion == 5 {
            // 5-page (0:总览,1:账号,2:用量,3:设置,4:关于) -> 6-page (0:总览,1:账号,2:用量,3:洞察,4:设置,5:关于)
            lastPage = [0: 0, 1: 1, 2: 2, 3: 4, 4: 5][lastPage] ?? 0
        } else if navigationVersion == 4 {
            // 5-page (0:总览,1:账号,2:用量,3:缓存,4:设置) -> 6-page (0:总览,1:账号,2:用量,3:洞察,4:设置,5:关于)
            lastPage = [0: 0, 1: 1, 2: 2, 3: 4, 4: 4][lastPage] ?? 0
        } else if navigationVersion == 3 {
            // 4-page (0:总览,1:账号,2:用量,3:设置) -> 6-page (0:总览,1:账号,2:用量,3:洞察,4:设置,5:关于)
            lastPage = [0: 0, 1: 1, 2: 2, 3: 4][lastPage] ?? 0
        } else if navigationVersion == 2 {
            // 5-page (0:总览,1:账号,2:用量,3:汉化,4:设置) -> 6-page (0:总览,1:账号,2:用量,3:洞察,4:设置,5:关于)
            lastPage = [0: 0, 1: 1, 2: 2, 3: 4, 4: 4][lastPage] ?? 0
        } else {
            lastPage = [0: 0, 1: 1, 2: 4, 3: 4, 4: 4][lastPage] ?? 0
        }
        navigationVersion = 6
    }
}

final class ConfigurationStore {
    let file: URL
    var value: AppConfiguration
    private var retainedDocument: [String:Any] = [:]
    private var lastSyncedFields: [String: Any] = [:]

    private static func encodeKnownFields(_ config: AppConfiguration) throws -> [String: Any] {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let encoded = try encoder.encode(config)
        return (try JSONSerialization.jsonObject(with: encoded) as? [String: Any]) ?? [:]
    }

    private static func jsonValuesEqual(_ lhs: Any?, _ rhs: Any?) -> Bool {
        switch (lhs, rhs) {
        case (nil, nil):
            return true
        case (nil, _), (_, nil):
            return false
        case let (l as NSObject, r as NSObject):
            return l.isEqual(r)
        default:
            return false
        }
    }

    init(state: URL) throws {
        file = state.appendingPathComponent("config.json")
        let fm = FileManager.default
        try fm.createDirectory(at: state, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let data: Data
        do { data = try Data(contentsOf: file) }
        catch let error as NSError {
            guard error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError else { throw BackendFailure(message: L10n.t("config.error.unreadable")) }
            value = AppConfiguration()
            lastSyncedFields = (try? Self.encodeKnownFields(value)) ?? [:]
            return
        }
        if let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if raw["schema"] != nil && (raw["schema"] as? Int) != 2 { throw BackendFailure(message: L10n.t("config.error.unsupported_version")) }
            if let channel = raw["applicationChannel"] {
                guard let ch = channel as? String, ["stable", "insiders"].contains(ch) else {
                    throw BackendFailure(message: L10n.t("config.error.invalid_channel"))
                }
            }
            retainedDocument = raw
            if let current = try? JSONDecoder().decode(AppConfiguration.self, from: data) {
                value = current
                lastSyncedFields = (try? Self.encodeKnownFields(value)) ?? [:]
                if raw["applicationChannel"] as? String == "insiders" {
                    let backup = state.appendingPathComponent("config-before-stable-only.json")
                    if !fm.fileExists(atPath: backup.path) {
                        guard fm.createFile(atPath: backup.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
                            throw BackendFailure(message: L10n.t("config.error.backup_failed"))
                        }
                    }
                    try save(force: true)
                }
                return
            }
            value = AppConfiguration()
            lastSyncedFields = (try? Self.encodeKnownFields(value)) ?? [:]
            return
        } else { throw BackendFailure(message: L10n.t("config.error.corrupted")) }
    }
    static func withConfigFileLock<T>(for configFile: URL, timeoutSeconds: TimeInterval = 5.0, body: () throws -> T) throws -> T {
        let lockURL = configFile.deletingLastPathComponent().appendingPathComponent("config.json.lock")
        let nonce = UUID().uuidString
        let payload = "{\"pid\":\(getpid()),\"nonce\":\"\(nonce)\"}"
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        var acquired = false

        while true {
            let fd = open(lockURL.path, O_CREAT | O_EXCL | O_WRONLY, S_IRUSR | S_IWUSR)
            if fd >= 0 {
                let bytes = Array(payload.utf8)
                var writtenTotal = 0
                var writeFailed = false
                bytes.withUnsafeBytes { raw in
                    guard let base = raw.baseAddress else { writeFailed = true; return }
                    while writtenTotal < raw.count {
                        let n = Darwin.write(fd, base.advanced(by: writtenTotal), raw.count - writtenTotal)
                        if n <= 0 {
                            if n < 0 && errno == EINTR { continue }
                            writeFailed = true
                            break
                        }
                        writtenTotal += n
                    }
                }
                let syncOk = !writeFailed && fsync(fd) == 0
                close(fd)
                if writeFailed || !syncOk {
                    unlink(lockURL.path)
                    throw BackendFailure(message: L10n.t("config.error.unwritable"))
                }
                acquired = true
                break
            }
            if errno != EEXIST {
                throw BackendFailure(message: L10n.t("config.error.unwritable"))
            }
            var st = stat()
            if lstat(lockURL.path, &st) == 0 {
                let isRegular = (st.st_mode & S_IFMT) == S_IFREG
                if !isRegular {
                    throw BackendFailure(message: L10n.t("config.error.unwritable"))
                }
                let mtime = Date(timeIntervalSince1970: TimeInterval(st.st_mtimespec.tv_sec) + TimeInterval(st.st_mtimespec.tv_nsec) / 1_000_000_000.0)
                let age = Date().timeIntervalSince(mtime)
                let lockData = try? Data(contentsOf: lockURL)
                let obj = lockData.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                let ownerPid = (obj?["pid"] as? NSNumber)?.int32Value ?? 0
                let ownerNonce = obj?["nonce"] as? String
                // R2-P1-03: Never reclaim a lock whose PID is still alive.
                // Reclaim only provably dead owners (after 0.5s grace) or corrupt/unparseable locks (>15s).
                let canReclaim: Bool
                if ownerPid > 0 {
                    let dead = (kill(ownerPid, 0) != 0 && errno == ESRCH)
                    canReclaim = dead && age >= 0.5
                } else {
                    canReclaim = age >= 15.0
                }
                if canReclaim {
                    // P1-05: Acquire the shared atomic `.reclaim` coordinator lock before re-checking
                    // inode + nonce and unlinking, closing the TOCTOU window across Swift/Rust/Node.
                    let reclaimPath = lockURL.path + ".reclaim"
                    let reclaimFd = open(reclaimPath, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600)
                    if reclaimFd >= 0 {
                        let reclaimBody = "{\"pid\":\(getpid()),\"nonce\":\"\(nonce)\"}\n"
                        if let rdata = reclaimBody.data(using: .utf8) {
                            rdata.withUnsafeBytes { rawBuf in
                                if let ptr = rawBuf.baseAddress {
                                    _ = write(reclaimFd, ptr, rawBuf.count)
                                }
                            }
                        }
                        fsync(reclaimFd)
                        close(reclaimFd)
                        defer { unlink(reclaimPath) }

                        var latestSt = stat()
                        if lstat(lockURL.path, &latestSt) == 0,
                           latestSt.st_ino == st.st_ino,
                           latestSt.st_dev == st.st_dev {
                            let latestData = try? Data(contentsOf: lockURL)
                            let latestNonce = latestData.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["nonce"] as? String
                            let unchanged = (ownerNonce != nil && latestNonce == ownerNonce) || (ownerNonce == nil && latestData == lockData)
                            if unchanged && unlink(lockURL.path) == 0 && Date() < deadline {
                                continue
                            }
                        }
                    } else if errno == EEXIST {
                        var rst = stat()
                        if lstat(reclaimPath, &rst) == 0, (rst.st_mode & S_IFMT) == S_IFREG {
                            let rmtime = Date(timeIntervalSince1970: TimeInterval(rst.st_mtimespec.tv_sec) + TimeInterval(rst.st_mtimespec.tv_nsec) / 1_000_000_000.0)
                            let rage = Date().timeIntervalSince(rmtime)
                            let rData = try? Data(contentsOf: URL(fileURLWithPath: reclaimPath))
                            let rObj = rData.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                            let rPid = (rObj?["pid"] as? NSNumber)?.int32Value ?? 0
                            let rNonce = rObj?["nonce"] as? String
                            let rDead = rPid > 0 ? (kill(rPid, 0) != 0 && errno == ESRCH && rage >= 0.5) : (rage >= 15.0)
                            if rDead {
                                var rst2 = stat()
                                if lstat(reclaimPath, &rst2) == 0,
                                   rst2.st_ino == rst.st_ino,
                                   rst2.st_dev == rst.st_dev {
                                    let rData2 = try? Data(contentsOf: URL(fileURLWithPath: reclaimPath))
                                    let rNonce2 = rData2.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["nonce"] as? String
                                    let rUnchanged = (rNonce != nil && rNonce2 == rNonce) || (rNonce == nil && rData2 == rData)
                                    if rUnchanged {
                                        unlink(reclaimPath)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if Date() >= deadline {
                throw BackendFailure(message: L10n.t("config.error.unwritable"))
            }
            usleep(15_000)
        }

        defer {
            if acquired,
               let lockData = try? Data(contentsOf: lockURL),
               let obj = try? JSONSerialization.jsonObject(with: lockData) as? [String: Any],
               (obj["nonce"] as? String) == nonce {
                unlink(lockURL.path)
            }
        }
        return try body()
    }

    func save(force: Bool = false) throws {
        value.applicationChannel = "stable"
        let currentKnown = try Self.encodeKnownFields(value)
        // Skip lock acquisition, disk read, and atomic rename when no known fields changed and the file already exists.
        if !force,
           !lastSyncedFields.isEmpty,
           FileManager.default.fileExists(atPath: file.path),
           currentKnown.count == lastSyncedFields.count,
           currentKnown.allSatisfy({ Self.jsonValuesEqual($0.value, lastSyncedFields[$0.key]) }) {
            return
        }
        try Self.withConfigFileLock(for: file) {
            // Merge only fields changed since lastSyncedFields into the latest disk document under lock,
            // preserving concurrent updates written by the Node backend to independent keys (R2-P1-03).
            var document = retainedDocument
            var hasDiskFile = false
            var diskData: Data?
            do {
                diskData = try Data(contentsOf: file)
            } catch let err as NSError {
                let isMissing = (err.domain == NSCocoaErrorDomain && err.code == NSFileReadNoSuchFileError)
                    || (err.domain == NSPOSIXErrorDomain && err.code == Int(ENOENT))
                if !isMissing {
                    throw BackendFailure(message: L10n.t("config.error.changed_or_corrupted"))
                }
            }
            if let data = diskData {
                guard let latest = try JSONSerialization.jsonObject(with: data) as? [String:Any],
                      latest["schema"] == nil || latest["schema"] as? Int == 2 else {
                    throw BackendFailure(message: L10n.t("config.error.changed_or_corrupted"))
                }
                document = latest
                hasDiskFile = true
            }
            if !hasDiskFile {
                for (key, val) in currentKnown { document[key] = val }
            } else {
                let allKeys = Set(currentKnown.keys).union(lastSyncedFields.keys)
                for key in allKeys {
                    let curVal = currentKnown[key]
                    let prevVal = lastSyncedFields[key]
                    if !Self.jsonValuesEqual(curVal, prevVal) {
                        if let curVal {
                            document[key] = curVal
                        } else {
                            document.removeValue(forKey: key)
                        }
                    } else if document[key] == nil, let curVal {
                        // Seed missing known default keys without overwriting keys updated externally.
                        document[key] = curVal
                    }
                }
                document["applicationChannel"] = "stable"
            }
            let data = try JSONSerialization.data(withJSONObject:document,options:[.prettyPrinted,.sortedKeys])
            let temp = file.deletingLastPathComponent().appendingPathComponent("config-\(UUID().uuidString).tmp")
            guard FileManager.default.createFile(atPath: temp.path, contents: data, attributes: [.posixPermissions: 0o600]) else { throw BackendFailure(message: L10n.t("config.error.unwritable")) }
            defer { try? FileManager.default.removeItem(at: temp) }
            if rename(temp.path, file.path) != 0 { throw BackendFailure(message: L10n.t("config.error.save_failed", ["errno": errno])) }
            retainedDocument = document
            if let merged = try? JSONDecoder().decode(AppConfiguration.self, from: data) {
                value = merged
            }
            lastSyncedFields = (try? Self.encodeKnownFields(value)) ?? currentKnown
        }
    }
}
