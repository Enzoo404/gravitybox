import Cocoa
#if canImport(GravityBoxCore)
@testable import GravityBoxCore
#endif

extension FixtureContext {
    func runCoreLayoutSuite() throws {
        try NativeUIFixture.checkUpdateAssetDiscovery(in: state.appendingPathComponent("update-asset-discovery"))
        try NativeUIFixture.checkUpdateWebFirstPipeline(in: state.appendingPathComponent("update-web-first"))
        for (theme, appearance) in [("light",NSAppearance.Name.aqua),("dark",NSAppearance.Name.darkAqua)] {
            window.appearance = NSAppearance(named:appearance)
            for size in [NSSize(width:880,height:580),NSSize(width:960,height:640),NSSize(width:1100,height:760)] {
                window.setFrame(NSRect(origin:window.frame.origin,size:size),display:true)
                for page in 0..<6 {
                    assistant.selectPage(page); pump()
                    if page == 1 {
                        waitUntil(step: 0.01, description: "\(theme)-\(Int(size.width))x\(Int(size.height)) AccountsPage to settle \(accounts.count) cards") {
                            !assistant.accountListInFlight
                                && !assistant.accountListPendingRefetch
                                && assistant.accountsPage?.activeId == activeId
                                && assistant.accountsPage?.cardsStack.arrangedSubviews.count == accounts.count
                        }
                    } else if page == 2 {
                        waitUntil(step: 0.01, description: "\(theme)-\(Int(size.width))x\(Int(size.height)) UsagePage to finish loading") {
                            assistant.usagePage?.loading == false
                        }
                    } else if page == 3 {
                        waitUntil(step: 0.01, description: "\(theme)-\(Int(size.width))x\(Int(size.height)) InsightsPage to finish loading") {
                            assistant.insightsPage?.loading == false
                        }
                    }
                    window.contentView?.layoutSubtreeIfNeeded()
                    let name = "\(theme)-\(Int(size.width))x\(Int(size.height))-\(page).png"
                    try capture(window.contentView!,output.appendingPathComponent(name)); captures.append(name)
                    check(assistant.currentPage == page,"Navigation mismatch")
                    check(window.frame.width == size.width && (window.contentView?.fittingSize.width ?? 0) <= 880, "Page \(page) exceeds 880pt minimum window width")
                    if page == 0, size.width == 880, size.height == 580, let scroll = assistant.overview?.view as? NSScrollView, let document = scroll.documentView {
                        for card in [assistant.overview!.tokenMetricCard!, assistant.overview!.costMetricCard!, assistant.overview!.requestsMetricCard!] {
                            let rect = document.convert(card.bounds, from:card)
                            check(rect.minY >= scroll.contentView.bounds.minY-1 && rect.maxY <= scroll.contentView.bounds.maxY+1, "Minimum dashboard clips a metric card")
                        }
                    }
                    if page == 0, let ov = assistant.overview {
                        verifyOverviewHeaderGeometry(ov, context: "\(theme)-\(Int(size.width))x\(Int(size.height))")
                    }
                    if page == 1, let acc = assistant.accountsPage {
                        verifyAccountsCardsGeometry(acc, context: "\(theme)-\(Int(size.width))x\(Int(size.height))-expanded")
                    }
                    if page == 2 {
                        let usage = assistant.usagePage!
                        func labels(_ view:NSView)->[NSTextField] { (view as? NSTextField).map{[$0]} ?? view.subviews.flatMap{labels($0)} }
                        for targetName in ["gemini-3.8-flash-n", "gemini-3.8-flash-exp-a", "Claude Opus 5.5"] {
                            for label in labels(usage.donutLegendStack) where label.stringValue == targetName {
                                let width = (label.stringValue as NSString).size(withAttributes:[.font:label.font!]).width
                                check(label.bounds.width >= ceil(width), "Cost legend constrains model name \(targetName) at \(Int(size.width))pt width (\(label.bounds.width) < \(ceil(width)))")
                                check(label.bounds.height < 24, "Model label \(targetName) wrapped onto multiple lines at \(Int(size.width))pt width")
                            }
                        }
                        check(usage.costTitle.stringValue == "API费用估算" || usage.costTitle.stringValue == "今日费用估算" || usage.costTitle.stringValue == "API 费用估算","Title must remain API费用估算")
                        check(usage.statusSummary.stringValue.isEmpty && usage.footerBox.isHidden,"Partial pricing footer warning must stay hidden when all models are priced")
                        check(usage.donutLegendStack.fittingSize.width <= size.width-190,"Legend exceeds page")
                    }
                }
            }
            let policy = AccountPolicySheet(app:assistant,config:["strategy":"priority","monitored_model":"gemini","reserve_percentage":10,"candidate_min_percentage":30],saved:{})
            policy.show(in:window,onDismiss:{})
            policy.window.appearance = NSAppearance(named:appearance); pump()
            let policyMenuItems = policy.modelPopup.menu?.items ?? []
            check(policyMenuItems.filter { !$0.isSeparatorItem }.map(\.title) == ["全部主力模型","Gemini 全系（含 Argon）","Gemini（基础池）","Claude/GPT","Gemini Argon"], "Model popup must expose adaptive Pro options with base/combined disambiguation")
            check(policyMenuItems.count == 6 && policyMenuItems[2].isSeparatorItem, "Model popup must separate combined and single-pool sections")
            check(policy.monitoredSubLabel.stringValue == "仅监测基础 Gemini 共享池，Pro 套餐下不含独立计费的 Argon", "Initial monitored scope subtitle explains Pro base Gemini boundary")
            if let geminiAllIdx = policyMenuItems.firstIndex(where: { ($0.representedObject as? String) == "gemini_all" }) {
                policy.modelPopup.selectItem(at: geminiAllIdx)
                policy.monitoredScopeChanged()
                check(policy.monitoredSubLabel.stringValue == "同时盯住基础 Gemini 与独立 Argon 周配额，任一偏低即提示切换", "Changing monitored scope updates subtitle live")
            } else {
                check(false, "Expected gemini_all menu item")
            }
            if let geminiIdx = policyMenuItems.firstIndex(where: { ($0.representedObject as? String) == "gemini" }) {
                policy.modelPopup.selectItem(at: geminiIdx)
                policy.monitoredScopeChanged()
            }
            check(policy.strategyPopup.frame.width == policy.modelPopup.frame.width, "Policy popups must share uniform width")
            check(policy.modelPopup.frame.width >= 150 && policy.modelPopup.frame.width <= 195, "Pro policy popups must tightly fit longest option without 220pt bloat (got \(policy.modelPopup.frame.width))")
            check(policy.modelPopup.frame.width >= Design.fittedPopUpWidth(policy.modelPopup) - 0.5 && policy.strategyPopup.frame.width >= Design.fittedPopUpWidth(policy.strategyPopup) - 0.5, "Policy popups must never truncate longest option")
            check((policy.window.contentView?.frame.height ?? 999) < 395, "Policy sheet content height must hug content instead of 436pt excess gap (got \(policy.window.contentView?.frame.height ?? -1))")
            check(policy.fieldsCard.frame.height <= (groupStack(policy.fieldsCard)?.fittingSize.height ?? 0) + 34, "Policy fields card must not leave blank space below 候选准入下限 (cardH=\(policy.fieldsCard.frame.height), stackFitH=\(groupStack(policy.fieldsCard)?.fittingSize.height ?? 0))")
            var dynamicAccount = accounts[0]
            dynamicAccount["standaloneModels"] = [
                ["key":"argon","displayName":"Gemini 4 Argon","availability":"available","quotaState":"known","period":"weekly","remaining":0.008],
                ["key":"carbon","displayName":"Gemini 4 Carbon","availability":"disabled","quotaState":"not_reported","period":"weekly"],
                ["key":"xenon","displayName":"Gemini 4 Xenon","availability":"available","quotaState":"known","period":"weekly","remaining":0.85]
            ]
            assistant.cachedAccounts = [dynamicAccount]
            let dynamicPolicy = AccountPolicySheet(app:assistant,config:["strategy":"priority","monitored_model":"xenon","reserve_percentage":10,"candidate_min_percentage":30],saved:{})
            check((dynamicPolicy.modelPopup.menu?.items ?? []).filter { !$0.isSeparatorItem }.map(\.title) == ["全部主力模型","Gemini 全系模型","Gemini（基础池）","Claude/GPT","Gemini 4 Argon","Gemini 4 Xenon"], "Model popup must auto-detect active standalone models while omitting disabled ones")
            check(dynamicPolicy.modelPopup.selectedItem?.title == "Gemini 4 Xenon", "Model popup must select configured dynamic model")
            check(dynamicPolicy.monitoredSubLabel.stringValue == "仅监测当前账号独立的 Gemini 4 Xenon 配额池", "Dynamic standalone scope shows targeted subtitle")
            assistant.cachedAccounts = accounts
            for popup in [policy.strategyPopup, policy.modelPopup] {
                check(popup.focusRingType == .none && popup.cell?.focusRingType == NSFocusRingType.none, "Installed popup cell must not restore the square focus bezel")
                check(popup.cell is DesignPopUpCell, "PopUp buttons must use DesignPopUpCell so menus drop cleanly below the control")
                let origin = Design.popUpOrigin(below: popup)
                check(origin.x == 0 && origin.y == popup.bounds.maxY + 6, "Flipped popup origin must place menu 6pt below control bottom")
            }
            let unflippedProbe = NSView(frame: NSRect(x: 0, y: 0, width: 80, height: 28))
            check(Design.popUpOrigin(below: unflippedProbe) == NSPoint(x: 0, y: -6), "Unflipped anchor origin must place menu 6pt below control bottom")
            policy.window.makeFirstResponder(policy.strategyPopup); pump()
            try capture(policy.window.contentView!,output.appendingPathComponent("\(theme)-policy-popup-focused.png"))
            policy.window.makeFirstResponder(policy.reserve); pump()
            check(policy.reserve.currentEditor()?.alignment == .center, "Threshold editor changed number alignment")
            try capture(policy.window.contentView!,output.appendingPathComponent("\(theme)-policy-threshold-focused.png"))
            policy.window.makeFirstResponder(policy.candidate); pump()
            check(policy.candidate.currentEditor()?.alignment == .center, "Candidate editor changed number alignment")
            try capture(policy.window.contentView!,output.appendingPathComponent("\(theme)-policy-candidate-focused.png"))
            policy.cancel(); waitForSheetDetach(on: window, description: "AccountPolicySheet to detach")
            check(LiveStatus().oauthClientConfigured == false, "LiveStatus default oauthClientConfigured must be false")
            check(LiveStatus(["mode": "adaptive"]).oauthClientConfigured == false, "LiveStatus missing oauthClientConfigured must default to false")
            check(LiveStatus(["oauthClientConfigured": true]).oauthClientConfigured == true, "LiveStatus explicit oauthClientConfigured=true must parse")

            func findLabels(_ v: NSView) -> [NSTextField] { (v as? NSTextField).map { [$0] } ?? v.subviews.flatMap { findLabels($0) } }
            func verifyLabelNotTruncated(_ label: NSTextField, context: String) {
                check(label.lineBreakMode != .byTruncatingMiddle, "\(context) must not middle-truncate")
                if let cell = label.cell {
                    let needed = cell.cellSize(forBounds: NSRect(x: 0, y: 0, width: label.bounds.width, height: .greatestFiniteMagnitude))
                    check(label.bounds.height >= floor(needed.height) - 1, "\(context) height truncated (\(label.bounds.height) < \(needed.height))")
                }
            }

            // 1) 三卡管理账号模式（第一卡「保存当前账号」主操作 + 第二卡「导入账号」 + 第三卡「导出账号」，彻底移除 Google OAuth 登录按钮）
            let prevStatusForAdd = assistant.statusValue
            assistant.statusValue = LiveStatus(fixtureStatus)
            check(assistant.statusValue.oauthClientConfigured == false, "Fixture default status must treat oauthClientConfigured as false")
            let addSheet = AddAccountSheet(app: assistant, accountCount: 3, saved: {})
            addSheet.show(in: window, onDismiss: {})
            addSheet.window.appearance = NSAppearance(named: appearance)
            addSheet.window.contentView?.layoutSubtreeIfNeeded(); pump()
            let singleContent = addSheet.window.contentView!
            check(!allTextValues(singleContent).contains { $0.contains("Google 授权登录") || $0.contains("Sign in with Google") }, "AddAccountSheet must not render removed Google OAuth button")
            check(addSheet.currentButton.isDescendant(of: singleContent) && addSheet.currentButton.isEnabled, "Three-card AddAccountSheet must present enabled currentButton")
            check(addSheet.importJsonButton.isDescendant(of: singleContent) && addSheet.importJsonButton.isEnabled, "Three-card AddAccountSheet must present enabled importJsonButton")
            check(addSheet.exportButton.isDescendant(of: singleContent) && addSheet.exportButton.isEnabled, "Three-card AddAccountSheet must present enabled exportButton when accounts exist")
            check(addSheet.currentButton.bezelColor == Design.blue && addSheet.currentButton.keyEquivalent == "\r", "Three-card currentButton must be primary blue Return button")
            check(addSheet.currentButton.toolTip == nil && addSheet.importJsonButton.toolTip == nil && addSheet.exportButton.toolTip == nil && addSheet.cancelButton.toolTip == nil, "AddAccountSheet buttons must not set toolTip")
            check(addSheet.window.initialFirstResponder === addSheet.currentButton && addSheet.window.firstResponder === addSheet.currentButton, "Initial focus must land on currentButton")
            let singleZhHeight = singleContent.frame.height
            check(singleZhHeight > 280 && singleZhHeight < 415, "Three-card AddAccountSheet height must be compact (got \(singleZhHeight))")
            let singleLabels = findLabels(singleContent)
            check(singleLabels.contains { $0.stringValue == "当前 Antigravity 账号" }, "AddAccountSheet must show current account card title")
            check(singleLabels.contains { $0.stringValue == "导入账号" }, "AddAccountSheet must show JSON import card title")
            check(singleLabels.contains { $0.stringValue == "导出账号" }, "AddAccountSheet must show JSON export card title")
            if let subLbl = singleLabels.first(where: { $0.stringValue == "导入当前 Antigravity 登录账号" }) {
                verifyLabelNotTruncated(subLbl, context: "Three-card zh save subtitle")
            } else {
                check(false, "AddAccountSheet missing zh save subtitle")
            }
            if let importSubLbl = singleLabels.first(where: { $0.stringValue == "导入 JSON 备份与文件夹，或自动扫描其他工具的本机账号" }) {
                verifyLabelNotTruncated(importSubLbl, context: "Three-card zh import subtitle")
                check(importSubLbl.bounds.height <= 34, "Zh import subtitle must stay within 2 lines (got \(importSubLbl.bounds.height))")
            } else {
                check(false, "AddAccountSheet missing zh import subtitle")
            }
            if let exportSubLbl = singleLabels.first(where: { $0.stringValue == "将已保存的 3 个账号导出为 JSON 文件（含登录凭据，请妥善保管）" }) {
                verifyLabelNotTruncated(exportSubLbl, context: "Three-card zh export subtitle")
            } else {
                check(false, "AddAccountSheet missing zh export subtitle")
            }
            check(singleLabels.contains { $0.stringValue == "alex@example.invalid" }, "AddAccountSheet must show copyable current email")
            check(!allTextValues(singleContent).contains { $0.localizedCaseInsensitiveContains("Insiders") }, "AddAccountSheet must not mention Insiders")
            try capture(singleContent, output.appendingPathComponent("\(theme)-add-account.png"))

            // 展开 feedback 与 busy 状态：同时禁用三个卡片按钮且高度紧贴内容
            addSheet.status.stringValue = "正在从 JSON 导入账号…"
            addSheet.busy(true); pump()
            check(!addSheet.currentButton.isEnabled && !addSheet.importJsonButton.isEnabled && !addSheet.exportButton.isEnabled, "Busy state must disable currentButton, importJsonButton, and exportButton")
            let singleBusyHeight = singleContent.frame.height
            check(singleBusyHeight > singleZhHeight + 8 && singleBusyHeight < 455, "Expanded feedback height must hug content (got \(singleBusyHeight))")
            addSheet.status.stringValue = ""
            addSheet.busy(false); pump()
            check(addSheet.currentButton.isEnabled && addSheet.importJsonButton.isEnabled && addSheet.exportButton.isEnabled, "Clearing busy state must re-enable all card buttons")
            check(abs(singleContent.frame.height - singleZhHeight) <= 1, "Collapsing feedback must restore compact three-card height")

            // 中英文热切换：三卡文案与按钮全部更新且高度自适应不截断
            L10n.shared.setLanguage("en", notify: true); pump()
            addSheet.window.contentView?.layoutSubtreeIfNeeded()
            let singleEnLabels = findLabels(singleContent)
            check(singleEnLabels.contains { $0.stringValue == "Current Antigravity Account" }, "English hot-switch must update card 1 title")
            check(singleEnLabels.contains { $0.stringValue == "Import Accounts" }, "English hot-switch must update card 2 title")
            check(singleEnLabels.contains { $0.stringValue == "Export Accounts" }, "English hot-switch must update card 3 title")
            check(addSheet.currentButton.title == "Save Current Account" && addSheet.importJsonButton.title == "Import" && addSheet.exportButton.title == "Export File…" && addSheet.cancelButton.title == "Cancel", "English hot-switch must update card and footer buttons")
            let enImportMenuTitles = addSheet.buildImportMenu().items.filter { !$0.isSeparatorItem }.map(\.title)
            check(enImportMenuTitles == ["Choose Files or Folder…", "Auto-Scan Local Paths…"], "Import pull-down menu must expose English file/folder and auto-scan items (got \(enImportMenuTitles))")
            if let enSub = singleEnLabels.first(where: { $0.stringValue == "Import active Antigravity sign-in session" }) {
                verifyLabelNotTruncated(enSub, context: "Three-card en save subtitle")
            } else {
                check(false, "English hot-switch missing card 1 subtitle")
            }
            if let enImportSub = singleEnLabels.first(where: { $0.stringValue == "Import JSON backups or folders, or auto-scan other local tools" }) {
                verifyLabelNotTruncated(enImportSub, context: "Three-card en import subtitle")
                check(enImportSub.bounds.height <= 34, "En import subtitle must stay within 2 lines (got \(enImportSub.bounds.height))")
            } else {
                check(false, "English hot-switch missing card 2 subtitle")
            }
            if let enExportSub = singleEnLabels.first(where: { $0.stringValue == "Export 3 saved account(s) as a JSON file (includes credentials; store securely)" }) {
                verifyLabelNotTruncated(enExportSub, context: "Three-card en export subtitle")
            } else {
                check(false, "English hot-switch missing card 3 subtitle")
            }
            check(singleContent.frame.height < 425, "Three-card English sheet height must remain compact (got \(singleContent.frame.height))")
            L10n.shared.setLanguage("zh-Hans", notify: true); pump()
            addSheet.dismiss(); waitForSheetDetach(on: window, description: "AddAccountSheet to detach")

            // 2) 0 账号时导出按钮自动禁用；同时验证导入与导出控制流
            let emptyManageSheet = AddAccountSheet(app: assistant, accountCount: 0, saved: {})
            check(!emptyManageSheet.exportButton.isEnabled, "Export button must be disabled when 0 accounts are saved")
            emptyManageSheet.busy(false)
            check(!emptyManageSheet.exportButton.isEnabled, "Clearing busy state must keep export button disabled when 0 accounts are saved")

            var oauthStatusRaw = fixtureStatus
            oauthStatusRaw["oauthClientConfigured"] = true
            let withOAuthStatus = LiveStatus(oauthStatusRaw)
            let mergedWithoutOAuthField = assistant.mergeStatusSnapshot(["mode": "connected"], previous: withOAuthStatus)
            check(mergedWithoutOAuthField.oauthClientConfigured == true, "mergeStatusSnapshot must preserve oauthClientConfigured when omitted from partial status payloads")
            assistant.statusValue = withOAuthStatus
            var importSavedCallbackFired = false
            var expiredNoticeCaptured: (String, String)? = nil
            let oauthSheet = AddAccountSheet(app: assistant, accountCount: 3, saved: { importSavedCallbackFired = true })
            oauthSheet.show(in: window, onDismiss: {})
            oauthSheet.window.appearance = NSAppearance(named: appearance)
            oauthSheet.window.contentView?.layoutSubtreeIfNeeded(); pump()
            let oauthContent = oauthSheet.window.contentView!
            check(oauthSheet.currentButton.isDescendant(of: oauthContent) && oauthSheet.importJsonButton.isDescendant(of: oauthContent) && oauthSheet.exportButton.isDescendant(of: oauthContent), "AddAccountSheet must keep three-card layout regardless of oauthClientConfigured")
            check(!allTextValues(oauthContent).contains { $0.contains("Google 授权登录") || $0.contains("Sign in with Google") }, "AddAccountSheet must never show removed Google OAuth button")
            let prevFixtureReplyForImport = assistant.bridge.fixtureReply
            var exportedPayloadFromSheet: [String: Any]? = nil
            assistant.bridge.fixtureReply = { payload in
                if (payload["command"] as? String) == "account_import_json" {
                    return ["ok": true, "imported": 2, "updated": 1, "skipped": [["source": "bad.json", "reason": "缺少有效的 refresh_token"]], "expiredWithoutRefreshConfig": 1]
                }
                if (payload["command"] as? String) == "account_export_backup" {
                    exportedPayloadFromSheet = payload
                    return ["ok": true, "path": payload["path"] as? String ?? "", "count": 3]
                }
                return prevFixtureReplyForImport?(payload) ?? ["ok": true]
            }
            oauthSheet.filePickerHook = { [URL(fileURLWithPath: "/tmp/mock-accounts-backup.json")] }
            oauthSheet.expiredNoticeHook = { title, body in expiredNoticeCaptured = (title, body) }
            oauthSheet.importFromJson(); pump()
            check(importSavedCallbackFired, "Successful JSON import must trigger saved callback")
            check(expiredNoticeCaptured?.0 == "部分导入账号的短期凭据已过期" && (expiredNoticeCaptured?.1.contains("1 个账号") == true), "JSON import with expiredWithoutRefreshConfig > 0 must surface expired credential notice")

            let exportSheet = AddAccountSheet(app: assistant, accountCount: 3, saved: {})
            exportSheet.show(in: window, onDismiss: {})
            exportSheet.exportConfirmHook = { true }
            exportSheet.exportSavePanelHook = { defaultName in
                check(defaultName.hasPrefix("gravitybox-accounts-backup-") && defaultName.hasSuffix(".json"), "Export accounts default filename must match gravitybox-accounts-backup-YYYYMMDD.json")
                return URL(fileURLWithPath: "/tmp/\(defaultName)")
            }
            exportSheet.exportAccounts(); pump()
            check((exportedPayloadFromSheet?["confirmed"] as? Bool) == true && (exportedPayloadFromSheet?["path"] as? String)?.hasPrefix("/tmp/gravitybox-accounts-backup-") == true, "Export accounts inside Manage Accounts sheet must send account_export_backup with confirmed: true")
            exportSheet.dismiss(); waitForSheetDetach(on: window, description: "Export AddAccountSheet to detach")

            // Selective export picker + accountIds payload verification
            let selectiveAccounts: [[String: Any]] = [
                ["id": "acc-sel-1", "email": "alpha@example.test", "name": "Alpha"],
                ["id": "acc-sel-2", "email": "beta@example.test", "name": "Beta"],
                ["id": "acc-sel-3", "email": "gamma@example.test", "name": "Gamma"]
            ]
            let selectiveSheet = AddAccountSheet(app: assistant, accountCount: selectiveAccounts.count, accounts: selectiveAccounts, saved: {})
            let exportOptions = selectiveSheet.resolvedExportOptions()
            check(exportOptions.map(\.id) == ["acc-sel-1", "acc-sel-2", "acc-sel-3"], "resolvedExportOptions must preserve provided accounts in order")
            let pickerView = ExportAccountPickerView(options: exportOptions)
            check(pickerView.selectedIds == ["acc-sel-1", "acc-sel-2", "acc-sel-3"], "ExportAccountPickerView must select all accounts by default")
            pickerView.selectNoneClicked()
            check(pickerView.selectedIds.isEmpty, "ExportAccountPickerView Clear must deselect all accounts")
            pickerView.setSelected(true, forId: "acc-sel-2")
            check(pickerView.selectedIds == ["acc-sel-2"], "ExportAccountPickerView must allow toggling individual accounts")
            // English header must not truncate the (10/10) selection count
            L10n.shared.setLanguage("en", notify: false)
            let tenOptions = (1...10).map { ExportAccountOption(id: "acc-en-\($0)", title: "user\($0)@example.test", tooltip: "user\($0)@example.test") }
            let enPicker = ExportAccountPickerView(options: tenOptions)
            check(enPicker.summaryLabel.stringValue.contains("(10/10)"), "English ExportAccountPickerView summary must include (10/10) count")
            check(enPicker.summaryLabel.fittingSize.width <= enPicker.summaryLabel.frame.width + 1, "English ExportAccountPickerView summary must fit without truncating count (fit=\(enPicker.summaryLabel.fittingSize.width), frame=\(enPicker.summaryLabel.frame.width))")
            L10n.shared.setLanguage("zh-Hans", notify: false)
            // Privacy mask must protect both title and tooltip in export picker options
            let prevPrivacyMaskForExport = assistant.configuration.value.privacyMaskAccounts
            assistant.configuration.value.privacyMaskAccounts = true
            let maskedExportOptions = selectiveSheet.resolvedExportOptions()
            check(maskedExportOptions.allSatisfy { !$0.title.contains("alpha@example.test") && !$0.tooltip.contains("alpha@example.test") && !$0.title.contains("beta@example.test") && !$0.tooltip.contains("beta@example.test") }, "Export picker options must mask raw emails in both title and tooltip when privacy mask is enabled")
            assistant.configuration.value.privacyMaskAccounts = prevPrivacyMaskForExport
            exportedPayloadFromSheet = nil
            selectiveSheet.show(in: window, onDismiss: {})
            selectiveSheet.exportSelectionHook = { opts in
                check(opts.count == 3, "exportSelectionHook must receive all exportable options")
                return ["acc-sel-2"]
            }
            selectiveSheet.exportSavePanelHook = { defaultName in
                URL(fileURLWithPath: "/tmp/\(defaultName)")
            }
            selectiveSheet.exportAccounts(); pump()
            assistant.bridge.fixtureReply = prevFixtureReplyForImport
            let sentAccountIds = exportedPayloadFromSheet?["accountIds"] as? [String]
            check(sentAccountIds == ["acc-sel-2"], "Selective account export must include chosen accountIds in account_export_backup payload")
            selectiveSheet.dismiss(); waitForSheetDetach(on: window, description: "Selective export AddAccountSheet to detach")
            assistant.statusValue = prevStatusForAdd
            let logSheet = UsageLogController(app:assistant,period:"today")
            logSheet.show(in:window,onDismiss:{})
            logSheet.sheet.appearance = NSAppearance(named:appearance); pump()
            check(logSheet.refreshButton.title == "刷新" && logSheet.exportButton.title == "导出…", "UsageLogController must unify refresh and export buttons")
            logSheet.sheet.makeFirstResponder(logSheet.pageNumber); pump()
            check(logSheet.pageNumber.currentEditor()?.alignment == .center, "Page number editor must stay centered")
            logSheet.sheet.makeFirstResponder(nil); pump()
            try capture(logSheet.sheet.contentView!,output.appendingPathComponent("\(theme)-usage-log.png"))
            logSheet.closeSheet(); waitForSheetDetach(on: window, description: "UsageLogController to detach")
            assistant.selectPage(4); pump()
            let maintSheet = assistant.preferencesController?.maintenanceSheet ?? MaintenanceSheetController(app: assistant)
            maintSheet.sheet.appearance = NSAppearance(named: appearance)
            maintSheet.cachePage.fetch(force: true); pump()
            waitUntil(step: 0.01, description: "maintSheet initial scan to complete") { !maintSheet.cachePage.busy }
            maintSheet.sheet.contentView?.layoutSubtreeIfNeeded(); pump()
            check(maintSheet.sheet.frame.width == MaintenanceSheetController.sheetWidth, "Maintenance sheet must use compact 620pt width")
            check(maintSheet.cachePage.retentionPopup.itemTitles == ["清理 7 天前", "清理 30 天前", "清理全部非活跃"], "Maintenance sheet must expose 3 inline retention window choices")
            check(maintSheet.cachePage.retentionPopup.fittingSize.width <= 126 && maintSheet.cachePage.retentionPopup.fittingSize.width >= Design.fittedPopUpWidth(maintSheet.cachePage.retentionPopup) - 0.5, "Maintenance retentionPopup must tightly fit longest option without excess width (got \(maintSheet.cachePage.retentionPopup.fittingSize.width), expected ~\(Design.fittedPopUpWidth(maintSheet.cachePage.retentionPopup)))")
            check(maintSheet.cachePage.historySubtitleLabel.stringValue.contains("保留近 7 天"), "Maintenance 7d retention must disclose 7-day preservation: \(maintSheet.cachePage.historySubtitleLabel.stringValue)")
            maintSheet.cachePage.retentionPopup.selectItem(at: 1)
            maintSheet.cachePage.retentionWindowChanged(); pump()
            waitUntil(step: 0.01, description: "maintSheet 30d retention scan to complete") { !maintSheet.cachePage.busy }
            maintSheet.sheet.contentView?.layoutSubtreeIfNeeded()
            check(maintSheet.cachePage.historySubtitleLabel.stringValue.contains("保留近 30 天"), "Maintenance 30d retention must dynamically disclose 30-day preservation: \(maintSheet.cachePage.historySubtitleLabel.stringValue)")
            maintSheet.cachePage.retentionPopup.selectItem(at: 2)
            maintSheet.cachePage.retentionWindowChanged(); pump()
            waitUntil(step: 0.01, description: "maintSheet 0d retention scan to complete") { !maintSheet.cachePage.busy }
            maintSheet.sheet.contentView?.layoutSubtreeIfNeeded()
            check(maintSheet.cachePage.historySubtitleLabel.stringValue.contains("清理所有非活跃对话"), "Maintenance 0d retention must dynamically explain all inactive cleanup: \(maintSheet.cachePage.historySubtitleLabel.stringValue)")
            let zeroDayNatW = (maintSheet.cachePage.historySubtitleLabel.stringValue as NSString).size(withAttributes: [.font: maintSheet.cachePage.historySubtitleLabel.font!]).width
            check(maintSheet.cachePage.historySubtitleLabel.bounds.width + 1.5 >= floor(zeroDayNatW), "Maintenance 0d historySubtitleLabel must not truncate (\(maintSheet.cachePage.historySubtitleLabel.stringValue)): \(maintSheet.cachePage.historySubtitleLabel.bounds.width) < \(zeroDayNatW)")
            maintSheet.cachePage.retentionPopup.selectItem(at: 0)
            maintSheet.cachePage.retentionWindowChanged(); pump()
            waitUntil(step: 0.01, description: "maintSheet 7d restore scan to complete") { !maintSheet.cachePage.busy }
            maintSheet.sheet.contentView?.layoutSubtreeIfNeeded()
            check(maintSheet.cachePage.runtimeCacheSwitch.state == .on && maintSheet.cachePage.historyLogsSwitch.state == .off, "Maintenance default switches must enable runtime cache and keep history logs off")
            check(maintSheet.cachePage.selectedScopes == ["runtime_cache"], "Maintenance default selectedScopes must contain runtime_cache only")
            check(maintSheet.cachePage.clearButton.isEnabled && maintSheet.cachePage.clearButton.title == "一键清理", "Maintenance primary CTA must display 一键清理")
            check(!maintSheet.cachePage.restoreLatestButton.isHidden && maintSheet.cachePage.restoreLatestButton.title == "撤回上次清理", "Maintenance footer card must expose single-click 撤回上次清理 when restorable snapshot exists")
            check(!maintSheet.cachePage.sheetDoneButton.isHidden && maintSheet.cachePage.sheetDoneButton.title == "完成", "Maintenance sheet must display 完成 button")
            check(maintSheet.cachePage.clearButton.bezelColor == Design.blue && maintSheet.cachePage.restoreLatestButton.bezelColor == nil && maintSheet.cachePage.sheetDoneButton.bezelColor == nil, "Maintenance modal must keep only 立即清理 as solid primary blue CTA")
            check(maintSheet.cachePage.sheetDoneButton.frame.minY < maintSheet.cachePage.view.frame.minY, "Maintenance 完成 button must sit in pinned bottom footer below card area")
            check(maintSheet.cachePage.sheetDoneButton.frame.maxX >= maintSheet.cachePage.clearButton.frame.minX, "Maintenance 完成 button must align at bottom-right")
            for maintLbl in [maintSheet.cachePage.reclaimableTitleLabel, maintSheet.cachePage.reclaimableValueLabel, maintSheet.cachePage.heroSubtitleLabel, maintSheet.cachePage.safeLegendLabel, maintSheet.cachePage.statefulLegendLabel, maintSheet.cachePage.protectedLegendLabel, maintSheet.cachePage.runtimeTitleLabel, maintSheet.cachePage.runtimeSubtitleLabel, maintSheet.cachePage.historyTitleLabel, maintSheet.cachePage.historySubtitleLabel, maintSheet.cachePage.recoveryTitleLabel, maintSheet.cachePage.recoverySubtitleLabel] where !maintLbl.isHidden && !maintLbl.stringValue.isEmpty {
                let natW = (maintLbl.stringValue as NSString).size(withAttributes: [.font: maintLbl.font!]).width
                check(maintLbl.bounds.width + 1.5 >= floor(natW), "Maintenance label must not truncate (\(maintLbl.stringValue)): \(maintLbl.bounds.width) < \(natW)")
            }
            try capture(maintSheet.sheet.contentView!, output.appendingPathComponent("\(theme)-maintenance-sheet.png"))
            maintSheet.closeSheet(); pump()
            let allAccounts = accounts
            accounts = [allAccounts[2]]; activeId = "c"; assistant.activeAccountId = "c"; assistant.cachedAccounts = accounts
            window.setFrame(NSRect(origin:window.frame.origin,size:NSSize(width:880,height:580)),display:true)
            assistant.selectPage(1); pump()
            assistant.accountsPage?.fetch()
            waitUntil(step: 0.01, description: "AccountsPage activeId to sync to c") {
                !assistant.accountListInFlight
                    && !assistant.accountListPendingRefetch
                    && assistant.accountsPage?.activeId == "c"
                    && assistant.accountsPage?.cardsStack.arrangedSubviews.count == 1
            }
            func quotaBars(_ view:NSView)->[QuotaBarView] { (view as? QuotaBarView).map{[$0]} ?? view.subviews.flatMap{quotaBars($0)} }
            let modelBars = quotaBars(window.contentView!).filter{$0.titleLabel.stringValue.contains("模型配额")}
            check(modelBars.count == 2 && modelBars.allSatisfy{$0.percentageKnown && $0.percentage == 100}, "FREE model quota must render known on both account rows")
            for bar in modelBars where !bar.resetLabel.stringValue.isEmpty {
                let naturalW = (bar.resetLabel.stringValue as NSString).size(withAttributes: [.font: bar.resetLabel.font!]).width
                check(bar.resetLabel.bounds.width + 1.0 >= floor(naturalW), "Model quota resetLabel (\(bar.resetLabel.stringValue)) must not truncate at 880pt minimum width (\(bar.resetLabel.bounds.width) < \(naturalW))")
            }
            check(assistant.accountsPage?.activeId == "c", "AccountsPage must preserve configured activeId when liveAccountEmail is not in saved accounts")
            try capture(window.contentView!,output.appendingPathComponent("\(theme)-free-model-quota.png"))
            let freeMenuPanel = MenuPanelController(app: assistant)
            let freeHost = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
            freeHost.appearance = NSAppearance(named: appearance)
            freeHost.contentViewController = freeMenuPanel
            freeMenuPanel.panelWillOpen(); freeMenuPanel.selectTab(1, persist: false); pump()
            freeHost.setContentSize(freeMenuPanel.preferredContentSize); freeHost.contentView?.layoutSubtreeIfNeeded(); pump()
            check(freeMenuPanel.selectedTab == 1 && !freeMenuPanel.quotaRoot.isHidden && freeMenuPanel.usageRoot.isHidden, "FREE menu panel must stay on visible Quota tab when captured")
            check(freeMenuPanel.quotaEmailLabel.stringValue == "charlie@example.invalid", "Full email lost on MenuPanelController")
            check(freeMenuPanel.quotaGemini5h.titleLabel.stringValue == "模型配额" && freeMenuPanel.quotaGemini5h.valueLabel.stringValue == "100%", "Menu must show FREE model quota")
            check(freeMenuPanel.quotaClaude5h.resetLabel.stringValue.contains("6天23小时"), "Menu must preserve the real long model reset")
            try capture(freeHost.contentView!,output.appendingPathComponent("\(theme)-free-model-menu.png"))
            freeHost.orderOut(nil)
            waitUntil(step: 0.01, description: "freeMenuPanel account_list requests to settle before restoring 3 accounts") {
                !assistant.accountListInFlight && !assistant.accountListPendingRefetch
            }
            accounts = allAccounts; activeId = "a"; assistant.activeAccountId = "a"; assistant.cachedAccounts = accounts
            assistant.accountsPage?.fetch()
            waitUntil(step: 0.01, description: "AccountsPage to restore all 3 accounts and activeId a") {
                !assistant.accountListInFlight
                    && !assistant.accountListPendingRefetch
                    && assistant.accountsPage?.activeId == "a"
                    && assistant.accountsPage?.cardsStack.arrangedSubviews.count == 3
            }
        }
        assistant.accountsPage!.fetch(); pump()
        waitUntil(step: 0.01, description: "AccountsPage initial 3 cards before countdown tick") {
            !assistant.accountListInFlight
                && !assistant.accountListPendingRefetch
                && assistant.accountsPage?.cardsStack.arrangedSubviews.count == 3
        }
        let initialCards = assistant.accountsPage!.cardsStack.arrangedSubviews
        check(initialCards.count == 3, "Expected 3 account cards before countdown tick")
        accounts[0]["geminiFiveHourResetCountdown"] = "1小时59分后重置"
        assistant.accountsPage!.fetch(); pump()
        waitUntil(step: 0.01, description: "AccountsPage countdown tick fetch to settle") {
            !assistant.accountListInFlight && !assistant.accountListPendingRefetch
        }
        let updatedCards = assistant.accountsPage!.cardsStack.arrangedSubviews
        check(updatedCards.count == initialCards.count && zip(initialCards, updatedCards).allSatisfy { $0 === $1 }, "Countdown tick must update account cards in place without rebuilding card views")
        assistant.preferencesController?.showMaintenanceSheet(); pump()
        let liveCache = assistant.cachePage!
        let initialScopeRows = liveCache.scopeStack.arrangedSubviews
        liveCache.fetch(force: true); pump()
        waitUntil(step: 0.01, description: "liveCache scan to settle") { !liveCache.busy }
        let updatedScopeRows = liveCache.scopeStack.arrangedSubviews
        check(updatedScopeRows.count == 3 && zip(initialScopeRows, updatedScopeRows).allSatisfy { $0 === $1 }, "3-card CachePage must retain fixed 2-switch scope views across scans without rebuilding")
        let baseSelectedBytes = liveCache.selectedReclaimableBytes
        let baseConfirmBody = liveCache.buildRunningClearConfirmationBody()
        check(baseConfirmBody.contains("4") && (baseConfirmBody.contains("3,842") || baseConfirmBody.contains("3842")), "Stage-2 running confirmation must dynamically disclose selected category and file counts: \(baseConfirmBody)")
        liveCache.runtimeInfoButton.performClick(nil); pump()
        check(liveCache.activePopoverKind == .runtime && liveCache.detailPopover?.behavior == .transient && liveCache.runtimeInfoButton.isActivePopover, "Clicking runtimeInfoButton must open transient runtime NSPopover")
        let rtPopTexts = allTextValues(liveCache.detailPopover!.contentViewController!.view)
        check(rtPopTexts.contains("应用运行缓存明细") && rtPopTexts.contains("网络与静态资源缓存") && rtPopTexts.contains("浏览器沙箱加速缓存"), "Runtime popover must render itemized cache titles: \(rtPopTexts)")
        liveCache.legendProtectedTrigger.performClick(nil); pump()
        check(liveCache.activePopoverKind == .protected && !liveCache.runtimeInfoButton.isActivePopover && liveCache.legendProtectedTrigger.isActivePopover, "Clicking protected legend must replace runtime popover with protected popover")
        let protPopTexts = allTextValues(liveCache.detailPopover!.contentViewController!.view)
        check(protPopTexts.contains("受自动保护的核心数据") && protPopTexts.contains("永不触碰") && protPopTexts.contains("工作区与核心账号凭据") && protPopTexts.contains("Agent 历史对话与上下文库"), "Protected popover must render positive core-data inventory: \(protPopTexts)")
        liveCache.historyInfoButton.performClick(nil); pump()
        check(liveCache.activePopoverKind == .history && liveCache.historyInfoButton.isActivePopover, "Clicking historyInfoButton must open history logs popover")
        let histPopTexts = allTextValues(liveCache.detailPopover!.contentViewController!.view)
        check(histPopTexts.contains { $0.contains("后台运行日志明细") } && histPopTexts.contains("历史子智能体轨迹库") && histPopTexts.contains { $0.contains("账单保护") }, "History popover must disclose subagent DBs and billing archive guard: \(histPopTexts)")
        liveCache.recoveryTriggerView.performClick(nil); pump()
        check(liveCache.activePopoverKind == .snapshot && liveCache.recoveryTriggerView.isActivePopover, "Clicking recoveryTriggerView with restorable snapshot must open snapshot audit popover")
        let snapPopTexts = allTextValues(liveCache.detailPopover!.contentViewController!.view)
        check(snapPopTexts.contains("上次清理快照清单") && snapPopTexts.contains("网络与静态资源缓存") && snapPopTexts.contains { $0.contains("3,180") || $0.contains("3180") }, "Snapshot popover must disclose staged file count and item titles: \(snapPopTexts)")
        liveCache.recoveryTriggerView.performClick(nil); pump()
        check(liveCache.activePopoverKind == nil && liveCache.detailPopover == nil, "Clicking same trigger again must toggle popover closed")
        liveCache.historyLogsSwitch.state = .on
        liveCache.historyScopeToggled()
        let combinedConfirmBody = liveCache.buildRunningClearConfirmationBody()
        check(liveCache.selectedScopes == ["runtime_cache", "history_logs"] && liveCache.selectedReclaimableBytes > baseSelectedBytes && combinedConfirmBody.contains("6") && (combinedConfirmBody.contains("4,964") || combinedConfirmBody.contains("4964")), "Toggling historyLogsSwitch on must dynamically add history_logs scope, Hero bytes, and confirmation counts")
        liveCache.historyLogsSwitch.state = .off
        liveCache.historyScopeToggled()
        check(liveCache.selectedScopes == ["runtime_cache"] && liveCache.selectedReclaimableBytes == baseSelectedBytes, "Toggling historyLogsSwitch off must restore runtime_cache-only Hero bytes")
        assistant.preferencesController?.maintenanceSheet?.closeSheet(); waitForSheetDetach(on: window, description: "MaintenanceSheetController to detach")

        // Verify three-tab MenuPanelController (用量｜配额｜账号)
        let menuPanel = assistant.ensureMenuPanelController()
        let panelHost = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
        panelHost.contentViewController = menuPanel
        for (theme, appearance) in [("light", NSAppearance.Name.aqua), ("dark", NSAppearance.Name.darkAqua)] {
            panelHost.appearance = NSAppearance(named: appearance)
            menuPanel.selectTab(0, persist: false); menuPanel.panelWillOpen(); pump()
            panelHost.setContentSize(menuPanel.preferredContentSize); panelHost.contentView?.layoutSubtreeIfNeeded(); pump()
            check(menuPanel.brandLabel.superview?.superview?.superview?.frame.maxY == menuPanel.view.bounds.height, "Header bar must stay pinned to the top edge on Usage tab")
            try capture(panelHost.contentView!, output.appendingPathComponent("\(theme)-menu-panel-usage.png"))
            menuPanel.selectTab(1, persist: false); pump()
            panelHost.setContentSize(menuPanel.preferredContentSize); panelHost.contentView?.layoutSubtreeIfNeeded(); pump()
            check(menuPanel.brandLabel.superview?.superview?.superview?.frame.maxY == menuPanel.view.bounds.height, "Header bar must stay pinned to the top edge on Quota tab")
            try capture(panelHost.contentView!, output.appendingPathComponent("\(theme)-menu-panel-quota.png"))
            menuPanel.selectTab(2, persist: false); pump()
            panelHost.setContentSize(menuPanel.preferredContentSize); panelHost.contentView?.layoutSubtreeIfNeeded(); pump()
            check(menuPanel.brandLabel.superview?.superview?.superview?.frame.maxY == menuPanel.view.bounds.height, "Header bar must stay pinned to the top edge on Accounts tab")
            try capture(panelHost.contentView!, output.appendingPathComponent("\(theme)-menu-panel-accounts.png"))
        }
        menuPanel.selectTab(0, persist: false); menuPanel.panelWillOpen(); pump()
        let multiModelHeight = menuPanel.preferredContentSize.height
        check(menuPanel.selectedTab == 0, "Menu panel must default to Usage tab (0)")
        // R-12 + P2-13: Verify seasonal annual dot visibility, 18x18pt hit target, and tooltip in Dec/Jan seasonal window
        do {
            func findSeasonalAnnualDot(_ v: NSView) -> NSButton? {
                if let b = v as? NSButton {
                    let lbl = b.accessibilityLabel() ?? ""
                    if lbl.contains("年度回顾") || lbl.contains("Replay") { return b }
                }
                for sub in v.subviews {
                    if let hit = findSeasonalAnnualDot(sub) { return hit }
                }
                return nil
            }
            let cal = Calendar.current
            let now = Date()
            let m = cal.component(.month, from: now)
            let d = cal.component(.day, from: now)
            if m == 12 || (m == 1 && d <= 20) {
                UserDefaults.standard.removeObject(forKey: "gravitybox.annualReportSeenYear")
                UserDefaults.standard.removeObject(forKey: "gravitybox.annualReportDismissedYear")
                menuPanel.panelWillOpen(); pump()
                if let dot = findSeasonalAnnualDot(menuPanel.view) {
                    check(!dot.isHidden, "R-12: MenuPanelController seasonalAnnualDot must be visible when annualReportEntryEnabled is true in seasonal window")
                    check(dot.frame.width >= 18 && dot.frame.height >= 18, "P2-13: seasonalAnnualDot hit area must be at least 18x18pt, got \(dot.frame.size)")
                    check(dot.toolTip == nil, "MenuPanelController must honor global tooltip cleanup contract on seasonalAnnualDot")
                } else {
                    check(false, "R-12: MenuPanelController must expose seasonalAnnualDot in seasonal window")
                }
            }
        }
        check(menuPanel.usageFooterLabel.stringValue.hasPrefix("更新于 "), "Menu usage footer must use concise 更新于 timestamp")
        check(menuPanel.usageFooterLabel.superview === menuPanel.usageRoot, "Menu usage footer must reside directly in usageRoot, outside modelsCard")
        check(menuPanel.tokensTile.valueLabel.stringValue == "98.2M", "Menu usage tab must match Usage KPI tokens")
        check(menuPanel.requestsTile.valueLabel.stringValue == "756", "Menu usage tab must match Usage KPI requests")
        check(menuPanel.costTile.valueLabel.stringValue == "$23.78", "Menu usage tab must match Usage KPI cost")
        check(menuPanel.tokensTile.toolTip == nil, "Tokens tile must not have tooltip per requirement")
        let metricTiles = [menuPanel.tokensTile, menuPanel.requestsTile, menuPanel.costTile, menuPanel.cacheTile]
        for tile in metricTiles {
            check(tile.iconView.superview == nil, "\(tile.metricKey) tile must omit decorative icon to match clean Apple KPI typography")
            check(tile.frame.height >= 54 && tile.frame.height <= 56, "\(tile.metricKey) tile must maintain 54~56pt compact height")
            check(tile.accessibilityRole() == .group, "\(tile.metricKey) tile must be a read-only group, not interactive button")
            check(!((tile as AnyObject) is NSControl), "\(tile.metricKey) tile must not inherit from NSControl")
            check(tile.titleLabel.font?.pointSize == 11.5, "\(tile.metricKey) tile title font must be 11.5pt")
            check(tile.valueLabel.font?.pointSize == 20, "\(tile.metricKey) tile value font must be 20pt")
            func subviewsRecursive(_ v: NSView) -> [NSView] { [v] + v.subviews.flatMap { subviewsRecursive($0) } }
            let allSubviews = subviewsRecursive(tile)
            check(allSubviews.filter { $0 is NSImageView }.isEmpty, "\(tile.metricKey) tile must contain no decorative icon or chevron arrow")
            let visibleTextFields = allSubviews.compactMap { $0 as? NSTextField }.filter { !$0.isHidden && !($0.superview?.isHidden ?? false) }
            check(visibleTextFields.count == 2 && tile.statusBadge.isHidden, "\(tile.metricKey) tile must contain only title and value visible labels when status badge is hidden")
        }
        panelHost.appearance = NSAppearance(named: .aqua); panelHost.contentView?.layoutSubtreeIfNeeded(); pump()
        check(menuPanel.contentScroll.contentView.frame.width == MenuPanelController.panelWidth && (menuPanel.contentScroll.verticalScroller?.frame.width ?? 0) == 0, "Menu panel content must never reserve a scroller gutter or squeeze content width")
        menuPanel.selectChartDimension(.requests, persist: false)
        check(menuPanel.trendChart.dimension == .requests, "Menu trend chart must support switching to requests dimension")
        menuPanel.selectChartDimension(.tokens, persist: false)
        let baselineUsageFitHeight = menuPanel.usageRoot.fittingSize.height
        let samplePt = menuPanel.trendChart.convert(NSPoint(x: 60, y: 40), to: nil)
        let hoverEvent = NSEvent.mouseEvent(with: .mouseMoved, location: samplePt, modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)!
        menuPanel.trendChart.mouseMoved(with: hoverEvent)
        check(menuPanel.trendChart.toolTip == nil, "Menu trend chart must not have hover tooltip per requirement")
        check(menuPanel.trendCoverageLabel.alphaValue == 1.0, "Trend coverage label must be visible on hover")
        check(menuPanel.usageRoot.fittingSize.height == baselineUsageFitHeight, "Menu usage view fitting height must remain stable on trend hover without jitter")
        menuPanel.trendChart.resetHoverState()
        check(menuPanel.trendCoverageLabel.alphaValue == 0.0, "Trend coverage label must be hidden when hover resets")
        check(menuPanel.usageRoot.fittingSize.height == baselineUsageFitHeight, "Menu usage view fitting height must remain stable after hover reset")
        check(!menuPanel.toggleModelsButton.isHidden && menuPanel.toggleModelsButton.title.contains("展开其余 1 个模型"), "Menu model list must default to top 3 and offer inline expansion")
        let firstThreeModels = Array(menuPanel.modelsListStack.arrangedSubviews.prefix(3))
        menuPanel.toggleAllModelsPressed()
        check(menuPanel.showAllModels && menuPanel.toggleModelsButton.title.contains("收起"), "Menu model list must expand all models in place")
        check(zip(firstThreeModels, menuPanel.modelsListStack.arrangedSubviews.prefix(3)).allSatisfy { $0 === $1 }, "Expanding model list must reuse existing model row views without rebuilding")
        for sub in menuPanel.modelsListStack.arrangedSubviews {
            guard let modelRow = sub as? MenuModelUsageRow else { continue }
            check(!((modelRow as AnyObject) is NSControl), "MenuModelUsageRow must be a read-only NSView, not NSControl")
            check(modelRow.accessibilityRole() == .group, "MenuModelUsageRow must have group accessibility role")
            func rowSubviews(_ v: NSView) -> [NSView] { [v] + v.subviews.flatMap { rowSubviews($0) } }
            let subs = rowSubviews(modelRow)
            check(subs.filter { $0 is NSButton }.isEmpty, "MenuModelUsageRow must contain 0 NSButtons (no headerButton)")
            check(subs.filter { $0 is NSImageView }.count == 1, "MenuModelUsageRow must contain only 1 icon and no chevronView")
            let visibleRowTextFields = subs.compactMap { $0 as? NSTextField }.filter { !$0.isHidden && !($0.superview?.isHidden ?? false) }
            check(visibleRowTextFields.count == 2 && modelRow.statusBadge.isHidden, "MenuModelUsageRow must contain exactly 2 visible labels without detailLabel when statusBadge is hidden")
            check(subs.filter { $0 is MenuMeterBar }.count == 1, "MenuModelUsageRow must contain shareBar")
        }
        check(menuPanel.contentScroll.contentView.frame.width == MenuPanelController.panelWidth && (menuPanel.contentScroll.verticalScroller?.frame.width ?? 0) == 0, "Expanded menu panel must never reserve a scroller gutter or squeeze content width")
        menuPanel.toggleAllModelsPressed()
        // Verify single-model Usage tab shrinks height to fit content with zero bottom blank gap
        if var singleModelReport = assistant.cachedUsageReportsByPeriod["today"] {
            singleModelReport["byModel"] = [models[0]]
            singleModelReport["snapshotId"] = "single-model-snap"
            assistant.cachedUsageReportsByPeriod["today"] = singleModelReport
            menuPanel.onUsageReportUpdated(period: "today", result: .success(singleModelReport))
            panelHost.appearance = NSAppearance(named: .aqua)
            panelHost.setContentSize(menuPanel.preferredContentSize); panelHost.contentView?.layoutSubtreeIfNeeded(); pump()
            check(menuPanel.preferredContentSize.height < multiModelHeight - 60, "Single-model usage tab must shrink height to eliminate bottom blank space")
            try capture(panelHost.contentView!, output.appendingPathComponent("light-menu-panel-usage-single-model.png"))
        }
        check(
            menuPanel.selectedTab == 0
                && !menuPanel.headerRefreshButton.iconOnly
                && menuPanel.headerRefreshButton.title == L10n.t("common.refresh", fallback: "刷新")
                && menuPanel.headerRefreshButton.image == nil
                && menuPanel.headerRefreshButton.toolTip == nil
                && menuPanel.headerRefreshButton.frame.size == NSSize(width: 78, height: 28)
                && menuPanel.headerRefreshButton.spinner.superview === menuPanel.headerRefreshButton
                && !(menuPanel.headerRefreshButton.accessibilityLabel() ?? "").isEmpty
                && !menuPanel.moreButton.isHidden
                && menuPanel.moreButton.isEnabled
                && menuPanel.moreButton.alphaValue == 1.0
                && menuPanel.moreButton.frame.size == NSSize(width: 28, height: 28),
            "Usage tab must keep 78x28 text headerRefreshButton with embedded spinner and always-enabled 28x28 moreButton"
        )
        menuPanel.selectTab(1, persist: false); pump()
        check(
            menuPanel.selectedTab == 1
                && !menuPanel.headerRefreshButton.iconOnly
                && menuPanel.headerRefreshButton.title == L10n.t("common.refresh", fallback: "刷新")
                && menuPanel.headerRefreshButton.image == nil
                && menuPanel.headerRefreshButton.toolTip == nil
                && menuPanel.headerRefreshButton.frame.size == NSSize(width: 78, height: 28)
                && menuPanel.headerRefreshButton.spinner.superview === menuPanel.headerRefreshButton
                && !(menuPanel.headerRefreshButton.accessibilityLabel() ?? "").isEmpty
                && !menuPanel.moreButton.isHidden
                && menuPanel.moreButton.isEnabled
                && menuPanel.moreButton.alphaValue == 1.0,
            "Quota tab must keep 78x28 text headerRefreshButton with embedded spinner, accessibilityLabel, zero hover tooltip, and active moreButton (tab=\(menuPanel.selectedTab) iconOnly=\(menuPanel.headerRefreshButton.iconOnly) title='\(menuPanel.headerRefreshButton.title)' img=\(menuPanel.headerRefreshButton.image != nil) tip=\(String(describing: menuPanel.headerRefreshButton.toolTip)) size=\(menuPanel.headerRefreshButton.frame.size) a11y=\(String(describing: menuPanel.headerRefreshButton.accessibilityLabel())))"
        )
        check(menuPanel.quotaAccountNameLabel.stringValue == "Alex" && menuPanel.quotaGemini5h.valueLabel.stringValue == "91%", "Quota tab must display active account identity and contract quota")
        check(menuPanel.quotaStatusBadge.isHidden, "Quota tab must hide redundant current/selected pill badge when live account matches")
        let quotaGroupTexts = allTextValues(menuPanel.quotaGroupsContainer)
        check(quotaGroupTexts.contains("Gemini Argon") && !quotaGroupTexts.contains("Gemini Carbon") && !quotaGroupTexts.contains("Gemini 4 Carbon"), "PRO menu quota tab must render real Argon without synthesizing fake Carbon")
        check(!quotaGroupTexts.contains(where: { $0.contains("周期未知") }), "Menu quota tab must never display 周期未知")
        check(menuPanel.quotaFooterLabel.stringValue.hasPrefix("更新于 ") && !menuPanel.quotaFooterLabel.stringValue.contains("采样于"), "Quota tab footer must use concise 更新于 timestamp")
        check(menuPanel.quotaFooterLabel.superview === menuPanel.quotaRoot, "Quota tab footer must reside directly in quotaRoot")
        menuPanel.selectTab(2, persist: false); pump()
        check(
            menuPanel.selectedTab == 2
                && !menuPanel.headerRefreshButton.iconOnly
                && menuPanel.headerRefreshButton.title == L10n.t("common.refresh", fallback: "刷新")
                && menuPanel.headerRefreshButton.image == nil
                && menuPanel.headerRefreshButton.toolTip == nil
                && menuPanel.headerRefreshButton.frame.size == NSSize(width: 78, height: 28)
                && menuPanel.headerRefreshButton.spinner.superview === menuPanel.headerRefreshButton
                && !(menuPanel.headerRefreshButton.accessibilityLabel() ?? "").isEmpty
                && !menuPanel.moreButton.isHidden
                && menuPanel.moreButton.isEnabled
                && menuPanel.moreButton.alphaValue == 1.0,
            "Accounts tab must keep 78x28 text headerRefreshButton with embedded spinner, accessibilityLabel, zero hover tooltip, and active moreButton (tab=\(menuPanel.selectedTab) iconOnly=\(menuPanel.headerRefreshButton.iconOnly) title='\(menuPanel.headerRefreshButton.title)' img=\(menuPanel.headerRefreshButton.image != nil) tip=\(String(describing: menuPanel.headerRefreshButton.toolTip)) size=\(menuPanel.headerRefreshButton.frame.size) a11y=\(String(describing: menuPanel.headerRefreshButton.accessibilityLabel())))"
        )
        check(menuPanel.accountsCountLabel.stringValue == "3 个账号" && menuPanel.expandedAccountIds.isEmpty, "Accounts tab must list all accounts collapsed by default")
        menuPanel.toggleAccountExpanded("b")
        check(menuPanel.expandedAccountIds.contains("b"), "Clicking backup account row must expand its 5-window quota details without switching")
        for sub in menuPanel.accountsCardsStack.arrangedSubviews {
            if let card = sub as? MenuExpandableAccountCardView {
                check(card.stateButton.frame.width >= 16 && card.stateButton.frame.origin.x >= 0, "Account card stateButton must be clearly visible and uncrushed")
                check(card.nameLabel.frame.width >= 20, "Account card nameLabel must not be compressed down to ellipsis")
                let headerStack = card.headerButton.subviews.compactMap { $0 as? NSStackView }.first
                check(headerStack?.arrangedSubviews.count == 2, "Account card header stack must contain exactly 2 arranged subviews (topTitleRow and emailLabel), summaryLabel must be removed")
                check(headerStack?.arrangedSubviews.contains(card.emailLabel) == true, "Account card header stack must contain emailLabel")
                func cardSubviews(_ v: NSView) -> [NSView] { [v] + v.subviews.flatMap { cardSubviews($0) } }
                let allHeaderLabels = cardSubviews(card.headerButton).compactMap { $0 as? NSTextField }
                check(allHeaderLabels.allSatisfy { !$0.stringValue.contains("小时") && !$0.stringValue.contains("每周") }, "Account card header must not duplicate text quota summary")
            }
        }
        var switchedAccountId: String? = nil
        var toggledAccountId: String? = nil
        if let firstCard = menuPanel.accountsCardsStack.arrangedSubviews.first as? MenuExpandableAccountCardView {
            let firstTexts = allTextValues(firstCard)
            check(!firstTexts.contains("当前账号") && !firstTexts.contains("已选记录"), "Menu accounts first card must not display redundant 当前账号 or 已选记录 pill")
            firstCard.onSwitchAccount = { switchedAccountId = $0 }
            firstCard.onToggleExpand = { toggledAccountId = $0 }
            firstCard.headerButton.performClick(nil)
            check(toggledAccountId == firstCard.accountId && switchedAccountId == nil, "Clicking account header must toggle expand without triggering switch")
        }
        if let secondCard = menuPanel.accountsCardsStack.arrangedSubviews.dropFirst().first as? MenuExpandableAccountCardView {
            secondCard.onSwitchAccount = { switchedAccountId = $0 }
            secondCard.onToggleExpand = { toggledAccountId = $0 }
            secondCard.stateButton.performClick(nil)
            check(switchedAccountId == secondCard.accountId, "Clicking account stateButton must trigger account switch independently")
        }

        // Package C: MenuPanelController edge states & switches
        check(menuPanel.openAntigravityBtn.title == "打开 Antigravity", "MenuPanel openAntigravityBtn title must be 打开 Antigravity")
        check(menuPanel.openMainBtn.title.hasPrefix("打开") && menuPanel.openMainBtn.title.hasSuffix("↗"), "MenuPanel openMainBtn title must be 打开... ↗")

        // Tab 0 (Usage) empty models & toggle
        menuPanel.selectTab(0, persist: false); pump()
        if var emptyModelReport = assistant.cachedUsageReportsByPeriod["today"] {
            emptyModelReport["byModel"] = []
            emptyModelReport["snapshotId"] = "empty-models-snap"
            assistant.cachedUsageReportsByPeriod["today"] = emptyModelReport
            menuPanel.onUsageReportUpdated(period: "today", result: .success(emptyModelReport))
            check(menuPanel.modelsHeaderCountLabel.stringValue == "暂无记录", "Empty models must show 暂无记录")
            check(allTextValues(menuPanel.modelsListStack).contains { $0.contains("当前时间范围暂无模型调用记录") }, "Empty models must show placeholder")
            check(menuPanel.toggleModelsButton.isHidden == true, "Empty models must hide toggleModelsButton")
        }

        // Tab 0 period switching
        menuPanel.selectPeriod(1, persist: false); pump()
        check(menuPanel.trendTitleLabel.stringValue == "近 7 天趋势", "Period 1 must show 近 7 天趋势")
        menuPanel.selectPeriod(3, persist: false); pump()
        check(menuPanel.trendTitleLabel.stringValue == "全部趋势", "Period 3 must show 全部趋势")
        menuPanel.selectPeriod(0, persist: false); pump()

        // Tab 0 offline state
        assistant.reachable = false
        assistant.cachedUsageReportsByPeriod.removeValue(forKey: "today")
        menuPanel.selectTab(0, persist: false); pump()
        check(menuPanel.usageScopeLabel.stringValue == "正在等待本机服务…", "Offline Tab 0 must show 正在等待本机服务…")
        check(menuPanel.usageFooterLabel.stringValue == "本机服务离线", "Offline Tab 0 footer must show 本机服务离线")
        check(menuPanel.tokensTile.valueLabel.stringValue == "—", "Offline metric tiles must show —")

        // Tab 0 unavailable state
        assistant.reachable = true
        let unavailableReport: [String: Any] = ["summary": ["availability": "unavailable"]]
        assistant.cachedUsageReportsByPeriod["today"] = unavailableReport
        menuPanel.onUsageReportUpdated(period: "today", result: .success(unavailableReport)); pump()
        check(menuPanel.usageScopeLabel.stringValue == "所选会话数据库均读取失败", "Unavailable Tab 0 must show 所选会话数据库均读取失败")
        check(menuPanel.usageFooterLabel.stringValue.contains("统计暂不可用"), "Unavailable Tab 0 footer must show 统计暂不可用")

        // Tab 1 (Quota) empty & live unsaved
        let savedFixtureAccounts = accounts
        let savedMenuAccounts = assistant.cachedAccounts
        let savedActiveId = assistant.activeAccountId
        let savedLiveStatus = assistant.statusValue

        accounts = []
        assistant.cachedAccounts = []
        assistant.activeAccountId = ""
        fixtureStatus["liveAccountEmail"] = ""
        assistant.statusValue = LiveStatus(["mode": "adaptive", "liveAccountEmail": ""])
        menuPanel.selectTab(1, persist: false); pump()
        check(menuPanel.quotaAccountNameLabel.stringValue == "尚未保存账号", "Empty quota tab must show 尚未保存账号")
        check(menuPanel.quotaEmptyButton.isHidden == false, "Empty quota tab must show quotaEmptyButton")
        check(menuPanel.quotaGroupsContainer.isHidden == true, "Empty quota tab must hide quotaGroupsContainer")

        fixtureStatus["liveAccountEmail"] = "unsaved@example.invalid"
        assistant.statusValue = LiveStatus(["mode": "adaptive", "liveAccountEmail": "unsaved@example.invalid"])
        menuPanel.selectTab(1, persist: false); pump()
        check(menuPanel.quotaAccountNameLabel.stringValue == "运行中账号尚未保存", "Unsaved live account must show 运行中账号尚未保存")
        check(menuPanel.quotaEmailLabel.stringValue.contains("unsaved@example.invalid"), "Unsaved live account must show email in subtitle")

        // Tab 1 refreshing state & global multi-account summary isolation
        accounts = savedFixtureAccounts
        assistant.cachedAccounts = savedMenuAccounts
        assistant.activeAccountId = savedActiveId
        assistant.quotaRefreshError = "已读取 1 个账号；2 个刷新失败。详情见账号卡片。"
        menuPanel.selectTab(1, persist: false); pump()
        check(menuPanel.quotaWarningLabel.isHidden == true, "Multi-account partial summary must not pollute healthy current account warning label")
        assistant.quotaRefreshError = "刷新超时，请重试；保留上次配额"
        menuPanel.selectTab(1, persist: false); pump()
        check(menuPanel.quotaWarningLabel.isHidden == false && menuPanel.quotaWarningLabel.stringValue == "配额查询超时", "Transport/timeout global error must still display on current quota tab")
        assistant.quotaRefreshError = nil
        assistant.quotaRefreshing = true
        menuPanel.selectTab(1, persist: false); pump()
        check(menuPanel.quotaFooterLabel.stringValue == "正在刷新配额…", "Refreshing quota must show 正在刷新配额…")
        assistant.quotaRefreshing = false

        // Tab 2 (Accounts) empty online & offline
        accounts = []
        assistant.cachedAccounts = []
        assistant.reachable = true
        menuPanel.selectTab(2, persist: false); pump()
        check(menuPanel.accountsCountLabel.stringValue == "0 个账号", "Empty accounts count must be 0 个账号")
        check(allTextValues(menuPanel.accountsCardsStack).contains { $0.contains("暂无账号，请前往主界面添加") }, "Empty accounts tab must show guidance")

        assistant.reachable = false
        menuPanel.selectTab(2, persist: false); pump()
        check(allTextValues(menuPanel.accountsCardsStack).contains { $0.contains("正在等待本机服务读取账号列表…") }, "Offline accounts tab must show waiting message")

        // Restore accounts and reports
        accounts = savedFixtureAccounts
        assistant.reachable = true
        assistant.cachedAccounts = savedMenuAccounts
        assistant.activeAccountId = savedActiveId
        fixtureStatus["liveAccountEmail"] = savedLiveStatus.liveAccountEmail
        assistant.statusValue = savedLiveStatus
        assistant.cachedUsageReportsByPeriod["today"] = [
            "ok": true,
            "period": "today",
            "snapshotId": "fixture-snapshot",
            "summary": totals,
            "byModel": models,
            "todayHourly": todayHourly
        ]
        menuPanel.selectTab(0, persist: false); pump()
        assistant.openMainWindowFromMenuPanel(tab: 0, usagePeriod: 2); pump()
        check(assistant.currentPage == 2 && assistant.usageSelectedPeriod == 2, "Footer deep-link from Usage tab must navigate to UsagePage and carry selected period")
        check(assistant.usagePage!.donutChart.totalUsd == 23.78, "Donut chart must receive total equivalent USD")
        check(!assistant.usagePage!.donutChart.isHidden, "Donut chart must be visible when priced models exist")
        do {
            let sixModels: [[String: Any]] = models + [
                ["model": "gemini-4-hydrogen", "totalTokens": 1200000, "promptTokens": 400000, "candidatesTokens": 50000, "requestCount": 14, "estimatedUsd": 2.40, "priced": true],
                ["model": "gemini-4-carbon", "totalTokens": 800000, "promptTokens": 250000, "candidatesTokens": 40000, "requestCount": 9, "estimatedUsd": 1.15, "priced": true]
            ]
            let usage = assistant.usagePage!
            usage.applyUsagePayload([
                "ok": true, "period": "30d", "snapshotId": "six-model-snapshot",
                "summary": totals.merging(["estimatedUsd": 27.33]) { _, n in n },
                "byModel": sixModels, "todayHourly": [], "dailyTrends": []
            ], period: "30d", segIdx: 2, requestKey: "six-model-test")
            window.contentView?.layoutSubtreeIfNeeded(); pump()
            func findRequestCard(_ v: NSView) -> NSView? {
                if v.identifier?.rawValue == "requests-cache-card" { return v }
                for s in v.subviews { if let found = findRequestCard(s) { return found } }
                return nil
            }
            if let reqCard = findRequestCard(usage.view) {
                let bottomTarget: NSView = findViewById(reqCard, "speed-subcard") ?? usage.speedDetail.superview ?? usage.speedDetail
                let bottomFrame = reqCard.convert(bottomTarget.bounds, from: bottomTarget)
                let bottomGap = reqCard.isFlipped ? (reqCard.bounds.height - bottomFrame.maxY) : bottomFrame.minY
                check(usage.donutLegendStack.arrangedSubviews.count == 5, "6 priced models must render 5 legend rows (got \(usage.donutLegendStack.arrangedSubviews.count))")
                check(bottomGap <= 34, "requests-cache-card must distribute slack symmetrically instead of leaving large bottom gap below output speed row (bottomGap=\(bottomGap))")
                check(usage.cacheTrack.bounds.height <= 8.5, "UsageCacheTrack height must omit 0%/100% scale labels (got \(usage.cacheTrack.bounds.height))")
                if let reqSub = findViewById(reqCard, "requests-subcard"), let spdSub = findViewById(reqCard, "speed-subcard") {
                    let rf = reqCard.convert(reqSub.bounds, from: reqSub)
                    let sf = reqCard.convert(spdSub.bounds, from: spdSub)
                    check(rf.maxX <= sf.minX + 0.5 && sf.maxX <= reqCard.bounds.width + 0.5, "requests-subcard and speed-subcard must sit side-by-side without overlap or overflow")
                    check(abs(rf.width - sf.width) <= 1.0 && abs(rf.height - sf.height) <= 1.0, "requests-subcard and speed-subcard must share equal width and height")
                } else {
                    check(false, "requests-subcard and speed-subcard must exist inside requests-cache-card")
                }
            } else {
                check(false, "requests-cache-card must exist in UsagePage")
            }

            // High-scale all-time scenario (8.22B tokens, 54,741 requests, 20,681 speed samples, $2,057.03, 175 days)
            let cal = Calendar(identifier: .gregorian)
            let dayFmt = DateFormatter()
            dayFmt.locale = Locale(identifier: "en_US_POSIX")
            dayFmt.dateFormat = "yyyy-MM-dd"
            let spanStart = dayFmt.date(from: "2026-06-05")!
            let longDaily: [[String: Any]] = (0..<175).map { idx in
                let d = cal.date(byAdding: .day, value: idx, to: spanStart)!
                return ["date": dayFmt.string(from: d), "total_tokens": (idx == 170 ? 851_000_000 : 12_000_000 + (idx % 5) * 4_000_000)]
            }
            let highScaleModels: [[String: Any]] = [
                ["model": "gemini-4-hydrogen-high", "totalTokens": 3_100_000_000, "promptTokens": 240_000_000, "cachedTokens": 2_840_000_000, "candidatesTokens": 20_000_000, "requestCount": 18_200, "estimatedUsd": 792.40, "priced": true],
                ["model": "gemini-4-neon-high", "totalTokens": 2_200_000_000, "promptTokens": 180_000_000, "cachedTokens": 2_004_000_000, "candidatesTokens": 16_000_000, "requestCount": 14_100, "estimatedUsd": 486.10, "priced": true],
                ["model": "gemini-4-carbon", "totalTokens": 1_300_000_000, "promptTokens": 100_000_000, "cachedTokens": 1_190_000_000, "candidatesTokens": 10_000_000, "requestCount": 10_200, "estimatedUsd": 342.80, "priced": true],
                ["model": "claude-opus-5-5", "totalTokens": 900_000_000, "promptTokens": 60_000_000, "cachedTokens": 834_000_000, "candidatesTokens": 6_000_000, "requestCount": 6_800, "estimatedUsd": 228.96, "priced": true],
                ["model": "claude-sonnet-4-6", "totalTokens": 420_000_000, "promptTokens": 30_000_000, "cachedTokens": 387_000_000, "candidatesTokens": 3_000_000, "requestCount": 3_200, "estimatedUsd": 124.50, "priced": true],
                ["model": "gpt-5-turbo", "totalTokens": 300_000_000, "promptTokens": 24_000_000, "cachedTokens": 274_800_000, "candidatesTokens": 1_200_000, "requestCount": 2_241, "estimatedUsd": 82.27, "priced": true]
            ]
            usage.periodSegment.selectedSegment = 3
            usage.applyUsagePayload([
                "ok": true,
                "period": "all",
                "snapshotId": "high-scale-175d-snap",
                "summary": [
                    "availability": "complete",
                    "totalTokens": 8_220_000_000,
                    "promptTokens": 634_000_000,
                    "cachedTokens": 7_530_000_000,
                    "candidatesTokens": 56_200_000,
                    "requestCount": 54_741,
                    "estimatedUsd": 2057.03,
                    "avgOutputTps": 182.9,
                    "medianOutputTps": 182.9,
                    "speedSampleCount": 20_681,
                    "speedOutputTokens": 56_200_000,
                    "speedDurationSeconds": 307_271,
                    "pricedModels": 6,
                    "unpricedModels": 0,
                    "databasesScanned": 343,
                    "databasesDiscovered": 343
                ],
                "byModel": highScaleModels,
                "todayHourly": [],
                "dailyTrends": longDaily
            ], period: "all", segIdx: 3, requestKey: "high-scale-175d-test")
            window.setFrame(NSRect(origin: window.frame.origin, size: NSSize(width: 880, height: 580)), display: true)
            window.contentView?.layoutSubtreeIfNeeded(); pump()

            check(usage.speedDetail.stringValue.contains("20.7K"), "High-scale speedDetail must compact 20,681 -> 20.7K (got '\(usage.speedDetail.stringValue)')")
            check(usage.requestsMetric.stringValue.contains("54,741"), "5-digit requestCount must stay exact under 100K threshold (got '\(usage.requestsMetric.stringValue)')")
            let reqSubcard = findViewById(usage.view, "requests-subcard")
            let spdSubcard = findViewById(usage.view, "speed-subcard")
            check(reqSubcard?.toolTip == nil && (reqSubcard?.accessibilityHelp() ?? "").contains("54,741"), "requests-subcard must expose exact 54,741 count via accessibilityHelp without toolTip")
            check(spdSubcard?.toolTip == nil && (spdSubcard?.accessibilityHelp() ?? "").contains("20,681"), "speed-subcard must expose exact 20,681 samples via accessibilityHelp without toolTip")
            let otherLegendRow = usage.donutLegendStack.arrangedSubviews.last
            check(otherLegendRow?.toolTip == nil && (otherLegendRow?.accessibilityHelp() ?? "").contains("Claude Sonnet 4.6"), "Donut Other Models legend row must expose folded models via accessibilityHelp without toolTip")
            check(usage.trendChart.points.count >= 24 && usage.trendChart.points.count <= 27, "175-day all-time trend must aggregate into weekly points (got \(usage.trendChart.points.count))")
            check(usage.trendChart.points.contains { $0.tooltipLabel.contains("~") }, "Weekly trend points must carry date-range tooltipLabel")

            if let scroll = usage.view as? NSScrollView,
               let doc = scroll.documentView,
               let cacheTitle = findViewById(usage.view, "usage-cache-title"),
               let firstLegend = usage.donutLegendStack.arrangedSubviews.first,
               let breakdownCard = findViewById(usage.view, "model-breakdown-card") {
                let cf = doc.convert(cacheTitle.bounds, from: cacheTitle)
                let lf = doc.convert(firstLegend.bounds, from: firstLegend)
                check(abs(cf.minY - lf.minY) <= 10.0, "Middle card first-line baseline must align closely (cacheMinY=\(cf.minY), legendMinY=\(lf.minY))")
                let bf = doc.convert(breakdownCard.bounds, from: breakdownCard)
                let visibleH = scroll.contentView.bounds.height
                check(bf.minY < visibleH - 6.0, "880x580 UsagePage must peek model-breakdown-card header at bottom fold (minY=\(bf.minY), visibleH=\(visibleH))")
            } else {
                check(false, "UsagePage scroll/baseline/breakdown identifiers must exist")
            }
            if let content = window.contentView {
                try? capture(content, output.appendingPathComponent("verify-light-usage-high-scale.png"))
            }
        }
        // Verify rapid page switching does not leave blank view host or drop views
        assistant.selectPage(0); assistant.selectPage(1); assistant.selectPage(0); pump()
        check(assistant.currentPage == 0, "Rapid switching must end on page 0")
        check(assistant.pageHost.subviews.contains(where: { $0 === assistant.overview!.view }), "Overview view must remain in pageHost after rapid switching")
        check(assistant.overview!.view.alphaValue == 1.0, "Overview view alpha must be 1.0 after completing transition")

        let ov = assistant.overview!
        assistant.cachedUsageReportsByPeriod["today"] = [
            "ok": true,
            "period": "today",
            "snapshotId": "fixture-snapshot",
            "summary": totals,
            "byModel": models,
            "todayHourly": todayHourly
        ]
        ov.update(force: true)
        let curHour = Calendar.current.component(.hour, from: Date())
        let expectedCurHourPrefix = String(format: "今日 %02d:00 · ", locale: Locale(identifier: "en_US_POSIX"), curHour)
        check(ov.trendDetailLabel.stringValue.hasPrefix(expectedCurHourPrefix), "Overview trend detail must default to current hour (got \(ov.trendDetailLabel.stringValue))")
        if ov.todayTrendChart.points.count == 24 {
            ov.todayTrendChart.onHoverPoint?(ov.todayTrendChart.points[0])
            check(ov.trendDetailLabel.stringValue == "今日 00:00 · 0 Token", "Overview trend detail must show 今日 00:00 · 0 Token when hovering 00:00 (got \(ov.trendDetailLabel.stringValue))")
            ov.todayTrendChart.onHoverPoint?(ov.todayTrendChart.points[14])
            check(ov.trendDetailLabel.stringValue == "今日 14:00 · 19.6M Token", "Overview trend detail must show 今日 14:00 · 19.6M Token when hovering 14:00 (got \(ov.trendDetailLabel.stringValue))")
            ov.todayTrendChart.onHoverPoint?(nil)
            check(ov.trendDetailLabel.stringValue.hasPrefix(expectedCurHourPrefix), "Overview trend detail must restore current hour when hover exits")
        }
        ov.syncTrendDetailLabel(currentHour: 3)
        check(ov.trendDetailLabel.stringValue == "今日 03:00 · 0 Token" || ov.trendDetailLabel.stringValue == "今日 03:00 · 尚未到达", "Overview trend detail helper must format 03:00 accurately (got \(ov.trendDetailLabel.stringValue))")
        ov.syncTrendDetailLabel()
        check(ov.rightBentoTitleLabel.stringValue == "今日活跃模型", "Overview right Bento card title must be 今日活跃模型")
        check(ov.rightBentoCountBadge.stringValue == "Top 2 / 共 4 个", "Overview right Bento count label must show Top 2 / 共 4 个")
        check(ov.bentoRightStack.arrangedSubviews.filter { $0.accessibilityRole() == .group }.count == 2, "Overview Bento right stack must display 2 subrows")
        func findButtons(_ v: NSView) -> [NSButton] { (v as? NSButton).map { [$0] } ?? v.subviews.flatMap { findButtons($0) } }
        check(!findButtons(ov.view).contains { $0.title == "管理账号" }, "Overview hero card must not display 管理账号 button")
        if let firstBox = ov.bentoRightStack.arrangedSubviews.first {
            func findBadges(_ v: NSView) -> [PillBadge] { (v as? PillBadge).map { [$0] } ?? v.subviews.flatMap { findBadges($0) } }
            func findShareBars(_ v: NSView) -> [BentoShareBarView] { (v as? BentoShareBarView).map { [$0] } ?? v.subviews.flatMap { findShareBars($0) } }
            check(findBadges(firstBox).allSatisfy { $0.isHidden }, "Active model row must move USD into subtitle without showing a pill badge")
            check(findShareBars(firstBox).count == 1 && findShareBars(firstBox)[0].fraction > 0.7, "Active model subrow must render token share progress bar")
            check(firstBox.accessibilityLabel()?.contains("Gemini 3.8 Flash") == true || firstBox.accessibilityLabel()?.contains("gemini-3.8-flash") == true, "Subrow box must expose VoiceOver accessibility label")
            check(firstBox.toolTip == nil || firstBox.toolTip?.isEmpty == true, "Overview Bento subrows must be read-only without deep-link tooltip")
            check(firstBox.accessibilityRole() == .group, "Subrow box must be an accessible display group, not a button")
        }

        // Test single active model in Overview Bento
        assistant.cachedUsageReportsByPeriod["today"] = [
            "byModel": [models[0]],
            "todayHourly": todayHourly
        ]
        ov.update(force: true)
        check(ov.rightBentoTitleLabel.stringValue == "今日活跃模型", "Single model Bento title must remain 今日活跃模型")
        check(ov.rightBentoCountBadge.stringValue == "1 个模型", "Single model Bento label must show 1 个模型")
        check(ov.bentoRightStack.arrangedSubviews.filter { $0.accessibilityRole() == .group }.count == 1, "Single model Bento must render only the 1 real model row without fake placeholder row")
        func allLabels(_ view: NSView) -> [NSTextField] { (view as? NSTextField).map{[$0]} ?? view.subviews.flatMap{allLabels($0)} }
        func allButtons(_ view: NSView) -> [NSButton] { (view as? NSButton).map{[$0]} ?? view.subviews.flatMap{allButtons($0)} }
        let singleLabels = allLabels(ov.bentoRightStack).map { $0.stringValue }
        check(singleLabels.contains(where: { $0.contains("占今日全部调用") }), "Single model Bento must state 占今日全部调用")
        check(!singleLabels.contains("查看更多模型统计") && !singleLabels.contains("-- Token"), "Single model Bento must not render fake placeholder row or -- Token")

        // Test zero / inactive models in Overview Bento (e.g. 0 tokens & 0 requests)
        assistant.cachedUsageReportsByPeriod["today"] = [
            "byModel": [["model": "inactive-model", "totalTokens": 0, "requestCount": 0]],
            "todayHourly": []
        ]
        ov.update(force: true)
        check(ov.rightBentoTitleLabel.stringValue == "今日活跃模型", "Zero model Bento title must remain 今日活跃模型")
        check(ov.rightBentoCountBadge.stringValue == "暂无调用", "Zero/inactive model Bento label must show 暂无调用")
        check(ov.trendDetailLabel.isHidden && ov.trendDetailLabel.stringValue.isEmpty, "Empty trend chart must hide the 0-token current-hour detail readout")
        check(ov.bentoRightStack.arrangedSubviews.filter { $0.accessibilityRole() == .group }.count == 1, "Empty state Bento must display a single centered empty state host instead of 2 fake rows")
        let emptyLabels = allLabels(ov.bentoRightStack).map { $0.stringValue }
        check(emptyLabels.contains("今日暂无模型调用"), "Empty state Bento must show 今日暂无模型调用")
        check(!emptyLabels.contains("模型用量明细") && !emptyLabels.contains("-- Token") && !emptyLabels.contains("-- 次"), "Empty state Bento must not render fake data placeholders")
        let emptyBtns = allButtons(ov.bentoRightStack)
        check(emptyBtns.isEmpty, "Empty state Bento must stay minimal without extra action buttons")

        // Restore fixture data
        assistant.cachedUsageReportsByPeriod["today"] = [
            "ok": true,
            "period": "today",
            "snapshotId": "fixture-snapshot",
            "summary": totals,
            "byModel": models,
            "todayHourly": todayHourly
        ]
        ov.update(force: true)
        panelHost.orderOut(nil)

        assistant.activeAccountId = "a"
        assistant.confirmSwitchForTesting = { _, reply in reply(true) }
        assistant.switchAccountByIdFromMenu("b")
        check(assistant.activeAccountId == "a","Menu must not optimistically change current identity")
        waitUntil(description: "account switch to complete") {
            switches >= 1 && !assistant.accountSwitchInFlight
        }
        check(switches == 1, "Confirmed fixture switch must run exactly once")
        let opensBeforeIdleSwitch = assistant.openedApplications
        preflightState = "running_idle"
        assistant.switchAccountByIdFromMenu("c")
        waitUntil(description: "running_idle switch to complete and relaunch") {
            switches >= 2 && !assistant.accountSwitchInFlight && assistant.openedApplications > opensBeforeIdleSwitch
        }
        check(switches == 2 && assistant.openedApplications == opensBeforeIdleSwitch + 1, "Switching while Antigravity was running must automatically relaunch Antigravity")
        let opensBeforeDetachedSwitch = assistant.openedApplications
        preflightState = "detached_daemon"
        Assistant.isAntigravityRunningOverrideForTesting = { false }
        assistant.switchAccountByIdFromMenu("c")
        waitUntil(description: "detached_daemon switch to complete without relaunching UI") {
            switches >= 3 && !assistant.accountSwitchInFlight
        }
        Assistant.isAntigravityRunningOverrideForTesting = nil
        check(
            switches == 3 && assistant.openedApplications == opensBeforeDetachedSwitch,
            "Switching when only detached daemons remained must not relaunch Antigravity UI"
        )
        switches = 1; assistant.activeAccountId = "a"; activeId = "a"
        preflightState = "safe"
        preflightState = "busy"; assistant.switchAccountByIdFromMenu("c"); pump()
        check(switches == 1,"Running official app must block switching")
        preflightState = "error"; assistant.switchAccountByIdFromMenu("c"); pump()
        check(switches == 1,"Failed preflight must not execute")
        preflightState = "safe"; assistant.confirmSwitchForTesting = { _, reply in reply(false) }
        assistant.switchAccountByIdFromMenu("c"); pump(); check(switches == 1,"Cancelled confirmation must not execute")
        let summary = QuotaPresentation.menuAccountSummary(accounts[0]); check(summary.contains("Claude/GPT") && summary.contains("已耗尽"),"Menu must disclose exhausted family")

        // 校验菜单栏图标纯净性：无论配额是否耗尽（当前账号 a 的 Claude 为 0%），图标始终保持纯净 Template 图标，绝不附带警告圆点
        let statusButton = NSButton(frame: NSRect(x: 0, y: 0, width: 22, height: 22))
        let baseIcon = assistant.baseMenuConnectedIcon()
        check(baseIcon != nil, "baseMenuConnectedIcon must load valid icon")
        check(baseIcon?.size == NSSize(width: 20, height: 20), "baseMenuConnectedIcon size must be 20x20")
        check(baseIcon?.isTemplate == true, "baseMenuConnectedIcon must be marked as template for system auto-tinting")
        assistant.updateStatusItemState(buttonOverride: statusButton)
        check(statusButton.image === baseIcon, "Status item image must be baseMenuConnectedIcon")
        check(statusButton.image?.isTemplate == true, "Status item image must remain template without warning dot")
        check(statusButton.alphaValue == 1.0, "Connected status icon must maintain full opacity (1.0)")
        let pausedStatus: [String: Any] = ["mode": "paused", "windows": 1, "entries": 4300, "appVersion": "2.25.0", "liveAccountEmail": "alex@example.invalid", "activeAccountEmail": "alex@example.invalid", "accountsRevision": "fixture", "pid": -1]
        assistant.statusValue = LiveStatus(pausedStatus)
        assistant.updateStatusItemState(buttonOverride: statusButton)
        check(statusButton.alphaValue == 1.0, "Pausing translation must not reduce menu bar icon opacity")
        assistant.statusValue = LiveStatus(status)

        DesktopApplicationTarget.installedChannelsOverride = ["stable", "insiders"]
        Assistant.applicationChannel = "insiders"
        assistant.configuration.value.applicationChannel = "insiders"
        check(assistant.targetApplication.label == "Antigravity" && assistant.targetApplication.name == "Antigravity", "Unified target label and name must always be Antigravity")
        check(assistant.targetApplication.supportsAccountSwitch == true, "Stable Antigravity must support account switching")
        check(assistant.targetApplication.channel == "stable", "Legacy channel cannot redirect native target")
        check(assistant.targetApplication.bundleIdentifier == "com.google.antigravity", "Native target must be stable")
        check(DesktopApplicationTarget.installedChannels() == ["stable"], "Insiders must not be discoverable")
        let stableSettings = PreferencesController(app: assistant)
        let stableSettingsTexts = allTextValues(stableSettings.view)
        check(!stableSettingsTexts.contains { $0.localizedCaseInsensitiveContains("Insiders") || $0.contains("目标应用") }, "Settings UI must not display target application switcher or Insiders text")
        check(stableSettingsTexts.contains("通用") && !stableSettingsTexts.contains("系统与存储"), "Settings UI must rename 系统与存储 to 通用")
        check(stableSettingsTexts.contains("刷新与同步") && !stableSettingsTexts.contains("配额与计价"), "Settings UI must rename 配额与计价 section to 刷新与同步")
        check(findEnclosingBox(stableSettings.languagePopup) === findEnclosingBox(stableSettings.login), "Display language must live in the 通用 card")
        check(findEnclosingBox(stableSettings.languagePopup) === findEnclosingBox(stableSettings.manageCacheBtn), "Storage & maintenance must live in the 通用 card alongside display language")
        check(findEnclosingBox(stableSettings.languagePopup) !== findEnclosingBox(stableSettings.hudSwitch), "Display language must be moved out of the Antigravity 增强 card")
        check(findEnclosingBox(stableSettings.translationSwitch) === findEnclosingBox(stableSettings.hudSwitch), "Interface localization switch must live in the Antigravity 增强 card alongside HUD")
        check(findEnclosingBox(stableSettings.dictionarySyncCheckBtn) === findEnclosingBox(stableSettings.pricingSyncCheckBtn), "Dictionary sync row must live in the 刷新与同步 card alongside pricing sync")
        check(findEnclosingBox(stableSettings.dictionarySyncCheckBtn) !== findEnclosingBox(stableSettings.hudSwitch), "Dictionary sync row must be moved out of the Antigravity 增强 card")
        check(stableSettings.manageCacheBtn.title == "管理存储…", "Storage settings row button must display 管理存储…")
        check(stableSettings.pricingSyncCheckBtn.title == "立即检查" && stableSettings.pricingSyncCheckBtn.intrinsicContentSize.height == 28, "Pricing check button must use fixed-width InlineRefreshButton matching global 28pt height")
        stableSettings.pricingSyncCheckBtn.setBusy(true, available: true)
        check(stableSettings.pricingSyncCheckBtn.isActivitySpinning && stableSettings.pricingSyncCheckBtn.title == "立即检查", "Pricing check button must spin in place without title jump")
        stableSettings.pricingSyncCheckBtn.setBusy(false, available: true)
        stableSettings.refreshStorageRowState(force: true); pump()
        check(!stableSettings.storageBadge.isHidden && stableSettings.storageBadge.title.hasPrefix("可释放 "), "Storage settings row must display reclaimable space pill badge")
        check(stableSettings.dictionarySyncSwitch.state == .off, "Dictionary sync switch must default to OFF")
        check(stableSettings.dictionarySyncCheckBtn.title == "立即检查" && stableSettings.dictionarySyncCheckBtn.intrinsicContentSize.height == 28, "Dictionary check button must use fixed-width InlineRefreshButton matching global 28pt height")
        stableSettings.dictionarySyncCheckBtn.setBusy(true, available: true)
        check(stableSettings.dictionarySyncCheckBtn.isActivitySpinning && stableSettings.dictionarySyncCheckBtn.title == "立即检查", "Dictionary check button must spin in place without title jump")
        stableSettings.dictionarySyncCheckBtn.setBusy(false, available: true)
        check(stableSettings.dictionarySyncClearBtn.title == "恢复内置" && stableSettings.dictionarySyncClearBtn.isHidden == true, "Dictionary clear button must start hidden when built-in dictionary is active")
        stableSettings.applyDictionarySyncStatus([
            "status": [
                "autoSyncEnabled": false,
                "active": true,
                "entryCount": 6890,
                "latestAntigravityVersion": "2.44.0",
                "builtinAntigravityVersion": "2.43.0"
            ]
        ])
        pump()
        check(stableSettings.dictionarySyncClearBtn.isHidden == false && stableSettings.dictionarySyncSubtitleLabel.stringValue.contains("2.44.0"), "applyDictionarySyncStatus(active=true) must show clear button and remote version")
        do {
            let savedDictFixtureReply = assistant.bridge.fixtureReply
            defer { assistant.bridge.fixtureReply = savedDictFixtureReply }
            var seenDictCommands: [String] = []
            var dictCheckMode = "up_to_date"
            assistant.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                seenDictCommands.append(cmd)
                switch cmd {
                case "dictionary_sync_check":
                    if dictCheckMode == "up_to_date" {
                        return [
                            "ok": true,
                            "synced": true,
                            "unchanged": true,
                            "upToDateWithBuiltin": true,
                            "builtinNewerThanRemote": true,
                            "active": false,
                            "entryCount": 6812,
                            "latestAntigravityVersion": "2.43.0",
                            "builtinAntigravityVersion": "2.43.0",
                            "remoteBundleCount": 0,
                            "status": [
                                "autoSyncEnabled": false,
                                "active": false,
                                "lastCheckAt": 1795755509044.0,
                                "lastCheckSuccess": true,
                                "entryCount": 6812,
                                "latestAntigravityVersion": "2.43.0",
                                "builtinAntigravityVersion": "2.43.0",
                                "remoteBundleCount": 0
                            ]
                        ]
                    }
                    return [
                        "ok": true,
                        "synced": true,
                        "active": true,
                        "entryCount": 6860,
                        "latestAntigravityVersion": "2.44.1",
                        "builtinAntigravityVersion": "2.43.0",
                        "remoteBundleCount": 1,
                        "status": [
                            "autoSyncEnabled": false,
                            "active": true,
                            "entryCount": 6860,
                            "latestAntigravityVersion": "2.44.1",
                            "builtinAntigravityVersion": "2.43.0",
                            "remoteBundleCount": 1
                        ]
                    ]
                case "dictionary_sync_clear":
                    return [
                        "ok": true,
                        "status": [
                            "autoSyncEnabled": false,
                            "active": false,
                            "entryCount": 6812,
                            "latestAntigravityVersion": "2.43.0",
                            "builtinAntigravityVersion": "2.43.0",
                            "remoteBundleCount": 0
                        ]
                    ]
                case "dictionary_sync_status":
                    return [
                        "ok": true,
                        "status": [
                            "autoSyncEnabled": false,
                            "active": false,
                            "entryCount": 6812,
                            "latestAntigravityVersion": "2.43.0",
                            "builtinAntigravityVersion": "2.43.0",
                            "remoteBundleCount": 0
                        ]
                    ]
                default:
                    return savedDictFixtureReply?(payload) ?? ["ok": true]
                }
            }
            stableSettings.checkDictionarySync(); pump()
            check(seenDictCommands.contains("dictionary_sync_check"), "checkDictionarySync must send dictionary_sync_check command")
            check(assistant.lastOperationError == nil, "upToDateWithBuiltin dictionary check must not trigger alert/error state")
            check(stableSettings.dictionarySyncClearBtn.isHidden == true, "upToDateWithBuiltin reply must keep clear button hidden")
            check(
                stableSettings.dictionarySyncSubtitleLabel.stringValue.contains("当前内置词典已是最新")
                    && stableSettings.dictionarySyncSubtitleLabel.stringValue.contains("2.43.0")
                    && stableSettings.dictionarySyncSubtitleLabel.stringValue.contains("6812"),
                "upToDateWithBuiltin reply must update inline subtitle with version and count: \(stableSettings.dictionarySyncSubtitleLabel.stringValue)"
            )

            dictCheckMode = "remote_active"
            stableSettings.checkDictionarySync(); pump()
            check(stableSettings.dictionarySyncClearBtn.isHidden == false && stableSettings.dictionarySyncSubtitleLabel.stringValue.contains("2.44.1"), "checkDictionarySync reply must show clear button and updated version")

            stableSettings.clearDictionarySync(); pump()
            check(seenDictCommands.contains("dictionary_sync_clear"), "clearDictionarySync must send dictionary_sync_clear command")
            check(assistant.lastOperationError == nil, "clearDictionarySync must not trigger error state")
            check(stableSettings.dictionarySyncClearBtn.isHidden == true, "clearDictionarySync reply must hide remote clear button")
            check(
                stableSettings.dictionarySyncSubtitleLabel.stringValue.contains("已恢复内置词典")
                    && stableSettings.dictionarySyncSubtitleLabel.stringValue.contains("2.43.0")
                    && stableSettings.dictionarySyncSubtitleLabel.stringValue.contains("6812"),
                "clearDictionarySync reply must update inline subtitle with restored details: \(stableSettings.dictionarySyncSubtitleLabel.stringValue)"
            )
        }
        let zhDictTitle = L10n.t("settings.dictionary_sync.title")
        check(allTextValues(stableSettings.view).contains(zhDictTitle), "Chinese settings view must display dictionary sync title")
        _ = L10n.shared.setLanguage("en", notify: true); stableSettings.update(); pump()
        let enDictTitle = L10n.t("settings.dictionary_sync.title")
        check(enDictTitle != zhDictTitle && allTextValues(stableSettings.view).contains(enDictTitle), "Dictionary sync title must localize on English switch")
        check(allTextValues(stableSettings.view).contains("Refresh & Sync"), "English settings view must localize section title to Refresh & Sync")
        check(
            stableSettings.dictionarySyncSubtitleLabel.stringValue == "Restored built-in dictionary · up to 2.43.0 (6812 entries)",
            "English switch must localize dictionary sync inline feedback: \(stableSettings.dictionarySyncSubtitleLabel.stringValue)"
        )
        check(stableSettings.dictionarySyncCheckBtn.title == "Check Now" && stableSettings.dictionarySyncClearBtn.title == "Use Built-in", "Dictionary sync action buttons must localize in English")
        _ = L10n.shared.setLanguage("zh-Hans", notify: true); stableSettings.update(); pump()
        check(allTextValues(stableSettings.view).contains("刷新与同步"), "Simplified Chinese switch must restore 刷新与同步 section title")
        check(stableSettings.dictionarySyncCheckBtn.title == "立即检查" && stableSettings.dictionarySyncClearBtn.title == "恢复内置", "Dictionary sync action buttons must restore Simplified Chinese localization")
        check(!allTextValues(stableSettings.view).contains("检查更新") && !allTextValues(stableSettings.view).contains("关于"), "Settings UI must extract 关于 section out into its own top-level sidebar tab")
        assistant.selectPage(5); pump()
        let aboutPage = assistant.aboutPage!
        check(assistant.names == ["总览", "账号", "用量", "洞察", "设置", "关于"], "Sidebar must contain 6 top-level tabs ending with 关于")
        check(aboutPage.checkUpdateBtn.title == "检查更新", "About page must display 检查更新 button")
        check(aboutPage.statusLine.isHidden && aboutPage.updateStatusLabel.stringValue.isEmpty, "About page must hide idle status subtitle line")
        check(assistant.installUpdateButton?.isHidden == true, "Sidebar installUpdateButton must stay hidden when no update is available")
        assistant.updateManager.simulateRelease(AppReleaseInfo(
            version: "1.1.0",
            tagName: "v1.1.0",
            title: "GravityBox v1.1.0",
            changelog: "### 更新亮点\n- 新增 GitHub Release 检查更新与后台预下载\n- 毛玻璃更新 Sheet 展示完整 Changelog\n```bash\nsudo xattr -rd com.apple.quarantine /Applications/GravityBox.app\n```\n### 附件 SHA-256 校验\n```text\n7a88a030118d8e58a5f265bf0de61d00f9d26c115d56bad41e52f0969f3b3346  GravityBox-1.0.1-arm64.dmg\n```",
            publishedDate: "2026-11-04",
            htmlURL: URL(string: "https://github.com/Enzoo404/gravitybox/releases/tag/v1.1.0")!,
            dmgURL: nil,
            sha256URL: nil
        ))
        aboutPage.refreshUpdateState()
        check(!aboutPage.installNowBtn.isHidden && aboutPage.installNowBtn.title == "查看更新" && aboutPage.updateStatusLabel.stringValue.contains("v1.1.0"), "About page must display inline update prompt and 查看更新 button when update is available")
        check(aboutPage.updateMetaLabel.isHidden && aboutPage.updateMetaLabel.stringValue.isEmpty, "About page must omit published date metadata when update is available")
        check(assistant.installUpdateButton?.isHidden == false && assistant.installUpdateButton?.title == "发现新版本" && assistant.installUpdateButton?.badgeText == "" && assistant.installUpdateButton?.isUpdatePrompt == true, "Sidebar must display clean 发现新版本 prompt capsule without version suffix above 打开 Antigravity when update is available")
        if let installBtn = assistant.installUpdateButton, let openBtn = assistant.launchApplicationButton, let bStack = installBtn.superview as? NSStackView {
            let installIdx = bStack.arrangedSubviews.firstIndex(of: installBtn) ?? -1
            let openIdx = bStack.arrangedSubviews.firstIndex(of: openBtn) ?? -1
            check(installIdx >= 0 && openIdx == installIdx + 1, "发现新版本 capsule must sit directly above 打开 Antigravity in sidebar bottomStack")
        }
        // Capture Hero/Overview with sidebar 发现新版本 capsule visible
        assistant.selectPage(0); window.setFrame(NSRect(origin: window.frame.origin, size: NSSize(width: 960, height: 640)), display: true); pump()
        for (theme, appearance) in [("light", NSAppearance.Name.aqua), ("dark", NSAppearance.Name.darkAqua)] {
            window.appearance = NSAppearance(named: appearance)
            window.contentView?.layoutSubtreeIfNeeded(); pump()
            try capture(window.contentView!, output.appendingPathComponent("\(theme)-hero-install-update-capsule.png"))
        }
        assistant.selectPage(5); pump()
        check(aboutPage.releaseNotesBtn.isHidden, "About page must hide standalone releaseNotesBtn since release notes live inside UpdateSheetController")
        if let rel = assistant.updateManager.availableRelease {
            let formattedNotes = AppUpdateManager.formatReleaseNotes(rel.changelog)
            check(formattedNotes.contains("• 新增 GitHub Release 检查更新"), "Release notes formatter must format markdown list items into bullets")
            check(!formattedNotes.contains("```") && !formattedNotes.contains("###"), "Release notes formatter must strip raw markdown code fences and heading hashes")
            check(!formattedNotes.contains("sudo xattr") && !formattedNotes.contains("SHA-256"), "Release notes formatter must strip terminal quarantine commands and SHA-256 footer blocks")
        }
        do {
            let updaterScript = AppUpdateManager.buildDetachedUpdaterScript(
                myPid: 12345,
                stagedAppPath: "/tmp/staged/GravityBox.app",
                targetAppPath: "/Applications/GravityBox.app",
                workDirPath: "/tmp/staged",
                dmgFilePath: "/tmp/updates/v1.0.4/GravityBox-1.0.4-arm64.dmg"
            )
            check(updaterScript.contains("HUP TERM INT QUIT PIPE") && updaterScript.contains("kill -9 12345") && updaterScript.contains("--install-update"), "Detached updater must wait for its parent then invoke the transactional helper")
            check(!updaterScript.contains("rm -rf") && !updaterScript.contains("ditto"), "Detached launcher must never delete or copy over the live app")
            check(AppUpdateManager.extractGravityBoxDMGVersion(from: "GravityBox-1.0.4-arm64.dmg") == "1.0.4", "Must extract version from standard arm64 DMG filename")
            check(AppUpdateManager.extractGravityBoxDMGVersion(from: "GravityBox-1.0.4-x86_64.dmg") == "1.0.4", "Must extract version from Intel x86_64 DMG filename")
            check(AppUpdateManager.extractGravityBoxDMGVersion(from: "GravityBox-v1.0.3-universal.dmg.sha256") == "1.0.3", "Must extract version from v-prefixed DMG sha256 sidecar")
            check(AppUpdateManager.extractGravityBoxDMGVersion(from: "OtherApp-1.0.4-arm64.dmg") == nil, "Must ignore unrelated DMG filenames")

            // Test cleanupObsoleteUpdateArtifacts across state/updates and Downloads
            let fm = FileManager.default
            let oldUpdateDir = state.appendingPathComponent("updates/v1.0.3", isDirectory: true)
            let currUpdateDir = state.appendingPathComponent("updates/v1.0.4", isDirectory: true)
            let newerUpdateDir = state.appendingPathComponent("updates/v1.1.0", isDirectory: true)
            let staleInstallDir = state.appendingPathComponent("updates/install-stale", isDirectory: true)
            let staleTxDir = state.appendingPathComponent("updates/transactions/install-aborted", isDirectory: true)
            let confirmedTxDir = state.appendingPathComponent("updates/transactions/install-confirmed", isDirectory: true)
            let fakeDownloadsDir = state.appendingPathComponent("test-downloads", isDirectory: true)
            for dir in [oldUpdateDir, currUpdateDir, newerUpdateDir, staleInstallDir, staleTxDir, confirmedTxDir, fakeDownloadsDir] {
                try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            }
            let confirmedReceipt = UpdateInstallReceipt(phase: "confirmed", token: "tok", targetPath: "/Applications/GravityBox.app", backupPath: "/Applications/.GravityBox-backup-test.app", expectedVersion: "1.0.5", newAppHash: "abc", oldAppHash: "def", dmgPath: "")
            try confirmedReceipt.save(to: confirmedTxDir.appendingPathComponent(UpdateInstaller.receiptName))
            let confirmedStagedApp = confirmedTxDir.appendingPathComponent("GravityBox.app")
            let confirmedHelper = confirmedTxDir.appendingPathComponent("installer")
            try fm.createDirectory(at: confirmedStagedApp, withIntermediateDirectories: true)
            try Data("helper".utf8).write(to: confirmedHelper)
            let oldCachedDMG = oldUpdateDir.appendingPathComponent("GravityBox-1.0.3-arm64.dmg")
            let currCachedDMG = currUpdateDir.appendingPathComponent("GravityBox-1.0.4-arm64.dmg")
            let newerCachedDMG = newerUpdateDir.appendingPathComponent("GravityBox-1.1.0-arm64.dmg")
            let newerPartDMG = newerUpdateDir.appendingPathComponent("download-temp.dmg.part")
            let dlOldDMG = fakeDownloadsDir.appendingPathComponent("GravityBox-1.0.3-arm64.dmg")
            let dlCurrDMG = fakeDownloadsDir.appendingPathComponent("GravityBox-1.0.4-arm64.dmg")
            let dlCurrSha = fakeDownloadsDir.appendingPathComponent("GravityBox-1.0.4-arm64.dmg.sha256")
            let dlNewerDMG = fakeDownloadsDir.appendingPathComponent("GravityBox-1.1.0-arm64.dmg")
            let dlUnrelated = fakeDownloadsDir.appendingPathComponent("Antigravity-2.29.0.dmg")
            for f in [oldCachedDMG, currCachedDMG, newerCachedDMG, newerPartDMG, dlOldDMG, dlCurrDMG, dlCurrSha, dlNewerDMG, dlUnrelated] {
                try Data("dummy".utf8).write(to: f)
            }
            let previousCleanedVersion = assistant.configuration.value.lastCleanedVersion
            let unconfirmedCount = assistant.updateManager.cleanupObsoleteUpdateArtifacts(
                restartedAfterUpdate: true,
                currentVersionOverride: "1.0.4",
                downloadsDirectory: fakeDownloadsDir,
                detachMountedVolumes: false
            )
            check(unconfirmedCount == 0, "Startup, version change and restarted-after-update flags alone must never trigger cleanup")
            for f in [oldCachedDMG, currCachedDMG, newerCachedDMG, newerPartDMG, dlOldDMG, dlCurrDMG, dlCurrSha] {
                check(fm.fileExists(atPath: f.path), "Unconfirmed update must retain packages and checksums")
            }
            check(assistant.configuration.value.lastCleanedVersion == previousCleanedVersion, "Unconfirmed launch must not advance cleanup marker")
            let cleanedCount = assistant.updateManager.cleanupObsoleteUpdateArtifacts(
                successfulLaunchConfirmed: true,
                restartedAfterUpdate: true,
                currentVersionOverride: "1.0.4",
                downloadsDirectory: fakeDownloadsDir,
                detachMountedVolumes: false
            )
            check(cleanedCount >= 6, "cleanupObsoleteUpdateArtifacts must clean obsolete update folders, part files, and <=1.0.4 Downloads DMGs")
            check(!fm.fileExists(atPath: oldUpdateDir.path) && !fm.fileExists(atPath: currUpdateDir.path) && !fm.fileExists(atPath: staleInstallDir.path) && !fm.fileExists(atPath: staleTxDir.path), "Obsolete updates/v<=1.0.4 and install-* directories must be removed")
            check(!fm.fileExists(atPath: confirmedStagedApp.path) && !fm.fileExists(atPath: confirmedHelper.path) && fm.fileExists(atPath: confirmedTxDir.appendingPathComponent(UpdateInstaller.receiptName).path), "Confirmed transaction must clean staged GravityBox.app and installer while retaining install-receipt.json")
            check(fm.fileExists(atPath: newerCachedDMG.path) && !fm.fileExists(atPath: newerPartDMG.path), "Newer pre-downloaded DMG (v1.1.0 > 1.0.4) must be preserved while .dmg.part is cleaned")
            check(!fm.fileExists(atPath: dlOldDMG.path) && !fm.fileExists(atPath: dlCurrDMG.path) && !fm.fileExists(atPath: dlCurrSha.path), "Downloads DMGs and .sha256 for versions <= 1.0.4 must be cleaned")
            check(fm.fileExists(atPath: dlNewerDMG.path) && fm.fileExists(atPath: dlUnrelated.path), "Downloads DMGs for newer versions (>1.0.4) and unrelated apps must be preserved")
            check(assistant.configuration.value.lastCleanedVersion == "1.0.4", "cleanupObsoleteUpdateArtifacts must persist lastCleanedVersion = 1.0.4")
            try? fm.removeItem(at: state.appendingPathComponent("updates"))
            try? fm.removeItem(at: fakeDownloadsDir)

            check(aboutPage.autoUpdateSwitch.state == .off, "Auto update switch on About page must default to off")
            aboutPage.autoUpdateSwitch.state = .on
            aboutPage.toggleAutoUpdate()
            check(assistant.configuration.value.autoUpdateEnabled == true, "Toggling About autoUpdateSwitch to on must persist autoUpdateEnabled = true")
            aboutPage.autoUpdateSwitch.state = .off
            aboutPage.toggleAutoUpdate()
            check(assistant.configuration.value.autoUpdateEnabled == false, "Toggling About autoUpdateSwitch to off must persist autoUpdateEnabled = false")
            aboutPage.autoUpdateSwitch.state = .on
            aboutPage.toggleAutoUpdate()
            check(assistant.configuration.value.autoUpdateEnabled == true, "Toggling About autoUpdateSwitch back to on must persist autoUpdateEnabled = true")

            assistant.selectPage(0); pump()
            assistant.checkForUpdatesFromMenu(); pump()
            check(assistant.currentPage == 5 && window.activeSheetWindow === assistant.updateSheetController?.sheet, "checkForUpdatesFromMenu with available release must navigate to About page and directly present UpdateSheetController")
            assistant.updateSheetController?.closeSheet(); waitForSheetDetach(on: window, description: "UpdateSheetController close after menu check")
            let savedAvailRel = assistant.updateManager.availableRelease
            assistant.updateManager.simulateRelease(nil)
            assistant.selectPage(0); pump()
            assistant.checkForUpdatesFromMenu(); pump()
            check(assistant.currentPage == 5 && window.activeSheetWindow == nil, "checkForUpdatesFromMenu when up to date must navigate inline to About page without opening update sheet")
            if let savedAvailRel { assistant.updateManager.simulateRelease(savedAvailRel) }

            if let maintSheet = assistant.preferencesController?.maintenanceSheet {
                maintSheet.show(in: window); pump()
                maintSheet.cachePage.runtimeInfoButton.performClick(nil); pump()
                check(window.activeSheetWindow === maintSheet.sheet && maintSheet.cachePage.detailPopover != nil, "Maintenance sheet and detailPopover must attach before dismissAllSheetsAndPopovers verification")
                assistant.dismissAllSheetsAndPopovers(); waitForSheetDetach(on: window, description: "dismissAllSheetsAndPopovers to detach")
                check(window.activeSheetWindow == nil && maintSheet.cachePage.detailPopover == nil && maintSheet.cachePage.activePopoverKind == nil, "dismissAllSheetsAndPopovers must cleanly end attached modal sheets and detail popovers")
            }
        }

        // Verify navigationVersion 5 -> 6 migration (v1.3.2 5-page -> 6-page with Insights inserted at index 3)
        do {
            var navSettings = AppConfiguration()
            navSettings.navigationVersion = 5
            navSettings.lastPage = 3 // v1.3.2 Settings
            navSettings.migrateNavigation()
            check(navSettings.navigationVersion == 6 && navSettings.lastPage == 4, "navigationVersion 5->6 must migrate Settings lastPage 3->4")

            var navAbout = AppConfiguration()
            navAbout.navigationVersion = 5
            navAbout.lastPage = 4 // v1.3.2 About
            navAbout.migrateNavigation()
            check(navAbout.navigationVersion == 6 && navAbout.lastPage == 5, "navigationVersion 5->6 must migrate About lastPage 4->5")

            var navUsage = AppConfiguration()
            navUsage.navigationVersion = 5
            navUsage.lastPage = 2 // Usage stays 2
            navUsage.migrateNavigation()
            check(navUsage.navigationVersion == 6 && navUsage.lastPage == 2, "navigationVersion 5->6 must keep Usage lastPage at 2")
        }

        // Package D: AboutPage states and system specs
        let sampleRelease = AppReleaseInfo(
            version: "1.1.0",
            tagName: "v1.1.0",
            title: "GravityBox v1.1.0",
            changelog: "### 更新亮点\n- 新增功能",
            publishedDate: "2026-11-04",
            htmlURL: URL(string: "https://github.com/Enzoo404/gravitybox/releases/tag/v1.1.0")!,
            dmgURL: nil,
            sha256URL: nil
        )
        assistant.updateManager.simulateDownloading(sampleRelease, progressPercent: 45, completedBytes: 18_874_368, totalBytes: 41_943_040, silent: false)
        aboutPage.refreshUpdateState()
        check(aboutPage.cancelDownloadBtn.isHidden && aboutPage.releaseNotesBtn.isHidden && !aboutPage.installNowBtn.isHidden && aboutPage.installNowBtn.title == "查看进度" && aboutPage.updateMetaLabel.stringValue == "下载中 45%", "About page explicit downloading state must keep single action button (查看进度), hide standalone cancelDownloadBtn, and show 下载中 45%")

        assistant.updateManager.simulateDownloading(sampleRelease, progressPercent: 52, completedBytes: 21_810_380, totalBytes: 41_943_040, silent: true)
        aboutPage.refreshUpdateState()
        check(aboutPage.cancelDownloadBtn.isHidden && !aboutPage.installNowBtn.isHidden && aboutPage.installNowBtn.title == "查看更新", "About page silent pre-downloading state must keep single 查看更新 button")

        assistant.updateManager.simulateDownloading(sampleRelease, progressPercent: 100, completedBytes: 41_943_040, totalBytes: 41_943_040, silent: false, verifying: true)
        aboutPage.refreshUpdateState()
        check(aboutPage.updateStatusLabel.stringValue == "正在校验 v1.1.0 安装包完整性…" && aboutPage.updateMetaLabel.isHidden, "About page verifying state must display verification status without stale percent")

        let fakeReadyDMG = state.appendingPathComponent("fake-ready.dmg")
        assistant.updateManager.simulateReadyToInstall(sampleRelease, dmgURL: fakeReadyDMG)
        aboutPage.refreshUpdateState()
        check(aboutPage.installNowBtn.isHidden == false && aboutPage.installNowBtn.title == "查看更新" && aboutPage.updateMetaLabel.isHidden, "About page readyToInstall state must show 查看更新 and omit redundant verified badge")

        // Verify Apple HIG UpdateSheetController states, keyboard equivalents, focus rings & About Star persistence
        do {
            var starCfg = AppConfiguration()
            check(starCfg.shouldShowUpdateSheetStar(forVersion: "1.3.2"), "Fresh config must retain backward-compatible star config tracking")
            check(starCfg.recordUpdateSheetStarShown(forVersion: "v1.3.2") == true, "Recording v1.3.2 exposure must return true")
            check(starCfg.recordUpdateSheetStarShown(forVersion: "1.3.2") == false, "Duplicate v1.3.2 exposure must not consume another slot")
            check(starCfg.recordUpdateSheetStarShown(forVersion: "1.3.3") == true, "Recording v1.3.3 exposure must succeed")
            check(starCfg.recordUpdateSheetStarShown(forVersion: "1.3.4") == true, "Recording v1.3.4 exposure must succeed")
            check(starCfg.shouldShowUpdateSheetStar(forVersion: "1.3.4"), "Already-shown version must stay eligible within same release")
            check(!starCfg.shouldShowUpdateSheetStar(forVersion: "1.3.5"), "4th distinct version must cap stored versions")
            starCfg = AppConfiguration()
            check(starCfg.markStarPromptDismissed() == true, "Clicking Star must mark starPromptDismissed")
            check(!starCfg.shouldShowUpdateSheetStar(forVersion: "1.3.2"), "Clicked Star must mark dismissed across versions")

            assistant.configuration.value.starPromptDismissed = false
            assistant.configuration.value.starPromptShownVersions = []
            aboutPage.refreshStarButtonAppearance()
            check(aboutPage.githubStarBtn.softAccentTint == nil && aboutPage.githubStarBtn.image != nil, "About Star button must keep neutral chrome with warm gold star icon before clicked")

            // State 1: Manual checkForUpdates(silent: false) with available release opens UpdateSheetController directly in notesAvailable
            assistant.updateManager.simulateRelease(sampleRelease)
            assistant.updateManager.checkForUpdates(silent: false); pump()
            let updateSheet = assistant.updateSheetController!
            check(window.activeSheetWindow === updateSheet.sheet && updateSheet.displayMode == .notesAvailable, "Manual checkForUpdates(silent: false) with available release must directly open UpdateSheetController in notesAvailable mode")
            check(updateSheet.notesTitleLabel.stringValue == "发现新版本" && updateSheet.notesVersionPill.title == "v1.1.0" && updateSheet.fullNotesLinkBtn.title == "完整日志 ↗", "UpdateSheet notesAvailable header must show title, version badge, and top-right 完整日志 ↗")
            check(updateSheet.fullNotesLinkBtn.focusRingType == .default && updateSheet.progressBackToNotesBtn.focusRingType == .default, "UpdateLinkButton must preserve system focus ring for Full Keyboard Access")
            check(updateSheet.notesPrimaryBtn.title == "立即更新" && updateSheet.notesPrimaryBtn.keyEquivalent == "\r" && updateSheet.notesLaterBtn.keyEquivalent == "\u{1b}", "UpdateSheet notesAvailable must bind Return to primary CTA and Esc to Later")

            // State 2: Silent background pre-download stays inside Notes view with inline progress strip and "查看进度" CTA (UX-18)
            assistant.updateManager.simulateDownloading(sampleRelease, progressPercent: 48, completedBytes: 20_132_659, totalBytes: 41_943_040, silent: true)
            pump()
            check(updateSheet.displayMode == .notesBackgroundDownloading && updateSheet.notesBgProgressPercentLabel.stringValue == "48%" && updateSheet.notesPrimaryBtn.title == "查看进度", "Silent background pre-download must keep release notes visible with inline progress strip and 查看进度 CTA")

            // State 3: Explicit downloading (and verifying phase) -> progress view with View Notes + Continue in Background + Cancel
            assistant.updateManager.simulateDownloading(sampleRelease, progressPercent: 60, completedBytes: 25_165_824, totalBytes: 41_943_040, silent: false)
            pump()
            check(updateSheet.displayMode == .progressDownloading && !updateSheet.progressBackToNotesBtn.isHidden && !updateSheet.progressSecondaryBtn.isHidden && updateSheet.progressSecondaryBtn.title == "后台继续" && updateSheet.progressActionBtn.title == "取消下载" && updateSheet.progressActionBtn.keyEquivalent == "", "Explicit downloading state in sheet must show 查看更新内容, 后台继续, and 取消下载 without Return binding")

            assistant.updateManager.simulateDownloading(sampleRelease, progressPercent: 100, completedBytes: 41_943_040, totalBytes: 41_943_040, silent: false, verifying: true)
            pump()
            check(updateSheet.displayMode == .progressDownloading && updateSheet.progressTitleLabel.stringValue == "正在校验 v1.1.0…" && updateSheet.progressSubtitleLabel.stringValue == "正在校验 SHA-256 与 DMG 映像完整性…" && updateSheet.progressActionBtn.title == "取消本次更新", "Verifying phase in progress sheet must display verifying title, SHA-256/DMG subtitle, and 取消本次更新 CTA")

            // State 4: Download completed while sheet in progress flow -> progressReady without redundant badge/bar (UX-19)
            assistant.updateManager.simulateReadyToInstall(sampleRelease, dmgURL: fakeReadyDMG)
            pump()
            check(updateSheet.displayMode == .progressReady && updateSheet.progressReadyPill.isHidden && updateSheet.progressBar.isHidden && abs(updateSheet.sheet.contentRect(forFrameRect: updateSheet.sheet.frame).height - UpdateSheetController.progressReadySheetHeight) <= 1 && !updateSheet.progressBackToNotesBtn.isHidden && !updateSheet.progressSecondaryBtn.isHidden && updateSheet.progressSecondaryBtn.title == "稍后再说" && updateSheet.progressSecondaryBtn.keyEquivalent == "\u{1b}" && updateSheet.progressActionBtn.title == "重启并安装" && updateSheet.progressActionBtn.keyEquivalent == "\r", "Completed download in progress sheet must hide redundant 已就绪 pill and full bar, tighten height to progressReadySheetHeight, and keep 查看更新内容, 稍后再说 (Esc), and 重启并安装 (Return)")

            // Switching back to notes from progressReady enters notesPreDownloadedReady cleanly
            updateSheet.switchBackToNotes(); pump()
            check(updateSheet.displayMode == .notesPreDownloadedReady && updateSheet.notesTitleLabel.stringValue == "更新已就绪" && updateSheet.notesPrimaryBtn.title == "重启并安装" && updateSheet.notesPrimaryBtn.keyEquivalent == "\r", "Switching back to notes from progressReady must render notesPreDownloadedReady")

            // Failed state in sheet shows 重试更新 primary CTA
            assistant.updateManager.simulateFailed("本地校验异常"); pump()
            check(updateSheet.displayMode == .notesAvailable && updateSheet.notesPrimaryBtn.title == "重试更新" && !updateSheet.notesErrorLabel.isHidden, "Failed update state in sheet must display 重试更新 CTA and error label")

            // Clicking Star on About page softens About Star glyph
            assistant.recordStarPromptClicked(); pump()
            check(assistant.configuration.value.starPromptDismissed == true && aboutPage.githubStarBtn.softAccentTint == nil && aboutPage.githubStarBtn.image == nil, "Clicking Star on About page must persist starPromptDismissed and remove About Star glyph")
            updateSheet.closeSheet(); waitForSheetDetach(on: window, description: "UpdateSheetController close after HIG verification")
        }

        assistant.updateManager.simulateFailed("本地校验异常")
        aboutPage.refreshUpdateState()
        check(aboutPage.checkUpdateBtn.isHidden == false && aboutPage.updateMetaLabel.stringValue == "可重试" && aboutPage.releaseNotesBtn.isHidden, "About page failed state must show checkUpdateBtn, 可重试 and hide releaseNotesBtn")

        // GitHub 限流：Hero 右侧仅「前往下载页」一个按钮，短文案不套前缀、不裸露 HTTP 403
        assistant.updateManager.simulateCheckFailure("GitHub 访问受限，15:53 后可重试", kind: .rateLimited, rateLimitedUntil: Date().addingTimeInterval(1500))
        aboutPage.refreshUpdateState(); pump()
        check(aboutPage.checkUpdateBtn.isHidden && !aboutPage.releaseNotesBtn.isHidden && aboutPage.releaseNotesBtn.title == "前往下载页" && aboutPage.installNowBtn.isHidden && aboutPage.cancelDownloadBtn.isHidden, "Rate-limited About hero must show exactly one 前往下载页 button")
        check(aboutPage.updateStatusLabel.stringValue == "GitHub 访问受限，15:53 后可重试" && aboutPage.updateMetaLabel.isHidden, "Rate-limited status must be a single short sentence without 可重试 meta")
        try capture(window.contentView!, output.appendingPathComponent("about-rate-limited.png"))
        assistant.updateManager.simulateCheckFailure("GitHub 访问受限，15:53 后可重试", kind: .rateLimited, rateLimitedUntil: Date().addingTimeInterval(-1))
        aboutPage.refreshUpdateState()
        check(!aboutPage.checkUpdateBtn.isHidden && aboutPage.releaseNotesBtn.isHidden, "Expired rate limit must restore 检查更新 as the only hero button")
        assistant.updateManager.simulateCheckFailure("GitHub 拒绝访问，请检查网络或代理", kind: .accessDenied, rateLimitedUntil: nil)
        aboutPage.refreshUpdateState(); pump()
        check(!aboutPage.checkUpdateBtn.isHidden && aboutPage.releaseNotesBtn.isHidden && aboutPage.updateMetaLabel.stringValue == "可重试" && !aboutPage.updateMetaLabel.isHidden && aboutPage.updateStatusLabel.stringValue == "GitHub 拒绝访问，请检查网络或代理", "Access denied must keep 检查更新 + 可重试 with short copy")
        try capture(window.contentView!, output.appendingPathComponent("about-access-denied.png"))
        assistant.updateManager.simulateFailed("本地校验异常")
        aboutPage.refreshUpdateState()

        check(!aboutPage.versionSpecLabel.stringValue.isEmpty, "About page versionSpecLabel must not be empty")
        check(aboutPage.versionSpecLabel.stringValue.contains("Antigravity") && !aboutPage.versionSpecLabel.stringValue.contains("Build "), "About page versionSpecLabel must display Antigravity version without Build number")
        let aboutTexts = allTextValues(aboutPage.view)
        check(aboutTexts.contains("自动检查更新") && aboutTexts.contains("运行信息") && aboutTexts.contains("开源与支持") && aboutTexts.contains("目标应用") && aboutTexts.contains("GravityBox 数据目录"), "Simplified About page must render 自动检查更新, 运行信息, 开源与支持, 目标应用 and GravityBox 数据目录")
        let aboutArchPill = "macOS · \(AppUpdateManager.releaseArchSuffix)"
        check(!aboutTexts.contains("系统环境") && !aboutTexts.contains("构建与环境") && !aboutTexts.contains("本地数据与隐私原则") && !aboutTexts.contains(aboutArchPill) && !aboutTexts.contains { $0.contains("查看历史发行版本") }, "Simplified About page must omit redundant OS, build, privacy, arch pill and Releases subtitle rows")
        check(aboutPage.revealDataBtn.title == "在访达中显示", "About page revealDataBtn title must be 在访达中显示")
        check(aboutPage.githubIssuesBtn.title == "Issues", "About page githubIssuesBtn title must be Issues")
        check(aboutPage.githubStarBtn.title == "Star", "About page githubStarBtn title must be Star")

        assistant.updateManager.simulateRelease(nil)
        aboutPage.refreshUpdateState()
        check(!aboutPage.checkUpdateBtn.isHidden && aboutPage.installNowBtn.isHidden, "Clearing available release must restore 检查更新 button on About page")
        check(!aboutPage.statusLine.isHidden && aboutPage.updateStatusLabel.stringValue == "已是最新版本", "About page must display 已是最新版本 status after checking up-to-date")
        check(assistant.installUpdateButton?.isHidden == true, "Clearing available release must hide sidebar installUpdateButton again")
        check(aboutPage.releaseNotesBtn.isHidden && window.activeSheetWindow == nil, "Clearing available release must hide releaseNotesBtn without opening modal update sheet")
        // Verify unified inactive PillBadge styling across neutral/secondary tints
        let lightApp = NSAppearance(named: .aqua)!
        let darkApp = NSAppearance(named: .darkAqua)!
        for c in [Design.inactivePill, Design.secondary, NSColor.secondaryLabelColor, NSColor.systemGray] {
            check(PillBadge.isNeutralOrInactiveTint(c, in: lightApp), "Neutral/inactive tint must be recognized in Light mode")
            check(PillBadge.isNeutralOrInactiveTint(c, in: darkApp), "Neutral/inactive tint must be recognized in Dark mode")
        }
        check(!PillBadge.isNeutralOrInactiveTint(Design.blue, in: lightApp), "Active blue tint must not be treated as neutral/inactive")
        for scale in [TierBadge.Scale.regular, .compact] {
            check(scale.iconSize(for: .free) == 0, "FREE TierBadge must not reserve icon space for a bullseye")
            check(scale.iconSize(for: .pro) > 0, "PRO TierBadge must retain single-sparkle icon space")
            check(scale.iconSize(for: .ultra) > scale.iconSize(for: .pro), "ULTRA TierBadge must retain twin-sparkle icon space")
            let freeBadge = TierBadge("FREE", scale: scale)
            let proBadge = TierBadge("PRO", scale: scale)
            freeBadge.frame = NSRect(origin: .zero, size: freeBadge.intrinsicContentSize)
            freeBadge.layoutSubtreeIfNeeded()
            if let freeLbl = freeBadge.subviews.compactMap({ $0 as? NSTextField }).first {
                let leftGap = freeLbl.frame.minX
                let rightGap = freeBadge.bounds.width - freeLbl.frame.maxX
                check(abs(leftGap - rightGap) <= 1.0, "FREE TierBadge text must sit symmetrically centered without leading bullseye offset (left=\(leftGap), right=\(rightGap))")
            }
            check(proBadge.intrinsicContentSize.width > 0 && freeBadge.intrinsicContentSize.width > 0, "TierBadge intrinsic width must be positive")
        }

        // Capture Overview in idle (0 active models, 0 hourly tokens) to verify unified inactive capsules
        assistant.selectPage(0); window.setFrame(NSRect(origin: window.frame.origin, size: NSSize(width: 960, height: 640)), display: true); pump()
        assistant.cachedUsageReportsByPeriod["today"] = [
            "summary": totals,
            "byModel": [],
            "todayHourly": []
        ]
        assistant.overview!.updateReadinessMatrix()
        check(assistant.overview!.todayPeakBadge.stringValue == "24 小时分布" && assistant.overview!.rightBentoCountBadge.stringValue == "暂无调用", "Overview idle labels must show 24 小时分布 and 暂无调用")
        for (theme, appearance) in [("light", NSAppearance.Name.aqua), ("dark", NSAppearance.Name.darkAqua)] {
            window.appearance = NSAppearance(named: appearance)
            assistant.overview?.updateReadinessMatrix()
            window.contentView?.layoutSubtreeIfNeeded(); pump()
            try capture(window.contentView!, output.appendingPathComponent("\(theme)-overview-idle-pills.png"))
        }
        assistant.cachedUsageReportsByPeriod["today"] = [
            "ok": true,
            "period": "today",
            "snapshotId": "fixture-snapshot",
            "summary": totals,
            "byModel": models,
            "todayHourly": todayHourly
        ]
        assistant.overview!.updateReadinessMatrix()

        // Verify AccountsPage unified & per-card collapse/expand behavior and removal of Backup button
        assistant.selectPage(1); pump()
        let accPage = assistant.accountsPage!
        accPage.fetch(); pump()
        waitUntil(step: 0.01, description: "AccountsPage fetch to settle before collapse checks") {
            !assistant.accountListInFlight
                && !assistant.accountListPendingRefetch
                && accPage.cardsStack.arrangedSubviews.count == 3
        }
        window.appearance = NSAppearance(named: .aqua)
        window.contentView?.layoutSubtreeIfNeeded(); pump()
        func allAccButtons(_ v: NSView) -> [NSButton] { (v as? NSButton).map { [$0] } ?? v.subviews.flatMap { allAccButtons($0) } }
        check(!allAccButtons(accPage.view).contains { $0.title == "备份…" || $0.title == "导出备份…" }, "AccountsPage header must remove standalone 备份… and 导出备份… buttons")
        check(accPage.manageAccountsButton.title == "管理账号…" && accPage.manageAccountsButton.toolTip == nil, "AccountsPage header must expose 管理账号… button")
        check((accPage.toggleCollapseAllButton as? DesignButton)?.isQuietAccessory == false, "AccountsPage 收起配额/展开配额 button must match global capsule button style")
        check(accPage.autoSwitchStatusBadge.title == "已停用", "Smart switch disabled state must retain 已停用 pill badge")
        let offSubtitle = accPage.policySubtitleLabel.stringValue
        check(!offSubtitle.contains("需手动确认切换") && offSubtitle == L10n.t("accounts.smart_switch.subtitle_inactive"), "Standby advisor disabled state must show short progressive-disclosure summary: \(offSubtitle)")
        accPage.autoSwitchToggle.state = .on
        accPage.updateAutoSwitchState()
        check(accPage.autoSwitchStatusBadge.title.hasPrefix("已启用"), "Smart switch enabled state must display 已启用 pill badge")
        check(accPage.policySubtitleLabel.stringValue != offSubtitle && accPage.policySubtitleLabel.stringValue.contains("需手动确认切换"), "Smart switch enabled subtitle must expand full threshold & manual confirmation summary")
        accPage.autoSwitchToggle.state = .off
        accPage.updateAutoSwitchState()
        check(!accPage.toggleCollapseAllButton.isHidden && accPage.toggleCollapseAllButton.title == "收起配额", "AccountsPage header must show 收起配额 button when cards are expanded")
        let expandedFirstCardHeight = accPage.cardsStack.arrangedSubviews.first?.bounds.height ?? 0
        check(expandedFirstCardHeight > 180, "Expanded account card height must include full quota bars (>180pt)")
        verifyAccountsCardsGeometry(accPage, context: "accounts-all-expanded")

        accPage.toggleCollapseAllAccounts(); pump()
        window.contentView?.layoutSubtreeIfNeeded(); pump()
        check(accPage.isAllCollapsedMode && accPage.collapsedAccountIds.count == 3, "Clicking 收起配额 must collapse all 3 account cards")
        check(accPage.toggleCollapseAllButton.title == "展开配额", "Header button title must switch to 展开配额 when all cards are collapsed")
        check(assistant.configuration.value.accountsCollapsed == true, "Collapsing all accounts must persist accountsCollapsed = true in configuration")
        let collapsedFirstCardHeight = accPage.cardsStack.arrangedSubviews.first?.bounds.height ?? 0
        check(collapsedFirstCardHeight > 40 && collapsedFirstCardHeight < expandedFirstCardHeight - 100, "Collapsed account card height must shrink by >100pt (got \(collapsedFirstCardHeight) vs \(expandedFirstCardHeight))")
        let collapsedTexts = allTextValues(accPage.cardsStack)
        check(collapsedTexts.contains { $0.contains("Gemini 周 33%") && $0.contains("Claude/GPT 5h 0%") }, "Collapsed account card must display tightest inline quota summary with explicit period (got \(collapsedTexts))")
        verifyAccountsCardsGeometry(accPage, context: "accounts-all-collapsed")
        for (theme, appearance) in [("light", NSAppearance.Name.aqua), ("dark", NSAppearance.Name.darkAqua)] {
            window.appearance = NSAppearance(named: appearance)
            window.contentView?.layoutSubtreeIfNeeded(); pump()
            try capture(window.contentView!, output.appendingPathComponent("\(theme)-accounts-collapsed.png"))
        }

        // Toggle single account card expand while others stay collapsed
        let singleBtn = NSButton()
        singleBtn.identifier = NSUserInterfaceItemIdentifier("a")
        accPage.toggleSingleAccountCollapse(singleBtn); pump()
        window.contentView?.layoutSubtreeIfNeeded(); pump()
        check(!accPage.collapsedAccountIds.contains("a") && accPage.collapsedAccountIds.contains("b"), "Per-card collapse button must expand account a while keeping b collapsed")
        check(accPage.toggleCollapseAllButton.title == "收起配额", "When any card is expanded, header button must offer 收起配额")
        verifyAccountsCardsGeometry(accPage, context: "accounts-mixed-collapsed")

        // Collapse all again, then expand all
        accPage.toggleCollapseAllAccounts(); pump()
        check(accPage.collapsedAccountIds.count == 3 && accPage.toggleCollapseAllButton.title == "展开配额", "Clicking 收起配额 when partially expanded must collapse all cards")
        accPage.toggleCollapseAllAccounts(); pump()
        check(accPage.collapsedAccountIds.isEmpty && accPage.toggleCollapseAllButton.title == "收起配额" && assistant.configuration.value.accountsCollapsed == false, "Clicking 展开配额 must expand all cards and persist accountsCollapsed = false")

        let stableAccounts = AccountsPage(app: assistant)
        stableAccounts.updateAutoSwitchState()
        check(stableAccounts.autoSwitchToggle.isEnabled && stableAccounts.configButton.isEnabled, "All account switch controls must remain enabled for stable Antigravity")
        check(!allTextValues(stableAccounts.view).contains { $0.localizedCaseInsensitiveContains("Insiders") }, "Accounts UI must not mention Insiders")
        check(Assistant.desiredActivationPolicy(isWindowVisible: false, isWindowMiniaturized: false, isQuitting: false) == .accessory, "Closed main window must return to .accessory menu-bar-only mode")
        check(Assistant.desiredActivationPolicy(isWindowVisible: true, isWindowMiniaturized: false, isQuitting: false) == .regular, "Visible main window must use .regular mode for Stage Manager and Dock")
        check(Assistant.desiredActivationPolicy(isWindowVisible: false, isWindowMiniaturized: true, isQuitting: false) == .regular, "Miniaturized main window must stay .regular instead of dropping Dock association")
        check(Assistant.desiredActivationPolicy(isWindowVisible: true, isWindowMiniaturized: false, isQuitting: true) == .accessory, "Quitting app must revert to .accessory")
        let stableAdd = AddAccountSheet(app: assistant) {}
        check(stableAdd.currentButton.isEnabled, "Save current account must remain enabled")
        stableAdd.busy(false)
        check(stableAdd.currentButton.isEnabled, "Leaving busy state must keep save current account enabled")
        check(!allTextValues(stableAdd.window.contentView!).contains { $0.localizedCaseInsensitiveContains("Insiders") }, "AddAccountSheet UI must not mention Insiders")
        assistant.pageHost.subviews.forEach { $0.removeFromSuperview() }
        assistant.preferencesController = stableSettings
        assistant.currentPage = -1
        assistant.selectPage(4); window.setContentSize(NSSize(width: 1060, height: 760)); pump()
        try capture(window.contentView!, output.appendingPathComponent("stable-settings.png"))

        // Verify languagePopup, More menu language submenu, reachability, and live zh-Hans <-> en hot-switching
        check(stableSettings.languagePopup.isEnabled == true, "languagePopup must be enabled for supported Antigravity")
        check((stableSettings.hudSwitch as AnyObject) is DesignSwitch && (stableAccounts.autoSwitchToggle as AnyObject) is DesignSwitch, "Switches must use DesignSwitch to stay blue when window is unfocused")
        check(stableSettings.languagePopup.cell is DesignPopUpCell, "languagePopup must use DesignPopUpCell")
        check(stableSettings.languagePopup.fittingSize.width <= 110 && stableSettings.languagePopup.fittingSize.width >= Design.fittedPopUpWidth(stableSettings.languagePopup) - 0.5, "Chinese languagePopup must tightly fit longest option (got \(stableSettings.languagePopup.fittingSize.width))")
        check(stableSettings.refresh.fittingSize.width <= 112 && stableSettings.refresh.fittingSize.width >= Design.fittedPopUpWidth(stableSettings.refresh) - 0.5, "Chinese refresh popup must tightly fit longest option (got \(stableSettings.refresh.fittingSize.width))")
        check(stableSettings.languagePopup.itemArray.compactMap { $0.representedObject as? String } == ["system", "zh-Hans", "en"], "languagePopup must expose system, zh-Hans, and en options")
        check((stableSettings.languagePopup.selectedItem?.representedObject as? String) == "zh-Hans", "languagePopup must select zh-Hans when configuredLanguage=zh-Hans")
        check(stableSettings.languagePopup.toolTip == nil && stableSettings.hudSwitch.toolTip == nil, "Settings language/hud controls must not display hover tooltips")

        let unsupportedPrev = assistant.statusValue
        assistant.statusValue = LiveStatus(["mode": "unsupported", "appVersion": "2.25.0"])
        stableSettings.update()
        check(stableSettings.languagePopup.isEnabled == true && stableSettings.hudSwitch.isEnabled == true && stableSettings.translationSwitch.isEnabled == false, "unsupported localization must keep languagePopup and hudSwitch enabled while disabling translationSwitch")
        assistant.statusValue = unsupportedPrev
        stableSettings.update()

        // Verify More Menu (…) includes 显示语言 submenu directly above 对话状态栏
        let moreMenu = assistant.buildMoreMenu()
        let moreTitles = moreMenu.items.map(\.title)
        if let langIdx = moreTitles.firstIndex(of: "显示语言"), let hudIdx = moreTitles.firstIndex(of: "对话状态栏") {
            check(hudIdx == langIdx + 1, "对话状态栏 must sit directly below 显示语言 in More menu")
            let subCodes = moreMenu.items[langIdx].submenu?.items.compactMap { $0.representedObject as? String } ?? []
            check(subCodes == ["system", "zh-Hans", "en"], "显示语言 submenu must expose system, zh-Hans, and en items")
            let checkedItem = moreMenu.items[langIdx].submenu?.items.first { ($0.representedObject as? String) == "zh-Hans" }
            check(checkedItem?.state == .on, "显示语言 submenu must checkmark active configured language")
        } else {
            check(false, "More menu must contain both 显示语言 and 对话状态栏")
        }

        // Verify global zero-tooltip requirement across all pages and menu panel
        func hasNonEmptyTooltip(_ v: NSView) -> String? {
            if let tip = v.toolTip, !tip.isEmpty { return "\(type(of: v)): \(tip)" }
            for sub in v.subviews {
                if let found = hasNonEmptyTooltip(sub) { return found }
            }
            return nil
        }
        for pageView: NSView in [assistant.overview!.view, assistant.accountsPage!.view, assistant.usagePage!.view, assistant.insightsPage!.view, stableSettings.view!, aboutPage.view, menuPanel.view] {
            let found = hasNonEmptyTooltip(pageView)
            check(found == nil, "Global tooltip cleanup violated on view: \(found ?? "")")
        }

        // Verify unreachable backend disables HUD switch & menu toggle while preserving language selection
        assistant.reachable = false
        stableSettings.update()
        check(stableSettings.hudSwitch.isEnabled == false && stableSettings.hudSwitch.toolTip == nil, "hudSwitch must disable without tooltip when backend is unreachable")
        let menuDisabled = assistant.buildMoreMenu()
        check(menuDisabled.items.first { $0.title == "对话状态栏" }?.isEnabled == false, "Menu bar HUD toggle must be disabled when backend is unreachable")
        assistant.reachable = true
        stableSettings.update()
        check(stableSettings.hudSwitch.isEnabled == true, "hudSwitch must re-enable once backend becomes reachable")

        // Verify live global hot-switch to English across main window, more menu, and menu panel
        enCaptures = []
        let enFontWindowSize = NSSize(width: 880, height: 580)
        assistant.setGlobalLanguage("en")
        waitUntil(description: "setGlobalLanguage(en) callback") {
            lastLanguageCommand == "en" && assistant.statusValue.translationEnabled == false
        }
        pump()
        check(lastLanguageCommand == "en", "setGlobalLanguage(en) must send language_set(en)")
        check(L10n.shared.currentLocale == "en" && assistant.configuration.value.appLanguage == "en", "setGlobalLanguage(en) must update L10n locale and configuration")
        check(assistant.statusValue.translationEnabled == false, "English mode must disable Antigravity translation injection")
        check(assistant.names == ["Overview", "Accounts", "Usage", "Insights", "Settings", "About"], "Sidebar tabs must hot-switch to English: \(assistant.names)")
        check(assistant.launchApplicationButton?.title == "Open Antigravity", "Sidebar primary CTA must hot-switch to English")
        if let enWinItems = NSApp.windowsMenu?.items {
            let enWinTitles = enWinItems.map(\.title)
            check(["Close Window", "Minimize", "Zoom"].allSatisfy { enWinTitles.contains($0) }, "English Window menu must expose Close Window, Minimize, and Zoom: \(enWinTitles)")
            let zoomItem = enWinItems.first { $0.title == "Zoom" }
            check(zoomItem?.action == #selector(NSWindow.performZoom(_:)) && zoomItem?.target == nil, "English Zoom menu item must dispatch performZoom(_:) via responder chain")
        } else {
            check(false, "NSApp.windowsMenu must be installed in English mode")
        }
        let enMoreMenu = assistant.buildMoreMenu()
        let enMoreTitles = enMoreMenu.items.map(\.title)
        check(enMoreTitles.contains("Display Language") && enMoreTitles.contains("Session HUD") && enMoreTitles.contains("Settings…"), "More menu must hot-switch to English: \(enMoreTitles)")

        // Reset UsagePage back to Today before capturing English minimum-window screenshots so prior all-time assertions do not leave an empty trend chart
        if let resetUsage = assistant.usagePage {
            resetUsage.periodSegment.selectedSegment = 0
            resetUsage.periodChanged(resetUsage.periodSegment)
            resetUsage.fetch(force: true, interruptInFlight: true)
            pump()
            waitUntil(step: 0.01, description: "English 880x580 UsagePage today trend points to populate") {
                !resetUsage.loading && resetUsage.trendChart.points.contains(where: { $0.tokens > 0 })
            }
        }
        window.setContentSize(enFontWindowSize)
        for (theme, appearance) in [("light", NSAppearance.Name.aqua), ("dark", NSAppearance.Name.darkAqua)] {
            window.appearance = NSAppearance(named: appearance)
            for page in 0..<6 {
                assistant.selectPage(page); pump()
                if page == 3, let ip = assistant.insightsPage {
                    waitUntil(timeout: 3.0, step: 0.02, description: "English InsightsPage cards to finish loading before capture") {
                        !ip.loading && ip.latestReport != nil && !ip.tileCards.isEmpty && ip.tileCards.values.allSatisfy { !$0.isSkeleton }
                    }
                    pump()
                }
                window.contentView?.layoutSubtreeIfNeeded()
                let capName = "en-\(theme)-880x580-\(page).png"
                try capture(window.contentView!, output.appendingPathComponent(capName))
                enCaptures.append(capName)
                check((window.contentView?.fittingSize.width ?? 0) <= 880, "English page \(page) (\(theme)) exceeds 880pt minimum window width")
            }
        }
        // Assert no CJK Han leakage on static Settings & About UI views when active locale is English
        assistant.selectPage(4); pump()
        let enSettings = assistant.preferencesController!
        check((enSettings.languagePopup.selectedItem?.representedObject as? String) == "en", "English Settings languagePopup must select en")
        check(enSettings.languagePopup.fittingSize.width <= 136 && enSettings.languagePopup.fittingSize.width >= Design.fittedPopUpWidth(enSettings.languagePopup) - 0.5, "English languagePopup must tightly fit longest option (got \(enSettings.languagePopup.fittingSize.width))")
        check(enSettings.refresh.fittingSize.width <= 128 && enSettings.refresh.fittingSize.width >= Design.fittedPopUpWidth(enSettings.refresh) - 0.5, "English refresh popup must tightly fit longest option (got \(enSettings.refresh.fittingSize.width))")
        let hanPattern = "[\\u4E00-\\u9FFF]"
        let allowedNativeNames = Set(L10n.shared.supportedLocales.map(\.nativeName))
        let localizedViews: [(String, NSView)] = [("Insights", assistant.insightsPage!.view), ("Settings", enSettings.view!), ("About", assistant.aboutPage!.view)]
        for (label, view) in localizedViews {
            let leaks = allTextValues(view).filter { !allowedNativeNames.contains($0) && $0.range(of: hanPattern, options: .regularExpression) != nil }
            check(leaks.isEmpty, "English \(label) page must not contain untranslated Chinese labels: \(leaks)")
        }

        // Capture Light/Dark English MenuPanel snapshots (Usage / Quota / Accounts)
        let enMenuPanel = assistant.ensureMenuPanelController()
        let enPanelHost = makeHeadlessHostWindow(width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight)
        enPanelHost.contentViewController = enMenuPanel
        enExtraCaptures = []
        for (theme, appearance) in [("light", NSAppearance.Name.aqua), ("dark", NSAppearance.Name.darkAqua)] {
            enPanelHost.appearance = NSAppearance(named: appearance)
            enMenuPanel.selectTab(0, persist: false); enMenuPanel.panelWillOpen(); pump()
            enPanelHost.setContentSize(enMenuPanel.preferredContentSize); enPanelHost.contentView?.layoutSubtreeIfNeeded(); pump()
            let panelName = "en-\(theme)-menu-panel-usage.png"
            try capture(enPanelHost.contentView!, output.appendingPathComponent(panelName))
            enCaptures.append(panelName)
            enMenuPanel.selectTab(1, persist: false); pump()
            enPanelHost.setContentSize(enMenuPanel.preferredContentSize); enPanelHost.contentView?.layoutSubtreeIfNeeded(); pump()
            let quotaName = "en-\(theme)-menu-panel-quota.png"
            try capture(enPanelHost.contentView!, output.appendingPathComponent(quotaName))
            enExtraCaptures.append(quotaName)
            enMenuPanel.selectTab(2, persist: false); pump()
            enPanelHost.setContentSize(enMenuPanel.preferredContentSize); enPanelHost.contentView?.layoutSubtreeIfNeeded(); pump()
            let accName = "en-\(theme)-menu-panel-accounts.png"
            try capture(enPanelHost.contentView!, output.appendingPathComponent(accName))
            enExtraCaptures.append(accName)
        }
        enMenuPanel.selectTab(0, persist: false); pump()
        check(enMenuPanel.tokensTile.titleLabel.stringValue == "Tokens" && enMenuPanel.requestsTile.titleLabel.stringValue == "Requests" && enMenuPanel.costTile.titleLabel.stringValue == "Est. API Cost", "English MenuPanel KPI tiles must use English titles")
        enPanelHost.orderOut(nil)

        // Capture Light/Dark 1100x760 English full-layout main pages & Maintenance sheet for README
        if let enUsagePage = assistant.usagePage {
            enUsagePage.periodSegment.selectedSegment = 0
            enUsagePage.periodChanged(enUsagePage.periodSegment)
            enUsagePage.fetch(force: true, interruptInFlight: true)
            pump()
            waitUntil(step: 0.01, description: "en UsagePage today trend points to populate") {
                !enUsagePage.loading && enUsagePage.trendChart.points.contains(where: { $0.tokens > 0 })
            }
        }
        let enFullWindowSize = NSSize(width: 1100, height: 760)
        window.setFrame(NSRect(origin: window.frame.origin, size: enFullWindowSize), display: true)
        for (theme, appearance) in [("light", NSAppearance.Name.aqua), ("dark", NSAppearance.Name.darkAqua)] {
            window.appearance = NSAppearance(named: appearance)
            for page in 0..<6 {
                assistant.selectPage(page); pump()
                if page == 1 {
                    waitUntil(step: 0.01, description: "en-\(theme)-1100x760 AccountsPage to settle") {
                        !assistant.accountListInFlight
                            && !assistant.accountListPendingRefetch
                            && assistant.accountsPage?.activeId == activeId
                    }
                } else if page == 2 {
                    waitUntil(step: 0.01, description: "en-\(theme)-1100x760 UsagePage to settle") {
                        assistant.usagePage?.loading == false
                    }
                } else if page == 3 {
                    waitUntil(step: 0.01, description: "en-\(theme)-1100x760 InsightsPage to settle") {
                        assistant.insightsPage?.loading == false
                    }
                }
                window.contentView?.layoutSubtreeIfNeeded()
                let capName = "en-\(theme)-1100x760-\(page).png"
                try capture(window.contentView!, output.appendingPathComponent(capName))
                enExtraCaptures.append(capName)
            }
            assistant.selectPage(4); pump()
            let enMaintSheet = MaintenanceSheetController(app: assistant)
            enMaintSheet.sheet.appearance = NSAppearance(named: appearance)
            enMaintSheet.cachePage.fetch(force: true); pump()
            waitUntil(step: 0.01, description: "en-\(theme) maintSheet scan to complete") { !enMaintSheet.cachePage.busy }
            enMaintSheet.sheet.contentView?.layoutSubtreeIfNeeded(); pump()
            let maintLeaks = allTextValues(enMaintSheet.sheet.contentView!).filter { !allowedNativeNames.contains($0) && $0.range(of: hanPattern, options: .regularExpression) != nil }
            check(maintLeaks.isEmpty, "English Maintenance sheet must not contain untranslated Chinese labels: \(maintLeaks)")
            let maintName = "en-\(theme)-maintenance-sheet.png"
            try capture(enMaintSheet.sheet.contentView!, output.appendingPathComponent(maintName))
            enExtraCaptures.append(maintName)
            enMaintSheet.closeSheet(); pump()
        }

        // Hot-switch back to Simplified Chinese and verify restoration
        assistant.setGlobalLanguage("zh-Hans"); pump()
        check(lastLanguageCommand == "zh-Hans" && L10n.shared.currentLocale == "zh-Hans", "setGlobalLanguage(zh-Hans) must restore Simplified Chinese locale")
        check(assistant.names == ["总览", "账号", "用量", "洞察", "设置", "关于"], "Sidebar tabs must restore to Chinese")
        if let zhWinItems = NSApp.windowsMenu?.items {
            let zhWinTitles = zhWinItems.map(\.title)
            check(["关闭窗口", "最小化", "缩放"].allSatisfy { zhWinTitles.contains($0) }, "Chinese Window menu must expose 关闭窗口, 最小化, and 缩放: \(zhWinTitles)")
            let zoomItem = zhWinItems.first { $0.title == "缩放" }
            check(zoomItem?.action == #selector(NSWindow.performZoom(_:)) && zoomItem?.target == nil, "Chinese 缩放 menu item must dispatch performZoom(_:) via responder chain")
            check(!window.collectionBehavior.contains(.fullScreenPrimary), "Main window must keep + zoom button behavior without fullScreenPrimary")
        } else {
            check(false, "NSApp.windowsMenu must be installed in Chinese mode")
        }
        window.appearance = nil
        window.setContentSize(NSSize(width: 1060, height: 760))
        assistant.selectPage(4); pump()
        fixtureStatus["translationEnabled"] = true
        fixtureStatus["mode"] = "adaptive"
        assistant.statusValue = LiveStatus(fixtureStatus)
        let restoredSettings = assistant.preferencesController!
        restoredSettings.update()
        check(restoredSettings.hudSwitch.isEnabled == true && restoredSettings.hudSwitch.state == .on, "hudSwitch must default to on and enabled when translation is active")
        restoredSettings.hudSwitch.state = .off
        restoredSettings.toggleHud()
        pump()
        check(lastHudCommandEnabled == false && assistant.configuration.value.hudEnabled == false, "Turning off hudSwitch must send hud_set(false) and persist hudEnabled=false")
        restoredSettings.hudSwitch.state = .on
        restoredSettings.toggleHud()
        pump()
        check(lastHudCommandEnabled == true && assistant.configuration.value.hudEnabled == true, "Turning on hudSwitch must send hud_set(true) and persist hudEnabled=true")

        DesktopApplicationTarget.installedChannelsOverride = ["stable"]
        check(DesktopApplicationTarget.bothInstalled == false, "Single-app mode must report bothInstalled == false")
        check(DesktopApplicationTarget.effectiveChannel(configured: "insiders") == "stable", "Single-app mode must auto-fallback to sole installed app")
        DesktopApplicationTarget.installedChannelsOverride = ["insiders"]
        check(DesktopApplicationTarget.installedChannels().isEmpty, "Insiders alone is not a supported installation")
        check(DesktopApplicationTarget.preferredLaunchPath() == "/Applications/Antigravity.app", "Launch must not fall back to Insiders")
        DesktopApplicationTarget.installedChannelsOverride = nil

        // Exercise the real download/cache path with local fixture bytes; no external requests or installation.
        let updateRoot = state.appendingPathComponent("update-integrity-fixtures")
        try FileManager.default.createDirectory(at: updateRoot, withIntermediateDirectories: true)
        let fakeDMG = updateRoot.appendingPathComponent("source.dmg")
        try Data("synthetic package".utf8).write(to: fakeDMG)
        let malformed = updateRoot.appendingPathComponent("malformed.sha256")
        try Data("invalid".utf8).write(to: malformed)
        let wrongName = updateRoot.appendingPathComponent("wrong-name.sha256")
        try Data((String(repeating: "0", count: 64) + "  Other.dmg\n").utf8).write(to: wrongName)
        let mismatch = updateRoot.appendingPathComponent("mismatch.sha256")
        let targetDMGName = "GravityBox-9.9.9-\(AppUpdateManager.releaseArchSuffix).dmg"
        try Data((String(repeating: "0", count: 64) + "  \(targetDMGName)\n").utf8).write(to: mismatch)
        let sources: [URL?] = [nil, updateRoot.appendingPathComponent("missing.sha256"), malformed, wrongName, mismatch]
        for source in sources {
            let release = AppReleaseInfo(version: "9.9.9", tagName: "v9.9.9", title: "fixture", changelog: "", publishedDate: "", htmlURL: URL(string: "https://example.invalid")!, dmgURL: fakeDMG, sha256URL: source)
            var finished = false, accepted = false
            assistant.updateManager.preDownloadRelease(release, silent: false) { result in
                if case .success = result { accepted = true }
                finished = true
            }
            waitUntil(description: "preDownloadRelease to finish") {
                finished
            }
            check(finished && !accepted && assistant.updateManager.downloadedDMGURL == nil, "Invalid or missing checksum must never produce an installable package")
        }
        let cachedDMG = state.appendingPathComponent("updates/v9.9.9/\(targetDMGName)")
        try FileManager.default.createDirectory(at: cachedDMG.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("previously verified synthetic package".utf8).write(to: cachedDMG)
        let cachedHash = try UpdatePackageIntegrity.fileHash(cachedDMG)
        try Data("\(cachedHash)  \(cachedDMG.lastPathComponent)\n".utf8).write(to: cachedDMG.appendingPathExtension("sha256"))
        try AppUpdateManager.verifyCachedDownload(cachedDMG)
        try Data("tampered cached package".utf8).write(to: cachedDMG)
        var rejectedCache = false
        do { try AppUpdateManager.verifyCachedDownload(cachedDMG) } catch { rejectedCache = true }
        check(rejectedCache, "Cached packages must be rehashed before installation")
        assistant.updateManager.simulateRelease(nil)

        Assistant.applicationChannel = "stable"
        assistant.configuration.value.applicationChannel = "stable"

        // B1/B2: 主窗口闲置卸载安全守卫、活跃洞察首帧缓存保留与重建完整性回归
        assistant.selectPage(2); pump()
        assistant.selectPage(3); pump()
        let activeInsightsKey = assistant.activeInsightsBootstrapCacheKey()
        assistant.cachedInsightsBootstrapReports["perf-probe"] = ["ok": true]
        check(!assistant.releaseMainWindowIfIdleNow(), "可见主窗口绝不得触发闲置卸载")
        if let activeWin = assistant.window {
            activeWin.orderOut(nil); pump()
        }
        check(assistant.releaseMainWindowIfIdleNow(), "隐藏且无活跃 Sheet/任务的主窗口必须允许闲置卸载")
        check(assistant.window == nil, "闲置卸载后 window 必须置空")
        check(assistant.overview == nil && assistant.usagePage == nil && assistant.insightsPage == nil, "闲置卸载后重型页面控制器必须释放")
        check(assistant.cachedInsightsBootstrapReports["perf-probe"] == nil, "闲置卸载后非活跃洞察冗余缓存必须裁剪")
        check(assistant.cachedInsightsBootstrapReports.count <= 1, "闲置卸载后洞察内存缓存最多保留 1 份活跃作用域快照 (actual=\(assistant.cachedInsightsBootstrapReports.count))")
        check(assistant.cachedInsightsBootstrapReports[activeInsightsKey] != nil, "闲置卸载后必须保留当前活跃作用域洞察首帧快照以避免重开闪骨架")
        check(!PosterExportRenderer.hasWarmWebViewForTest, "闲置卸载后离屏 WKWebView 必须释放")
        // 再次打开主窗口必须干净重建、无重复侧栏列且洞察页零骨架直出
        assistant.showPanel(); pump()
        check(assistant.window != nil, "闲置卸载后再次 showPanel 必须重建主窗口")
        check(assistant.sidebar.numberOfColumns == 1, "重建主窗口后侧边栏列数必须保持唯一 (actual=\(assistant.sidebar.numberOfColumns))")
        check(assistant.currentPage == 3, "重建主窗口后应保留关闭前的导航页签 (actual=\(assistant.currentPage))")
        check(assistant.insightsPage?.latestReport != nil, "闲置重建洞察页必须立即命中首帧快照而非回到骨架态")
        check(assistant.insightsPage?.tileCards.values.allSatisfy { !$0.isSkeleton } == true, "闲置重建洞察页所有卡片必须直接渲染非骨架内容")
        // 非默认范围（如 30d）下闲置卸载必须同时保留 active 30d 与 default 90d，并裁剪其他冗余键
        let prevRangeIdx = assistant.insightsSelectedRangeIndex
        let prevAcc = assistant.insightsSelectedAccount
        let prevEnv = assistant.insightsSelectedEnvironment
        let default90Key = assistant.defaultInsightsBootstrapCacheKey()
        let range30Key = assistant.insightsBootstrapCacheKey(range: "30d", accountId: "all", environmentId: "all")
        let range365Key = assistant.insightsBootstrapCacheKey(range: "365d", accountId: "all", environmentId: "all")
        assistant.insightsPage?.selectedRangeIndex = 0
        assistant.insightsSelectedRangeIndex = 0
        assistant.insightsSelectedAccount = "all"
        assistant.insightsSelectedEnvironment = "all"
        assistant.cachedInsightsBootstrapReports[default90Key] = ["cards": ["dev_profile": [:]]]
        assistant.cachedInsightsBootstrapReports[range30Key] = ["cards": ["dev_profile": [:]]]
        assistant.cachedInsightsBootstrapReports[range365Key] = ["cards": ["dev_profile": [:]]]
        assistant.cachedInsightsBootstrapReports["perf-probe-2"] = ["ok": true]
        if let activeWin = assistant.window {
            activeWin.orderOut(nil); pump()
        }
        check(assistant.releaseMainWindowIfIdleNow(), "非默认洞察范围隐藏主窗口也必须允许闲置卸载")
        check(assistant.cachedInsightsBootstrapReports[range30Key] != nil, "闲置卸载必须保留当前活跃 30d 洞察快照")
        check(assistant.cachedInsightsBootstrapReports[default90Key] != nil, "闲置卸载必须同时保留默认 90d 洞察快照以避免下次冷启动闪骨架")
        check(assistant.cachedInsightsBootstrapReports[range365Key] == nil && assistant.cachedInsightsBootstrapReports["perf-probe-2"] == nil, "闲置卸载必须裁剪非活跃且非默认的洞察快照")
        check(assistant.cachedInsightsBootstrapReports.count == 2, "非默认范围闲置卸载后应仅保留活跃与默认 2 份洞察快照 (actual=\(assistant.cachedInsightsBootstrapReports.count))")
        assistant.insightsSelectedRangeIndex = prevRangeIdx
        assistant.insightsSelectedAccount = prevAcc
        assistant.insightsSelectedEnvironment = prevEnv
        assistant.showPanel(); pump()

        // B3: 总览首帧缓存与最新 cachedAccounts 自动对齐 + invalidateUsageReportCache 占位态防误报回归
        let nowSec = Date().timeIntervalSince1970
        let staleYesterdaySec = nowSec - 86400
        assistant.cachedDashboardBootstrapSummary = [
            "accounts": [
                "currentAccountId": "acc-fresh",
                "activeEmail": "fresh@example.com",
                "activeName": "Fresh User",
                "activeTier": "PRO",
                "quotaLastUpdated": staleYesterdaySec,
                "isStale": true,
                "geminiFiveHourRemaining": 10
            ],
            "usage": [
                "todayTokens": 999,
                "totalTokens": 999,
                "estimatedUsd": 1.0,
                "requestCount": 1
            ]
        ]
        assistant.activeAccountId = "acc-fresh"
        assistant.cachedAccounts = [[
            "id": "acc-fresh",
            "email": "fresh@example.com",
            "name": "Fresh User",
            "subscription_tier": "PRO",
            "quotaLastUpdated": nowSec,
            "geminiFiveHourRemaining": 96,
            "geminiWeeklyRemaining": 88,
            "claudeFiveHourRemaining": 100,
            "claudeWeeklyRemaining": 90
        ]]
        let syncedAccounts = assistant.syncDashboardBootstrapAccountsFromCache()
        check(syncedAccounts, "当 cachedAccounts 配额时间戳更新时，必须同步回填 cachedDashboardBootstrapSummary")
        let syncedDashAcc = assistant.cachedDashboardBootstrapSummary?["accounts"] as? [String: Any]
        check((syncedDashAcc?["geminiFiveHourRemaining"] as? Int) == 96, "同步后的总览首帧快照必须包含最新 5h 配额")
        check((syncedDashAcc?["isStale"] as? Bool) == false, "同步后的最新配额快照不得继续标记 isStale=true")

        assistant.invalidateUsageReportCache()
        check(assistant.cachedDashboardBootstrapSummary?["usage"] == nil, "invalidateUsageReportCache 必须清除陈旧的 dashboard usage 段")
        check((assistant.cachedDashboardBootstrapSummary?["usagePendingSync"] as? Bool) == true, "invalidateUsageReportCache 必须标记 usagePendingSync=true 以避免重开误报用量读取失败")
        check(assistant.cachedDashboardBootstrapSummary?["accounts"] != nil, "invalidateUsageReportCache 必须保留同步后的最新 accounts 配额")
    }
}
