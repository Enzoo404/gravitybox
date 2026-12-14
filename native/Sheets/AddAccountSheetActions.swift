import Cocoa
import UniformTypeIdentifiers

extension AddAccountSheet {
    func resolvedExportOptions() -> [ExportAccountOption] {
        guard let app else { return [] }
        let source: [[String: Any]]
        if let providedAccounts, !providedAccounts.isEmpty {
            source = providedAccounts
        } else if !app.cachedAccounts.isEmpty {
            source = app.cachedAccounts
        } else {
            source = app.accountsPage?.accounts ?? []
        }
        let activeId = app.activeAccountId
        let liveEmail = app.statusValue.liveAccountEmail
        let masked = app.privacyMaskAccounts
        let currentTag = L10n.t("accounts.export.current_tag", fallback: "当前")
        var seen = Set<String>()
        var options: [ExportAccountOption] = []
        for item in source {
            guard let id = item["id"] as? String, !id.isEmpty, seen.insert(id).inserted else { continue }
            let email = (item["email"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let customLabel = (item["custom_label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawName = customLabel.isEmpty ? (item["name"] as? String ?? "") : customLabel
            let baseDisplay = AccountIdentity.displayTarget(name: rawName, email: email, masked: masked)
            let fallbackTitle = baseDisplay.isEmpty ? id : baseDisplay
            let isActive = (!activeId.isEmpty && id == activeId)
                || (!liveEmail.isEmpty && !email.isEmpty && email.caseInsensitiveCompare(liveEmail) == .orderedSame)
            let title = isActive ? "\(fallbackTitle) · \(currentTag)" : fallbackTitle
            options.append(ExportAccountOption(id: id, title: title, tooltip: title))
        }
        return options
    }

    @objc func exportAccounts() {
        guard accountCount > 0 else { return }
        let options = resolvedExportOptions()
        if let selectionHook = exportSelectionHook {
            guard let chosenIds = selectionHook(options), !chosenIds.isEmpty else { return }
            presentExportSavePanel(selectedAccountIds: chosenIds)
            return
        }
        if let confirmHook = exportConfirmHook {
            guard confirmHook() else { return }
            presentExportSavePanel(selectedAccountIds: nil)
            return
        }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = L10n.t("accounts.export.confirm_title", fallback: "导出未加密的账号凭据？")
        alert.informativeText = L10n.t("accounts.export.confirm_body", fallback: "导出的 JSON 文件包含未加密的 OAuth 登录凭据（access_token 与 refresh_token）。请妥善保管在安全的本地位置，切勿上传至公开网盘或分享给他人。")

        let picker: ExportAccountPickerView?
        let confirmButton: NSButton
        if !options.isEmpty {
            let p = ExportAccountPickerView(options: options)
            picker = p
            alert.accessoryView = p
            confirmButton = alert.addButton(withTitle: L10n.t(
                "accounts.export.confirm_action_count",
                ["count": options.count],
                fallback: "继续导出（\(options.count) 个）…"
            ))
            p.onSelectionChange = { [weak confirmButton] ids in
                confirmButton?.isEnabled = !ids.isEmpty
                confirmButton?.title = ids.isEmpty
                    ? L10n.t("accounts.export.confirm_action", fallback: "继续导出…")
                    : L10n.t("accounts.export.confirm_action_count", ["count": ids.count], fallback: "继续导出（\(ids.count) 个）…")
            }
        } else {
            picker = nil
            confirmButton = alert.addButton(withTitle: L10n.t("accounts.export.confirm_action", fallback: "继续导出…"))
        }
        _ = confirmButton
        alert.addButton(withTitle: L10n.t("common.cancel", fallback: "取消"))

        let proceedWithPicker: () -> Void = { [weak self] in
            guard let self else { return }
            if let picker {
                let ids = picker.selectedIds
                guard !ids.isEmpty else { return }
                self.presentExportSavePanel(selectedAccountIds: ids)
            } else {
                self.presentExportSavePanel(selectedAccountIds: nil)
            }
        }
        if window.sheetParent != nil {
            alert.beginSheetModal(for: window) { resp in
                guard resp == .alertFirstButtonReturn else { return }
                DispatchQueue.main.async(execute: proceedWithPicker)
            }
        } else if alert.runModal() == .alertFirstButtonReturn {
            proceedWithPicker()
        }
    }

    func presentExportSavePanel(selectedAccountIds: [String]?) {
        let dateTag = Self.exportDateFormatter.string(from: Date())
        let defaultFileName = "gravitybox-accounts-backup-\(dateTag).json"
        if let saveHook = exportSavePanelHook {
            guard let url = saveHook(defaultFileName) else { return }
            executeExportAccounts(to: url, selectedAccountIds: selectedAccountIds)
            return
        }
        let panel = NSSavePanel()
        panel.title = L10n.t("accounts.export.panel_title", fallback: "导出账号")
        panel.nameFieldStringValue = defaultFileName
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        if #available(macOS 11.0, *) {
            panel.allowedContentTypes = [.json]
        } else {
            panel.allowedFileTypes = ["json"]
        }
        let handleSave: (NSApplication.ModalResponse) -> Void = { [weak self] resp in
            guard let self, resp == .OK, let url = panel.url else { return }
            self.executeExportAccounts(to: url, selectedAccountIds: selectedAccountIds)
        }
        if window.sheetParent != nil {
            panel.beginSheetModal(for: window, completionHandler: handleSave)
        } else {
            handleSave(panel.runModal())
        }
    }

    func executeExportAccounts(to url: URL, selectedAccountIds: [String]?) {
        guard !isClosed, let app else { return }
        rawFailureMessage = nil
        status.stringValue = L10n.t("add_account.status.exporting_json", fallback: "正在导出账号…")
        status.textColor = Design.secondary
        busy(true)
        cancelButton.isEnabled = false
        var payload: [String: Any] = [
            "command": "account_export_backup",
            "path": url.path,
            "confirmed": true
        ]
        if let selectedAccountIds {
            payload["accountIds"] = selectedAccountIds
        }
        app.bridge.send(payload) { [weak self] response in
            guard let self, !self.isClosed else { return }
            switch response {
            case .success(let value):
                let count = intVal(value, "count", fallback: selectedAccountIds?.count ?? self.accountCount)
                self.app?.showMessage(L10n.t("accounts.export.success", ["count": count, "name": url.lastPathComponent], fallback: "已导出 \(count) 个账号至 \(url.lastPathComponent)"))
                self.dismiss()
            case .failure(let error):
                self.fail(L10n.t("accounts.export.failed", ["error": error.localizedDescription], fallback: "导出账号失败：\(error.localizedDescription)"))
            }
        }
    }

    @objc func cancel() {
        guard cancelButton.isEnabled else { return }
        dismiss()
    }

    func dismiss() {
        isClosed = true
        unregisterObservers()
        window.sheetParent?.endSheet(window)
    }
}
