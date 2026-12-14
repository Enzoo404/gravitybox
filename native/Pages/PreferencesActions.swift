import Cocoa
import ServiceManagement

extension PreferencesController {
    func resetAbandonedManualProxyDraft() {
        guard editingManualProxyMode, app.effectiveProxyMode() != .manual else { return }
        let savedEndpoint = SystemProxyResolver.manualDisplayEndpoint(app.configuration.value.antigravityProxyManualUrl)
        let draft = proxyManualField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if draft.isEmpty || draft == savedEndpoint {
            editingManualProxyMode = false
            proxyManualFieldDirty = false
            proxyManualValidationError = nil
            refreshProxyRowState(force: true)
        }
    }

    func update() {
        if view?.superview == nil || app.currentPage != 4 {
            resetAbandonedManualProxyDraft()
        }
        rebuildLanguagePopup()
        languageSubtitleField?.stringValue = languageSubtitleText()
        languagePopup.setAccessibilityLabel(L10n.t("settings.language.title", fallback: "显示语言"))
        languagePopup.isEnabled = true
        let isNativeUpstream = app.statusValue.isNativeUpstreamLocalized
        let isEnglishUI = L10n.shared.currentLocale == "en" || app.statusValue.locale == "en"
        let translationEffective = app.effectiveTranslationEnabled()
        translationTitleField?.stringValue = L10n.t("settings.translation.title", fallback: "Antigravity 界面汉化")
        translationSubtitleField?.stringValue = translationSubtitleText()
        translationSwitch.state = (!isNativeUpstream && translationEffective) ? .on : .off
        translationSwitch.isEnabled = app.reachable && !isNativeUpstream && !isEnglishUI && app.statusValue.mode != "unsupported"
        translationSwitch.setAccessibilityLabel(L10n.t("settings.translation.title", fallback: "Antigravity 界面汉化"))
        hudSwitch.state = app.effectiveHudEnabled() ? .on : .off
        hudSwitch.isEnabled = app.reachable
        refreshProxyRowState(force: false)
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        launchAntigravityOnStartSwitch.state = app.configuration.value.launchAntigravityOnStart ? .on : .off
        launchAntigravityOnStartSwitch.setAccessibilityLabel(L10n.t("settings.launch_antigravity.title", fallback: "启动时自动打开 Antigravity"))
        if (refresh.cell as? DesignPopUpCell)?.isTrackingMenu != true {
            let refreshTitles = [
                L10n.t("settings.refresh.manual", fallback: "仅手动"),
                L10n.t("settings.refresh.5m", fallback: "每 5 分钟"),
                L10n.t("settings.refresh.10m", fallback: "每 10 分钟"),
                L10n.t("settings.refresh.15m", fallback: "每 15 分钟"),
                L10n.t("settings.refresh.30m", fallback: "每 30 分钟"),
                L10n.t("settings.refresh.60m", fallback: "每 60 分钟")
            ]
            for (idx, itemTitle) in refreshTitles.enumerated() where idx < refresh.numberOfItems {
                refresh.item(at: idx)?.title = itemTitle
            }
            refresh.selectItem(at: Self.refreshIntervals.firstIndex(of: app.configuration.value.quotaRefreshMinutes) ?? 0)
            if refresh.cell is DesignPopUpCell {
                Design.syncPopUpWidth(refresh)
            } else {
                refresh.invalidateIntrinsicContentSize()
            }
        }
        manageCacheBtn?.title = L10n.t("settings.storage.manage_btn", fallback: "管理存储…")
        if let cachedScan = app.lastMaintenanceScanPayload {
            applyStorageScanPayload(cachedScan)
        } else {
            storageSubtitleLabel.stringValue = Self.defaultStorageSubtitle
        }
        refreshStorageRowState()
        let hideDictionarySyncRow = (!translationEffective && !isNativeUpstream) || isEnglishUI
        dictionarySyncDividerView?.isHidden = hideDictionarySyncRow
        dictionarySyncRowView?.isHidden = hideDictionarySyncRow
        dictionarySyncTitleField?.stringValue = L10n.t("settings.dictionary_sync.title", fallback: "自动同步汉化词典")
        dataSyncSectionHeader?.stringValue = L10n.t("settings.section.refresh_sync", fallback: "刷新与同步")
        dictionarySyncSwitch.state = app.configuration.value.autoDictionarySyncEnabled ? .on : .off
        dictionarySyncSwitch.isEnabled = app.reachable && !isNativeUpstream
        dictionarySyncSwitch.setAccessibilityLabel(L10n.t("settings.dictionary_sync.title", fallback: "自动同步汉化词典"))
        if let dictBtn = dictionarySyncCheckBtn {
            dictBtn.title = L10n.t("settings.dictionary_sync.check_now", fallback: "立即检查")
            dictBtn.invalidateIntrinsicContentSize()
            dictBtn.setAccessibilityLabel(L10n.t("settings.dictionary_sync.check_a11y", fallback: "检查词典更新"))
            dictBtn.setBusy(dictBtn.isBusy, available: app.reachable && !isNativeUpstream)
        }
        if let clearBtn = dictionarySyncClearBtn {
            clearBtn.title = L10n.t("settings.dictionary_sync.restore_builtin", fallback: "恢复内置")
            clearBtn.invalidateIntrinsicContentSize()
            clearBtn.setAccessibilityLabel(L10n.t("settings.dictionary_sync.restore_a11y", fallback: "恢复使用内置词典"))
            clearBtn.isEnabled = app.reachable && !isNativeUpstream
        }
        if isNativeUpstream {
            dictionarySyncSubtitleLabel.stringValue = L10n.t("settings.dictionary_sync.paused_native", fallback: "官方已原生支持中文，自动同步已静默休眠")
        } else if let cachedDictStatus = lastDictionarySyncStatusPayload {
            applyDictionarySyncStatus(cachedDictStatus)
        } else {
            dictionarySyncSubtitleLabel.stringValue = defaultDictionarySyncSubtitle()
        }
        if !hideDictionarySyncRow && !isNativeUpstream {
            refreshDictionarySyncStatus()
        }
        pricingSyncSwitch.state = app.configuration.value.autoPricingSyncEnabled ? .on : .off
        pricingSyncSwitch.isEnabled = app.reachable
        if let checkBtn = pricingSyncCheckBtn {
            checkBtn.title = L10n.t("settings.pricing_sync.check_now", fallback: "立即检查")
            checkBtn.invalidateIntrinsicContentSize()
            checkBtn.setAccessibilityLabel(L10n.t("settings.pricing_sync.check_a11y", fallback: "检查价格更新"))
            checkBtn.setBusy(checkBtn.isBusy, available: app.reachable)
        }
    }

    func translationSubtitleText() -> String {
        if app.statusValue.isNativeUpstreamLocalized {
            let loc = app.statusValue.upstreamLocale ?? "zh"
            return L10n.t("settings.translation.native_upstream", ["locale": loc], fallback: "检测到 Antigravity 原生中文（\(loc)），已自动避让且词典同步已休眠")
        }
        if L10n.shared.currentLocale == "en" || app.statusValue.locale == "en" {
            return L10n.t("settings.translation.english_locale", fallback: "当前显示语言为英文，界面汉化未启用")
        }
        return L10n.t("settings.translation.subtitle", fallback: "通过 CDP 隔离世界实时汉化界面；关闭后仅保留配额、账本、切号与状态栏")
    }

    @objc func toggleTranslation() {
        app.setTranslationEnabled(translationSwitch.state == .on)
    }

    @objc func languageChanged() {
        if languagePopup.cell is DesignPopUpCell {
            Design.syncPopUpWidth(languagePopup)
        }
        guard let selected = languagePopup.selectedItem?.representedObject as? String else { return }
        DispatchQueue.main.async { [weak self] in
            self?.app.setGlobalLanguage(selected)
        }
    }

    @objc func togglePricingSync() {
        let enabled = pricingSyncSwitch.state == .on
        pricingSyncSwitch.isEnabled = false
        app.bridge.send(["command": "pricing_sync_set", "enabled": enabled]) { [weak self] result in
            guard let self else { return }
            self.pricingSyncSwitch.isEnabled = self.app.reachable
            if case .success = result {
                self.app.configuration.value.autoPricingSyncEnabled = enabled
                try? self.app.configuration.save()
            } else {
                self.pricingSyncSwitch.state = self.app.configuration.value.autoPricingSyncEnabled ? .on : .off
                self.app.showMessage(L10n.t("settings.pricing_sync.update_failed", fallback: "未能更新自动价格同步设置"), error: true)
            }
        }
    }

    @objc func checkPricingSync() {
        guard pricingSyncCheckBtn?.isBusy != true else { return }
        pricingSyncCheckBtn?.setBusy(true, available: true)
        let appRef = app
        app.bridge.send(["command": "pricing_sync_check"]) { [weak self, weak appRef] result in
            if case .success(let payload) = result, payload["synced"] as? Bool == true {
                appRef?.invalidateUsageReportCache()
                appRef?.overview?.fetch()
                appRef?.usagePage?.fetch(force: true)
            }
            guard let self else { return }
            self.pricingSyncCheckBtn?.setBusy(false, available: self.app.reachable)
            switch result {
            case .success(let payload):
                if let window = self.app.window, window.activeSheetWindow == nil || window.activeSheetWindow === self.pricingSheet?.sheet {
                    if self.pricingSheet == nil {
                        self.pricingSheet = PricingSyncSheetController(app: self.app)
                    }
                    self.pricingSheet?.show(in: window, payload: payload) { [weak self, weak app = self.app] in
                        self?.pricingSheet = nil
                        if let app, app.pendingLocalizedRebuildAfterMaintenance, self?.maintenanceSheet == nil, app.cachePage?.busy != true {
                            app.pendingLocalizedRebuildAfterMaintenance = false
                            app.cachePage = nil
                            app.preferencesController = nil
                            if app.currentPage == 4 {
                                app.navigate(4, force: true)
                            }
                        }
                    }
                } else {
                    let count = (payload["status"] as? [String: Any])?["modelCount"] as? Int
                        ?? ((payload["prices"] as? [String: Any])?.count ?? (payload["count"] as? Int ?? 0))
                    let ok = payload["synced"] as? Bool == true
                    let errStr = payload["error"] as? String ?? L10n.t("settings.pricing_sync.default_error", fallback: "未能同步远端价格")
                    self.app.showMessage(ok ? L10n.t("settings.pricing_sync.synced", ["count": count], fallback: "价格基准已同步（生效 \(count) 款模型）") : L10n.t("settings.pricing_sync.check_failed", ["error": errStr], fallback: "检查提示：\(errStr)"), error: !ok)
                }
            case .failure(let err):
                self.app.showMessage(L10n.t("settings.pricing_sync.sync_failed", ["error": err.localizedDescription], fallback: "同步失败：\(err.localizedDescription)"), error: true)
            }
        }
    }

    func defaultDictionarySyncSubtitle() -> String {
        L10n.t("settings.dictionary_sync.subtitle", fallback: "自动同步公开词典与版本指纹，每 24 小时检查一次")
    }

    func applyDictionarySyncStatus(_ payload: [String: Any]) {
        lastDictionarySyncStatusAt = Date()
        lastDictionarySyncStatusPayload = payload
        let statusDict = payload["status"] as? [String: Any] ?? payload
        let active = (statusDict["active"] as? Bool) == true
        let entryCount = intVal(statusDict, "entryCount", fallback: intVal(payload, "entryCount"))
        let latestVersion = (statusDict["latestAntigravityVersion"] as? String)
            ?? (payload["latestAntigravityVersion"] as? String)
            ?? ""
        let builtinVersion = (statusDict["builtinAntigravityVersion"] as? String)
            ?? (payload["builtinAntigravityVersion"] as? String)
            ?? latestVersion
        let lastCheckAt = (statusDict["lastCheckAt"] as? NSNumber)?.doubleValue ?? 0
        let lastCheckSuccess = (statusDict["lastCheckSuccess"] as? Bool) == true

        dictionarySyncClearBtn?.isHidden = !active
        if active, entryCount > 0, !latestVersion.isEmpty {
            if case .failed(let message) = dictionarySyncFeedback {
                let safeMsg = AccountIdentity.maskEmailsInText(message, masked: AccountIdentity.isPrivacyMaskEnabled)
                dictionarySyncSubtitleLabel.stringValue = L10n.t(
                    "settings.dictionary_sync.check_failed",
                    ["error": safeMsg],
                    fallback: "检查提示：\(safeMsg)"
                )
            } else {
                dictionarySyncFeedback = nil
                dictionarySyncSubtitleLabel.stringValue = L10n.t(
                    "settings.dictionary_sync.active_subtitle",
                    ["version": latestVersion, "count": entryCount],
                    fallback: "已启用远端词典 · 适配至 \(latestVersion)（\(entryCount) 条）"
                )
            }
            return
        }

        switch dictionarySyncFeedback {
        case .upToDate(let ver, let count):
            let resolvedVer = ver.isEmpty ? builtinVersion : ver
            let resolvedCount = count > 0 ? count : entryCount
            if resolvedCount > 0, !resolvedVer.isEmpty {
                dictionarySyncSubtitleLabel.stringValue = L10n.t(
                    "settings.dictionary_sync.up_to_date_detail",
                    ["version": resolvedVer, "count": resolvedCount],
                    fallback: "当前内置词典已是最新 · 适配至 \(resolvedVer)（\(resolvedCount) 条）"
                )
            } else if !resolvedVer.isEmpty {
                dictionarySyncSubtitleLabel.stringValue = L10n.t(
                    "settings.dictionary_sync.up_to_date",
                    ["version": resolvedVer],
                    fallback: "当前内置词典已是最新（适配至 \(resolvedVer)）"
                )
            } else {
                dictionarySyncSubtitleLabel.stringValue = defaultDictionarySyncSubtitle()
            }
        case .restored(let ver, let count):
            let resolvedVer = ver.isEmpty ? builtinVersion : ver
            let resolvedCount = count > 0 ? count : entryCount
            if resolvedCount > 0, !resolvedVer.isEmpty {
                dictionarySyncSubtitleLabel.stringValue = L10n.t(
                    "settings.dictionary_sync.restored_detail",
                    ["version": resolvedVer, "count": resolvedCount],
                    fallback: "已恢复内置词典 · 适配至 \(resolvedVer)（\(resolvedCount) 条）"
                )
            } else {
                dictionarySyncSubtitleLabel.stringValue = L10n.t(
                    "settings.dictionary_sync.restored",
                    fallback: "已恢复使用内置词典与内置指纹"
                )
            }
        case .failed(let message):
            let safeMsg = AccountIdentity.maskEmailsInText(message, masked: AccountIdentity.isPrivacyMaskEnabled)
            dictionarySyncSubtitleLabel.stringValue = L10n.t(
                "settings.dictionary_sync.check_failed",
                ["error": safeMsg],
                fallback: "检查提示：\(safeMsg)"
            )
        case nil:
            if lastCheckAt > 0, lastCheckSuccess, entryCount > 0, !builtinVersion.isEmpty {
                dictionarySyncSubtitleLabel.stringValue = L10n.t(
                    "settings.dictionary_sync.up_to_date_detail",
                    ["version": builtinVersion, "count": entryCount],
                    fallback: "当前内置词典已是最新 · 适配至 \(builtinVersion)（\(entryCount) 条）"
                )
            } else {
                dictionarySyncSubtitleLabel.stringValue = defaultDictionarySyncSubtitle()
            }
        }
    }

    func refreshDictionarySyncStatus(force: Bool = false) {
        guard app.reachable else { return }
        guard !dictionarySyncStatusInFlight else { return }
        if !force && Date().timeIntervalSince(lastDictionarySyncStatusAt) < 60.0 {
            return
        }
        dictionarySyncStatusInFlight = true
        app.bridge.send(["command": "dictionary_sync_status"]) { [weak self] result in
            guard let self else { return }
            self.dictionarySyncStatusInFlight = false
            if case .success(let value) = result {
                self.applyDictionarySyncStatus(value)
            }
        }
    }

    @objc func toggleDictionarySync() {
        let enabled = dictionarySyncSwitch.state == .on
        dictionarySyncSwitch.isEnabled = false
        app.bridge.send(["command": "dictionary_sync_set", "enabled": enabled]) { [weak self] result in
            guard let self else { return }
            self.dictionarySyncSwitch.isEnabled = self.app.reachable && !self.app.statusValue.isNativeUpstreamLocalized
            if case .success(let payload) = result {
                self.app.configuration.value.autoDictionarySyncEnabled = enabled
                try? self.app.configuration.save()
                self.applyDictionarySyncStatus(payload)
            } else {
                self.dictionarySyncSwitch.state = self.app.configuration.value.autoDictionarySyncEnabled ? .on : .off
                self.app.showMessage(L10n.t("settings.dictionary_sync.update_failed", fallback: "未能更新自动词典同步设置"), error: true)
            }
        }
    }

    @objc func checkDictionarySync() {
        guard dictionarySyncCheckBtn?.isBusy != true else { return }
        dictionarySyncCheckBtn?.setBusy(true, available: true)
        let appRef = app
        app.bridge.send(["command": "dictionary_sync_check"]) { [weak self, weak appRef] result in
            if case .success(let payload) = result, payload["synced"] as? Bool == true {
                appRef?.refresh()
                appRef?.overview?.fetch()
            }
            guard let self else { return }
            self.dictionarySyncCheckBtn?.setBusy(false, available: self.app.reachable && !self.app.statusValue.isNativeUpstreamLocalized)
            switch result {
            case .success(let payload):
                let ok = payload["synced"] as? Bool == true
                if ok {
                    let statusDict = payload["status"] as? [String: Any] ?? payload
                    let active = (statusDict["active"] as? Bool) == true
                    let count = intVal(payload, "entryCount", fallback: intVal(statusDict, "entryCount"))
                    let ver = (payload["builtinAntigravityVersion"] as? String)
                        ?? (statusDict["builtinAntigravityVersion"] as? String)
                        ?? (payload["latestAntigravityVersion"] as? String)
                        ?? (statusDict["latestAntigravityVersion"] as? String)
                        ?? ""
                    self.dictionarySyncFeedback = active ? nil : .upToDate(version: ver, count: count)
                    self.applyDictionarySyncStatus(payload)
                    self.app.showMessage("", error: false)
                } else {
                    let errStr = payload["error"] as? String ?? L10n.t("settings.dictionary_sync.default_error", fallback: "未能同步远端词典")
                    self.dictionarySyncFeedback = .failed(message: errStr)
                    self.applyDictionarySyncStatus(payload)
                    self.app.showMessage(
                        L10n.t("settings.dictionary_sync.check_failed", ["error": errStr], fallback: "检查提示：\(errStr)"),
                        error: true
                    )
                }
            case .failure(let err):
                let errStr = err.localizedDescription
                self.dictionarySyncFeedback = .failed(message: errStr)
                if let lastPayload = self.lastDictionarySyncStatusPayload {
                    self.applyDictionarySyncStatus(lastPayload)
                } else {
                    let safeErr = AccountIdentity.maskEmailsInText(errStr, masked: AccountIdentity.isPrivacyMaskEnabled)
                    self.dictionarySyncSubtitleLabel.stringValue = L10n.t(
                        "settings.dictionary_sync.check_failed",
                        ["error": safeErr],
                        fallback: "检查提示：\(safeErr)"
                    )
                }
                self.app.showMessage(
                    L10n.t("settings.dictionary_sync.sync_failed", ["error": errStr], fallback: "同步失败：\(errStr)"),
                    error: true
                )
            }
        }
    }

    @objc func clearDictionarySync() {
        dictionarySyncClearBtn?.isEnabled = false
        let appRef = app
        app.bridge.send(["command": "dictionary_sync_clear"]) { [weak self, weak appRef] result in
            if case .success = result {
                appRef?.refresh()
                appRef?.overview?.fetch()
            }
            guard let self else { return }
            self.dictionarySyncClearBtn?.isEnabled = self.app.reachable && !self.app.statusValue.isNativeUpstreamLocalized
            switch result {
            case .success(let payload):
                let statusDict = payload["status"] as? [String: Any] ?? payload
                let count = intVal(statusDict, "entryCount", fallback: intVal(payload, "entryCount"))
                let ver = (statusDict["builtinAntigravityVersion"] as? String)
                    ?? (statusDict["latestAntigravityVersion"] as? String)
                    ?? ""
                self.dictionarySyncFeedback = .restored(version: ver, count: count)
                self.applyDictionarySyncStatus(payload)
                self.app.showMessage("", error: false)
            case .failure(let err):
                let errStr = err.localizedDescription
                self.dictionarySyncFeedback = .failed(message: errStr)
                if let lastPayload = self.lastDictionarySyncStatusPayload {
                    self.applyDictionarySyncStatus(lastPayload)
                }
                self.app.showMessage(
                    L10n.t("settings.dictionary_sync.restore_failed", ["error": errStr], fallback: "恢复内置词典失败：\(errStr)"),
                    error: true
                )
            }
        }
    }

    @objc func toggleHud() {
        let target = hudSwitch.state == .on
        app.setHudEnabled(target)
    }

    @objc func proxyModeChanged() {
        if proxyModePopup.cell is DesignPopUpCell {
            Design.syncPopUpWidth(proxyModePopup)
        }
        guard let rawMode = proxyModePopup.selectedItem?.representedObject as? String,
              let mode = AntigravityProxyMode(rawValue: rawMode) else { return }
        switch mode {
        case .off, .system:
            editingManualProxyMode = false
            proxyManualValidationError = nil
            do {
                try app.applyProxyConfiguration(mode: mode, manualUrl: "", preserveCredentials: true)
            } catch {
                showError(error)
            }
            refreshProxyRowState(force: true)
            if view?.window != nil {
                view.layoutSubtreeIfNeeded()
            }
        case .manual:
            let candidate = proxyManualField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            let savedEndpoint = SystemProxyResolver.manualDisplayEndpoint(app.configuration.value.antigravityProxyManualUrl)
            let preserveSavedCredentials = !proxyManualFieldDirty && !savedEndpoint.isEmpty && (candidate.isEmpty || candidate == savedEndpoint)
            if candidate.isEmpty && !preserveSavedCredentials {
                editingManualProxyMode = true
                proxyManualValidationError = nil
                refreshProxyRowState(force: true)
                if view?.window != nil {
                    view.layoutSubtreeIfNeeded()
                }
                DispatchQueue.main.async { [weak self] in
                    guard let self,
                          self.editingManualProxyMode,
                          !self.proxyManualContainer.isHidden,
                          let window = self.view?.window,
                          self.proxyManualField.window === window else { return }
                    #if NATIVE_UI_TEST
                    if !Assistant.headlessOffscreenUI {
                        window.makeFirstResponder(self.proxyManualField)
                    }
                    #else
                    window.makeFirstResponder(self.proxyManualField)
                    #endif
                }
                return
            }
            do {
                try app.applyProxyConfiguration(
                    mode: .manual,
                    manualUrl: preserveSavedCredentials ? savedEndpoint : candidate,
                    preserveCredentials: preserveSavedCredentials
                )
                editingManualProxyMode = false
                proxyManualFieldDirty = false
                proxyManualValidationError = nil
                proxyManualField.stringValue = SystemProxyResolver.manualDisplayEndpoint(app.configuration.value.antigravityProxyManualUrl)
            } catch {
                editingManualProxyMode = true
                proxyManualValidationError = error.localizedDescription
            }
            refreshProxyRowState(force: true)
            if view?.window != nil {
                view.layoutSubtreeIfNeeded()
            }
        }
    }

    @objc func applyManualProxy() {
        let raw = proxyManualField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let savedEndpoint = SystemProxyResolver.manualDisplayEndpoint(app.configuration.value.antigravityProxyManualUrl)
        let preserveSavedCredentials = !proxyManualFieldDirty && !savedEndpoint.isEmpty && raw == savedEndpoint
        do {
            try app.applyProxyConfiguration(
                mode: .manual,
                manualUrl: preserveSavedCredentials ? savedEndpoint : raw,
                preserveCredentials: preserveSavedCredentials
            )
            editingManualProxyMode = false
            proxyManualFieldDirty = false
            proxyManualValidationError = nil
            proxyManualField.stringValue = SystemProxyResolver.manualDisplayEndpoint(app.configuration.value.antigravityProxyManualUrl)
        } catch {
            editingManualProxyMode = true
            proxyManualValidationError = error.localizedDescription
        }
        refreshProxyRowState(force: true)
    }

    @objc func relaunchAntigravityForProxy() {
        app.safeRelaunchAntigravityForProxy()
    }

    func controlTextDidBeginEditing(_ obj: Notification) {
        if obj.object as? NSTextField === proxyManualField {
            proxyManualField.needsDisplay = true
        }
    }

    func controlTextDidChange(_ obj: Notification) {
        if obj.object as? NSTextField === proxyManualField {
            proxyManualFieldDirty = true
        }
    }

    func controlTextDidEndEditing(_ obj: Notification) {
        if obj.object as? NSTextField === proxyManualField {
            proxyManualField.needsDisplay = true
        }
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if control === proxyManualField, commandSelector == #selector(NSResponder.insertNewline(_:)) {
            applyManualProxy()
            return true
        }
        return false
    }

    @objc func toggleLaunchAntigravityOnStart() {
        let previous = app.configuration.value.launchAntigravityOnStart
        let next = launchAntigravityOnStartSwitch.state == .on
        app.configuration.value.launchAntigravityOnStart = next
        do {
            try app.configuration.save()
        } catch {
            app.configuration.value.launchAntigravityOnStart = previous
            launchAntigravityOnStartSwitch.state = previous ? .on : .off
            showError(error)
        }
    }

    @objc func refreshChanged() {
        let previous = app.configuration.value.quotaRefreshMinutes
        let idx = max(0, min(Self.refreshIntervals.count - 1, refresh.indexOfSelectedItem))
        app.configuration.value.quotaRefreshMinutes = Self.refreshIntervals[idx]
        if refresh.cell is DesignPopUpCell {
            Design.syncPopUpWidth(refresh)
        }
        do {
            try app.configuration.save()
            app.configureQuotaRefreshTimer()
            app.fetchAccountList(notifyPage: true)
            app.overview?.fetch()
            app.updateViews()
        }
        catch {
            app.configuration.value.quotaRefreshMinutes = previous
            refresh.selectItem(at: Self.refreshIntervals.firstIndex(of: previous) ?? 0)
            if refresh.cell is DesignPopUpCell {
                Design.syncPopUpWidth(refresh)
            }
            showError(error)
        }
    }

    @objc func toggleLogin() {
        do {
            if login.state == .on {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
            if SMAppService.mainApp.status == .requiresApproval {
                SMAppService.openSystemSettingsLoginItems()
            }
        } catch {
            showError(error)
        }
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
    }

    func showError(_ error: Error) { app.showMessage(error.localizedDescription, error: true) }
}
