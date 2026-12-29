import Cocoa
import WebKit
import UniformTypeIdentifiers

extension AnnualReportSheetController {

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            applyNicknameAction()
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            stylePopover?.performClose(nil)
            return true
        }
        return false
    }

    @objc func applyNicknameAction() {
        let trimmed = String(nicknameField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.maxNicknameLength))
        if looksLikeEmailHandle(trimmed) {
            nicknameWarningLabel.isHidden = false
            return
        }
        nicknameWarningLabel.isHidden = true
        nicknameField.stringValue = trimmed
        let changed = trimmed != appliedNickname
        appliedNickname = trimmed
        stylePopover?.performClose(nil)
        if changed && hasData {
            fetchPreviewSvgs()
        }
    }

    func validNicknameForExport() -> String? {
        if looksLikeEmailHandle(appliedNickname) {
            return nil
        }
        return appliedNickname
    }

    @objc func jumpToSlideFromControl(_ sender: NSButton) {
        jumpToSlide(sender.tag)
    }

    var totalGalleryPages: Int {
        hasData ? slides.count + 1 : 0
    }

    var isOnLongScrollPage: Bool {
        hasData && currentSlideIndex == slides.count
    }

    func commitCurrentState() {
        let expectedTotal = totalGalleryPages
        guard hasData,
              expectedTotal > 0,
              previewPageSvgs.count == expectedTotal,
              previewPageSvgs.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { return }
        committedState = CommittedState(
            yearToken: selectedYearToken,
            languageSegmentIndex: languageSegment.selectedSegment,
            themeSegmentIndex: themeSegment.selectedSegment,
            appliedNickname: appliedNickname,
            slideIndex: currentSlideIndex,
            report: report,
            reportSnapshotId: reportSnapshotId,
            slides: slides,
            previewPageSvgs: previewPageSvgs,
            hasData: hasData,
            dataAvailability: dataAvailability
        )
    }

    func syncCommittedSlideIndexIfSettled() {
        guard !isLoadingPreview, let existing = committedState else { return }
        guard existing.yearToken == selectedYearToken,
              existing.languageSegmentIndex == languageSegment.selectedSegment,
              existing.themeSegmentIndex == themeSegment.selectedSegment,
              existing.appliedNickname == appliedNickname else { return }
        commitCurrentState()
    }

    @discardableResult
    func rollbackToCommittedStateIfAvailable() -> Bool {
        guard let committed = committedState,
              committed.hasData,
              !committed.previewPageSvgs.isEmpty,
              committed.previewPageSvgs.contains(where: { !$0.isEmpty }) else {
            return false
        }
        selectedYearToken = committed.yearToken
        rebuildYearPopup()
        languageSegment.selectedSegment = committed.languageSegmentIndex
        themeSegment.selectedSegment = committed.themeSegmentIndex
        appliedNickname = committed.appliedNickname
        nicknameField.stringValue = committed.appliedNickname
        report = committed.report
        reportSnapshotId = committed.reportSnapshotId
        slides = committed.slides
        previewPageSvgs = committed.previewPageSvgs
        hasData = committed.hasData
        dataAvailability = committed.dataAvailability
        let pageCount = max(1, totalGalleryPages)
        rebuildProgressBars(count: pageCount)
        currentSlideIndex = max(0, min(pageCount - 1, committed.slideIndex))
        applyDataAvailabilityState()
        posterStage.loadSlides(
            committed.previewPageSvgs,
            initialIndex: currentSlideIndex,
            scrollableIndex: committed.slides.isEmpty ? nil : committed.slides.count
        )
        renderCurrentSlide(direction: 0)
        return true
    }

    func jumpToSlide(_ idx: Int) {
        guard hasData, idx >= 0, idx < totalGalleryPages, idx != currentSlideIndex else { return }
        let dir = idx > currentSlideIndex ? 1 : -1
        currentSlideIndex = idx
        renderCurrentSlide(direction: dir)
        syncCommittedSlideIndexIfSettled()
    }

    @objc func prevSlide() { stepSlide(-1) }
    @objc func nextSlide() { stepSlide(1) }

    func stepSlide(_ delta: Int) {
        guard hasData, totalGalleryPages > 0 else { return }
        let next = max(0, min(totalGalleryPages - 1, currentSlideIndex + delta))
        if next != currentSlideIndex {
            currentSlideIndex = next
            renderCurrentSlide(direction: delta)
            syncCommittedSlideIndexIfSettled()
        }
    }

    func yearPayloadValue() -> Any {
        if selectedYearToken == "rolling_365" { return "rolling_365" }
        if selectedYearToken == "all_time" { return "all_time" }
        return Int(selectedYearToken) ?? Calendar.current.component(.year, from: Date())
    }

    func activePosterTheme() -> String {
        themeSegment.selectedSegment == 1 ? "light" : "dark"
    }

    func activePosterLocale() -> String {
        languageSegment.selectedSegment == 1 ? "en" : "zh-Hans"
    }

    func fetchAnnualReport(preserveSlideIndex: Bool = false) {
        reportRequestSeq += 1
        previewRequestSeq += 1
        if !preserveSlideIndex {
            reportSnapshotId = nil
            snapshotExpiredRetryCount = 0
        }
        let reqSeq = reportRequestSeq
        setLoadingOverlayVisible(true)

        let payload: [String: Any] = [
            "command": "annual_report",
            "year": yearPayloadValue(),
            "accountId": accountId,
            "environmentId": environmentId,
            "locale": activePosterLocale()
        ]
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, !self.didInvokeDismiss, reqSeq == self.reportRequestSeq else { return }
                switch result {
                case .failure(let err):
                    self.setLoadingOverlayVisible(false)
                    if !self.rollbackToCommittedStateIfAvailable() {
                        self.hasData = false
                        self.dataAvailability = "unavailable"
                        self.posterStage.clear()
                        self.applyDataAvailabilityState()
                        self.rebuildEmptyActions()
                    }
                    self.showToast(err.localizedDescription, isError: true)
                case .success(let value):
                    guard let rep = value["report"] as? [String: Any] else {
                        self.setLoadingOverlayVisible(false)
                        if !self.rollbackToCommittedStateIfAvailable() {
                            self.hasData = false
                            self.dataAvailability = "unavailable"
                            self.posterStage.clear()
                            self.applyDataAvailabilityState()
                            self.rebuildEmptyActions()
                        }
                        self.showToast(
                            L10n.t("common.action_incomplete", fallback: "年度回顾加载失败，请重试"),
                            isError: true
                        )
                        return
                    }
                    self.report = rep
                    self.reportSnapshotId = rep["snapshot_id"] as? String
                    self.slides = rep["slides"] as? [[String: Any]] ?? []
                    // D19: Honor explicit empty available_years [] to clear stale years; only preserve when field is omitted
                    if let yrs = (rep["available_years"] as? [NSNumber])?.map(\.intValue) {
                        self.availableYears = yrs
                        self.rebuildYearPopup()
                    }
                    let reportHasData = (rep["has_data"] as? Bool) ?? !self.slides.isEmpty
                    self.dataAvailability = (rep["data_availability"] as? String) ?? "complete"
                    self.hasData = reportHasData && !self.slides.isEmpty
                    self.applyDataAvailabilityState()

                    if self.hasData {
                        let pageCount = max(1, self.totalGalleryPages)
                        self.rebuildProgressBars(count: pageCount)
                        self.currentSlideIndex = preserveSlideIndex
                            ? max(0, min(pageCount - 1, self.currentSlideIndex))
                            : 0
                        self.renderCurrentSlide(direction: 0)
                        self.fetchPreviewSvgs()
                    } else {
                        self.committedState = nil
                        self.previewPageSvgs = []
                        self.posterStage.clear()
                        self.setLoadingOverlayVisible(false)
                        self.rebuildEmptyActions()
                    }
                }
            }
        }
    }

    func refreshScopePill() {
        var parts: [String] = []
        if let scopeLabel = currentScopeLabel, !scopeLabel.isEmpty, (accountId != "all" || environmentId != "all") {
            parts.append(scopeLabel)
        }
        if hasData && dataAvailability == "historical_only" {
            parts.append(L10n.t("annual_report.ui.historical_only_notice", fallback: "实时扫描暂不可用，当前仅展示已持久化历史账本。"))
            scopePillView.toolTip = L10n.t("annual_report.ui.historical_only_notice", fallback: "实时扫描暂不可用，当前仅展示已持久化历史账本。")
        } else {
            scopePillView.toolTip = nil
        }
        if parts.isEmpty {
            scopePillView.isHidden = true
        } else {
            scopePillLabel.stringValue = parts.joined(separator: " · ")
            scopePillView.isHidden = false
        }
    }

    func applyDataAvailabilityState() {
        posterStage.isHidden = !hasData
        leftTapZone.isHidden = !hasData
        rightTapZone.isHidden = !hasData
        progressContainer.isHidden = !hasData
        emptyStateHost.isHidden = hasData
        shareButton.isEnabled = hasData && !exporting
        if !hasData {
            if dataAvailability == "unavailable" {
                emptyTitleLabel.stringValue = L10n.t("annual_report.empty.unavailable_title", fallback: "实时用量扫描暂不可用")
                emptyBodyLabel.stringValue = L10n.t("annual_report.empty.unavailable_body", fallback: "本次未能完成实时扫描，且当前筛选范围暂无可用历史账本，请稍后重试。")
            } else {
                emptyTitleLabel.stringValue = L10n.t("annual_report.ui.empty_title", fallback: "所选周期暂无本地记录")
                emptyBodyLabel.stringValue = L10n.t("annual_report.ui.empty_body", fallback: "当前筛选范围内尚无 Antigravity 用量记录，可切换其他有数据的年份或查看全部历史。")
            }
        }
        refreshScopePill()
        updateEdgeArrowVisibility()
    }

    func updateEdgeArrowVisibility() {
        let total = totalGalleryPages
        prevBtn.isHidden = !hasData || currentSlideIndex <= 0
        nextBtn.isHidden = !hasData || currentSlideIndex >= max(0, total - 1)
        let hideInnerTaps = !hasData || isOnLongScrollPage
        leftTapZone.isHidden = hideInnerTaps
        rightTapZone.isHidden = hideInnerTaps
    }

    func fetchPreviewSvgs() {
        guard hasData else { return }
        previewRequestSeq += 1
        let reqSeq = previewRequestSeq
        setLoadingOverlayVisible(true)
        let nickname = validNicknameForExport() ?? ""
        var basePayload: [String: Any] = [
            "command": "insights_poster_svg",
            "year": yearPayloadValue(),
            "accountId": accountId,
            "environmentId": environmentId,
            "theme": activePosterTheme(),
            "locale": activePosterLocale(),
            "hideProgressDots": true,
            "hideEquivalentCost": true,
            "aspect": "3:4",
            "nickname": nickname
        ]
        if let snapId = reportSnapshotId, !snapId.isEmpty {
            basePayload["snapshotId"] = snapId
        }
        let expectedTotal = max(1, totalGalleryPages)
        let targetIdx = max(0, min(expectedTotal - 1, currentSlideIndex))
        let isLongTarget = slides.count > 0 && targetIdx == slides.count
        let longScrollIdx: Int? = slides.isEmpty ? nil : slides.count

        var slidesPayload = basePayload
        slidesPayload["kind"] = "annual_pages"
        var longPayload = basePayload
        longPayload["kind"] = "annual_long"

        var fullDeckApplied = false
        var firstFrameApplied = false
        var expiredHandled = false

        let handleExpired = { [weak self] in
            guard let self, !self.didInvokeDismiss, reqSeq == self.previewRequestSeq, !expiredHandled else { return }
            expiredHandled = true
            self.setLoadingOverlayVisible(false)
            self.reportSnapshotId = nil
            if self.snapshotExpiredRetryCount < 2 {
                self.snapshotExpiredRetryCount += 1
                self.fetchAnnualReport(preserveSlideIndex: true)
            } else {
                self.showToast(
                    L10n.t("insights.ui.export.snapshot_expired_refreshing", fallback: "当前预览快照已失效，请稍后重试"),
                    isError: true
                )
            }
        }

        // Stage 1: 首帧优先拉取当前激活页（单页 ~100KB），立即渲染并解除加载遮罩
        if !isLongTarget, slides.indices.contains(targetIdx) {
            var firstPayload = basePayload
            firstPayload["kind"] = "annual_slide"
            firstPayload["slideId"] = (slides[targetIdx]["id"] as? String) ?? "cover"
            app.bridge.send(firstPayload) { [weak self] result in
                DispatchQueue.main.async {
                    guard let self, !self.didInvokeDismiss, reqSeq == self.previewRequestSeq, !fullDeckApplied, !expiredHandled else { return }
                    if case .failure(let err) = result, (err as? BackendFailure)?.errorCode == "snapshot_expired" {
                        handleExpired()
                        return
                    }
                    if case .success(let value) = result, let svg = value["svg"] as? String, !svg.isEmpty {
                        firstFrameApplied = true
                        var sparse = Array(repeating: "", count: expectedTotal)
                        sparse[targetIdx] = svg
                        self.previewPageSvgs = sparse
                        self.posterStage.loadProgressiveFirstFrame(
                            totalCount: expectedTotal,
                            activeIndex: targetIdx,
                            svg: svg,
                            scrollableIndex: longScrollIdx
                        )
                        self.setLoadingOverlayVisible(false)
                    }
                }
            }
        }

        // Stage 2: 后台并发补齐全部 6 页单页 + 第 7 页年度长卷并无闪烁注入舞台
        let group = DispatchGroup()
        var slideSvgs: [String] = []
        var longSvg: String? = nil
        var expired = false
        var firstPreviewError: String? = nil

        group.enter()
        app.bridge.send(slidesPayload) { result in
            DispatchQueue.main.async {
                defer { group.leave() }
                if case .failure(let err) = result {
                    if (err as? BackendFailure)?.errorCode == "snapshot_expired" {
                        expired = true
                    } else if firstPreviewError == nil {
                        firstPreviewError = err.localizedDescription
                    }
                    return
                }
                if case .success(let value) = result {
                    if let rawStrings = value["pages"] as? [String] {
                        slideSvgs = rawStrings
                    } else if let rawObjs = value["pages"] as? [[String: Any]] {
                        slideSvgs = rawObjs.compactMap { $0["svg"] as? String }
                    } else if let single = value["svg"] as? String {
                        slideSvgs = [single]
                    }
                }
            }
        }

        group.enter()
        app.bridge.send(longPayload) { [weak self] result in
            DispatchQueue.main.async {
                defer { group.leave() }
                if case .failure(let err) = result {
                    if (err as? BackendFailure)?.errorCode == "snapshot_expired" {
                        expired = true
                    } else if firstPreviewError == nil {
                        firstPreviewError = err.localizedDescription
                    }
                    return
                }
                if case .success(let value) = result, let svg = value["svg"] as? String, !svg.isEmpty {
                    longSvg = svg
                    if let self, !self.didInvokeDismiss, isLongTarget, reqSeq == self.previewRequestSeq, !fullDeckApplied, !expiredHandled {
                        firstFrameApplied = true
                        var sparse = Array(repeating: "", count: expectedTotal)
                        sparse[targetIdx] = svg
                        self.previewPageSvgs = sparse
                        self.posterStage.loadProgressiveFirstFrame(
                            totalCount: expectedTotal,
                            activeIndex: targetIdx,
                            svg: svg,
                            scrollableIndex: longScrollIdx
                        )
                        self.setLoadingOverlayVisible(false)
                    }
                }
            }
        }

        group.notify(queue: .main) { [weak self] in
            guard let self, !self.didInvokeDismiss, reqSeq == self.previewRequestSeq else { return }
            if expired {
                handleExpired()
                return
            }
            fullDeckApplied = true
            self.setLoadingOverlayVisible(false)
            let hasFullSlides = slideSvgs.count == self.slides.count
                && !slideSvgs.isEmpty
                && slideSvgs.allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            let trimmedLong = longSvg?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let hasLong = !trimmedLong.isEmpty
            guard hasFullSlides && hasLong else {
                let errText = firstPreviewError ?? L10n.t("insights.ui.export.err_render", fallback: "海报预览渲染失败，请重试")
                if self.rollbackToCommittedStateIfAvailable() {
                    self.showToast(errText, isError: true)
                    return
                }
                if !slideSvgs.isEmpty || hasLong {
                    // 首次打开部分失败：保留完整 7 槽位与长卷索引避免分页错位，但不提交残缺 deck 为回滚点
                    var combined = Array(repeating: "", count: max(1, expectedTotal))
                    if self.previewPageSvgs.count == combined.count {
                        combined = self.previewPageSvgs
                    }
                    for i in 0..<min(slideSvgs.count, self.slides.count) where !slideSvgs[i].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        combined[i] = slideSvgs[i]
                    }
                    if hasLong, let rawLong = longSvg {
                        combined[min(combined.count - 1, max(0, self.slides.count))] = rawLong
                    }
                    self.previewPageSvgs = combined
                    if firstFrameApplied {
                        self.posterStage.hydrateSlides(combined, activeIndex: self.currentSlideIndex, scrollableIndex: longScrollIdx)
                    } else {
                        self.posterStage.loadSlides(combined, initialIndex: self.currentSlideIndex, scrollableIndex: longScrollIdx)
                    }
                } else {
                    self.hasData = false
                    self.dataAvailability = "unavailable"
                    self.previewPageSvgs = []
                    self.posterStage.clear()
                    self.applyDataAvailabilityState()
                    self.rebuildEmptyActions()
                }
                self.showToast(errText, isError: true)
                return
            }
            self.snapshotExpiredRetryCount = 0
            let combined = slideSvgs + [longSvg!]
            self.previewPageSvgs = combined
            if firstFrameApplied {
                self.posterStage.hydrateSlides(combined, activeIndex: self.currentSlideIndex, scrollableIndex: slideSvgs.count)
            } else {
                self.posterStage.loadSlides(combined, initialIndex: self.currentSlideIndex, scrollableIndex: slideSvgs.count)
            }
            self.commitCurrentState()
        }
    }

    func renderCurrentSlide(direction: Int = 0) {
        let total = totalGalleryPages
        guard hasData, currentSlideIndex >= 0, currentSlideIndex < total else { return }
        if !isOnLongScrollPage, let responderView = sheet.firstResponder as? NSView, responderView.isDescendant(of: posterStage) {
            sheet.makeFirstResponder(nil)
        }
        updateEdgeArrowVisibility()
        let longTitle = L10n.t("annual_report.ui.long_scroll_title", fallback: "年度长卷")

        for (idx, bar) in progressBars.enumerated() {
            if idx == currentSlideIndex {
                bar.segmentState = .active
                bar.fillFraction = 1.0
            } else if idx < currentSlideIndex {
                bar.segmentState = .visited
                bar.fillFraction = 1.0
            } else {
                bar.segmentState = .upcoming
                bar.fillFraction = 0.0
            }
            let title = slides.indices.contains(idx) ? (slides[idx]["title"] as? String ?? "") : longTitle
            bar.toolTip = title.isEmpty ? nil : title
            bar.setAccessibilityLabel(L10n.t(
                "annual_report.ui.slide_a11y",
                ["index": "\(idx + 1)", "total": "\(total)", "title": title],
                fallback: "第 \(idx + 1) 页（共 \(total) 页）：\(title)"
            ))
        }

        // E1: VoiceOver 朗读当前海报真实标题、说明与要点
        let curTitle: String
        let spoken: String
        if slides.indices.contains(currentSlideIndex) {
            let cur = slides[currentSlideIndex]
            curTitle = cur["title"] as? String ?? ""
            let curCaption = cur["caption"] as? String ?? ""
            let curBullets = (cur["bullets"] as? [String] ?? []).joined(separator: "；")
            spoken = [curTitle, curCaption, curBullets].filter { !$0.isEmpty }.joined(separator: "。")
        } else {
            curTitle = longTitle
            spoken = longTitle
        }
        stageHost.setAccessibilityElement(true)
        stageHost.setAccessibilityRole(.group)
        stageHost.setAccessibilityLabel(L10n.t(
            "annual_report.ui.slide_a11y",
            ["index": "\(currentSlideIndex + 1)", "total": "\(total)", "title": curTitle],
            fallback: "第 \(currentSlideIndex + 1) 页（共 \(total) 页）：\(curTitle)"
        ))
        stageHost.setAccessibilityValue(spoken)

        if !previewPageSvgs.isEmpty {
            posterStage.showSlide(index: currentSlideIndex, direction: direction)
        }
    }

    var hasLoadedStageContent: Bool {
        posterStage.hasLoadedContent
    }

    var stageContainerForSnapshot: NSView {
        posterStage
    }

    func captureStageSnapshot(completion: @escaping (NSImage?) -> Void) {
        posterStage.captureSnapshot(completion: completion)
    }

    @objc func showShareMenu() {
        guard hasData, !exporting else { return }
        let menu = NSMenu()
        func addSectionHeader(_ title: String) {
            menu.addItem(.sectionHeader(title: title))
        }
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
        addSectionHeader(L10n.t("annual_report.ui.share_section_current", fallback: "当前页"))
        addAction(L10n.t("annual_report.ui.copy_image", fallback: "复制图片"), #selector(copyCurrentPosterImage), "doc.on.doc", key: "c")
        addAction(L10n.t("annual_report.ui.export_current_png", fallback: "保存图片…"), #selector(exportCurrentSlidePng), "photo")
        addAction(L10n.t("annual_report.ui.share_current_system", fallback: "系统分享…"), #selector(shareCurrentPosterViaSystem), "square.and.arrow.up")
        menu.addItem(.separator())
        addSectionHeader(L10n.t("annual_report.ui.share_section_full", fallback: "整份回顾"))
        addAction(L10n.t("annual_report.ui.export_all_pngs", fallback: "保存全部 6 张…"), #selector(exportAllSlidesPngBatch), "square.grid.2x2")
        addAction(L10n.t("annual_report.ui.export_long", fallback: "保存年度长图…"), #selector(exportLongPng), "photo.stack")
        Design.popUpMenu(menu, below: shareButton, spacing: 4)
    }

    var currentSlideId: String {
        slides.indices.contains(currentSlideIndex)
            ? (slides[currentSlideIndex]["id"] as? String ?? "cover")
            : "cover"
    }

    @objc func shareCurrentPosterViaSystem() {
        guard hasData else { return }
        if isOnLongScrollPage {
            runAnnualExport(kind: "annual_long", toClipboard: false, toSystemShareAnchor: shareButton)
        } else {
            runAnnualExport(kind: "annual_slide", toClipboard: false, toSystemShareAnchor: shareButton, slideId: currentSlideId)
        }
    }

    @objc func copyCurrentPosterImage() {
        guard hasData else { return }
        if isOnLongScrollPage {
            runAnnualExport(kind: "annual_long", toClipboard: true)
        } else {
            runAnnualExport(kind: "annual_slide", toClipboard: true, slideId: currentSlideId)
        }
    }

    @objc func exportCurrentSlidePng() {
        guard hasData else { return }
        if isOnLongScrollPage {
            runAnnualExport(kind: "annual_long", toClipboard: false)
        } else {
            runAnnualExport(kind: "annual_slide", toClipboard: false, slideId: currentSlideId)
        }
    }

    @objc func exportAllSlidesPngBatch() {
        guard hasData, !exporting else { return }
        guard let boundSnapId = reportSnapshotId, !boundSnapId.isEmpty else {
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
        PosterExportRenderer.presentFolderPanel(
            window: sheet,
            prompt: L10n.t("annual_report.ui.export_all_dir_prompt", fallback: "选择保存 6 张年度海报的文件夹"),
            stateDir: app.state
        ) { [weak self] folderResult in
            guard let self, !self.didInvokeDismiss else { return }
            switch folderResult {
            case .failure(let err):
                self.finishExport(error: err.localizedDescription)
            case .success(let folderUrl):
                guard let folderUrl else { return }
                guard self.hasData, !self.exporting else { return }
                guard let activeSnapId = self.reportSnapshotId, !activeSnapId.isEmpty else {
                    self.finishExport(error: L10n.t(
                        "insights.ui.export.snapshot_expired_refreshing",
                        fallback: "当前预览快照已失效，已自动刷新最新数据，请确认后再次导出"
                    ))
                    self.fetchAnnualReport(preserveSlideIndex: true)
                    return
                }
                self.exporting = true
                self.shareButton.isEnabled = false
                self.showToast(L10n.t("insights.ui.export.generating", fallback: "正在生成高清矢量海报…"), duration: 30.0)
                // 快照本次导出对应的年份与章节 ID，避免用户在渲染期间切年导致新旧年份文件名错位
                let exportYearToken = self.selectedYearToken
                let exportSlideIds: [String] = self.slides.enumerated().map { idx, slide in
                    (slide["id"] as? String) ?? "page-\(idx + 1)"
                }
                let payload: [String: Any] = [
                    "command": "insights_poster_svg",
                    "kind": "annual_pages",
                    "year": self.yearPayloadValue(),
                    "accountId": self.accountId,
                    "environmentId": self.environmentId,
                    "theme": self.activePosterTheme(),
                    "locale": self.activePosterLocale(),
                    "hideEquivalentCost": true,
                    "aspect": "3:4",
                    "nickname": validNickname,
                    "snapshotId": activeSnapId
                ]
                self.app.bridge.send(payload) { [weak self] result in
                    DispatchQueue.main.async {
                        guard let self, !self.didInvokeDismiss else { return }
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
                            var pages: [String] = []
                            if let rawStrings = value["pages"] as? [String] {
                                pages = rawStrings
                            } else if let rawObjs = value["pages"] as? [[String: Any]] {
                                pages = rawObjs.compactMap { $0["svg"] as? String }
                            }
                            PosterExportRenderer.renderPagesToPngDataList(pages: pages, width: w, height: h, scale: 2.0) { [weak self] renderRes in
                                guard let self, !self.didInvokeDismiss else { return }
                                switch renderRes {
                                case .failure(let err):
                                    self.finishExport(error: err.localizedDescription)
                                case .success(let pngList):
                                    let sanitizeSlug: (String, String) -> String = { raw, fallback in
                                        let filtered = raw.unicodeScalars.map { scalar -> Character in
                                            let isAllowed = (scalar.value >= 48 && scalar.value <= 57)
                                                || (scalar.value >= 65 && scalar.value <= 90)
                                                || (scalar.value >= 97 && scalar.value <= 122)
                                                || scalar == "-" || scalar == "_"
                                            return isAllowed ? Character(scalar) : "-"
                                        }
                                        let collapsed = String(filtered)
                                            .replacingOccurrences(of: "-+", with: "-", options: .regularExpression)
                                            .trimmingCharacters(in: CharacterSet(charactersIn: "-_"))
                                        return collapsed.isEmpty ? fallback : String(collapsed.prefix(48))
                                    }
                                    let yearSlug = sanitizeSlug(exportYearToken.replacingOccurrences(of: "_", with: "-"), "year")
                                    let stateDir = self.app.state
                                    let batchBaseFolder = "GravityBox-Replay-\(yearSlug)"
                                    let batchFiles: [(fileName: String, data: Data)] = pngList.enumerated().map { idx, pngData in
                                        let rawId = exportSlideIds.indices.contains(idx) ? exportSlideIds[idx] : "page-\(idx + 1)"
                                        let slideSlug = sanitizeSlug(rawId, "page-\(idx + 1)")
                                        let fileName = String(format: "gravitybox-replay-%@-%02d-%@.png", yearSlug, idx + 1, slideSlug)
                                        return (fileName: fileName, data: pngData)
                                    }
                                    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                                        var exportedDir: URL?
                                        var writeError: Error?
                                        do {
                                            exportedDir = try PosterExportRenderer.writePngBatchToUniqueDirectory(
                                                parentDir: folderUrl,
                                                baseFolderName: batchBaseFolder,
                                                files: batchFiles,
                                                stateDir: stateDir
                                            )
                                        } catch {
                                            writeError = error
                                        }
                                        DispatchQueue.main.async { [weak self] in
                                            guard let self, !self.didInvokeDismiss else { return }
                                            if let writeError {
                                                self.finishExport(error: writeError.localizedDescription)
                                            } else {
                                                let dirName = exportedDir?.lastPathComponent ?? batchBaseFolder
                                                self.finishExport(message: L10n.t(
                                                    "annual_report.ui.saved_all_pngs",
                                                    ["count": "\(batchFiles.count)", "dir": dirName],
                                                    fallback: "已导出全部 \(batchFiles.count) 张海报至 \(dirName)"
                                                ))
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

    @objc func exportLongPng() {
        runAnnualExport(kind: "annual_long", toClipboard: false)
    }
}
