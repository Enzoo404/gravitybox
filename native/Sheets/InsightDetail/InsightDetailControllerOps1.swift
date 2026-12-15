import Cocoa
import UniformTypeIdentifiers

extension InsightDetailSheetController {

    func updateScopeLabel(_ label: String?) {
        scopeLabel = label
        let clean = label ?? ""
        scopePillLabel?.stringValue = clean
        scopePillView?.isHidden = clean.isEmpty
    }

    func present(on window: NSWindow) {
        isDismissed = false
        hostWindow = window
        // Adapt dynamically to host window (guarantees zero clipping even at 880×580 minimum window)
        let targetW = min(760, max(640, window.frame.width - 60))
        let targetH = min(540, max(440, window.frame.height - 40))
        sheet.setContentSize(NSSize(width: targetW, height: targetH))

        PosterExportRenderer.warmUp()
        app.presentRetainedSheet(controller: self, sheet: sheet, in: window) { [weak self] _ in
            self?.isDismissed = true
            self?.infoPopover?.performClose(nil)
            self?.onDismiss?()
        }
    }

    @objc func dismissSheet() {
        isDismissed = true
        infoPopover?.performClose(nil)
        if let hostWindow {
            hostWindow.endSheet(sheet)
        } else {
            sheet.close()
        }
    }

    @objc func subModeChanged() {
        subModeIndex = subModeSegment?.selectedSegment ?? 0
        if Design.shouldAnimate(in: chartView) {
            let transition = CATransition()
            transition.type = .fade
            transition.duration = 0.16
            transition.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            chartView.layer?.add(transition, forKey: "subModeFade")
            takeawayStrip.layer?.add(transition, forKey: "takeawayFade")
        }
        renderChart()
    }

    func currentSubTakeawayKey() -> String? {
        switch cardId {
        case "compute_value":
            return subModeIndex == 2 ? "cost_breakdown" : (subModeIndex == 1 ? "save_rate" : "bill_compare")
        case "model_mix":
            return subModeIndex == 2 ? "model_handoff" : (subModeIndex == 1 ? "model_share" : "evolution")
        case "cache_hit":
            return subModeIndex == 2 ? "prompt_size" : (subModeIndex == 1 ? "model_compare" : "stability_trend")
        case "coding_rhythm":
            return subModeIndex == 2 ? "activity_calendar" : (subModeIndex == 1 ? "hourly" : "heatmap")
        case "session_depth":
            let data = card["data"] as? [String: Any] ?? [:]
            let byModel = data["by_model"] as? [[String: Any]] ?? []
            let topTasks = data["top_tasks"] as? [[String: Any]] ?? []
            var keys = ["depth_distribution"]
            if !byModel.isEmpty { keys.append("depth_by_model") }
            if !topTasks.isEmpty { keys.append("longest_tasks") }
            return subModeIndex < keys.count ? keys[subModeIndex] : "depth_distribution"
        case "token_velocity":
            return subModeIndex == 2 ? "ttft_trend" : (subModeIndex == 1 ? "speed_trend" : "model_speed")
        default:
            return nil
        }
    }

    func updateTakeaway(customDetail: String? = nil) {
        if let customDetail, !customDetail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            takeawayStrip.configure(title: "", detail: customDetail)
            return
        }
        if let key = currentSubTakeawayKey(),
           let subMap = card["sub_takeaways"] as? [String: String],
           let line = subMap[key],
           !line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            takeawayStrip.configure(title: "", detail: line)
            return
        }
        if let insights = card["insights"] as? [[String: Any]], let first = insights.first {
            let t = first["title"] as? String ?? ""
            let d = first["detail"] as? String ?? ""
            takeawayStrip.configure(title: t, detail: d)
        } else {
            takeawayStrip.isHidden = true
        }
    }

    func buildShareMenu() -> NSMenu {
        let menu = NSMenu()
        func addAction(_ title: String, _ action: Selector, _ symbol: String, key: String = "") {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            if !key.isEmpty { item.keyEquivalentModifierMask = .command }
            item.target = self
            if let img = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) {
                img.isTemplate = true
                item.image = img
            }
            menu.addItem(item)
        }
        addAction(L10n.t("insights.ui.export.copy_image", fallback: "复制图片"), #selector(copyCardImage), "doc.on.doc", key: "c")
        addAction(L10n.t("insights.ui.export.save_image", fallback: "保存图片…"), #selector(exportPng), "photo")
        addAction(L10n.t("insights.ui.export.share_system", fallback: "系统分享…"), #selector(shareCardViaSystem), "square.and.arrow.up")
        return menu
    }

    @objc func showShareMenu() {
        guard !exporting else { return }
        Design.popUpMenu(buildShareMenu(), below: shareButton, spacing: 4)
    }

    func activeAppTheme() -> String {
        NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? "dark" : "light"
    }
}
