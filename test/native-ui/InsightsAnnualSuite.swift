import Cocoa
#if canImport(GravityBoxCore)
@testable import GravityBoxCore
#endif

extension FixtureContext {
    func runInsightsAnnualSuite() throws {
        // 7) 三项 UI 细节优化回归：请求明细微胶囊统一、日历底栏文案与 9pt 内轴对齐、原位日/月/年三级下钻与 Esc 分层回退
        do {
            let uiFixState = state.appendingPathComponent("ui-polish-host")
            let uiFixHost = Assistant(state: uiFixState)
            uiFixHost.configuration = try ConfigurationStore(state: uiFixHost.state)
            uiFixHost.bridge = BackendBridge(resources: uiFixHost.state, state: uiFixHost.state)
            uiFixHost.cachedAccounts = [
                ["id": "uifix-1", "name": "Primary", "email": "primary@example.invalid", "subscription_tier": "PRO"]
            ]

            for locale in ["zh-Hans", "en"] {
                _ = L10n.shared.setLanguage(locale, notify: false)
                let uiWin = makeHeadlessHostWindow(width: 880, height: 580)
                defer { uiWin.orderOut(nil) }
                uiFixHost.window = uiWin
                let uiUsage = UsagePage(app: uiFixHost)
                uiWin.contentView = uiUsage.view
                uiWin.contentView?.layoutSubtreeIfNeeded()

                check(type(of: uiUsage.requestDetailsButton) == DesignDisclosureButton.self && type(of: uiUsage.quotaEstimateButton) == DesignDisclosureButton.self, "UI-Polish#1 (\(locale)): requestDetailsButton and quotaEstimateButton must share DesignDisclosureButton")
                check(abs(uiUsage.requestDetailsButton.bounds.height - DesignDisclosureButton.pillHeight) <= 0.5 && abs(uiUsage.quotaEstimateButton.bounds.height - DesignDisclosureButton.pillHeight) <= 0.5, "UI-Polish#1 (\(locale)): both disclosure pills must keep \(DesignDisclosureButton.pillHeight)pt height (req=\(uiUsage.requestDetailsButton.bounds.height), est=\(uiUsage.quotaEstimateButton.bounds.height))")
                let expectedReqTitle = locale == "en" ? "Request Log" : "请求明细"
                check(uiUsage.requestDetailsButton.title == expectedReqTitle && !uiUsage.requestDetailsButton.title.contains("…"), "UI-Polish#1 (\(locale)): requestDetailsButton title must match '\(expectedReqTitle)' without ellipsis (got '\(uiUsage.requestDetailsButton.title)')")

                uiUsage.applyCustomDateRange(startDate: "2026-12-08", endDate: "2026-12-01")
                pump()
                check(!uiUsage.requestDetailsButton.isEnabled, "UI-Polish#1 (\(locale)): invalid range must disable UsageCardActionPillButton")
                uiUsage.applyCustomDateRange(startDate: "2026-12-01", endDate: "2026-12-04")
                pump()
                check(uiUsage.requestDetailsButton.isEnabled, "UI-Polish#1 (\(locale)): valid range must re-enable UsageCardActionPillButton")
                uiWin.contentView = nil
                uiFixHost.window = nil
            }

            // Issue 2 & 3 on UsageCustomRangePopoverController (zh-Hans)
            _ = L10n.shared.setLanguage("zh-Hans", notify: false)
            let popVC = UsageCustomRangePopoverController(
                startDate: "2026-11-30",
                endDate: "2026-12-04",
                cycleOptions: [],
                activeCycleId: nil,
                activeCalendarPreset: .thisWeek
            )
            var customDismissCount = 0
            popVC.onDismiss = { customDismissCount += 1 }
            let popWin = makeHeadlessHostWindow(width: 550, height: 420)
            defer { popWin.orderOut(nil) }
            popWin.contentViewController = popVC
            popVC.view.layoutSubtreeIfNeeded()
            let fitPop = popVC.view.fittingSize
            popWin.setContentSize(NSSize(width: max(550, ceil(fitPop.width)), height: ceil(fitPop.height)))
            popVC.view.layoutSubtreeIfNeeded()

            check(popVC.hintLabel.stringValue == "点击日历选择起止日期" && !popVC.hintLabel.stringValue.contains("月历"), "UI-Polish#2: calendar hint copy must say 日历 instead of 月历 (got '\(popVC.hintLabel.stringValue)')")
            let hintRect = popVC.hintLabel.convert(popVC.hintLabel.bounds, to: popVC.view)
            let cycleInnerRect = popVC.cycleInfoTitleLabel.convert(popVC.cycleInfoTitleLabel.bounds, to: popVC.view)
            let calBoxRect = popVC.calBox.convert(popVC.calBox.bounds, to: popVC.view)
            let hintAlignX = hintRect.minX + popVC.hintLabel.alignmentRectInsets.left
            let cycleAlignX = cycleInnerRect.minX + popVC.cycleInfoTitleLabel.alignmentRectInsets.left
            check(abs(hintAlignX - cycleAlignX) <= 1.0 && abs(hintAlignX - (calBoxRect.minX + 9.0)) <= 1.0, "UI-Polish#2: footer hint aligned minX (\(hintAlignX)) must align with card inner axis (\(cycleAlignX)) at calBox+9 (\(calBoxRect.minX + 9.0))")
            check(popVC.view.bounds.height <= 425.0, "UI-Polish#2: unfolded popover height must eliminate redundant bottom gap (got \(popVC.view.bounds.height))")

            let daysHeight = popVC.view.bounds.height
            check(popVC.pickerMode == .days && !popVC.gridView.isHiddenOrHasHiddenAncestor && popVC.monthYearGridView.isHidden, "UI-Polish#3: initial mode must be .days")
            popVC.togglePickerMode()
            popVC.view.layoutSubtreeIfNeeded()
            check(popVC.pickerMode == .months && popVC.gridView.isHiddenOrHasHiddenAncestor && !popVC.monthYearGridView.isHidden, "UI-Polish#3: first title click must enter .months grid")
            check(popVC.monthYearGridView.visibleCellTitles.count == 12 && popVC.monthTitleButton.title.contains("2026"), "UI-Polish#3: months grid must display 12 months of 2026 (got '\(popVC.monthTitleButton.title)')")
            check(abs(popVC.view.bounds.height - daysHeight) <= 1.0, "UI-Polish#3: switching to .months must keep zero height jump")

            popVC.togglePickerMode()
            popVC.view.layoutSubtreeIfNeeded()
            check(popVC.pickerMode == .years && popVC.monthYearGridView.visibleYears == Array(2016...2027), "UI-Polish#3: second title click must enter 12-year .years grid (got \(popVC.monthYearGridView.visibleYears))")
            check(abs(popVC.view.bounds.height - daysHeight) <= 1.0, "UI-Polish#3: switching to .years must keep zero height jump")

            popVC.prevMonth()
            check(popVC.monthYearGridView.visibleYears == Array(2004...2015) && popVC.monthTitleButton.title == "2004 – 2015", "UI-Polish#3: prev button in .years must page backward 12 years")

            popVC.cancelOperation(nil)
            check(popVC.pickerMode == .months && customDismissCount == 0, "UI-Polish#3: first Esc from .years must return to .months without closing popover")
            popVC.cancelOperation(nil)
            check(popVC.pickerMode == .days && customDismissCount == 0, "UI-Polish#3: second Esc from .months must return to .days without closing popover")
            popVC.cancelOperation(nil)
            check(customDismissCount == 1, "UI-Polish#3: Esc from .days must dismiss popover")

            popVC.setPickerMode(.years)
            popVC.selectYear(2024)
            check(popVC.pickerMode == .months && popVC.monthTitleButton.title.contains("2024"), "UI-Polish#3: picking 2024 in .years must transition to .months of 2024")
            popVC.selectMonth(year: 2024, month: 5)
            check(popVC.pickerMode == .days && Calendar(identifier: .gregorian).dateComponents([.year, .month], from: popVC.displayedMonthStart) == DateComponents(year: 2024, month: 5), "UI-Polish#3: picking May 2024 must return to .days at 2024-05")

            // Render visual snapshots for days / months / years on opaque aqua backdrop
            let snapVC = UsageCustomRangePopoverController(
                startDate: "2026-11-30",
                endDate: "2026-12-04",
                cycleOptions: [],
                activeCycleId: nil,
                activeCalendarPreset: .thisWeek
            )
            let snapBox = NSBox()
            snapBox.boxType = .custom
            snapBox.borderWidth = 0
            snapBox.contentViewMargins = .zero
            snapBox.fillColor = NSColor(srgbRed: 0.945, green: 0.96, blue: 0.985, alpha: 1.0)
            snapBox.translatesAutoresizingMaskIntoConstraints = false
            snapBox.addSubview(snapVC.view)
            pin(snapVC.view, to: snapBox)
            let snapWin = makeHeadlessHostWindow(width: 550, height: 420)
            snapWin.appearance = NSAppearance(named: .aqua)
            snapWin.contentView = snapBox
            snapBox.layoutSubtreeIfNeeded()
            let snapFit = snapBox.fittingSize
            snapWin.setContentSize(NSSize(width: max(550, ceil(snapFit.width)), height: ceil(snapFit.height)))
            for (mode, fileName) in [
                (DesignCalendarPickerMode.days, "ui-polish-popover-days.png"),
                (DesignCalendarPickerMode.months, "ui-polish-popover-months.png"),
                (DesignCalendarPickerMode.years, "ui-polish-popover-years.png")
            ] {
                snapVC.setPickerMode(mode)
                snapBox.layoutSubtreeIfNeeded()
                try capture(snapBox, output.appendingPathComponent(fileName))
            }
            snapWin.orderOut(nil)

            // English zero-Chinese leak across days/months/years
            _ = L10n.shared.setLanguage("en", notify: false)
            let enPopVC = UsageCustomRangePopoverController(
                startDate: "2026-11-30",
                endDate: "2026-12-04",
                cycleOptions: [],
                activeCycleId: nil,
                activeCalendarPreset: .thisWeek
            )
            let enPopWin = makeHeadlessHostWindow(width: 550, height: 420)
            defer { enPopWin.orderOut(nil) }
            enPopWin.contentViewController = enPopVC
            for mode in [DesignCalendarPickerMode.days, .months, .years] {
                enPopVC.setPickerMode(mode)
                enPopVC.view.layoutSubtreeIfNeeded()
                let leaks = allTextValues(enPopVC.view).filter { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) != nil }
                check(leaks.isEmpty, "UI-Polish#3 EN: mode \(mode) must contain zero Chinese text (found \(leaks))")
                check(enPopVC.monthYearGridView.visibleCellTitles.allSatisfy { $0.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) == nil }, "UI-Polish#3 EN: month/year grid cells must contain zero Chinese text")
            }

            _ = L10n.shared.setLanguage("zh-Hans", notify: false)
        }

        // Wave 1 审计修复回归：Mac-P1-1 / Mac-P2-1..5 / D3-1 / D3-2
        do {
            let savedLocale = L10n.shared.currentLocale
            defer { _ = L10n.shared.setLanguage(savedLocale, notify: false) }
            _ = L10n.shared.setLanguage("zh-Hans", notify: false)
            let fm = FileManager.default

            func makeSyntheticBundle(_ url: URL, version: String, payload: String) throws {
                try fm.createDirectory(at: url.appendingPathComponent("Contents/MacOS"), withIntermediateDirectories: true)
                try fm.createDirectory(at: url.appendingPathComponent("Contents/_CodeSignature"), withIntermediateDirectories: true)
                try Data(payload.utf8).write(to: UpdateInstaller.executable(url))
                try Data("synthetic sealed".utf8).write(to: url.appendingPathComponent("Contents/_CodeSignature/CodeResources"))
                let info: [String: Any] = ["CFBundleIdentifier": "local.gravitybox.app", "CFBundleShortVersionString": version]
                let plistData = try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
                try plistData.write(to: url.appendingPathComponent("Contents/Info.plist"))
            }

            // 1) Mac-P1-1 + Mac-P2-3: prepared 孤立备份清理、未跳过事务检查、以及 downloadRelease 异步哈希校验缓存 DMG
            let updAuditDir = state.appendingPathComponent("mac-audit-update-reg", isDirectory: true)
            try? fm.removeItem(at: updAuditDir)
            try fm.createDirectory(at: updAuditDir, withIntermediateDirectories: true)
            let updAppsDir = updAuditDir.appendingPathComponent("Apps", isDirectory: true)
            try fm.createDirectory(at: updAppsDir, withIntermediateDirectories: true)
            let oldTargetApp = updAppsDir.appendingPathComponent("GravityBox.app")
            let stagedNewApp = updAuditDir.appendingPathComponent("staged-new.app")
            try makeSyntheticBundle(oldTargetApp, version: "1.0.0", payload: "old-binary")
            try makeSyntheticBundle(stagedNewApp, version: "2.1.0", payload: "new-binary")

            let prepStateDir = updAuditDir.appendingPathComponent("state", isDirectory: true)
            try fm.createDirectory(at: prepStateDir, withIntermediateDirectories: true)
            let prepTxWork = prepStateDir.appendingPathComponent("updates/transactions/install-prepared-orphan", isDirectory: true)
            try fm.createDirectory(at: prepTxWork, withIntermediateDirectories: true)

            let cachedV21DMG = prepStateDir.appendingPathComponent("updates/v2.1.0/GravityBox-2.1.0-\(AppUpdateManager.releaseArchSuffix).dmg")
            try fm.createDirectory(at: cachedV21DMG.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("synthetic valid dmg payload".utf8).write(to: cachedV21DMG)
            let cachedV21Hash = try UpdatePackageIntegrity.fileHash(cachedV21DMG)
            try Data("\(cachedV21Hash)  \(cachedV21DMG.lastPathComponent)\n".utf8).write(to: cachedV21DMG.appendingPathExtension("sha256"))

            let prepReceiptURL = try UpdateInstaller.prepare(
                stagedApp: stagedNewApp,
                target: oldTargetApp,
                work: prepTxWork,
                version: "2.1.0",
                dmg: cachedV21DMG,
                validate: { _, _, _ in }
            )
            let prepReceipt = try JSONDecoder().decode(UpdateInstallReceipt.self, from: Data(contentsOf: prepReceiptURL))
            check(prepReceipt.phase == "prepared" && fm.fileExists(atPath: prepReceipt.backupPath), "Mac-P1-1: prepare must create prepared receipt and backup bundle")
            check(AppUpdateManager.hasPendingOrUnresolvedUpdateTransactions(stateDir: prepStateDir), "Mac-P1-1: prepared transaction must prevent launch cleanup fast-path skip")

            let prepHost = Assistant(state: prepStateDir)
            prepHost.configuration = try ConfigurationStore(state: prepStateDir)
            prepHost.configuration.value.lastCleanedVersion = "1.0.0"
            prepHost.bridge = BackendBridge(resources: state, state: prepStateDir)

            let mismatchedClean = prepHost.updateManager.cleanupObsoleteUpdateArtifacts(
                successfulLaunchConfirmed: true,
                currentVersionOverride: "1.0.0",
                detachMountedVolumes: false,
                currentAppBundleOverride: stagedNewApp
            )
            check(mismatchedClean >= 0 && fm.fileExists(atPath: prepReceipt.backupPath) && fm.fileExists(atPath: prepTxWork.path), "Mac-P1-1: prepared cleanup must preserve backup & txDir when running bundle hash mismatches oldAppHash")

            let cleanedPrepared = prepHost.updateManager.cleanupObsoleteUpdateArtifacts(
                successfulLaunchConfirmed: true,
                currentVersionOverride: "1.0.0",
                detachMountedVolumes: false,
                currentAppBundleOverride: oldTargetApp
            )
            check(cleanedPrepared >= 2 && !fm.fileExists(atPath: prepReceipt.backupPath) && !fm.fileExists(atPath: prepTxWork.path), "Mac-P1-1: prepared cleanup must remove unexchanged .GravityBox-backup and txDir when matching oldAppHash")
            check(!AppUpdateManager.hasPendingOrUnresolvedUpdateTransactions(stateDir: prepStateDir), "Mac-P1-1: resolved transactions must allow launch cleanup fast-path")

            let cachedRel = AppReleaseInfo(
                version: "2.1.0",
                tagName: "v2.1.0",
                title: "GravityBox v2.1.0",
                changelog: "- Cached async verify",
                publishedDate: "2026-12-04",
                htmlURL: URL(string: "https://github.com/Enzoo404/gravitybox/releases/tag/v2.1.0")!,
                dmgURL: nil,
                sha256URL: nil
            )
            prepHost.updateManager.downloadRelease(cachedRel)
            waitUntil(step: 0.01, description: "Mac-P2-3 downloadRelease async cached verification") {
                if case .readyToInstall = prepHost.updateManager.state { return true }
                return false
            }
            check(prepHost.updateManager.downloadedDMGURL?.standardizedFileURL == cachedV21DMG.standardizedFileURL, "Mac-P2-3: downloadRelease must verify cached DMG off main thread and transition to .readyToInstall")

            // 2) Mac-P2-2 & Mac-P2-4: UpdateSheetController 圆点动态颜色渲染 + 多行报错高度自适应防挤压
            let sheetWin = makeHeadlessHostWindow(width: 880, height: 580)
            defer { sheetWin.orderOut(nil) }
            let sheetHost = Assistant(state: state.appendingPathComponent("mac-audit-sheet-host"))
            sheetHost.configuration = try ConfigurationStore(state: sheetHost.state)
            sheetHost.bridge = BackendBridge(resources: state, state: sheetHost.state)
            sheetHost.window = sheetWin
            let sheetRel = AppReleaseInfo(
                version: "2.2.0",
                tagName: "v2.2.0",
                title: "GravityBox v2.2.0",
                changelog: "- First bullet line\n- Second bullet line",
                publishedDate: "2026-12-04",
                htmlURL: URL(string: "https://github.com/Enzoo404/gravitybox/releases/tag/v2.2.0")!,
                dmgURL: URL(string: "https://example.invalid/GravityBox-2.2.0-\(AppUpdateManager.releaseArchSuffix).dmg"),
                sha256URL: URL(string: "https://example.invalid/GravityBox-2.2.0-\(AppUpdateManager.releaseArchSuffix).dmg.sha256")
            )
            sheetHost.updateManager.simulateRelease(sheetRel)
            sheetHost.presentUpdateSheet()
            pump(0.04)
            if let updSheet = sheetHost.updateSheetController, let root = updSheet.sheet.contentView {
                root.layoutSubtreeIfNeeded()
                func collectAllViews(_ v: NSView) -> [NSView] {
                    [v] + v.subviews.flatMap { collectAllViews($0) }
                }
                let allSheetViews = collectAllViews(root)
                let bulletDots = allSheetViews.filter {
                    String(describing: type(of: $0)) == "UpdateBulletDotView"
                        && abs($0.bounds.width - 5.5) <= 0.6
                        && abs($0.bounds.height - 5.5) <= 0.6
                }
                check(bulletDots.count == 2, "Mac-P2-2: expected 2 changelog bullet dots (got \(bulletDots.count))")
                check(bulletDots.allSatisfy { type(of: $0) != NSView.self && $0.layer?.backgroundColor == nil }, "Mac-P2-2: bullet dots must render dynamically without static .cgColor layer capture")
                updSheet.sheet.appearance = NSAppearance(named: .darkAqua)
                root.needsDisplay = true
                pump(0.01)
                updSheet.sheet.appearance = NSAppearance(named: .aqua)

                let longErrMsg = "安装校验失败：这是一个跨越多行显示的长错误信息，用来确认失败提示在两到三行以上展开后依然完整可见，并且不会向上挤压更新日志滚动卡片区域的可视高度，确保用户能完整阅读错误原因并重试安装。"
                sheetHost.updateManager.simulateFailed(longErrMsg)
                updSheet.refreshState(animatedResize: false)
                root.layoutSubtreeIfNeeded()
                let sheetContentH = updSheet.sheet.contentRect(forFrameRect: updSheet.sheet.frame).height
                let notesScrollH = findFirst(root, as: NSScrollView.self)?.bounds.height ?? 0
                check(!updSheet.notesErrorLabel.isHidden && sheetContentH > UpdateSheetController.notesSheetHeight + 24.0, "Mac-P2-4: multi-line failure banner must expand sheet height beyond fixed +20pt (got \(sheetContentH))")
                check(notesScrollH >= 135.0, "Mac-P2-4: expanding error height must preserve notes scroll area >= 135pt (got \(notesScrollH))")
                updSheet.closeSheet()
                waitForSheetDetach(on: sheetWin, description: "mac-audit-sheet detach")
            } else {
                check(false, "Mac-P2-2/4: failed to present UpdateSheetController")
            }
            sheetHost.window = nil

            // 3) D3-1 + D3-2 + Mac-P2-1 + Mac-P2-5
            let d3Iso = ISO8601DateFormatter()
            let d3Future5h = d3Iso.string(from: Date().addingTimeInterval(4 * 3600 + 20 * 60))
            let d3FutureWeekly = d3Iso.string(from: Date().addingTimeInterval(3 * 86_400 + 4 * 3600))
            let d3QuotaGroups: [[String: Any]] = [
                [
                    "key": "gemini",
                    "displayName": "Gemini",
                    "brands": ["gemini"],
                    "isStandalone": false,
                    "availability": "available",
                    "quotaState": "known",
                    "windows": [
                        ["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.42, "stale": false, "resetTime": d3Future5h],
                        ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.78, "stale": false, "resetTime": d3FutureWeekly]
                    ]
                ]
            ]

            // D3-1: unsaved SSH account drills into quota cycle -> selectedEnvironmentId becomes "all", cycle stays valid
            let d31Dir = state.appendingPathComponent("mac-audit-d31", isDirectory: true)
            try? fm.removeItem(at: d31Dir)
            try fm.createDirectory(at: d31Dir, withIntermediateDirectories: true)
            let d31Host = Assistant(state: d31Dir)
            d31Host.configuration = try ConfigurationStore(state: d31Dir)
            d31Host.bridge = BackendBridge(resources: state, state: d31Dir)
            d31Host.reachable = true
            d31Host.cachedAccounts = []
            d31Host.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "usage_summary" {
                    return [
                        "ok": true,
                        "period": payload["period"] as? String ?? "today",
                        "snapshotId": "d31-snap",
                        "selectedEnvironmentId": payload["environmentId"] as? String ?? "all",
                        "selectedAccountId": payload["accountId"] as? String ?? "all",
                        "summary": ["availability": "complete", "totalTokens": 1000, "requestCount": 2, "estimatedUsd": 0.5],
                        "byModel": []
                    ]
                }
                if cmd == "usage_events" {
                    return [
                        "ok": true,
                        "snapshotId": "d31-log-snap",
                        "total": 0,
                        "rows": [],
                        "scope": "Test"
                    ]
                }
                return ["ok": true]
            }
            d31Host.syncEnvironmentsFromPayload([
                "environments": [
                    ["environmentId": "local", "kind": "local", "hostLabel": "本机", "lifecycleState": "online", "focused": true],
                    ["environmentId": "ssh:unsaved-node", "kind": "ssh", "hostLabel": "unsaved-node", "lifecycleState": "online", "windowCount": 1, "accountEmail": "ssh-unsaved@example.invalid", "accountName": "SSH Unsaved", "subscription_tier": "PRO", "quota": ["quotaGroups": d3QuotaGroups]]
                ],
                "environmentsRevision": 21,
                "focusedEnvironmentId": "local"
            ], notifyUI: false)
            let d31Win = makeHeadlessHostWindow(width: 880, height: 580)
            defer { d31Win.orderOut(nil) }
            d31Host.window = d31Win
            let d31Usage = UsagePage(app: d31Host)
            d31Host.usagePage = d31Usage
            d31Win.contentView = d31Usage.view
            waitUntil(step: 0.01, description: "d31Usage initial load") { !d31Usage.loading }
            d31Usage.applyExternalFilter(period: 0, environmentId: "ssh:unsaved-node")
            waitUntil(step: 0.01, description: "d31Usage ssh filter load") { !d31Usage.loading }
            if let sshCycle = d31Usage.resolveQuotaCycleCatalog().first(where: { $0.isAvailable && $0.window == "5h" }) {
                d31Usage.applyQuotaCycleOption(sshCycle)
                waitUntil(step: 0.01, description: "d31Usage ssh cycle load") { !d31Usage.loading }
                check(d31Usage.selectedEnvironmentId == "all" && d31Usage.selectedAccountId == "ssh-unsaved@example.invalid" && d31Usage.activeQuotaCycle != nil, "D3-1: drilling unsaved SSH cycle must scope to ssh-unsaved email")
                let persistedOpts = d31Usage.resolveQuotaCycleCatalog()
                check(persistedOpts.contains(where: { $0.isAvailable && $0.id == sshCycle.id }), "D3-1: resolveQuotaCycleCatalog must still resolve unsaved SSH host after environmentId flips to all")
                d31Usage.showQuotaEquivalenceSheet()
                pump(0.05)
                if let qSheet = d31Usage.quotaEquivalenceSheet {
                    check(qSheet.targetAccountId == "ssh-unsaved@example.invalid" && qSheet.cycleOptions.contains(where: { $0.isAvailable }), "D3-1: QuotaEquivalenceSheetController must resolve unsaved SSH account pools when environmentId is all")
                    qSheet.closeSheet()
                    waitForSheetDetach(on: d31Win, description: "d31 quota sheet detach")
                } else {
                    check(false, "D3-1: expected QuotaEquivalenceSheetController to open")
                }

                // Mac-P2-5: UsageLogController customRangeBadge refreshes on L10n.didChangeNotification
                d31Usage.showLog()
                pump(0.05)
                if let d31Log = d31Usage.logController {
                    let zhBadge = d31Log.customRangeBadge.title
                    check(zhBadge.contains("5 小时") || zhBadge.contains("周期") || zhBadge.contains("Gemini"), "Mac-P2-5: zh customRangeBadge must start in Chinese (got '\(zhBadge)')")
                    _ = L10n.shared.setLanguage("en", notify: true)
                    pump(0.04)
                    let enBadge = d31Log.customRangeBadge.title
                    check(enBadge != zhBadge && enBadge.range(of: "[\\u4E00-\\u9FFF]", options: .regularExpression) == nil, "Mac-P2-5: language switch must refresh customRangeBadge without CJK leak (got '\(enBadge)')")
                    d31Log.closeSheet()
                    waitForSheetDetach(on: d31Win, description: "d31 usage log detach")
                    _ = L10n.shared.setLanguage("zh-Hans", notify: false)
                } else {
                    check(false, "Mac-P2-5: expected UsageLogController to open")
                }

                // Mac-P2-1: external environment sync via update() clears environmentIdBeforeQuotaCycle & reconciles activeQuotaCycle
                d31Host.setUsageFilterScope(.local, persist: false, syncOverview: false, syncUsagePage: false, syncMenuPanel: false)
                d31Usage.update(force: true)
                waitUntil(step: 0.01, description: "Mac-P2-1 external env update") { !d31Usage.loading }
                check(d31Usage.selectedEnvironmentId == "local" && d31Usage.environmentIdBeforeQuotaCycle == nil, "Mac-P2-1: UsagePage.update() on external env change must clear environmentIdBeforeQuotaCycle")
                check(d31Usage.activeQuotaCycle == nil, "Mac-P2-1: UsagePage.update() switching to mismatched local env must clear stale SSH activeQuotaCycle")
                d31Usage.periodSegment.selectedSegment = 0
                d31Usage.periodChanged(d31Usage.periodSegment)
                waitUntil(step: 0.01, description: "Mac-P2-1 periodChanged after external sync") { !d31Usage.loading }
                check(d31Usage.selectedEnvironmentId == "local", "Mac-P2-1: returning to regular period after external env change must keep local instead of reverting to stale pre-cycle SSH host")
            } else {
                check(false, "D3-1: expected available SSH quota cycle")
            }
            d31Win.contentView = nil
            d31Host.usagePage = nil
            d31Host.window = nil

            // D3-2: unsaved local live account must not steal cachedAccounts.first quota cycles
            let d32Dir = state.appendingPathComponent("mac-audit-d32", isDirectory: true)
            try? fm.removeItem(at: d32Dir)
            try fm.createDirectory(at: d32Dir, withIntermediateDirectories: true)
            let d32Host = Assistant(state: d32Dir)
            d32Host.configuration = try ConfigurationStore(state: d32Dir)
            d32Host.bridge = BackendBridge(resources: state, state: d32Dir)
            d32Host.bridge.fixtureReply = { payload in
                let cmd = payload["command"] as? String ?? ""
                if cmd == "usage_summary" {
                    return [
                        "ok": true,
                        "period": payload["period"] as? String ?? "today",
                        "snapshotId": "d32-snap",
                        "selectedEnvironmentId": payload["environmentId"] as? String ?? "all",
                        "selectedAccountId": payload["accountId"] as? String ?? "all",
                        "summary": ["availability": "empty", "totalTokens": 0, "requestCount": 0, "estimatedUsd": 0],
                        "byModel": []
                    ]
                }
                return ["ok": true]
            }
            d32Host.reachable = true
            d32Host.cachedAccounts = [[
                "id": "saved-other",
                "name": "Saved Other",
                "email": "saved-other@example.invalid",
                "subscription_tier": "PRO",
                "quotaGroups": d3QuotaGroups
            ]]
            d32Host.activeAccountId = "saved-other"
            d32Host.statusValue.liveAccountEmail = "unsaved-live@example.invalid"
            let d32Win = makeHeadlessHostWindow(width: 880, height: 580)
            defer { d32Win.orderOut(nil) }
            d32Host.window = d32Win
            let d32Usage = UsagePage(app: d32Host)
            d32Host.usagePage = d32Usage
            d32Win.contentView = d32Usage.view
            waitUntil(step: 0.01, description: "d32Usage initial load") { !d32Usage.loading }

            let unsavedNoDashOpts = d32Usage.resolveQuotaCycleCatalog()
            check(unsavedNoDashOpts.allSatisfy { !$0.isAvailable && $0.targetAccountId == "unsaved-live@example.invalid" }, "D3-2: unsaved local live account without own dashboard quota must not inherit cachedAccounts.first cycles")

            d32Host.cachedDashboardBootstrapSummary = [
                "accounts": [
                    "activeEmail": "unsaved-live@example.invalid",
                    "activeName": "Live Unsaved",
                    "activeTier": "ULTRA",
                    "quotaGroups": d3QuotaGroups
                ]
            ]
            let unsavedWithDashOpts = d32Usage.resolveQuotaCycleCatalog()
            check(unsavedWithDashOpts.contains(where: { $0.isAvailable && $0.targetAccountId == "unsaved-live@example.invalid" && $0.remainingPct == 42 }), "D3-2: unsaved local live account must resolve its own dashboard bootstrap quota cycles")
            d32Win.contentView = nil
            d32Host.usagePage = nil
            d32Host.window = nil

            // 4) P0 回归：关闭 QuotaEquivalenceSheetController 及同构弹窗并在宿主释放后立即触发 L10n.didChangeNotification / privacyMask 零崩溃（不使用 autoreleasepool 掩盖）
            let lifeDir = state.appendingPathComponent("mac-audit-sheet-lifecycle", isDirectory: true)
            try? fm.removeItem(at: lifeDir)
            try fm.createDirectory(at: lifeDir, withIntermediateDirectories: true)
            var lifeHost: Assistant? = Assistant(state: lifeDir)
            lifeHost?.configuration = try ConfigurationStore(state: lifeDir)
            lifeHost?.bridge = BackendBridge(resources: state, state: lifeDir)
            lifeHost?.bridge.fixtureReply = { payload in
                if (payload["command"] as? String) == "usage_summary" {
                    return ["ok": true, "summary": ["availability": "empty", "totalTokens": 0, "requestCount": 0, "estimatedUsd": 0], "byModel": []]
                }
                return ["ok": true]
            }
            lifeHost?.reachable = true
            let lifeWin = makeHeadlessHostWindow(width: 880, height: 580)
            defer { lifeWin.orderOut(nil) }
            lifeHost?.window = lifeWin

            let lifeCycleOpts = UsageQuotaCycleCatalog.buildOptions(
                contract: QuotaPresentation.contract(["quotaGroups": d3QuotaGroups]),
                targetAccountId: "life-acc",
                separateFamilies: true
            )
            let closedQESheet = QuotaEquivalenceSheetController(
                app: lifeHost!,
                cycleOptions: lifeCycleOpts,
                targetAccountId: "life-acc",
                accountDisplayName: "Life Host",
                accountEmail: "life@example.invalid",
                subscriptionTier: "PRO"
            )
            closedQESheet.show(in: lifeWin)
            pump(0.03)
            let prevClosedQETitle = closedQESheet.sheet.title
            closedQESheet.closeSheet()
            waitForSheetDetach(on: lifeWin, description: "lifecycle QESheet detach")

            let closedPricingSheet = PricingSyncSheetController(app: lifeHost!)
            closedPricingSheet.show(in: lifeWin, payload: ["synced": true, "prices": [:], "status": ["modelCount": 0]])
            pump(0.02)
            let prevClosedPricingTitle = closedPricingSheet.sheet.title
            closedPricingSheet.closeSheet()
            waitForSheetDetach(on: lifeWin, description: "lifecycle PricingSyncSheet detach")

            let unshownQESheet = QuotaEquivalenceSheetController(
                app: lifeHost!,
                cycleOptions: lifeCycleOpts,
                targetAccountId: "life-acc",
                accountDisplayName: "Life Host",
                accountEmail: "life@example.invalid",
                subscriptionTier: "PRO"
            )
            let lingeringPolicySheet = AccountPolicySheet(
                app: lifeHost!,
                config: ["strategy": "priority", "monitored_model": "all", "reserve_percentage": 10, "candidate_min_percentage": 30],
                saved: {}
            )
            let lingeringAddSheet = AddAccountSheet(app: lifeHost!, accountCount: 0, saved: {})
            let lingeringMaintSheet = MaintenanceSheetController(app: lifeHost!)
            let lingeringUpdateSheet = UpdateSheetController(app: lifeHost!)

            final class WeakHostBox { weak var value: Assistant?; init(_ v: Assistant?) { value = v } }
            let deadLifeHostBox = WeakHostBox(lifeHost)
            lifeHost?.window = nil
            lifeHost = nil
            pump(0.02)
            check(deadLifeHostBox.value == nil, "Lifecycle P0: short-lived Assistant host must deallocate while sheet controllers remain alive")

            _ = L10n.shared.setLanguage("en", notify: true)
            NotificationCenter.default.post(name: Assistant.privacyMaskDidChangeNotification, object: nil)
            pump(0.02)
            check(closedQESheet.sheet.title == prevClosedQETitle, "Lifecycle P0: closed QuotaEquivalenceSheetController must unregister observers and ignore post-close L10n notifications")
            check(closedPricingSheet.sheet.title == prevClosedPricingTitle, "Lifecycle P0: closed PricingSyncSheetController must unregister observers and ignore post-close L10n notifications")
            _ = L10n.shared.setLanguage("zh-Hans", notify: true)
            pump(0.01)
            _ = (closedQESheet, closedPricingSheet, unshownQESheet, lingeringPolicySheet, lingeringAddSheet, lingeringMaintSheet, lingeringUpdateSheet)
            lifeWin.orderOut(nil)
        }

        // D9: 正交状态字段（connectionState / hudState）双语契约
        do {
            _ = L10n.shared.setLanguage("zh-Hans", notify: false)
            let connectedLive = LiveStatus([
                "mode": "connected",
                "connectionState": "connected",
                "hudState": "active",
                "hudEnabled": true,
                "locale": "zh-Hans",
                "windows": 1,
            ])
            check(connectedLive.isConnected == true, "D9: connectedLive.isConnected must be true")
            check(connectedLive.title == L10n.t("status.connected", fallback: "已连接"), "D9: Chinese connected status must show 已连接")
            check(connectedLive.color == .systemGreen, "D9: connected status color must be systemGreen")

            let hudDisabledLive = LiveStatus([
                "mode": "connected",
                "connectionState": "connected",
                "hudState": "disabled",
                "hudEnabled": false,
                "locale": "zh-Hans",
                "windows": 1,
            ])
            check(hudDisabledLive.isConnected == true, "D9: connected with HUD disabled must remain connected")
            check(hudDisabledLive.hudState == "disabled", "D9: hudState must parse disabled")
            check(hudDisabledLive.title == L10n.t("status.connected", fallback: "已连接"), "D9: connected with HUD disabled must show 已连接")
            check(hudDisabledLive.color == .systemGreen, "D9: connected with HUD disabled color must remain systemGreen")
        }

        // D10: 第三方配额池自适应（仅 Claude 账号隐藏 GPT 文案与 OpenAI 图标，含 GPT 账号自动恢复 Claude/GPT 与双图标）
        do {
            _ = L10n.shared.setLanguage("zh-Hans", notify: false)
            let claudeOnlyAcc: [String: Any] = [
                "id": "d10-claude-only",
                "email": "d10-claude@example.invalid",
                "subscription_tier": "ULTRA",
                "quotaGroups": [
                    ["key": "gemini", "displayName": "Gemini", "summaryLabel": "Gemini", "brands": ["gemini"], "isStandalone": false, "availability": "available", "quotaState": "known", "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.90, "stale": false]]],
                    ["key": "claude", "displayName": "Claude", "summaryLabel": "Claude", "brands": ["claude"], "isStandalone": false, "availability": "available", "quotaState": "known", "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.82, "stale": false], ["id": "weekly", "period": "weekly", "label": "每周", "known": true, "remaining": 0.70, "stale": false]]]
                ]
            ]
            let claudeOnlyContract = QuotaPresentation.contract(claudeOnlyAcc)
            let claudeGroup = claudeOnlyContract.displayGroups.first { $0.key == "claude" }
            check(claudeGroup?.displayName == "Claude" && claudeGroup?.brands == ["claude"], "D10: Claude-only account must keep single Claude title and icon brand")
            let claudeOnlySummary = QuotaPresentation.menuAccountSummary(claudeOnlyAcc)
            check(claudeOnlySummary.contains("Claude") && !claudeOnlySummary.contains("GPT"), "D10: Claude-only summary must omit GPT")
            let claudeOnlyChoices = QuotaPresentation.monitoredScopeChoices(for: claudeOnlyAcc).filter { !$0.isSeparator }.map(\.title)
            check(claudeOnlyChoices.contains("Claude") && !claudeOnlyChoices.contains("Claude/GPT"), "D10: Policy scope popup must adapt to Claude when GPT is absent")
            let claudeOnlySub = QuotaPresentation.monitoredScopeSubtitle(for: "claude", activeAccount: claudeOnlyAcc)
            check(claudeOnlySub.contains("Claude") && !claudeOnlySub.contains("GPT"), "D10: Claude policy subtitle must omit GPT when GPT is absent")

            let dualAcc: [String: Any] = [
                "id": "d10-dual",
                "email": "d10-dual@example.invalid",
                "subscription_tier": "PRO",
                "quotaGroups": [
                    ["key": "claude", "displayName": "Claude/GPT", "summaryLabel": "Claude/GPT", "brands": ["claude", "gpt"], "isStandalone": false, "availability": "available", "quotaState": "known", "windows": [["id": "5h", "period": "5h", "label": "5 小时", "known": true, "remaining": 0.80, "stale": false]]]
                ]
            ]
            let dualGroup = QuotaPresentation.contract(dualAcc).displayGroups.first { $0.key == "claude" }
            check(dualGroup?.displayName == "Claude/GPT" && dualGroup?.brands == ["claude", "openai"], "D10: Account with both Claude and GPT must preserve Claude/GPT and dual brands")
            let dualChoices = QuotaPresentation.monitoredScopeChoices(for: dualAcc).filter { !$0.isSeparator }.map(\.title)
            check(dualChoices.contains("Claude/GPT"), "D10: Policy scope popup must show Claude/GPT when both brands exist")
        }

        // InsightsPage + DetailSheet + AnnualReportSheet Stage 2 regression checks
        do {
            _ = L10n.shared.setLanguage("zh-Hans", notify: true); pump()
            check(assistant.navSymbolName(row: 3, selected: false) == "chart.xyaxis.line", "Sidebar insights outline icon must use chart.xyaxis.line")
            check(assistant.navSymbolName(row: 3, selected: true) == "chart.xyaxis.line", "Sidebar insights selected icon must use chart.xyaxis.line")
            check(assistant.navSymbolWeight(row: 3, selected: true) == .bold, "Sidebar insights selected icon must use bold weight to balance no-fill symbol")
            assistant.selectPage(3); pump()
            waitUntil(step: 0.01, description: "InsightsPage fixture load") {
                assistant.insightsPage?.loading == false
            }
            window.setContentSize(NSSize(width: 880, height: 580)); pump()
            window.contentView?.layoutSubtreeIfNeeded()
            let insPage = assistant.insightsPage!
            let texts = allTextValues(insPage.view)
            check(texts.contains("额度价值") && texts.contains("算力账单") && texts.contains("开发画像"), "InsightsPage must render 8 localized bento card titles")
            check(!texts.contains("效率、价值与配额") && !texts.contains("节律、深潜与体感"), "InsightsPage must omit section group headings for clean 2-column Bento pairing")
            check(texts.contains("$42.6") && texts.contains("82.4%"), "InsightsPage must populate fixture KPI values")
            check(!texts.contains("查看用量明细 →") && !texts.contains(where: { $0.contains("本地账本覆盖") }), "InsightsPage must omit bottom footer info and usage link")
            check(!insPage.scopeButton.isHidden, "InsightsPage must render merged scope trigger pill aligned with UsagePage")
            check(findViewById(insPage.view, "insights-annual-report-btn")?.isHidden == false, "R-12: InsightsPage must show annual report header button when annualReportEntryEnabled is true")
            // T3-15: Verify seasonal year-end invitation card visibility in Dec / Jan 1-20 window
            do {
                let cal = Calendar.current
                let now = Date()
                let m = cal.component(.month, from: now)
                let d = cal.component(.day, from: now)
                if m == 12 || (m == 1 && d <= 20) {
                    check(findViewById(insPage.view, "insights-year-end-card")?.isHidden == false, "T3-15: InsightsPage must display seasonal insights-year-end-card when annualReportEntryEnabled is true in seasonal window")
                }
            }
            insPage.openAnnualReport(); pump()
            check(insPage.annualSheet != nil, "R-12: openAnnualReport must present AnnualReportSheet when annualReportEntryEnabled is true")
            insPage.annualSheet?.dismissSheet(); pump()

            // Verify uniform 2x4 equal-width equal-height Bento geometry + keyboard accessibility
            func collectTileCards(_ v: NSView) -> [InsightTileCardView] {
                var out: [InsightTileCardView] = []
                if let card = v as? InsightTileCardView { out.append(card) }
                for sub in v.subviews { out.append(contentsOf: collectTileCards(sub)) }
                return out
            }
            let tiles = collectTileCards(insPage.view)
            let tileById = Dictionary(uniqueKeysWithValues: tiles.map { ($0.cardId, $0) })
            check(tiles.count == 8, "InsightsPage must render all 8 Bento tile cards, got \(tiles.count)")
            for tile in tiles {
                check(tile.acceptsFirstResponder, "InsightTileCardView(\(tile.cardId)) must accept first responder for keyboard focus")
            }
            if let devTile = tileById["dev_profile"], let mixTile = tileById["model_mix"] {
                check(abs(devTile.frame.width - mixTile.frame.width) <= 1.5, "Row 1 dev_profile (\(devTile.frame.width)) and model_mix (\(mixTile.frame.width)) must share equal 1:1 width")
                check(abs(devTile.frame.height - mixTile.frame.height) <= 1.5, "Row 1 cards must share equal height")
            }
            if let compTile = tileById["compute_value"], let cacheTile = tileById["cache_hit"] {
                check(abs(compTile.frame.width - cacheTile.frame.width) <= 1.5, "Paired Bento cards (Row 2) must share equal width")
                if let devTile = tileById["dev_profile"] {
                    check(abs(devTile.frame.width - compTile.frame.width) <= 1.5, "Row 1 and Row 2 cards must share identical column width for an aligned center gutter")
                    check(abs(devTile.frame.height - compTile.frame.height) <= 2.0, "Row 1 and Row 2 cards must share uniform height")
                }
            }
            if let rhythmTile = tileById["coding_rhythm"], let depthTile = tileById["session_depth"] {
                check(abs(rhythmTile.frame.width - depthTile.frame.width) <= 1.5, "Paired Bento cards (Row 3) must share equal width")
            }
            if let velTile = tileById["token_velocity"], let quotaTile = tileById["quota_value"] {
                check(abs(velTile.frame.width - quotaTile.frame.width) <= 1.5, "Paired Bento cards (Row 4) must share equal width with zero full-width orphan")
            }

            // Verify cold-launch bootstrap cache renders immediately (non-skeleton) and offline->online recovery fetches live data
            do {
                let prevReachable = assistant.reachable
                assistant.reachable = false
                let cachedColdPage = InsightsPage(app: assistant)
                let cachedTiles = collectTileCards(cachedColdPage.view)
                check(cachedTiles.count == 8 && cachedTiles.allSatisfy { !$0.isSkeleton }, "Cold-launch InsightsPage with bootstrap cache must render non-skeleton cards immediately even before backend is reachable")
                let cachedTexts = allTextValues(cachedColdPage.view)
                check(cachedTexts.contains("$42.6") && cachedTexts.contains("82.4%"), "Cold-launch InsightsPage with bootstrap cache must populate cached KPI values immediately")
                check(cachedColdPage.needsInitialLiveFetch, "Bootstrapped InsightsPage must still mark needsInitialLiveFetch until live fetch completes")

                let savedCache = assistant.cachedInsightsBootstrapReports
                assistant.cachedInsightsBootstrapReports.removeAll()
                let uncachedOfflinePage = InsightsPage(app: assistant)
                let offlineTiles = collectTileCards(uncachedOfflinePage.view)
                check(offlineTiles.count == 8 && offlineTiles.allSatisfy { $0.isSkeleton }, "Uncached InsightsPage while offline must stay in clean skeleton state instead of blank dash cards")
                check(
                    !uncachedOfflinePage.errorBannerBox.isHidden
                        && !uncachedOfflinePage.refreshButton.isEnabled
                        && uncachedOfflinePage.errorRetryButton.title == L10n.t("common.reconnect", fallback: "重新连接"),
                    "UI-10: Cold uncached offline InsightsPage must show inline offline banner with reconnect CTA and disable refreshButton"
                )
                assistant.reachable = true
                uncachedOfflinePage.update()
                waitUntil(step: 0.01, description: "Offline InsightsPage auto-fetch after reachable becomes true") {
                    !uncachedOfflinePage.loading && collectTileCards(uncachedOfflinePage.view).allSatisfy { !$0.isSkeleton }
                }
                let recoveredTexts = allTextValues(uncachedOfflinePage.view)
                check(recoveredTexts.contains("$42.6") && recoveredTexts.contains("82.4%"), "InsightsPage must auto-load live content once backend becomes reachable")
                check(uncachedOfflinePage.errorBannerBox.isHidden && uncachedOfflinePage.refreshButton.isEnabled, "UI-10: Reconnected InsightsPage must clear offline banner and re-enable refreshButton")
                // Disconnect and reconnect within the 30s cache window must still resync refreshButton immediately
                assistant.reachable = false
                uncachedOfflinePage.update()
                check(!uncachedOfflinePage.refreshButton.isEnabled, "UI-10: Disconnect must disable InsightsPage refreshButton immediately")
                assistant.reachable = true
                uncachedOfflinePage.update()
                waitUntil(step: 0.01, description: "UI-10 reconnect within 30s cache window") {
                    !uncachedOfflinePage.loading
                }
                check(uncachedOfflinePage.refreshButton.isEnabled, "UI-10: Reconnect within 30s window must re-enable InsightsPage refreshButton")
                assistant.cachedInsightsBootstrapReports = savedCache
                assistant.reachable = prevReachable
            }

            // Verify InsightsPage stale-scope warning banner on offline switch, missing report payload, fetch failure, privacy toggle, and reconnect recovery
            do {
                let prevReachable = assistant.reachable
                let originalReply = assistant.bridge.fixtureReply
                let prevMask = assistant.privacyMaskAccounts
                let savedBootstrapCache = assistant.cachedInsightsBootstrapReports
                assistant.cachedInsightsBootstrapReports.removeAll()
                defer {
                    assistant.cachedInsightsBootstrapReports = savedBootstrapCache
                    assistant.bridge.fixtureReply = originalReply
                    assistant.reachable = prevReachable
                    if assistant.privacyMaskAccounts != prevMask {
                        assistant.togglePrivacyMaskAccounts()
                    }
                }

                let stalePage = InsightsPage(app: assistant)
                stalePage.selectedRangeIndex = 0 // 30d
                stalePage.fetch(force: true)
                waitUntil(step: 0.01, description: "Insights stale-scope initial load") {
                    !stalePage.loading && stalePage.latestReport != nil && stalePage.committedScope?.range == "30d"
                }
                check(stalePage.errorBannerBox.isHidden, "Insights initial loaded state must hide error banner")

                // 1. Offline switch to uncached scope (90d) -> banner must be visible and show committed 30d scope
                assistant.reachable = false
                stalePage.rangeSegment.selectedSegment = 1 // 90d
                stalePage.rangeChanged()
                check(!stalePage.errorBannerBox.isHidden, "Offline switch to uncached scope must show warning banner while stale cards remain visible")
                check(stalePage.committedScope?.range == "30d", "Offline switch must keep D03 committedScope bound to 30d")
                check(stalePage.errorBannerLabel.stringValue.contains("30"), "Offline switch banner must identify committed 30d scope: \(stalePage.errorBannerLabel.stringValue)")

                // 2. Missing report payload while online -> banner must be visible instead of silent return
                assistant.reachable = true
                assistant.bridge.fixtureReply = { payload in
                    if (payload["command"] as? String) == "insights_summary" {
                        return ["ok": true]
                    }
                    return originalReply?(payload) ?? ["ok": false]
                }
                stalePage.fetch(force: true)
                waitUntil(step: 0.01, description: "Insights missing report payload settle") {
                    !stalePage.loading
                }
                check(!stalePage.errorBannerBox.isHidden, "Missing report payload must display inline error banner")
                check(stalePage.errorBannerLabel.stringValue.contains("30"), "Missing report payload banner must include committed 30d scope")

                // 3. Fetch failure containing sensitive email -> privacy mask toggle re-renders error banner immediately
                assistant.bridge.fixtureReply = { payload in
                    if (payload["command"] as? String) == "insights_summary" {
                        return ["ok": false, "error": "read failed for alice@example.invalid"]
                    }
                    return originalReply?(payload) ?? ["ok": false]
                }
                stalePage.fetch(force: true)
                waitUntil(step: 0.01, description: "Insights fetch failure settle") {
                    !stalePage.loading
                }
                check(!stalePage.errorBannerBox.isHidden && stalePage.errorBannerLabel.stringValue.contains("alice@example.invalid"), "Unmasked fetch error banner shows error text")
                if !assistant.privacyMaskAccounts {
                    assistant.togglePrivacyMaskAccounts()
                }
                stalePage.refreshPrivacyMaskState()
                check(!stalePage.errorBannerLabel.stringValue.contains("alice@example.invalid"), "refreshPrivacyMaskState must immediately mask sensitive text in error banner: \(stalePage.errorBannerLabel.stringValue)")
                if assistant.privacyMaskAccounts != prevMask {
                    assistant.togglePrivacyMaskAccounts()
                }

                // 4. Reconnect / next successful fetch clears banner and advances committedScope to 90d
                assistant.bridge.fixtureReply = originalReply
                stalePage.fetch(force: false)
                waitUntil(step: 0.01, description: "Insights recovery fetch settle") {
                    !stalePage.loading && stalePage.committedScope?.range == "90d"
                }
                check(stalePage.errorBannerBox.isHidden, "Successful recovery fetch must clear error banner")
            }

            // Verify language switch preserves Insights filter state
            insPage.selectedRangeIndex = 2
            assistant.applyLocalizedChrome(); pump()
            waitUntil(step: 0.01, description: "InsightsPage reload after chrome rebuild") {
                assistant.insightsPage?.loading == false
            }
            check(assistant.insightsPage?.selectedRangeIndex == 2, "Switching language/chrome must preserve Insights selectedRangeIndex")
            assistant.insightsPage?.selectedRangeIndex = 1
            assistant.insightsSelectedRangeIndex = 1
            let activeInsPage = assistant.insightsPage!

            // Capture InsightsPage screenshot in Light mode at 880x580 for visual audit
            window.appearance = NSAppearance(named: .aqua)
            window.contentView?.layoutSubtreeIfNeeded()
            if let content = window.contentView {
                try capture(content, output.appendingPathComponent("insights-page-light-zh.png"))
            }

            // Open compute_value InsightDetailSheet at 880x580 and verify scrollable zero-clip + single-line Key Takeaway Strip
            activeInsPage.openCardDetail("compute_value"); pump()
            if let detailWin = window.activeSheetWindow, let detailContent = detailWin.contentView {
                detailWin.appearance = NSAppearance(named: .aqua)
                detailContent.layoutSubtreeIfNeeded()
                check(detailWin.frame.height <= 580 && detailWin.frame.width <= 880, "InsightDetailSheet (\(detailWin.frame.size)) must fit strictly within 880x580 minimum window")
                let dTexts = allTextValues(detailContent)
                check(!dTexts.contains("海报预览") && !dTexts.contains("交互分析"), "InsightDetailSheet must not expose analysis/poster mode toggle")
                check(!dTexts.contains("附带二维码"), "InsightDetailSheet must not embed poster customization controls")
                check(!dTexts.contains("本地解读") && !dTexts.contains("本地深度解读"), "InsightDetailSheet must not render legacy 3-box lower prose block")
                check(dTexts.contains(where: { $0.contains("区间等效 API 消费") }), "InsightDetailSheet must render concise storyline from card.insights[0].detail")
                check(dTexts.contains("分享") && !dTexts.contains("复制卡片图片") && !dTexts.contains("导出…") && dTexts.contains("完成"), "InsightDetailSheet must expose unified Share and Done without legacy Copy/Export split")
                check(dTexts.contains("缓存前花费") && dTexts.contains("缓存降本幅度") && dTexts.contains("最重度周期"), "InsightDetailSheet must show non-redundant orthogonal 3-col metrics")
                check(dTexts.contains("净等效花费") && dTexts.contains("缓存省下"), "InsightDetailSheet must show localized compute legend")
                check(dTexts.contains("基于本地账本核算"), "InsightDetailSheet footer must keep concise local ledger note")
                check(!dTexts.contains(where: { $0.contains("零云端上报") }), "InsightDetailSheet footer must omit redundant zero-cloud-upload phrase")
                try capture(detailContent, output.appendingPathComponent("insight-detail-compute-light.png"))
                detailWin.appearance = NSAppearance(named: .darkAqua)
                detailContent.layoutSubtreeIfNeeded()
                try capture(detailContent, output.appendingPathComponent("insight-detail-compute-dark.png"))
                detailWin.cancelOperation(nil)
                waitForSheetDetach(on: window, description: "InsightDetailSheetController to detach")
            } else {
                check(false, "InsightsPage.openCardDetail(compute_value) must present sheet")
            }

            // A4 regression: InsightDetailSheet opened from bootstrap cache (snapshotId == nil) must never send unbound export,
            // must trigger refresh, and must update its card + snapshotId in place via syncFromCommittedReport.
            do {
                let sampleCard: [String: Any] = [
                    "id": "compute_value",
                    "title": "算力账单",
                    "headline": "$0.44",
                    "metrics": [
                        ["label": "缓存前花费", "value": "$0.44"],
                        ["label": "缓存降本幅度", "value": "0%"],
                        ["label": "最重度周期", "value": "12-12"]
                    ],
                    "insights": [["title": "旧预览", "detail": "旧预览明细 $0.44"]],
                    "data": [
                        "actual_usd": 0.44,
                        "gross_usd": 0.44,
                        "saved_usd": 0.0,
                        "series": []
                    ]
                ]
                let updatedCard: [String: Any] = [
                    "id": "compute_value",
                    "title": "算力账单",
                    "headline": "$0.88",
                    "metrics": [
                        ["label": "缓存前花费", "value": "$0.88"],
                        ["label": "缓存降本幅度", "value": "0%"],
                        ["label": "最重度周期", "value": "12-12"]
                    ],
                    "insights": [["title": "新预览", "detail": "已同步新预览明细 $0.88"]],
                    "data": [
                        "actual_usd": 0.88,
                        "gross_usd": 0.88,
                        "saved_usd": 0.0,
                        "series": []
                    ]
                ]
                let cachedSheet = InsightDetailSheetController(
                    app: assistant,
                    cardId: "compute_value",
                    card: sampleCard,
                    range: "30d",
                    accountId: "all",
                    environmentId: "all",
                    scopeLabel: "30D",
                    snapshotId: nil
                )
                func findBtnById(_ v: NSView, id: String) -> NSButton? {
                    if let b = v as? NSButton, b.identifier?.rawValue == id { return b }
                    for sub in v.subviews {
                        if let hit = findBtnById(sub, id: id) { return hit }
                    }
                    return nil
                }
                var refreshRequested = 0
                cachedSheet.onRequireSnapshotRefresh = { refreshRequested += 1 }
                let shareBtn = findBtnById(cachedSheet.sheet.contentView!, id: "insight-detail-share-btn")
                let legacyCopyBtn = findBtnById(cachedSheet.sheet.contentView!, id: "insight-detail-copy-btn")
                let legacyExportBtn = findBtnById(cachedSheet.sheet.contentView!, id: "insight-detail-export-btn")
                check(shareBtn != nil && legacyCopyBtn == nil && legacyExportBtn == nil, "InsightDetailSheet must expose unified single share button without legacy copy/export split")
                let shareMenu = cachedSheet.buildShareMenu()
                check(shareMenu.items.count == 3, "InsightDetailSheet share menu must contain 3 actions (Copy / Save PNG / System Share)")
                check(shareMenu.items.allSatisfy { !$0.title.localizedCaseInsensitiveContains("pdf") }, "InsightDetailSheet share menu must not include PDF export")
                cachedSheet.copyCardImage(); pump()
                check(refreshRequested == 1, "A4 test: Triggering share/copy with nil snapshotId must request snapshot refresh instead of unbound export")
                check(shareBtn?.isEnabled == false, "A4 test: Share button must stay disabled while awaiting snapshot refresh")
                cachedSheet.syncFromCommittedReport(card: updatedCard, snapshotId: "ins_bound_new_1")
                pump()
                check(cachedSheet.snapshotId == "ins_bound_new_1", "A4 test: syncFromCommittedReport must bind new snapshotId")
                check(shareBtn?.isEnabled == true, "A4 test: Share button must re-enable after synced snapshot arrives")
                let syncedTexts = allTextValues(cachedSheet.sheet.contentView!)
                check(syncedTexts.contains("$0.88"), "A4 test: Open InsightDetailSheet must refresh visible KPI to match synced snapshot ($0.88)")
            }

            // Capture redesigned detail sheets across diverse chart grammars + sub-tabs
            func findSubModeSeg(_ v: NSView) -> DesignSegmentedControl? {
                if let seg = v as? DesignSegmentedControl { return seg }
                for sub in v.subviews {
                    if let hit = findSubModeSeg(sub) { return hit }
                }
                return nil
            }
            for (cid, shotName, extraTabs) in [
                ("quota_value", "insight-detail-quota-light.png", [] as [(Int, String)]),
                ("compute_value", "insight-detail-compute-tab0-light.png", [(2, "insight-detail-compute-anatomy-light.png")]),
                ("model_mix", "insight-detail-model-mix-light.png", [(1, "insight-detail-model-share-light.png"), (2, "insight-detail-model-handoff-light.png")]),
                ("cache_hit", "insight-detail-cache-hit-light.png", [(1, "insight-detail-cache-models-light.png"), (2, "insight-detail-cache-size-light.png")]),
                ("token_velocity", "insight-detail-velocity-light.png", [(3, "insight-detail-velocity-effort-light.png")]),
                ("coding_rhythm", "insight-detail-rhythm-light.png", []),
                ("session_depth", "insight-detail-session-depth-light.png", [(1, "insight-detail-session-models-light.png")]),
                ("dev_profile", "insight-detail-dev-profile-light.png", [])
            ] {
                activeInsPage.openCardDetail(cid); pump()
                if let win = window.activeSheetWindow, let content = win.contentView {
                    win.appearance = NSAppearance(named: .aqua)
                    content.layoutSubtreeIfNeeded()
                    check(win.frame.height <= 580 && win.frame.width <= 880, "InsightDetailSheet(\(cid)) must fit within 880x580")
                    if cid == "dev_profile" {
                        let pTexts = allTextValues(content)
                        check(!pTexts.contains("本地高光战绩") && pTexts.contains("最长连击"), "dev_profile detail must omit redundant highlights heading while rendering 3-column highlights strip")
                    }
                    try capture(content, output.appendingPathComponent(shotName))
                    if let seg = findSubModeSeg(content) {
                        for (tabIdx, tabShot) in extraTabs where tabIdx < seg.segmentCount {
                            seg.selectedSegment = tabIdx
                            if let act = seg.action {
                                _ = NSApp.sendAction(act, to: seg.target, from: seg)
                            }
                            pump()
                            content.layoutSubtreeIfNeeded()
                            try capture(content, output.appendingPathComponent(tabShot))
                        }
                    }
                    win.cancelOperation(nil)
                    waitForSheetDetach(on: window, description: "InsightDetailSheetController(\(cid)) to detach")
                }
            }

            // Open AnnualReportSheet as a standalone vertical 3:4 gallery window (detached from 880x580 main sheet bounds)
            let annualSheet = AnnualReportSheetController(app: assistant, availableYears: [2026], accountId: "all", environmentId: "all", initialYear: 2026)
            annualSheet.present(on: window); pump()
            waitUntil(step: 0.02, description: "AnnualReportSheet preview SVGs & WKWebView stage to settle") {
                !annualSheet.isLoadingPreview && annualSheet.hasLoadedStageContent
            }
            pump(0.65)
            check(window.activeSheetWindow == nil, "AnnualReportSheetController must open as standalone vertical window rather than host sheet")
            check(annualSheet.sheet.frame.height >= 620 && annualSheet.sheet.frame.height > annualSheet.sheet.frame.width, "Standalone vertical annual window (\(annualSheet.sheet.frame.size)) must expand vertically beyond 580pt host ceiling")
            // R-02: Verify sendEvent handles arrow keys carrying real AppKit .numericPad | .function flags
            do {
                check(annualSheet.currentSlideIndex == 0, "AnnualReportSheet must start at slide 0")
                if let rightEv = NSEvent.keyEvent(
                    with: .keyDown,
                    location: .zero,
                    modifierFlags: [.numericPad, .function],
                    timestamp: 0,
                    windowNumber: annualSheet.sheet.windowNumber,
                    context: nil,
                    characters: "\u{F703}",
                    charactersIgnoringModifiers: "\u{F703}",
                    isARepeat: false,
                    keyCode: 124
                ) {
                    annualSheet.sheet.sendEvent(rightEv); pump()
                }
                check(annualSheet.currentSlideIndex == 1, "R-02: Right arrow with .numericPad|.function must advance to slide 1, got \(annualSheet.currentSlideIndex)")
                if let leftEv = NSEvent.keyEvent(
                    with: .keyDown,
                    location: .zero,
                    modifierFlags: [.numericPad, .function],
                    timestamp: 0,
                    windowNumber: annualSheet.sheet.windowNumber,
                    context: nil,
                    characters: "\u{F702}",
                    charactersIgnoringModifiers: "\u{F702}",
                    isARepeat: false,
                    keyCode: 123
                ) {
                    annualSheet.sheet.sendEvent(leftEv); pump()
                }
                check(annualSheet.currentSlideIndex == 0, "R-02: Left arrow with .numericPad|.function must step back to slide 0, got \(annualSheet.currentSlideIndex)")
                // MAC-07: 等待滑页过渡及 transitionend / 兜底清理彻底完成，确保内联 transform 已归零居中。
                pump(0.45)
            }
            func captureAnnualWithStageSnapshot(appearanceName: NSAppearance.Name, filename: String) throws {
                annualSheet.sheet.appearance = NSAppearance(named: appearanceName)
                guard let content = annualSheet.sheet.contentView else { return }
                content.layoutSubtreeIfNeeded()
                pump(0.12)
                var stageImg: NSImage?
                var done = false
                annualSheet.captureStageSnapshot { img in
                    stageImg = img
                    done = true
                }
                let deadline = Date().addingTimeInterval(3.0)
                while !done && Date() < deadline {
                    RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
                }
                check(done && stageImg != nil, "AnnualReportSheet WKWebView stage snapshot must complete non-nil for \(filename)")
                var overlayView: NSImageView?
                if let img = stageImg, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) {
                    check(rep.pixelsWide >= 200 && rep.pixelsHigh >= 200, "Annual stage snapshot \(filename) must be >= 200x200 (got \(rep.pixelsWide)x\(rep.pixelsHigh))")
                    var distinctColors = Set<UInt32>()
                    for gy in 1...5 {
                        for gx in 1...5 {
                            let px = (rep.pixelsWide * gx) / 6
                            let py = (rep.pixelsHigh * gy) / 6
                            if let c = rep.colorAt(x: px, y: py)?.usingColorSpace(.sRGB) {
                                let key = (UInt32(c.redComponent * 31) << 10) | (UInt32(c.greenComponent * 31) << 5) | UInt32(c.blueComponent * 31)
                                distinctColors.insert(key)
                            }
                        }
                    }
                    check(distinctColors.count >= 3, "Annual stage snapshot \(filename) must render non-blank poster pixels (distinct colors: \(distinctColors.count))")
                    // MAC-07: 验证 3:4 海报在舞台内水平居中对称，绝无右侧 ~64px 空白条或偏移残留。
                    let sampleRows = [rep.pixelsHigh / 3, rep.pixelsHigh / 2, (rep.pixelsHigh * 2) / 3]
                    var maxAsymmetry = 0
                    var maxRightGap = 0
                    for rowY in sampleRows {
                        var leftEdge = rep.pixelsWide
                        var rightEdge = -1
                        for x in 0..<rep.pixelsWide {
                            if let c = rep.colorAt(x: x, y: rowY)?.usingColorSpace(.sRGB), c.alphaComponent > 0.25 {
                                if x < leftEdge { leftEdge = x }
                                rightEdge = x
                            }
                        }
                        check(leftEdge < rightEdge, "MAC-07: poster row \(rowY) in \(filename) must have visible opaque pixels")
                        let leftGap = leftEdge
                        let rightGap = (rep.pixelsWide - 1) - rightEdge
                        maxAsymmetry = max(maxAsymmetry, abs(leftGap - rightGap))
                        maxRightGap = max(maxRightGap, rightGap)
                    }
                    let maxAllowedGap = max(6, rep.pixelsWide / 40)
                    check(
                        maxAsymmetry <= maxAllowedGap && maxRightGap <= maxAllowedGap,
                        "MAC-07: 3:4 annual poster \(filename) must be centered without right-side gap (width=\(rep.pixelsWide), maxAsymmetry=\(maxAsymmetry)px, maxRightGap=\(maxRightGap)px, limit=\(maxAllowedGap)px)"
                    )
                    let stage = annualSheet.stageContainerForSnapshot
                    let iv = NSImageView(frame: stage.bounds)
                    iv.image = img
                    iv.imageScaling = .scaleAxesIndependently
                    iv.autoresizingMask = [.width, .height]
                    stage.addSubview(iv)
                    overlayView = iv
                }
                content.layoutSubtreeIfNeeded()
                try capture(content, output.appendingPathComponent(filename))
                overlayView?.removeFromSuperview()
            }
            if let content = annualSheet.sheet.contentView {
                content.layoutSubtreeIfNeeded()
                let aTexts = allTextValues(content)
                let editBtn = findViewById(content, "annual-report-style-btn") as? NSButton
                let shareBtn = findViewById(content, "annual-report-share-btn") as? NSButton
                check(editBtn != nil && editBtn?.accessibilityLabel() == "编辑" && shareBtn != nil && aTexts.contains("分享"), "Minimal 3:4 annual gallery must expose ONLY Edit and Share controls on top-right")
                check(findViewById(content, "annual-report-play-btn") == nil && findViewById(content, "annual-report-copy-btn") == nil && findViewById(content, "annual-report-export-btn") == nil, "Minimal 3:4 annual gallery must remove autoplay, standalone copy, and old export buttons")
                check(!aTexts.contains("01 / 06") && !aTexts.contains("01 / 08") && !aTexts.contains("导出…"), "Minimal annual gallery must omit redundant page counter and old Export button")
                check(!aTexts.contains("完成") && !aTexts.contains("上一页") && !aTexts.contains("下一页"), "Minimal vertical gallery must omit permanent footer Done button and bulky text Prev/Next buttons")
                check(!aTexts.contains("章节目录") && !aTexts.contains("海报样式"), "Standalone annual gallery must omit spoiler directory and permanent form")
                try captureAnnualWithStageSnapshot(appearanceName: .aqua, filename: "annual-report-light.png")
                try captureAnnualWithStageSnapshot(appearanceName: .darkAqua, filename: "annual-report-dark.png")
            }
            annualSheet.dismissSheet(); pump()
            check(!annualSheet.sheet.isVisible, "AnnualReportSheetController standalone window must close cleanly")

            // Verify AnnualReportSheet empty state (has_data == false) renders dedicated empty screen
            let emptyAnnual = AnnualReportSheetController(app: assistant, availableYears: [2026], accountId: "all", environmentId: "all", initialYear: 2024)
            emptyAnnual.present(on: window); pump()
            if let content = emptyAnnual.sheet.contentView {
                content.layoutSubtreeIfNeeded()
                let eTexts = allTextValues(content)
                check(eTexts.contains("所选周期暂无本地记录"), "AnnualReportSheet must render dedicated empty state when has_data is false")
            }
            emptyAnnual.dismissSheet(); pump()

            // Verify PosterExportRenderer scale clamp, forbidden stateDir guard, and Stage-Manager-safe offscreen host
            check(abs(PosterExportRenderer.effectivePngScale(height: 1440, requestedScale: 2.0) - 2.0) < 0.001, "Standard 3:4 PNG must keep 2.0x scale")
            check(PosterExportRenderer.effectivePngScale(height: 6000, requestedScale: 2.0) * 6000 <= 10000.1, "Long PNG pixel height must clamp to <= 10000")
            check(PosterExportRenderer.isForbiddenDestination(assistant.state.appendingPathComponent("poster.png"), stateDir: assistant.state), "PosterExportRenderer must forbid saving inside stateDir")
            // F07 regression: /tmp vs /private/tmp equivalence for both existing and non-existent targets
            let tmpGuardDirName = "gb-export-guard-\(UUID().uuidString)"
            let tmpStateDir = URL(fileURLWithPath: "/tmp").appendingPathComponent(tmpGuardDirName, isDirectory: true)
            let privateTmpStateDir = URL(fileURLWithPath: "/private/tmp").appendingPathComponent(tmpGuardDirName, isDirectory: true)
            try FileManager.default.createDirectory(at: privateTmpStateDir, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: privateTmpStateDir) }
            let existingTarget = privateTmpStateDir.appendingPathComponent("existing.png")
            try Data([0x89, 0x50, 0x4E, 0x47]).write(to: existingTarget)
            check(PosterExportRenderer.isForbiddenDestination(privateTmpStateDir.appendingPathComponent("uncreated.png"), stateDir: tmpStateDir), "F07: /private/tmp uncreated file must be blocked against /tmp stateDir")
            check(PosterExportRenderer.isForbiddenDestination(tmpStateDir.appendingPathComponent("nested/uncreated.png"), stateDir: privateTmpStateDir), "F07: /tmp nested uncreated file must be blocked against /private/tmp stateDir")
            check(PosterExportRenderer.isForbiddenDestination(existingTarget, stateDir: tmpStateDir), "F07: existing file inside /private/tmp must be blocked against /tmp stateDir")
            check(PosterExportRenderer.isForbiddenDestination(URL(fileURLWithPath: "/PRIVATE/TMP/\(tmpGuardDirName.uppercased())/case-variant.png"), stateDir: tmpStateDir), "MAC-08: case-variant path inside stateDir must be blocked on case-insensitive macOS volumes")
            check(!PosterExportRenderer.isForbiddenDestination(URL(fileURLWithPath: "/tmp/\(tmpGuardDirName)-outside.png"), stateDir: privateTmpStateDir), "F07: sibling prefix outside stateDir must remain allowed")
            let offscreenHost = PosterExportRenderer.makeOffscreenHostWindow(size: NSSize(width: 1200, height: 760))
            check(offscreenHost.styleMask.contains(.nonactivatingPanel), "PosterExportRenderer offscreen host must be a non-activating panel")
            check(offscreenHost.level != .normal, "PosterExportRenderer offscreen host must stay off the normal window level to avoid Stage Manager capture")
            check(!offscreenHost.canBecomeKey && !offscreenHost.canBecomeMain, "PosterExportRenderer offscreen host must never become key or main")
            check(offscreenHost.collectionBehavior.contains([.transient, .ignoresCycle, .stationary, .canJoinAllSpaces, .fullScreenAuxiliary]), "PosterExportRenderer offscreen host must opt out of window switching and Stage Manager")
            check(!offscreenHost.isVisible, "PosterExportRenderer offscreen host must not order on screen until rendering")
            check(looksLikeEmailHandle("dev@example.com") && !looksLikeEmailHandle("night_coder"), "Email handle guard must reject email addresses and allow nicknames")

            // v1.4.2 regression: batch PNG export must create non-overlapping directories atomically and roll back staging on mid-batch failure
            let batchRoot = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("gb-batch-export-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: batchRoot, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: batchRoot) }
            let firstBatch: [(fileName: String, data: Data)] = (1...6).map { idx in
                (fileName: String(format: "gravitybox-replay-2026-%02d-slide.png", idx), data: Data([0x89, 0x50, 0x4E, 0x47, UInt8(idx)]))
            }
            let secondBatch: [(fileName: String, data: Data)] = (1...6).map { idx in
                (fileName: String(format: "gravitybox-replay-2026-%02d-slide.png", idx), data: Data([0x89, 0x50, 0x4E, 0x47, UInt8(idx + 100)]))
            }
            let exportedDir1 = try PosterExportRenderer.writePngBatchToUniqueDirectory(
                parentDir: batchRoot,
                baseFolderName: "GravityBox-Replay-2026",
                files: firstBatch,
                stateDir: assistant.state
            )
            let exportedDir2 = try PosterExportRenderer.writePngBatchToUniqueDirectory(
                parentDir: batchRoot,
                baseFolderName: "GravityBox-Replay-2026",
                files: secondBatch,
                stateDir: assistant.state
            )
            check(exportedDir1.lastPathComponent == "GravityBox-Replay-2026", "First batch export must use clean base folder name (got \(exportedDir1.lastPathComponent))")
            check(exportedDir2.lastPathComponent == "GravityBox-Replay-2026-2", "Second batch export to same parent must allocate unique sibling folder instead of overwriting (got \(exportedDir2.lastPathComponent))")
            let preserved1 = try Data(contentsOf: exportedDir1.appendingPathComponent("gravitybox-replay-2026-01-slide.png"))
            let written2 = try Data(contentsOf: exportedDir2.appendingPathComponent("gravitybox-replay-2026-01-slide.png"))
            check(preserved1 == Data([0x89, 0x50, 0x4E, 0x47, 1]) && written2 == Data([0x89, 0x50, 0x4E, 0x47, 101]), "Repeated batch exports must preserve all original files untouched")
            // Pre-existing empty directory at target name must NOT be overwritten (RENAME_EXCL)
            let preExistingEmpty = batchRoot.appendingPathComponent("GravityBox-Replay-2026-3", isDirectory: true)
            try FileManager.default.createDirectory(at: preExistingEmpty, withIntermediateDirectories: false)
            let exportedDir4 = try PosterExportRenderer.writePngBatchToUniqueDirectory(
                parentDir: batchRoot,
                baseFolderName: "GravityBox-Replay-2026",
                files: secondBatch,
                stateDir: assistant.state
            )
            check(exportedDir4.lastPathComponent == "GravityBox-Replay-2026-4", "Batch export must skip pre-existing empty directory via RENAME_EXCL (got \(exportedDir4.lastPathComponent))")
            check((try FileManager.default.contentsOfDirectory(atPath: preExistingEmpty.path)).isEmpty, "Pre-existing empty directory must stay untouched")

            var failedMidBatch = false
            do {
                _ = try PosterExportRenderer.writePngBatchToUniqueDirectory(
                    parentDir: batchRoot,
                    baseFolderName: "GravityBox-Replay-2026",
                    files: secondBatch,
                    stateDir: assistant.state,
                    beforeFileWrite: { idx, _ in
                        if idx == 3 {
                            throw NSError(domain: NSPOSIXErrorDomain, code: Int(ENOSPC), userInfo: [NSLocalizedDescriptionKey: "Simulated write failure on 4th slide"])
                        }
                    }
                )
            } catch {
                failedMidBatch = true
            }
            check(failedMidBatch, "Mid-batch failure on 4th slide must throw")
            let remainingEntries = try FileManager.default.contentsOfDirectory(atPath: batchRoot.path)
            check(Set(remainingEntries) == Set(["GravityBox-Replay-2026", "GravityBox-Replay-2026-2", "GravityBox-Replay-2026-3", "GravityBox-Replay-2026-4"]), "Mid-batch failure must clean up staging directory and leave zero partial folders (got \(remainingEntries))")
            var blockedBatchStateDir = false
            do {
                _ = try PosterExportRenderer.writePngBatchToUniqueDirectory(
                    parentDir: assistant.state,
                    baseFolderName: "GravityBox-Replay-2026",
                    files: firstBatch,
                    stateDir: assistant.state
                )
            } catch {
                blockedBatchStateDir = true
            }
            check(blockedBatchStateDir, "Batch export must forbid writing inside stateDir")

            // v1.4.2 regression: switching year via fetchAnnualReport must invalidate in-flight previewRequestSeq and stale snapshotId immediately
            let raceSheet = AnnualReportSheetController(
                app: assistant,
                availableYears: [2026, 2025],
                accountId: "all",
                environmentId: "all",
                initialYear: 2026,
                scopeLabel: nil
            )
            raceSheet.reportSnapshotId = "snap-2026"
            raceSheet.previewPageSvgs = ["<svg>stale-2026</svg>"]
            let prevPreviewSeq = raceSheet.previewRequestSeq
            raceSheet.selectedYearToken = "2025"
            raceSheet.fetchAnnualReport(preserveSlideIndex: false)
            check(raceSheet.previewRequestSeq > prevPreviewSeq, "fetchAnnualReport must bump previewRequestSeq so in-flight preview SVGs from prior year cannot overwrite new year")
            check(raceSheet.reportSnapshotId == nil, "fetchAnnualReport without preserveSlideIndex must clear stale reportSnapshotId immediately")

            // UX-3 regression: failed year/theme/language/nickname switches must cleanly roll back to committed state without freezing navigation or clearing stage
            do {
                let originalReply = assistant.bridge.fixtureReply
                defer { assistant.bridge.fixtureReply = originalReply }

                var failReportYear: Int? = nil
                var failReportLocale: String? = nil
                var failSvgYear: Int? = nil
                var failStage2OnlyYear: Int? = nil
                var failPagesOnlyYear: Int? = nil
                var failSvgTheme: String? = nil
                var failSvgNickname: String? = nil

                assistant.bridge.fixtureReply = { payload in
                    let cmd = payload["command"] as? String ?? ""
                    if cmd == "annual_report" {
                        if let reqYear = payload["year"] as? Int, reqYear == failReportYear {
                            return ["ok": false, "error": "Simulated annual_report failure for \(reqYear)"]
                        }
                        if let reqLocale = payload["locale"] as? String, reqLocale == failReportLocale {
                            return ["ok": false, "error": "Simulated annual_report locale failure"]
                        }
                        var base = originalReply?(payload) ?? ["ok": false]
                        if var rep = base["report"] as? [String: Any] {
                            let reqYear = (payload["year"] as? Int) ?? 2026
                            rep["snapshot_id"] = "snap-\(reqYear)"
                            rep["available_years"] = [2026, 2025]
                            base["report"] = rep
                        }
                        return base
                    }
                    if cmd == "insights_poster_svg" {
                        let reqKind = payload["kind"] as? String ?? ""
                        if let reqYear = payload["year"] as? Int, reqYear == failSvgYear {
                            return ["ok": false, "error": "Simulated preview SVG failure for \(reqYear)"]
                        }
                        if let reqYear = payload["year"] as? Int, reqYear == failStage2OnlyYear,
                           (reqKind == "annual_pages" || reqKind == "annual_long") {
                            return ["ok": false, "error": "Simulated Stage-2 full failure for \(reqYear)"]
                        }
                        if let reqYear = payload["year"] as? Int, reqYear == failPagesOnlyYear,
                           reqKind == "annual_pages" {
                            return ["ok": false, "error": "Simulated Stage-2 pages partial failure for \(reqYear)"]
                        }
                        if let reqTheme = payload["theme"] as? String, reqTheme == failSvgTheme {
                            return ["ok": false, "error": "Simulated preview theme failure"]
                        }
                        if let reqNick = payload["nickname"] as? String, reqNick == failSvgNickname {
                            return ["ok": false, "error": "Simulated preview nickname failure"]
                        }
                    }
                    return originalReply?(payload) ?? ["ok": false]
                }

                let rollbackSheet = AnnualReportSheetController(
                    app: assistant,
                    availableYears: [2026, 2025],
                    accountId: "all",
                    environmentId: "all",
                    initialYear: 2026,
                    scopeLabel: nil
                )
                rollbackSheet.present(on: window); pump()
                waitUntil(step: 0.02, description: "UX-3 initial committed annual report to load") {
                    !rollbackSheet.isLoadingPreview && rollbackSheet.previewPageSvgs.count == 7 && rollbackSheet.reportSnapshotId == "snap-2026"
                }
                rollbackSheet.jumpToSlide(2); pump()
                check(rollbackSheet.currentSlideIndex == 2, "UX-3 precondition: jumped to slide 2")

                // 1. Year switch where annual_report fails -> rollback to 2026, slide 2, snap-2026, navigation still alive
                failReportYear = 2025
                rollbackSheet.selectYearToken("2025")
                check(rollbackSheet.reportSnapshotId == nil, "UX-3: switching year must still clear reportSnapshotId synchronously while request is in flight")
                waitUntil(step: 0.02, description: "UX-3 year switch report failure to settle") {
                    !rollbackSheet.isLoadingPreview
                }
                check(rollbackSheet.selectedYearToken == "2026", "UX-3: failed year switch must restore selectedYearToken to 2026 (got \(rollbackSheet.selectedYearToken))")
                check((rollbackSheet.yearPopup.selectedItem?.representedObject as? String) == "2026", "UX-3: failed year switch must restore yearPopup selection")
                check(rollbackSheet.hasData && rollbackSheet.dataAvailability == "complete", "UX-3: failed year switch must keep hasData & complete availability")
                check(rollbackSheet.reportSnapshotId == "snap-2026", "UX-3: failed year switch must restore committed reportSnapshotId")
                check(rollbackSheet.previewPageSvgs.count == 7 && rollbackSheet.previewPageSvgs.allSatisfy { !$0.isEmpty }, "UX-3: failed year switch must preserve committed previewPageSvgs")
                check(rollbackSheet.currentSlideIndex == 2, "UX-3: failed year switch must restore slide index 2 (got \(rollbackSheet.currentSlideIndex))")
                check(rollbackSheet.emptyStateHost.isHidden && !rollbackSheet.posterStage.isHidden, "UX-3: failed year switch must not blank stage into empty state")
                rollbackSheet.stepSlide(1); pump()
                check(rollbackSheet.currentSlideIndex == 3, "UX-3: slide navigation must remain functional after failed year switch")
                rollbackSheet.stepSlide(-1); pump()
                check(rollbackSheet.currentSlideIndex == 2, "UX-3: slide navigation back to 2 must remain functional")
                failReportYear = nil

                // 2. Year switch where annual_report succeeds for 2025 but insights_poster_svg fails -> rollback to 2026
                failSvgYear = 2025
                rollbackSheet.selectYearToken("2025")
                waitUntil(step: 0.02, description: "UX-3 year switch SVG failure to settle") {
                    !rollbackSheet.isLoadingPreview
                }
                check(rollbackSheet.selectedYearToken == "2026", "UX-3: SVG failure after year switch must roll back yearToken to 2026")
                check(rollbackSheet.reportSnapshotId == "snap-2026", "UX-3: SVG failure after year switch must roll back reportSnapshotId to snap-2026")
                check(rollbackSheet.previewPageSvgs.count == 7 && rollbackSheet.hasData, "UX-3: SVG failure after year switch must preserve committed deck")
                check(rollbackSheet.currentSlideIndex == 2, "UX-3: SVG failure after year switch must restore slide index 2")
                check(rollbackSheet.emptyStateHost.isHidden, "UX-3: SVG failure after year switch must not show unavailable empty state")
                failSvgYear = nil

                // 3. Theme switch where insights_poster_svg fails -> rollback themeSegment without clearing stage
                failSvgTheme = "light"
                rollbackSheet.themeSegment.selectedSegment = 1
                rollbackSheet.themeChanged()
                waitUntil(step: 0.02, description: "UX-3 theme switch SVG failure to settle") {
                    !rollbackSheet.isLoadingPreview
                }
                check(rollbackSheet.themeSegment.selectedSegment == 0, "UX-3: failed theme switch must roll back themeSegment to 0")
                check(rollbackSheet.hasData && rollbackSheet.previewPageSvgs.count == 7, "UX-3: failed theme switch must preserve committed previewPageSvgs")
                check(rollbackSheet.emptyStateHost.isHidden, "UX-3: failed theme switch must not clear stage")
                failSvgTheme = nil

                // 4. Nickname apply where insights_poster_svg fails -> rollback appliedNickname & field
                failSvgNickname = "NightCoder"
                rollbackSheet.nicknameField.stringValue = "NightCoder"
                rollbackSheet.applyNicknameAction()
                waitUntil(step: 0.02, description: "UX-3 nickname apply SVG failure to settle") {
                    !rollbackSheet.isLoadingPreview
                }
                check(rollbackSheet.appliedNickname.isEmpty && rollbackSheet.nicknameField.stringValue.isEmpty, "UX-3: failed nickname apply must roll back appliedNickname and field")
                check(rollbackSheet.hasData && rollbackSheet.previewPageSvgs.count == 7, "UX-3: failed nickname apply must preserve committed previewPageSvgs")
                failSvgNickname = nil

                // 5. Language switch where annual_report fails -> rollback languageSegment
                failReportLocale = "en"
                rollbackSheet.languageSegment.selectedSegment = 1
                rollbackSheet.languageChanged()
                waitUntil(step: 0.02, description: "UX-3 language switch report failure to settle") {
                    !rollbackSheet.isLoadingPreview
                }
                check(rollbackSheet.languageSegment.selectedSegment == 0, "UX-3: failed language switch must roll back languageSegment to 0")
                check(rollbackSheet.hasData && rollbackSheet.previewPageSvgs.count == 7, "UX-3: failed language switch must preserve committed previewPageSvgs")
                failReportLocale = nil

                // 5b. Stage-1 annual_slide succeeds while Stage-2 (annual_pages + annual_long) fails -> must NOT commit sparse deck; roll back to full 7-page 2026 deck
                failStage2OnlyYear = 2025
                rollbackSheet.selectYearToken("2025")
                waitUntil(step: 0.02, description: "UX-3 Stage-1 ok / Stage-2 full failure rollback") {
                    !rollbackSheet.isLoadingPreview && rollbackSheet.selectedYearToken == "2026"
                }
                check(rollbackSheet.selectedYearToken == "2026", "Stage-2 full failure after Stage-1 first frame must roll back yearToken to 2026")
                check(rollbackSheet.reportSnapshotId == "snap-2026", "Stage-2 full failure must restore snap-2026")
                check(rollbackSheet.previewPageSvgs.count == 7 && rollbackSheet.previewPageSvgs.allSatisfy { !$0.isEmpty }, "Stage-2 full failure must restore complete 7-page committed deck instead of 1/7 sparse slots")
                failStage2OnlyYear = nil

                // 5c. Stage-1 succeeds + Stage-2 partial failure (annual_pages fails, annual_long succeeds) -> must roll back committed deck
                failPagesOnlyYear = 2025
                rollbackSheet.selectYearToken("2025")
                waitUntil(step: 0.02, description: "UX-3 Stage-2 partial failure rollback") {
                    !rollbackSheet.isLoadingPreview && rollbackSheet.selectedYearToken == "2026"
                }
                check(rollbackSheet.selectedYearToken == "2026", "Stage-2 partial failure must roll back to committed 2026 deck")
                check(rollbackSheet.previewPageSvgs.count == 7 && rollbackSheet.previewPageSvgs.allSatisfy { !$0.isEmpty }, "Stage-2 partial failure must keep full 7-page committed deck")
                failPagesOnlyYear = nil

                rollbackSheet.dismissSheet(); pump()

                // 5d. Fresh sheet with NO committed state hitting Stage-2 partial failure (annual_pages fails, annual_long succeeds) -> preserves 7-slot layout without collapsing stage
                failPagesOnlyYear = 2025
                let partialFreshSheet = AnnualReportSheetController(
                    app: assistant,
                    availableYears: [2026, 2025],
                    accountId: "all",
                    environmentId: "all",
                    initialYear: 2025,
                    scopeLabel: nil
                )
                waitUntil(step: 0.02, description: "UX-3 fresh Stage-2 partial failure settle") {
                    !partialFreshSheet.isLoadingPreview && partialFreshSheet.previewPageSvgs.count == 7 && !partialFreshSheet.previewPageSvgs[6].isEmpty
                }
                check(partialFreshSheet.previewPageSvgs.count == 7, "Fresh Stage-2 partial failure must keep 7 slot positions aligned with progress bars (got \(partialFreshSheet.previewPageSvgs.count))")
                check(partialFreshSheet.progressBars.count == 7, "Fresh Stage-2 partial failure must keep 7 progress bars")
                check(!partialFreshSheet.previewPageSvgs[6].isEmpty, "Fresh Stage-2 partial failure must keep long scroll at slot index 6")
                check(partialFreshSheet.committedState == nil, "Fresh Stage-2 partial failure must not commit incomplete deck as rollback state")
                failPagesOnlyYear = nil
                partialFreshSheet.dismissSheet(); pump()

                // 6. Fresh sheet with no committed state failing on initial load -> must still enter unavailable empty state
                failReportYear = 2025
                let freshFailedSheet = AnnualReportSheetController(
                    app: assistant,
                    availableYears: [2026, 2025],
                    accountId: "all",
                    environmentId: "all",
                    initialYear: 2025,
                    scopeLabel: nil
                )
                waitUntil(step: 0.02, description: "UX-3 fresh failed annual report to settle") {
                    !freshFailedSheet.isLoadingPreview
                }
                check(!freshFailedSheet.hasData && freshFailedSheet.dataAvailability == "unavailable", "UX-3: initial load failure with no committed state must enter unavailable state")
                check(!freshFailedSheet.emptyStateHost.isHidden, "UX-3: initial load failure must display emptyStateHost")
                freshFailedSheet.dismissSheet(); pump()
            }
        }
    }
}
