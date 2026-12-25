import Cocoa
import Darwin

extension Assistant {
    static let uiBootstrapCacheSchemaVersion = 2

    private func insightsInvalidationDefaultsPrefix() -> String {
        let canonicalPath = state.standardizedFileURL.resolvingSymlinksInPath().path
        var hash: UInt64 = 14695981039346656037
        for byte in canonicalPath.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1099511628211
        }
        return String(format: "gb.uiBootstrap.insights.%016llx.", hash)
    }

    private func readPersistedInsightsInvalidation() -> (pendingClear: Bool, minValidEpoch: Int) {
        let defaults = UserDefaults.standard
        let prefix = insightsInvalidationDefaultsPrefix()
        return (
            pendingClear: defaults.bool(forKey: prefix + "pendingClear"),
            minValidEpoch: max(0, defaults.integer(forKey: prefix + "minValidEpoch"))
        )
    }

    private func persistInsightsInvalidation(pendingClear: Bool, minValidEpoch: Int) {
        let defaults = UserDefaults.standard
        let prefix = insightsInvalidationDefaultsPrefix()
        defaults.set(pendingClear, forKey: prefix + "pendingClear")
        defaults.set(max(0, minValidEpoch), forKey: prefix + "minValidEpoch")
        defaults.synchronize()
    }

    private enum DiskAccountContextState {
        case verifiedActive(String)
        case confirmedAnonymous
        case missing
        case unreadableOrCorrupt
    }

    private func readPersistedAccountContextFromDisk() -> DiskAccountContextState {
        let indexURL = state.appendingPathComponent("accounts.json")
        guard FileManager.default.fileExists(atPath: indexURL.path) else {
            return .missing
        }
        guard let data = try? Data(contentsOf: indexURL),
              let raw = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return .unreadableOrCorrupt
        }
        if let currentId = raw["current_account_id"] as? String {
            let trimmed = currentId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return .verifiedActive(trimmed)
            }
            return .confirmedAnonymous
        }
        if raw["current_account_id"] == nil || raw["current_account_id"] is NSNull {
            return .confirmedAnonymous
        }
        return .unreadableOrCorrupt
    }

    private func resolveInsightsCacheAccountContext(accountsPayload: [String: Any]?) -> String {
        let memActive = activeAccountId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !memActive.isEmpty { return memActive }
        if case .verifiedActive(let diskActive) = readPersistedAccountContextFromDisk() {
            return diskActive
        }
        if let payloadActive = (accountsPayload?["activeId"] as? String ?? accountsPayload?["currentAccountId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !payloadActive.isEmpty {
            return payloadActive
        }
        return ""
    }

    func loadUIBootstrapSnapshot() {
        #if !NATIVE_UI_TEST
        let url = state.appendingPathComponent("ui-bootstrap-cache-v1.json")
        let persistedInvalidation = readPersistedInsightsInvalidation()
        if persistedInvalidation.pendingClear {
            pendingClearInsightsOnDisk = true
        }
        guard let data = try? Data(contentsOf: url),
              let raw = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              (raw["schema"] as? Int) == Self.uiBootstrapCacheSchemaVersion else { return }
        if let dash = raw["dashboardSummary"] as? [String: Any] {
            cachedDashboardBootstrapSummary = dash
            if let usg = dash["usage"] as? [String: Any], let periodsMap = usg["periods"] as? [String: Any] {
                for p in ["today", "7d", "30d", "all"] {
                    if var item = periodsMap[p] as? [String: Any] {
                        item.removeValue(forKey: "periods")
                        cachedUsageReportsByPeriod[p] = item
                        bootstrappedUsagePeriods.insert(p)
                    }
                }
            }
        }
        if let accPayload = raw["accountsPayload"] as? [String: Any],
           let list = accPayload["accounts"] as? [[String: Any]] {
            cachedAccountsBootstrapPayload = accPayload
            let resolvedActive = accPayload["activeId"] as? String ?? (accPayload["currentAccountId"] as? String ?? "")
            activeAccountId = resolvedActive
            cachedAccounts = list.enumerated().sorted { lhs, rhs in
                let l = lhs.element["id"] as? String == resolvedActive
                let r = rhs.element["id"] as? String == resolvedActive
                return l == r ? lhs.offset < rhs.offset : l
            }.map(\.element)
            bootstrappedAccounts = true
        }
        if let usageByPeriod = raw["usageByPeriod"] as? [String: [String: Any]] {
            for (p, var report) in usageByPeriod where ["today", "7d", "30d", "all"].contains(p) {
                report.removeValue(forKey: "periods")
                cachedUsageReportsByPeriod[p] = report
                bootstrappedUsagePeriods.insert(p)
            }
        }
        if let insightsByKey = raw["insightsByKey"] as? [String: [String: Any]], !insightsByKey.isEmpty {
            let diskEpoch = raw["insightsEpoch"] as? Int
            let diskAccountId = (raw["insightsAccountId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let diskAccountState = readPersistedAccountContextFromDisk()
            let epochValid: Bool = {
                if persistedInvalidation.pendingClear { return false }
                if persistedInvalidation.minValidEpoch > 0 {
                    guard let diskEpoch else { return false }
                    return diskEpoch >= persistedInvalidation.minValidEpoch
                }
                return true
            }()
            // Verify cached insights exclusively against independent disk account state (accounts.json);
            // never allow an old bootstrap snapshot's own accountsPayload/activeAccountId to self-certify.
            let accountContextValid: Bool
            let shouldScrubStaleDiskCache: Bool
            if !diskAccountId.isEmpty {
                switch diskAccountState {
                case .verifiedActive(let liveId):
                    accountContextValid = (liveId == diskAccountId)
                    shouldScrubStaleDiskCache = !accountContextValid
                case .confirmedAnonymous:
                    accountContextValid = false
                    shouldScrubStaleDiskCache = true
                case .missing, .unreadableOrCorrupt:
                    accountContextValid = false
                    shouldScrubStaleDiskCache = false
                }
            } else {
                switch diskAccountState {
                case .confirmedAnonymous, .missing:
                    accountContextValid = true
                    shouldScrubStaleDiskCache = false
                case .verifiedActive:
                    accountContextValid = false
                    shouldScrubStaleDiskCache = true
                case .unreadableOrCorrupt:
                    accountContextValid = false
                    shouldScrubStaleDiskCache = false
                }
            }
            if epochValid && accountContextValid {
                for (k, report) in insightsByKey where report["cards"] is [String: Any] {
                    cachedInsightsBootstrapReports[k] = report
                }
            } else if !epochValid || shouldScrubStaleDiskCache {
                // Disk snapshot predates a failed clear or is confirmed mismatched with accounts.json;
                // withhold stale insights on startup and schedule a deferred disk scrub.
                pendingClearInsightsOnDisk = true
                scheduleUIBootstrapSave(clearInsightsOnDisk: false)
            }
        }
        #endif
    }

    func insightsBootstrapCacheKey(
        range: String,
        accountId: String,
        environmentId: String,
        locale: String = L10n.shared.currentLocale
    ) -> String {
        "\(range)|acc=\(accountId)|env=\(environmentId)|loc=\(locale)"
    }

    func defaultInsightsBootstrapCacheKey(locale: String = L10n.shared.currentLocale) -> String {
        insightsBootstrapCacheKey(range: "90d", accountId: "all", environmentId: "all", locale: locale)
    }

    func activeInsightsBootstrapCacheKey(locale: String = L10n.shared.currentLocale) -> String {
        let rangeIdx = max(0, min(InsightsPage.ranges.count - 1, insightsSelectedRangeIndex))
        let range = InsightsPage.ranges[rangeIdx]
        let accountId = insightsSelectedAccount.isEmpty ? "all" : insightsSelectedAccount
        let trimmedEnv = insightsSelectedEnvironment.trimmingCharacters(in: .whitespacesAndNewlines)
        let envId = (trimmedEnv.isEmpty || trimmedEnv == "ssh") ? "all" : trimmedEnv
        return insightsBootstrapCacheKey(range: range, accountId: accountId, environmentId: envId, locale: locale)
    }

    static func mergeInsightsBootstrapEntriesForSave(
        memory: [String: [String: Any]],
        disk: [String: [String: Any]]?,
        activeKey: String,
        defaultKey: String,
        locale: String,
        clearDisk: Bool,
        limit: Int = 4
    ) -> [String: Any] {
        let activeLocaleTag = "|loc=\(locale)"
        let activeLocaleAllSuffix = "|acc=all|env=all|loc=\(locale)"
        var merged: [String: [String: Any]] = [:]
        if !clearDisk, let disk {
            for (k, v) in disk where k.hasSuffix(activeLocaleTag) && v["cards"] is [String: Any] && JSONSerialization.isValidJSONObject(v) {
                merged[k] = v
            }
        }
        for (k, v) in memory where k.hasSuffix(activeLocaleTag) && JSONSerialization.isValidJSONObject(v) {
            merged[k] = v
        }
        let prioritizedKeys = merged.keys.sorted { lhs, rhs in
            if lhs == activeKey { return true }
            if rhs == activeKey { return false }
            if lhs == defaultKey { return true }
            if rhs == defaultKey { return false }
            let lAll = lhs.hasSuffix(activeLocaleAllSuffix)
            let rAll = rhs.hasSuffix(activeLocaleAllSuffix)
            if lAll != rAll { return lAll }
            return lhs < rhs
        }
        var result: [String: Any] = [:]
        for k in prioritizedKeys.prefix(max(0, limit)) {
            if let v = merged[k] {
                result[k] = v
            }
        }
        return result
    }

    func cachedInsightsBootstrapReport(
        range: String,
        accountId: String,
        environmentId: String,
        locale: String = L10n.shared.currentLocale
    ) -> [String: Any]? {
        let key = insightsBootstrapCacheKey(range: range, accountId: accountId, environmentId: environmentId, locale: locale)
        return cachedInsightsBootstrapReports[key]
    }

    func cacheInsightsBootstrapReport(
        _ report: [String: Any],
        range: String,
        accountId: String,
        environmentId: String,
        locale: String = L10n.shared.currentLocale
    ) {
        let key = insightsBootstrapCacheKey(range: range, accountId: accountId, environmentId: environmentId, locale: locale)
        cachedInsightsBootstrapReports[key] = report
        if cachedInsightsBootstrapReports.count > 8 {
            let activeKey = activeInsightsBootstrapCacheKey(locale: locale)
            let defaultKey = defaultInsightsBootstrapCacheKey(locale: locale)
            let preferredSuffix = "|acc=all|env=all|loc=\(locale)"
            let removable = cachedInsightsBootstrapReports.keys
                .filter { $0 != key && $0 != activeKey && $0 != defaultKey }
                .sorted { lhs, rhs in
                    let lKeep = lhs.hasSuffix(preferredSuffix)
                    let rKeep = rhs.hasSuffix(preferredSuffix)
                    if lKeep != rKeep { return !lKeep }
                    return lhs < rhs
                }
            for k in removable.prefix(cachedInsightsBootstrapReports.count - 8) {
                cachedInsightsBootstrapReports.removeValue(forKey: k)
            }
        }
        if ["30d", "90d", "365d", "all"].contains(range) {
            scheduleUIBootstrapSave()
        }
    }

    /// 使用 0o600 独占临时文件（O_CREAT|O_EXCL|O_NOFOLLOW）写入并 POSIX rename 原子替换，消除先落盘再 chmod 的权限窗口。
    static func writePrivateFileAtomically(_ bytes: Data, to targetURL: URL) throws {
        let dirURL = targetURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let tmpURL = dirURL.appendingPathComponent(".\(targetURL.lastPathComponent).tmp-\(ProcessInfo.processInfo.processIdentifier)-\(UUID().uuidString)")
        let fd = open(tmpURL.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode_t(0o600))
        guard fd >= 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        var closed = false
        func closeIfNeeded() {
            if !closed {
                _ = close(fd)
                closed = true
            }
        }
        do {
            try bytes.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.baseAddress else { return }
                var written = 0
                while written < bytes.count {
                    let n = Darwin.write(fd, base.advanced(by: written), bytes.count - written)
                    if n < 0 {
                        if errno == EINTR { continue }
                        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
                    }
                    written += n
                }
            }
            if fchmod(fd, mode_t(0o600)) != 0 {
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            }
            closeIfNeeded()
            if Darwin.rename(tmpURL.path, targetURL.path) != 0 {
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            }
        } catch {
            closeIfNeeded()
            _ = unlink(tmpURL.path)
            throw error
        }
    }

    func scheduleUIBootstrapSave(clearInsightsOnDisk: Bool = false) {
        let currentPersisted = readPersistedInsightsInvalidation()
        var targetInsightsEpoch = currentPersisted.minValidEpoch
        if clearInsightsOnDisk {
            pendingClearInsightsOnDisk = true
            insightsDiskClearGeneration &+= 1
            insightsDiskClearRetryCount = 0
            targetInsightsEpoch = currentPersisted.minValidEpoch + 1
            persistInsightsInvalidation(pendingClear: true, minValidEpoch: targetInsightsEpoch)
        } else if currentPersisted.pendingClear {
            pendingClearInsightsOnDisk = true
        }
        #if !NATIVE_UI_TEST
        uiBootstrapSaveWorkItem?.cancel()
        let shouldClearInsightsOnDisk = pendingClearInsightsOnDisk
        let clearGeneration = insightsDiskClearGeneration
        let writeInsightsEpoch = targetInsightsEpoch
        let dashSnap = cachedDashboardBootstrapSummary
        let accSnap = cachedAccountsBootstrapPayload
        let usageSnap = cachedUsageReportsByPeriod
        let insightsSnap = cachedInsightsBootstrapReports
        let insightsAccountContext = resolveInsightsCacheAccountContext(accountsPayload: accSnap)
        let activeLocale = L10n.shared.currentLocale
        let activeInsightsKey = activeInsightsBootstrapCacheKey(locale: activeLocale)
        let defaultInsightsKey = defaultInsightsBootstrapCacheKey(locale: activeLocale)
        let targetURL = state.appendingPathComponent("ui-bootstrap-cache-v1.json")
        let work = DispatchWorkItem { [weak self] in
            guard self != nil else { return }
            var doc: [String: Any] = [
                "schema": Self.uiBootstrapCacheSchemaVersion,
                "savedAt": Date().timeIntervalSince1970,
                "insightsEpoch": writeInsightsEpoch,
                "insightsAccountId": insightsAccountContext,
            ]
            if let dashSnap, JSONSerialization.isValidJSONObject(dashSnap) {
                doc["dashboardSummary"] = dashSnap
            }
            if let accSnap, JSONSerialization.isValidJSONObject(accSnap) {
                doc["accountsPayload"] = accSnap
            }
            var validUsage: [String: Any] = [:]
            for (k, v) in usageSnap where ["today", "7d", "30d", "all"].contains(k) && JSONSerialization.isValidJSONObject(v) {
                validUsage[k] = v
            }
            if !validUsage.isEmpty {
                doc["usageByPeriod"] = validUsage
            }
            var existingDiskInsights: [String: [String: Any]]?
            if !shouldClearInsightsOnDisk,
               let existingData = try? Data(contentsOf: targetURL),
               let existingRaw = (try? JSONSerialization.jsonObject(with: existingData)) as? [String: Any],
               (existingRaw["schema"] as? Int) == Self.uiBootstrapCacheSchemaVersion {
                let existingEpoch = existingRaw["insightsEpoch"] as? Int ?? 0
                let existingAccId = (existingRaw["insightsAccountId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let accountMatches = insightsAccountContext.isEmpty || existingAccId.isEmpty || existingAccId == insightsAccountContext
                if existingEpoch >= writeInsightsEpoch && accountMatches {
                    existingDiskInsights = existingRaw["insightsByKey"] as? [String: [String: Any]]
                }
            }
            let validInsights = Self.mergeInsightsBootstrapEntriesForSave(
                memory: insightsSnap,
                disk: existingDiskInsights,
                activeKey: activeInsightsKey,
                defaultKey: defaultInsightsKey,
                locale: activeLocale,
                clearDisk: shouldClearInsightsOnDisk,
                limit: 4
            )
            if !validInsights.isEmpty {
                doc["insightsByKey"] = validInsights
            }
            guard JSONSerialization.isValidJSONObject(doc),
                  let bytes = try? JSONSerialization.data(withJSONObject: doc) else { return }
            do {
                try Self.writePrivateFileAtomically(bytes, to: targetURL)
                if shouldClearInsightsOnDisk {
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.insightsDiskClearGeneration == clearGeneration else { return }
                        self.pendingClearInsightsOnDisk = false
                        self.insightsDiskClearRetryCount = 0
                        let latestPersisted = self.readPersistedInsightsInvalidation()
                        if latestPersisted.minValidEpoch <= writeInsightsEpoch {
                            self.persistInsightsInvalidation(pendingClear: false, minValidEpoch: writeInsightsEpoch)
                        }
                    }
                }
            } catch {
                // Keep pendingClearInsightsOnDisk latched until a clear write actually succeeds,
                // and schedule bounded backoff retries without looping forever on read-only state dirs.
                if shouldClearInsightsOnDisk {
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.pendingClearInsightsOnDisk, self.insightsDiskClearGeneration == clearGeneration else { return }
                        guard self.insightsDiskClearRetryCount < 3 else { return }
                        self.insightsDiskClearRetryCount += 1
                        let delay = pow(2.0, Double(self.insightsDiskClearRetryCount - 1))
                        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                            guard let self, self.pendingClearInsightsOnDisk, self.insightsDiskClearGeneration == clearGeneration else { return }
                            self.scheduleUIBootstrapSave(clearInsightsOnDisk: false)
                        }
                    }
                }
            }
        }
        uiBootstrapSaveWorkItem = work
        uiBootstrapQueue.asyncAfter(deadline: .now() + 0.35, execute: work)
        #endif
    }

    func ingestUsagePeriods(from rawPeriods: [String: Any]?, fetchedAt: Date) {
        guard let rawPeriods else { return }
        for p in ["today", "7d", "30d", "all"] {
            guard var item = rawPeriods[p] as? [String: Any] else { continue }
            item.removeValue(forKey: "periods")
            cachedUsageReportsByPeriod[p] = item
            usageLastFetchTimeByPeriod[p] = fetchedAt
            usageLastSuccessAtByPeriod[p] = fetchedAt
            usageNextRetryAtByPeriod.removeValue(forKey: p)
            usageRemoteSyncRevisionByPeriod[p] = statusValue.remoteSyncRevision
            usageFetchErrorsByPeriod[p] = nil
            bootstrappedUsagePeriods.remove(p)
            if p == "today" {
                syncUsageEnvironmentsFromReport(item)
            }
        }
    }

    func fetchUsageSummary(period: String, environmentId: String? = nil, accountId: String? = nil, startDate: String? = nil, endDate: String? = nil, startSec: Int? = nil, endExclusiveSec: Int? = nil, cycleWindow: String? = nil, cycleFamily: String? = nil, cycleResetTime: String? = nil, force: Bool = false, allowCached: Bool = true, completion: ((Result<[String: Any], Error>) -> Void)? = nil) {
        let trimmedEnv = environmentId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let resolvedEnv = trimmedEnv.isEmpty ? "all" : trimmedEnv
        let trimmedAcc = accountId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let resolvedAcc = trimmedAcc.isEmpty ? "all" : trimmedAcc
        let customS = (startDate ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let customE = (endDate ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let hasExactBounds = (startSec != nil && endExclusiveSec != nil)
        let periodToken: String
        if period == "custom" {
            if let sSec = startSec, let eSec = endExclusiveSec {
                periodToken = "\(period):ts:\(sSec)..\(eSec)"
            } else {
                periodToken = "\(period):\(customS)..\(customE)"
            }
        } else {
            periodToken = period
        }
        let isDefaultAllFilter = (resolvedEnv == "all" && resolvedAcc == "all" && period != "custom")
        let cacheKey = (resolvedEnv == "all" && resolvedAcc == "all") ? periodToken : "\(periodToken)|env=\(resolvedEnv)|acc=\(resolvedAcc)"
        let cacheRevisionMatches = (usageRemoteSyncRevisionByPeriod[cacheKey] ?? statusValue.remoteSyncRevision) == statusValue.remoteSyncRevision
        if !force && allowCached && cacheRevisionMatches,
           !bootstrappedUsagePeriods.contains(cacheKey),
           let cached = cachedUsageReportsByPeriod[cacheKey],
           let lastAt = usageLastFetchTimeByPeriod[cacheKey],
           Date().timeIntervalSince(lastAt) < 15.0,
           ((cached["summary"] as? [String: Any])?["failedDatabasesCount"] as? Int ?? 0) == 0 {
            completion?(.success(cached))
            return
        }
        if force {
            usageAutoHealAttemptsByPeriod[cacheKey] = 0
        }
        if let completion {
            usageWaitersByPeriod[cacheKey, default: []].append(completion)
        }
        if usageInFlightByPeriod[cacheKey] == true {
            if force {
                usagePendingForceByPeriod.insert(cacheKey)
                if resolvedAcc == "all" {
                    usageManualRefreshPeriods.insert(cacheKey)
                    menuPanelController?.syncHeaderRefreshState()
                }
            }
            return
        }
        usageInFlightByPeriod[cacheKey] = true
        let generation = (usageGenerationByPeriod[cacheKey] ?? 0) + 1
        usageGenerationByPeriod[cacheKey] = generation
        if force && resolvedAcc == "all" {
            usageManualRefreshPeriods.insert(cacheKey)
            menuPanelController?.syncHeaderRefreshState()
        }
        var payload: [String: Any] = ["command": "usage_summary", "period": period]
        if period == "custom" {
            if hasExactBounds, let sSec = startSec, let eSec = endExclusiveSec {
                payload["startSec"] = sSec
                payload["endExclusiveSec"] = eSec
                if let cycleWindow, !cycleWindow.isEmpty { payload["cycleWindow"] = cycleWindow }
                if let cycleFamily, !cycleFamily.isEmpty { payload["cycleFamily"] = cycleFamily }
                if let cycleResetTime, !cycleResetTime.isEmpty { payload["cycleResetTime"] = cycleResetTime }
            } else {
                payload["startDate"] = customS
                payload["endDate"] = customE
            }
        }
        if resolvedEnv != "all" { payload["environmentId"] = resolvedEnv }
        if resolvedAcc != "all" { payload["accountId"] = resolvedAcc }
        if force { payload["force"] = true }
        bridge.send(payload) { [weak self] response in
            guard let self else { return }
            if self.usagePendingForceByPeriod.remove(cacheKey) != nil {
                self.usageInFlightByPeriod[cacheKey] = false
                self.fetchUsageSummary(period: period, environmentId: resolvedEnv, accountId: resolvedAcc, startDate: startDate, endDate: endDate, startSec: startSec, endExclusiveSec: endExclusiveSec, cycleWindow: cycleWindow, cycleFamily: cycleFamily, cycleResetTime: cycleResetTime, force: true, allowCached: false)
                return
            }
            self.usageInFlightByPeriod[cacheKey] = false
            if resolvedAcc == "all" {
                self.usageManualRefreshPeriods.remove(cacheKey)
            }
            guard generation >= (self.usageGenerationByPeriod[cacheKey] ?? 0) else {
                if resolvedAcc == "all" {
                    self.menuPanelController?.syncHeaderRefreshState()
                }
                return
            }
            let fetchedAt = Date()
            self.usageLastFetchTimeByPeriod[cacheKey] = fetchedAt
            self.bootstrappedUsagePeriods.remove(cacheKey)
            let waiters = self.usageWaitersByPeriod.removeValue(forKey: cacheKey) ?? []
            var resolvedResponse = response
            switch response {
            case .failure(let error):
                self.usageFetchErrorsByPeriod[cacheKey] = error.localizedDescription
                self.usageNextRetryAtByPeriod[cacheKey] = fetchedAt.addingTimeInterval(15.0)
            case .success(let value):
                self.usageFetchErrorsByPeriod[cacheKey] = nil
                self.usageLastSuccessAtByPeriod[cacheKey] = fetchedAt
                self.usageNextRetryAtByPeriod.removeValue(forKey: cacheKey)
                self.usageRemoteSyncRevisionByPeriod[cacheKey] = self.statusValue.remoteSyncRevision
                if isDefaultAllFilter, let periodsMap = value["periods"] as? [String: Any] {
                    self.ingestUsagePeriods(from: periodsMap, fetchedAt: fetchedAt)
                }
                var cleanValue = value
                cleanValue.removeValue(forKey: "periods")
                self.cachedUsageReportsByPeriod[cacheKey] = cleanValue
                self.pruneNonDefaultUsageCacheIfNeeded()
                self.syncUsageEnvironmentsFromReport(cleanValue)
                resolvedResponse = .success(cleanValue)
                if isDefaultAllFilter {
                    self.scheduleUIBootstrapSave()
                }
                let failedCount = (cleanValue["summary"] as? [String: Any])?["failedDatabasesCount"] as? Int ?? 0
                if failedCount == 0 {
                    self.usageAutoHealAttemptsByPeriod[cacheKey] = 0
                } else {
                    #if !NATIVE_UI_TEST
                    let attempts = self.usageAutoHealAttemptsByPeriod[cacheKey, default: 0]
                    if attempts < 2 && !self.usageAutoHealPendingPeriods.contains(cacheKey) && self.reachable && !self.quitting {
                        self.usageAutoHealAttemptsByPeriod[cacheKey] = attempts + 1
                        self.usageAutoHealPendingPeriods.insert(cacheKey)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
                            guard let self else { return }
                            self.usageAutoHealPendingPeriods.remove(cacheKey)
                            guard self.reachable && !self.quitting else { return }
                            self.fetchUsageSummary(period: period, environmentId: resolvedEnv, accountId: resolvedAcc, startDate: startDate, endDate: endDate, startSec: startSec, endExclusiveSec: endExclusiveSec, cycleWindow: cycleWindow, cycleFamily: cycleFamily, cycleResetTime: cycleResetTime, force: false, allowCached: false)
                        }
                    }
                    #endif
                }
                if force && self.contentVisible && self.currentPage == 2 {
                    self.usagePage?.update(force: false)
                }
                if force && isDefaultAllFilter && period == "today" && self.contentVisible && self.currentPage == 0 {
                    self.overview?.update(force: false)
                }
            }
            if resolvedAcc == "all" {
                self.menuPanelController?.onUsageReportUpdated(period: period, environmentId: resolvedEnv, result: resolvedResponse)
                self.menuPanelController?.syncHeaderRefreshState()
            }
            for waiter in waiters { waiter(resolvedResponse) }
        }
    }

    func pruneNonDefaultUsageCacheIfNeeded(keeping maxExtraKeys: Int = 16) {
        let coreKeys: Set<String> = ["today", "7d", "30d", "all"]
        let extraKeys = cachedUsageReportsByPeriod.keys.filter { !coreKeys.contains($0) && usageInFlightByPeriod[$0] != true }
        guard extraKeys.count > maxExtraKeys else { return }
        let sortedOldest = extraKeys.sorted {
            (usageLastFetchTimeByPeriod[$0] ?? .distantPast) < (usageLastFetchTimeByPeriod[$1] ?? .distantPast)
        }
        for key in sortedOldest.prefix(extraKeys.count - maxExtraKeys) {
            cachedUsageReportsByPeriod.removeValue(forKey: key)
            usageLastFetchTimeByPeriod.removeValue(forKey: key)
            usageLastSuccessAtByPeriod.removeValue(forKey: key)
            usageNextRetryAtByPeriod.removeValue(forKey: key)
            usageRemoteSyncRevisionByPeriod.removeValue(forKey: key)
            usageFetchErrorsByPeriod.removeValue(forKey: key)
            usageAutoHealAttemptsByPeriod.removeValue(forKey: key)
        }
    }

    func setAccountSwitchInFlight(_ inFlight: Bool) {
        guard accountSwitchInFlight != inFlight else { return }
        accountSwitchInFlight = inFlight
        updateViews()
        if contentVisible && currentPage == 1 {
            accountsPage?.update()
        }
    }

    func refreshSingleAccountQuota(id: String, completion: ((Result<[String: Any], Error>) -> Void)? = nil) {
        guard !id.isEmpty else {
            completion?(.failure(BackendFailure(message: L10n.t("assistant_account.invalid_id"))))
            return
        }
        guard reachable else {
            completion?(.failure(BackendFailure(message: L10n.t("assistant_account.service_not_ready"))))
            return
        }
        guard !refreshingAccountIds.contains(id) else {
            completion?(.failure(BackendFailure(message: L10n.t("assistant_account.refresh_in_progress"))))
            return
        }
        singleAccountRefreshErrors[id] = nil
        singleAccountRefreshNotices[id] = nil
        refreshingAccountIds.insert(id)
        updateQuotaRefreshControls()
        menuPanelController?.syncFromAssistant()
        bridge.send(["command": "quota_refresh", "id": id]) { [weak self] response in
            guard let self else { return }
            self.refreshingAccountIds.remove(id)
            switch response {
            case .failure(let error):
                self.singleAccountRefreshErrors[id] = error.localizedDescription
                self.singleAccountRefreshNotices[id] = nil
            case .success(let value):
                self.singleAccountRefreshErrors[id] = nil
                if value["standbyDeferred"] as? Bool == true {
                    let notice = (value["notice"] as? String ?? value["message"] as? String)?
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    self.singleAccountRefreshNotices[id] = (notice?.isEmpty == false) ? notice : nil
                } else {
                    self.singleAccountRefreshNotices[id] = nil
                }
                if let globalErr = self.quotaRefreshError, !InterfaceText.isMultiAccountSummary(globalErr) {
                    self.quotaRefreshError = nil
                }
                if value["environments"] != nil || value["remoteSessions"] != nil {
                    self.syncEnvironmentsFromPayload(value, notifyUI: false)
                }
                if var updated = value["account"] as? [String: Any] {
                    if updated["id"] == nil { updated["id"] = id }
                    self.applyRefreshedAccountInPlace(updated, id: id)
                }
                self.fetchAccountList(notifyPage: true)
                self.overview?.update(force: true)
                self.refresh()
            }
            self.updateQuotaRefreshControls()
            self.menuPanelController?.syncFromAssistant()
            completion?(response)
        }
    }

    func applyRefreshedAccountInPlace(_ updated: [String: Any], id: String) {
        if let idx = cachedAccounts.firstIndex(where: { ($0["id"] as? String) == id }) {
            cachedAccounts[idx] = updated
        }
        if var payload = cachedAccountsBootstrapPayload,
           var list = payload["accounts"] as? [[String: Any]],
           let idx = list.firstIndex(where: { ($0["id"] as? String) == id }) {
            list[idx] = updated
            payload["accounts"] = list
            cachedAccountsBootstrapPayload = payload
            accountsPage?.fetch(payload)
        } else if !cachedAccounts.isEmpty {
            accountsPage?.fetch([
                "accounts": cachedAccounts,
                "activeId": activeAccountId,
                "currentAccountId": activeAccountId,
                "pendingSwitch": accountsPage?.hasPendingSwitch ?? false
            ])
        }
        scheduleUIBootstrapSave()
    }
}
