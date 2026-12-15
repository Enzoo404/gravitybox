import Cocoa
import WebKit
import UniformTypeIdentifiers

extension AnnualReportSheetController {

    func runAnnualExport(
        kind: String,
        isPdf: Bool,
        toClipboard: Bool,
        toSystemShareAnchor: NSView? = nil,
        slideId: String? = nil
    ) {
        guard hasData, !exporting else { return }
        guard let activeSnapId = reportSnapshotId, !activeSnapId.isEmpty else {
            finishExport(error: L10n.t(
                "insights.ui.export.snapshot_expired_refreshing",
                fallback: "当前预览快照已失效，已自动刷新最新数据，请确认后再次导出"
            ))
            fetchAnnualReport(preserveSlideIndex: true)
            return
        }
        guard let validNickname = validNicknameForExport() else {
            nicknameWarningLabel.isHidden = false
            finishExport(error: L10n.t("insights.ui.export.nickname_email_rejected", fallback: "海报昵称不支持填写邮箱格式，请使用自定义代号"))
            return
        }

        exporting = true
        shareButton.isEnabled = false
        showToast(L10n.t("insights.ui.export.generating", fallback: "正在生成高清矢量海报…"), duration: 10.0)

        var payload: [String: Any] = [
            "command": "insights_poster_svg",
            "kind": kind,
            "year": yearPayloadValue(),
            "accountId": accountId,
            "environmentId": environmentId,
            "theme": activePosterTheme(),
            "locale": activePosterLocale(),
            "hideEquivalentCost": true,
            "aspect": "3:4",
            "nickname": validNickname,
            "snapshotId": activeSnapId
        ]
        if isPdf {
            payload["forPdf"] = true
        }
        if let slideId { payload["slideId"] = slideId }

        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, !self.didInvokeDismiss, self.sheet.isVisible else { return }
                switch result {
                case .failure(let err):
                    if (err as? BackendFailure)?.errorCode == "snapshot_expired" {
                        self.reportSnapshotId = nil
                        self.finishExport(error: L10n.t(
                            "insights.ui.export.snapshot_expired_refreshing",
                            fallback: "当前预览快照已失效，已自动刷新最新数据，请确认后再次导出"
                        ))
                        self.fetchAnnualReport(preserveSlideIndex: true)
                    } else {
                        self.finishExport(error: err.localizedDescription)
                    }
                case .success(let value):
                    let w = CGFloat((value["width"] as? NSNumber)?.doubleValue ?? 1080)
                    let h = CGFloat((value["height"] as? NSNumber)?.doubleValue ?? 1440)
                    let fileName = (value["suggestedFilename"] as? String) ?? (isPdf ? "gravitybox-annual.pdf" : "gravitybox-annual.png")
                    let handleRendered: (Result<Data, Error>) -> Void = { [weak self] r in
                        guard let self, !self.didInvokeDismiss, self.sheet.isVisible else { return }
                        switch r {
                        case .failure(let err):
                            if (err as? BackendFailure)?.errorCode == "snapshot_expired" {
                                self.reportSnapshotId = nil
                                self.finishExport(error: L10n.t(
                                    "insights.ui.export.snapshot_expired_refreshing",
                                    fallback: "当前预览快照已失效，已自动刷新最新数据，请确认后再次导出"
                                ))
                                self.fetchAnnualReport(preserveSlideIndex: true)
                            } else {
                                self.finishExport(error: err.localizedDescription)
                            }
                        case .success(let data):
                            if toClipboard {
                                if PosterExportRenderer.copyPngDataToPasteboard(data) {
                                    self.finishExport(message: L10n.t("annual_report.ui.copied_image", fallback: "已复制海报图片到剪贴板"))
                                } else {
                                    self.finishExport(error: L10n.t("annual_report.ui.copy_failed", fallback: "复制图片失败，请重试"))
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
                                contentType: isPdf ? .pdf : .png,
                                stateDir: self.app.state
                            ) { [weak self] saveResult in
                                guard let self, !self.didInvokeDismiss else { return }
                                switch saveResult {
                                case .failure(let err):
                                    self.finishExport(error: err.localizedDescription)
                                case .success(let url):
                                    guard let url else { self.finishExport(message: nil); return }
                                    do {
                                        try data.write(to: url, options: .atomic)
                                        self.finishExport(message: L10n.t("insights.ui.export.saved", ["file": url.lastPathComponent], fallback: "已导出：\(url.lastPathComponent)"))
                                    } catch {
                                        self.finishExport(error: error.localizedDescription)
                                    }
                                }
                            }
                        }
                    }
                    if isPdf {
                        var pages: [String] = []
                        if let rawStrings = value["pages"] as? [String] {
                            pages = rawStrings
                        } else if let rawObjs = value["pages"] as? [[String: Any]] {
                            pages = rawObjs.compactMap { $0["svg"] as? String }
                        }
                        PosterExportRenderer.renderPagesToMultiPagePdfData(pages: pages, width: w, height: h, completion: handleRendered)
                    } else {
                        let svg = value["svg"] as? String ?? ""
                        PosterExportRenderer.renderSvgToPngData(svg: svg, width: w, height: h, scale: 2.0, completion: handleRendered)
                    }
                }
            }
        }
    }

    func finishExport(message: String? = nil, error: String? = nil) {
        exporting = false
        shareButton.isEnabled = hasData
        if let error {
            showToast(error, isError: true, duration: 3.2)
        } else if let message, !message.isEmpty {
            showToast(message, isError: false, duration: 2.2)
        } else {
            toastHideWorkItem?.cancel()
            toastView.isHidden = true
            toastView.alphaValue = 0
        }
    }
}
