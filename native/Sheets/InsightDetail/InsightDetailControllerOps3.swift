import Cocoa
import UniformTypeIdentifiers

extension InsightDetailSheetController {

    @objc func copyCardImage() {
        runCardExport(toClipboard: true)
    }

    @objc func exportPng() {
        runCardExport(toClipboard: false)
    }

    @objc func shareCardViaSystem() {
        runCardExport(toClipboard: false, toSystemShareAnchor: shareButton)
    }

    func syncFromCommittedReport(card updatedCard: [String: Any], snapshotId nextSnapshotId: String?) {
        let wasAwaitingRefresh = awaitingSnapshotRefresh
        let previousSnapshotId = snapshotId
        self.card = updatedCard
        if let cleanId = nextSnapshotId, !cleanId.isEmpty {
            self.snapshotId = cleanId
        }
        if let title = updatedCard["title"] as? String, !title.isEmpty {
            sheet.title = title
        }
        let data = updatedCard["data"] as? [String: Any] ?? [:]
        if let insights = updatedCard["insights"] as? [[String: Any]], let first = insights.first {
            let t = first["title"] as? String ?? ""
            let d = first["detail"] as? String ?? ""
            takeawayStrip.configure(title: t, detail: d)
        } else {
            takeawayStrip.isHidden = true
        }
        if cardId == "dev_profile" {
            let highlights = data["highlights"] as? [[String: Any]] ?? []
            rebuildMetricsStrip(items: Array(highlights.prefix(3)), heading: nil)
        } else {
            let metricsArr = (updatedCard["metrics"] as? [[String: Any]]) ?? []
            rebuildMetricsStrip(items: Array(metricsArr.prefix(3)), heading: nil)
        }
        if let subModeSegment {
            let maxIdx = max(0, subModeSegment.segmentCount - 1)
            subModeIndex = min(max(0, subModeIndex), maxIdx)
            subModeSegment.selectedSegment = subModeIndex
        }
        renderChart()

        let hasValidSnapshot = !(self.snapshotId ?? "").isEmpty
        if wasAwaitingRefresh {
            awaitingSnapshotRefresh = false
            if !exporting {
                shareButton.isEnabled = true
            }
            if hasValidSnapshot {
                exportStatusLabel.textColor = Design.GlassIconTone.emerald.color
                exportStatusLabel.stringValue = L10n.t(
                    "insights.ui.export.snapshot_expired_refreshing",
                    fallback: "当前预览快照已失效，已自动刷新最新数据，请确认后再次导出"
                )
            }
        } else if previousSnapshotId == nil && hasValidSnapshot && !exporting {
            exportStatusLabel.textColor = Design.secondary
            exportStatusLabel.stringValue = defaultFooterNote()
        }
    }

    func notifySnapshotRefreshFailed(errorMessage: String) {
        guard awaitingSnapshotRefresh else { return }
        awaitingSnapshotRefresh = false
        if !exporting {
            shareButton.isEnabled = true
        }
        exportStatusLabel.textColor = accessibleWarningColor()
        exportStatusLabel.stringValue = errorMessage
    }

    func runCardExport(toClipboard: Bool, toSystemShareAnchor: NSView? = nil) {
        guard !exporting, !awaitingSnapshotRefresh else { return }
        // A4: Preview, Copy Image, Save PNG, and System Share must bind to the exact same committed snapshot.
        // Never fall back to an unbound live query when opened from bootstrap cache or after expiration.
        guard let boundSnapshotId = snapshotId, !boundSnapshotId.isEmpty else {
            awaitingSnapshotRefresh = true
            shareButton.isEnabled = false
            exportStatusLabel.textColor = accessibleWarningColor()
            exportStatusLabel.stringValue = L10n.t(
                "insights.ui.export.snapshot_expired_refreshing",
                fallback: "当前预览快照已失效，已自动刷新最新数据，请确认后再次导出"
            )
            onRequireSnapshotRefresh?()
            return
        }
        exporting = true
        shareButton.isEnabled = false
        exportStatusLabel.textColor = Design.secondary
        exportStatusLabel.stringValue = L10n.t("insights.ui.export.generating", fallback: "正在生成高清矢量海报…")

        var effectiveSubMode = subModeIndex
        if cardId == "session_depth" {
            let key = currentSubTakeawayKey()
            effectiveSubMode = key == "longest_tasks" ? 2 : (key == "depth_by_model" ? 1 : 0)
        }
        var payload: [String: Any] = [
            "command": "insights_poster_svg",
            "kind": "card",
            "cardId": cardId,
            "range": range,
            "accountId": accountId,
            "environmentId": environmentId,
            "theme": activeAppTheme(),
            "showQrCode": false,
            "nickname": "",
            "subMode": effectiveSubMode,
            "snapshotId": boundSnapshotId
        ]
        if cardId == "quota_value",
           let data = card["data"] as? [String: Any],
           let series = data["series"] as? [[String: Any]],
           !series.isEmpty {
            let idx = min(max(0, subModeIndex), series.count - 1)
            if let sid = series[idx]["series_id"] as? String, !sid.isEmpty {
                payload["seriesId"] = sid
            }
        }
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, !self.isDismissed, self.sheet.isVisible else { return }
                switch result {
                case .failure(let err):
                    if (err as? BackendFailure)?.errorCode == "snapshot_expired" {
                        self.snapshotId = nil
                        self.awaitingSnapshotRefresh = true
                        self.finishExport(error: L10n.t(
                            "insights.ui.export.snapshot_expired_refreshing",
                            fallback: "当前预览快照已失效，已自动刷新最新数据，请确认后再次导出"
                        ))
                        self.onSnapshotExpired?()
                    } else {
                        self.finishExport(error: err.localizedDescription)
                    }
                case .success(let value):
                    guard let svg = value["svg"] as? String else {
                        self.finishExport(error: L10n.t("insights.ui.export.err_invalid", fallback: "海报内容为空或格式无效"))
                        return
                    }
                    let w = CGFloat((value["width"] as? NSNumber)?.doubleValue ?? 1200)
                    let h = CGFloat((value["height"] as? NSNumber)?.doubleValue ?? 760)
                    let baseName = (value["suggestedFilename"] as? String ?? "gravitybox-insight-\(self.cardId).png")
                        .replacingOccurrences(of: ".png", with: "")
                    let fileName = "\(baseName).png"
                    PosterExportRenderer.renderSvgToPngData(svg: svg, width: w, height: h, scale: 2.0) { [weak self] renderResult in
                        guard let self, !self.isDismissed, self.sheet.isVisible else { return }
                        switch renderResult {
                        case .failure(let err):
                            self.finishExport(error: err.localizedDescription)
                        case .success(let data):
                            if toClipboard {
                                if PosterExportRenderer.copyPngDataToPasteboard(data) {
                                    self.finishExport(message: L10n.t("insights.ui.export.copied", fallback: "已复制到剪贴板"))
                                } else {
                                    self.finishExport(error: L10n.t("insights.ui.export.copy_failed", fallback: "复制图片失败"))
                                }
                                return
                            }
                            if let anchor = toSystemShareAnchor {
                                guard let img = NSImage(data: data) else {
                                    self.finishExport(error: L10n.t("insights.ui.export.err_render", fallback: "海报 SVG 渲染失败"))
                                    return
                                }
                                self.finishExport(message: nil)
                                let picker = NSSharingServicePicker(items: [img])
                                picker.show(relativeTo: anchor.bounds, of: anchor, preferredEdge: .minY)
                                return
                            }
                            PosterExportRenderer.presentSavePanel(
                                window: self.sheet,
                                suggestedFilename: fileName,
                                contentType: .png,
                                stateDir: self.app.state
                            ) { [weak self] saveResult in
                                guard let self, !self.isDismissed else { return }
                                switch saveResult {
                                case .failure(let err):
                                    self.finishExport(error: err.localizedDescription)
                                case .success(let url):
                                    guard let url else {
                                        self.finishExport(message: nil)
                                        return
                                    }
                                    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                                        do {
                                            try data.write(to: url, options: .atomic)
                                            DispatchQueue.main.async {
                                                guard let self, !self.isDismissed else { return }
                                                self.finishExport(message: L10n.t("insights.ui.export.saved", ["file": url.lastPathComponent], fallback: "已导出：\(url.lastPathComponent)"))
                                            }
                                        } catch {
                                            DispatchQueue.main.async {
                                                guard let self, !self.isDismissed else { return }
                                                self.finishExport(error: error.localizedDescription)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    func finishExport(message: String? = nil, error: String? = nil) {
        exporting = false
        let allowActions = !awaitingSnapshotRefresh
        shareButton.isEnabled = allowActions
        if let error {
            exportStatusLabel.textColor = accessibleWarningColor()
            exportStatusLabel.stringValue = app.maskSensitiveText(error)
        } else if let message, !message.isEmpty {
            exportStatusLabel.textColor = Design.GlassIconTone.emerald.color
            exportStatusLabel.stringValue = message
        } else {
            exportStatusLabel.textColor = Design.secondary
            exportStatusLabel.stringValue = defaultFooterNote()
        }
    }
}
