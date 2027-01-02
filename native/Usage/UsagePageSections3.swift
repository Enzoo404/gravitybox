import Cocoa

extension UsagePage {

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
        quotaEquivalenceSheet?.syncReachabilityState()
        logController?.syncReachabilityState()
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

    func metricsKeyForCurrentPeriod() -> String {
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

    func formatCompactTokens(_ count: Int) -> String {
        InterfaceText.formatCompactTokens(count, formatSmallWithLocale: true)
    }

    /// F14: one currency format everywhere on the usage surfaces.
    func formatUsd(_ value: Double) -> String {
        InterfaceText.formatUsd(value)
    }

    func syncExportButtonState(for period: String, environmentId: String? = nil, accountId: String? = nil) {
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
}
