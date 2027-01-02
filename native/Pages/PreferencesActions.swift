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
        dataSyncSectionHeader?.stringValue = L10n.t("settings.section.refresh_sync", fallback: "刷新与同步")
        pricingSyncSwitch.state = app.configuration.value.autoPricingSyncEnabled ? .on : .off
        pricingSyncSwitch.isEnabled = app.reachable
        if let checkBtn = pricingSyncCheckBtn {
            checkBtn.title = L10n.t("settings.pricing_sync.check_now", fallback: "立即检查")
            checkBtn.invalidateIntrinsicContentSize()
            checkBtn.setAccessibilityLabel(L10n.t("settings.pricing_sync.check_a11y", fallback: "检查价格更新"))
            checkBtn.setBusy(checkBtn.isBusy, available: app.reachable)
        }
        pricingSheet?.syncReachabilityState()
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
        guard app.reachable else {
            pricingSyncSwitch.state = app.configuration.value.autoPricingSyncEnabled ? .on : .off
            pricingSyncSwitch.isEnabled = false
            return
        }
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
        guard app.reachable, pricingSyncCheckBtn?.isBusy != true else { return }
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
