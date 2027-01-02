import Cocoa
import UniformTypeIdentifiers

extension UsageLogController {

    func rebuildSortPopupMenu() {
        let options: [(String, String)] = [
            ("cost", L10n.t("usage_log.sort.cost")),
            ("tokens", L10n.t("usage_log.sort.tokens")),
            ("requests", L10n.t("usage_log.sort.requests")),
            ("recent", L10n.t("usage_log.sort.recent"))
        ]
        sortPopup.removeAllItems()
        for (key, title) in options {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            item.representedObject = key
            sortPopup.menu?.addItem(item)
        }
        if let idx = options.firstIndex(where: { $0.0 == conversationSortBy }) {
            sortPopup.selectItem(at: idx)
        } else {
            sortPopup.selectItem(at: 0)
        }
        if let cell = sortPopup.cell as? DesignPopUpCell {
            cell.visualStyle = .headerPill
            cell.leadingSymbolName = "arrow.up.arrow.down"
            cell.customHeight = 26
            cell.fitsSelectedTitleOnly = true
            cell.isActiveState = false
        }
        _ = Design.syncPopUpWidth(sortPopup, maxWidth: 160)
        sortPopup.needsDisplay = true
    }

    @objc func viewModeChanged() {
        guard !exporting else { return }
        let selected = viewMode.selectedSegment
        if selected == 1 && drillConversationId != nil {
            clearConversationDrilldown()
            return
        }
        if selected == lastCommittedViewMode && drillConversationId == nil {
            return
        }
        lastCommittedViewMode = selected
        drillConversationId = nil
        drillConversationCode = nil
        drillConversationTitle = nil
        drillConversationWorkspace = nil
        savedConversationQuery = ""
        savedConversationOffset = 0
        offset = 0
        syncFilterControls()
        fetch()
    }

    @objc func sortChanged(_ sender: NSPopUpButton) {
        let next = (sender.selectedItem?.representedObject as? String) ?? "cost"
        _ = Design.syncPopUpWidth(sender, maxWidth: 160)
        guard next != conversationSortBy else { return }
        conversationSortBy = next
        offset = 0
        if isConversationMode { fetch() }
    }

    func openConversationDrilldown(id: String, code: String, title: String?, workspace: String? = nil) {
        guard !exporting, !id.isEmpty else { return }
        searchDebounce?.cancel()
        savedConversationOffset = offset
        savedConversationQuery = search.stringValue
        if !search.stringValue.isEmpty {
            search.stringValue = ""
        }
        drillConversationId = id
        drillConversationCode = code
        drillConversationTitle = title
        drillConversationWorkspace = workspace
        if viewMode.selectedSegment != 1 {
            viewMode.selectedSegment = 1
        }
        lastCommittedViewMode = 1
        offset = 0
        syncFilterControls()
        fetch()
    }

    @objc func clearConversationDrilldown() {
        guard !exporting else { return }
        searchDebounce?.cancel()
        drillConversationId = nil
        drillConversationCode = nil
        drillConversationTitle = nil
        drillConversationWorkspace = nil
        search.stringValue = savedConversationQuery
        savedConversationQuery = ""
        if viewMode.selectedSegment != 1 {
            viewMode.selectedSegment = 1
        }
        lastCommittedViewMode = 1
        offset = savedConversationOffset
        savedConversationOffset = 0
        syncFilterControls()
        fetch()
    }

    func syncReachabilityState() {
        guard !closed, let app else { return }
        let reachable = app.reachable
        let becameReachable = reachable && !wasReachable
        wasReachable = reachable
        if !loading && !exporting {
            refreshButton.setBusy(false, available: reachable)
            previous.isEnabled = reachable && offset > 0
            next.isEnabled = reachable && offset + rows.count < total
            pageNumber.isEnabled = reachable && total > 0
            exportButton.isEnabled = reachable && !isConversationMode && total > 0 && snapshotID != nil
        }
        if becameReachable && !loading && !exporting && lastReadErrorMessage != nil {
            fetch(force: false)
        }
    }

    func fetch(force: Bool = false, fromSearch: Bool = false) {
        guard let app else { return }
        if !app.reachable {
            searchDebounce?.cancel(); loading = false
            searchSpinner.stopAnimation(nil); searchSpinner.isHidden = true
            refreshButton.setBusy(false, available: false)
            previous.isEnabled = false; next.isEnabled = false
            pageNumber.isEnabled = false; exportButton.isEnabled = false
            let offlineMsg = L10n.t("menu_panel.usage.service_offline", fallback: "本机服务离线")
            lastReadErrorMessage = offlineMsg
            status.stringValue = offlineMsg; status.textColor = accessibleWarningColor()
            if rows.isEmpty { updateEmptyState(failed: true) }
            return
        }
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
        let requestedConvMode = isConversationMode
        let requestedPageSize = currentPageSize
        let requestedDrillId = drillConversationId
        var payload: [String:Any] = [
            "command": requestedConvMode ? "usage_conversations" : "usage_events",
            "period": requestedPeriod,
            "query": search.stringValue,
            "offset": offset,
            "limit": requestedPageSize,
            "environmentId": requestedEnv,
            "accountId": requestedAcc
        ]
        if requestedConvMode {
            payload["sortBy"] = conversationSortBy
        } else if let requestedDrillId, !requestedDrillId.isEmpty {
            payload["conversationId"] = requestedDrillId
        }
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
                  self.selectedAccountId == requestedAcc,
                  self.isConversationMode == requestedConvMode,
                  self.drillConversationId == requestedDrillId else {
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
                let reachableNow = activeApp.reachable
                self.previous.isEnabled = reachableNow && self.offset > 0; self.next.isEnabled = reachableNow && self.offset + self.rows.count < self.total
                self.status.textColor = Design.secondary
                let rawScope = (value["scope"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                self.listScopeFromBackend = !rawScope.isEmpty
                let scope = rawScope.isEmpty ? L10n.t("usage_log.scope.default") : rawScope
                self.listScope = scope; self.pageNumber.stringValue = "\(self.offset / requestedPageSize + 1)"; self.pageNumber.isEnabled = reachableNow && self.total > 0; self.pageNumber.needsDisplay = true; self.pageCount.stringValue = L10n.t("usage_log.page_count", ["pages": InterfaceText.formatInteger(max(1, (self.total + requestedPageSize - 1) / requestedPageSize))])
                if self.rows.isEmpty {
                    // F08: never print "N 个 · 0 条 · 当前 0–0"; the footer must match the empty state.
                    if self.filterActive {
                        self.status.stringValue = L10n.t("usage_log.status.no_match")
                    } else if self.total == 0 {
                        self.status.stringValue = requestedConvMode ? L10n.t("usage_log.conv.empty") : L10n.t("usage_log.status.no_records_period")
                    } else if self.offset > 0 {
                        self.status.stringValue = L10n.t("usage_log.status.page_empty", ["total": InterfaceText.formatInteger(self.total)])
                    } else {
                        self.status.stringValue = L10n.t("usage_log.status.total", ["total": InterfaceText.formatInteger(self.total)])
                    }
                } else {
                    self.status.stringValue = self.pageStatus()
                }
                self.exportButton.isEnabled = reachableNow && !requestedConvMode && self.total > 0 && self.snapshotID != nil && (value["availability"] as? String) != "unavailable"
                self.updateEmptyState(); self.scroll.contentView.scroll(to:.zero); self.scroll.reflectScrolledClipView(self.scroll.contentView)
                if force {
                    activeApp.usagePage?.update(force: false)
                }
            }
        }
    }

    @objc func showExportMenu() {
        guard !exporting, !loading, total > 0, app?.reachable == true else { return }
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
        guard !exporting, !loading, total > 0, app?.reachable == true else { return }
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
            viewMode.isEnabled = false
            drillContextView.setEnabled(false)
            sortPopup.isEnabled = false
            environmentPill.isEnabled = false
            accountPopup.isEnabled = false
            search.isEnabled = false
            previous.isEnabled = false
            next.isEnabled = false

            let exportPageSize = 500
            let maskPrivacy = AccountIdentity.isPrivacyMaskEnabled
            let privacy = maskPrivacy ? UsageExportPrivacy(accounts: availableAccounts + currentApp.cachedAccounts + currentApp.remoteSessions, accountId: chosenAcc) : nil
            final class ExportLoopState: @unchecked Sendable {
                var collectedForTestHook: [[String: Any]] = []
                var writtenCount = 0
                var expectedTotal: Int?
                var generation: Int?
                var snapshotID: String?
                var nextCursor: String?
                var scope = ""
                init(snapshotID: String?) { self.snapshotID = snapshotID }
            }
            let loopState = ExportLoopState(snapshotID: self.snapshotID)

            let setExportStatusText: (String) -> Void = { [weak self] text in
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        self?.status.stringValue = text
                    }
                } else {
                    DispatchQueue.main.async { [weak self] in
                        self?.status.stringValue = text
                    }
                }
            }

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
                let reachableNow = app?.reachable ?? false
                refreshButton.setBusy(false, available: reachableNow)
                exportButton.isEnabled = reachableNow && !isConversationMode && total > 0 && self.snapshotID != nil
                pageNumber.isEnabled = reachableNow && total > 0
                period.isEnabled = true
                viewMode.isEnabled = true
                drillContextView.setEnabled(true)
                sortPopup.isEnabled = true
                environmentPill.isEnabled = true
                accountPopup.isEnabled = true
                search.isEnabled = true
                previous.isEnabled = reachableNow && offset > 0
                next.isEnabled = reachableNow && offset + rows.count < total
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
                    "offset": loopState.writtenCount,
                    "limit": exportPageSize
                ]
                if let cursor = loopState.nextCursor, !cursor.isEmpty {
                    payload["cursor"] = cursor
                }
                if let drillId = self.drillConversationId, !drillId.isEmpty {
                    payload["conversationId"] = drillId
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
                if let snapshotID = loopState.snapshotID { payload["snapshotId"] = snapshotID }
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
                        guard let returnedID, !returnedID.isEmpty, loopState.snapshotID == nil || loopState.snapshotID == returnedID else {
                            finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                            return
                        }
                        loopState.snapshotID = returnedID
                        let stamp = intVal(value, "generated_at")
                        if let old = loopState.generation, old != stamp {
                            finishExport(errorMsg: L10n.t("usage_log.export.records_updated"), abortStream: true)
                            return
                        }
                        loopState.generation = stamp
                        if let retScope = value["scope"] as? String, !retScope.isEmpty {
                            loopState.scope = retScope
                        }
                        let pageTotal = intVal(value, "total")
                        if let locked = loopState.expectedTotal {
                            if pageTotal != locked {
                                finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                                return
                            }
                        } else {
                            if pageTotal < 0 {
                                finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                                return
                            }
                            loopState.expectedTotal = pageTotal
                        }
                        let lockedTotal = loopState.expectedTotal ?? 0
                        let batch = value["rows"] as? [[String: Any]] ?? []
                        let nextCount = loopState.writtenCount + batch.count
                        if nextCount > lockedTotal {
                            finishExport(errorMsg: L10n.t("usage_log.export.snapshot_changed"), abortStream: true)
                            return
                        }
                        if lockedTotal > 0 && batch.isEmpty && loopState.writtenCount < lockedTotal {
                            finishExport(
                                errorMsg: L10n.t("usage_log.export.incomplete", [
                                    "loaded": InterfaceText.formatInteger(loopState.writtenCount),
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
                        loopState.nextCursor = (value["next_cursor"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)

                        let isFinalPage = nextCount == lockedTotal
                        let fallbackScope = loopState.scope.isEmpty ? L10n.t("usage_log.scope.default") : loopState.scope

                        if let writer {
                            let startStr = chosenCustom ? customStartDate : nil
                            let endStr = chosenCustom ? customEndDate : nil
                            let sSecCopy = chosenCustom ? customStartSec : nil
                            let eSecCopy = chosenCustom ? customEndExclusiveSec : nil
                            let snapStr = loopState.snapshotID ?? ""
                            let scopeCopy = loopState.scope
                            exportWriteQueue.async { [weak self] in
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
                                        loopState.writtenCount = nextCount
                                        self.status.stringValue = L10n.t("usage_log.export.progress", [
                                            "loaded": InterfaceText.formatInteger(loopState.writtenCount),
                                            "total": InterfaceText.formatInteger(lockedTotal)
                                        ])
                                        if isFinalPage {
                                            finishExport()
                                            liveApp.showMessage(L10n.t("usage_log.export.done"))
                                            self.status.stringValue = L10n.t("usage_log.export.saved", [
                                                "count": InterfaceText.formatInteger(loopState.writtenCount),
                                                "scope": fallbackScope
                                            ])
                                        } else {
                                            readPage()
                                        }
                                    }
                                }
                            }
                        } else {
                            loopState.collectedForTestHook += batch
                            loopState.writtenCount = nextCount
                            setExportStatusText(L10n.t("usage_log.export.progress", [
                                "loaded": InterfaceText.formatInteger(loopState.writtenCount),
                                "total": InterfaceText.formatInteger(lockedTotal)
                            ]))
                            if !isFinalPage {
                                readPage()
                            } else {
                                let exportedCount = loopState.collectedForTestHook.count
                                var exportDoc: [String: Any] = [
                                    "period": chosenPeriod,
                                    "query": query,
                                    "environmentId": chosenEnv,
                                    "accountId": chosenAcc,
                                    "scope": loopState.scope,
                                    "generatedAt": stamp,
                                    "snapshotId": loopState.snapshotID ?? "",
                                    "total": exportedCount,
                                    "rows": loopState.collectedForTestHook
                                ]
                                if chosenCustom, let s = customStartDate, let e = customEndDate {
                                    exportDoc["startDate"] = s
                                    exportDoc["endDate"] = e
                                }
                                let onSaveDone: (Bool) -> Void = { [weak self] saved in
                                    guard let self, !self.closed else { return }
                                    finishExport()
                                    if saved {
                                        setExportStatusText(L10n.t("usage_log.export.saved", [
                                            "count": InterfaceText.formatInteger(exportedCount),
                                            "scope": fallbackScope
                                        ]))
                                    } else {
                                        setExportStatusText(self.pageStatus())
                                    }
                                }
                                switch format {
                                case .json:
                                    saveUsageJSON(privacy?.record(exportDoc) ?? exportDoc, name: defaultFilename, window: self.sheet, app: liveApp, onCompletion: onSaveDone)
                                case .csv:
                                    let csv = UsageCsvExporter.buildUsageEventsCsv(
                                        rows: loopState.collectedForTestHook,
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

        #if NATIVE_UI_TEST
        let useTestHook = (format == .json && saveUsageJSONTestHook != nil) || (format == .csv && saveUsageCSVTestHook != nil)
        if useTestHook {
            startExport(targetURL: nil)
            return
        }
        #endif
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
            emptyTitle.stringValue = isConversationMode ? L10n.t("usage_log.conv.loading_rows") : L10n.t("usage_log.loading_rows")
        } else if filterActive {
            symbolName = "line.3.horizontal.decrease.circle"
            emptyIcon.contentTintColor = .secondaryLabelColor
            emptyTitle.stringValue = L10n.t("usage_log.status.no_match")
        } else {
            symbolName = "magnifyingglass"
            emptyIcon.contentTintColor = Design.secondary
            emptyTitle.stringValue = isConversationMode ? L10n.t("usage_log.conv.empty") : L10n.t("usage_log.empty.none")
        }
        emptyIcon.image = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)
        let showActions = filterActive && !failed && !loading
        let showClearSearch = showActions && hasSearchQuery
        let showClearAll = showActions && hasScopeFilter
        clearSearchButton.isHidden = !showClearSearch
        clearFiltersButton.isHidden = !showClearAll
        emptyActionsRow.isHidden = !showActions
    }
    static func isSshEventRow(_ row: [String: Any]) -> Bool {
        let rawEnvKind = ((row["environment_kind"] as? String) ?? (row["environmentKind"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawEnvId = ((row["environment_id"] as? String) ?? (row["environmentId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return rawEnvKind == "ssh" || rawEnvId.hasPrefix("ssh:") || rawEnvId.hasPrefix("host:")
    }

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }
    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat { 64 }
    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { false }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard rows.indices.contains(row) else { return nil }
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
        if isConversationMode {
            let card = (tableView.makeView(withIdentifier: NSUserInterfaceItemIdentifier("usage-conversation-card"), owner: self) as? UsageConversationCard) ?? UsageConversationCard(frame: .zero)
            card.configure(rowPayload, highlight: search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)) { [weak self] convId, shortCode, title, workspace in
                self?.openConversationDrilldown(id: convId, code: shortCode, title: title, workspace: workspace)
            }
            return card
        }
        let card = (tableView.makeView(withIdentifier:NSUserInterfaceItemIdentifier("usage-event-card"),owner:self) as? UsageEventCard) ?? UsageEventCard(frame:.zero)
        let showLocalBadge = selectedEnvironmentId != "local" && cachedHasSshRows
        card.configure(rowPayload, highlight: search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines), showLocalEnvironmentBadge: showLocalBadge)
        return card
    }
}
