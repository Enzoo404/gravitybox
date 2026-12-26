import Cocoa
import WebKit
import UniformTypeIdentifiers


/// 独立纵向极简 3:4 画册窗口（前 6 页 3:4 单页 + 第 7 页紧跟可滚动年度长卷，支持深浅色/双语/隐藏等效金额/无底栏零遮挡）。
final class AnnualReportSheetController: NSObject, NSWindowDelegate, NSTextFieldDelegate {
    static let maxNicknameLength = 24
    static let topBarHeight: CGFloat = 42
    static let progressTopGap: CGFloat = 0
    static let progressHeight: CGFloat = 14
    static let stageTopGap: CGFloat = 2
    static let stageHorizontalInset: CGFloat = 14
    static let navGutterWidth: CGFloat = 42
    static let stageBottomInset: CGFloat = 14
    static let verticalChromeOverhead: CGFloat = topBarHeight + progressTopGap + progressHeight + stageTopGap + stageBottomInset
    static let aspectRatio3x4: CGFloat = 3.0 / 4.0

    unowned let app: Assistant
    let sheet: NSWindow
    let accountId: String
    let environmentId: String
    var currentScopeLabel: String?
    var onDismiss: (() -> Void)?

    let yearPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    let scopePillView = DynamicScopePillView()
    let scopePillLabel = text("", size: 10.5, weight: .semibold, color: Design.secondary)
    var editButton: DesignButton!
    var shareButton: NSButton!

    let progressContainer = NSStackView()
    var progressBars: [StoryProgressSegmentButton] = []

    let stageHost = NSView()
    let posterStage = OfflinePosterStageView(frame: NSRect(x: 0, y: 0, width: 540, height: 720))
    var posterAspectConstraint: NSLayoutConstraint?
    let leftTapZone = StageTapZoneView()
    let rightTapZone = StageTapZoneView()
    var prevBtn: FloatingCircleNavButton!
    var nextBtn: FloatingCircleNavButton!

    let loadingOverlay = PosterLoadingOverlayView()
    let emptyStateHost = NSView()
    var emptyTitleLabel = text("", size: 16, weight: .bold)
    var emptyBodyLabel = text("", size: 12.5, color: Design.secondary, wrap: true)
    let emptyActionsRow = horizontal([], spacing: 8)

    let toastView = FloatingGalleryToastView()
    var toastHideWorkItem: DispatchWorkItem?

    // Edit Popover controls (Theme + Language + Optional Nickname)
    var stylePopover: NSPopover?
    let themeSegment: DesignSegmentedControl
    let languageSegment: DesignSegmentedControl
    let nicknameField = NSTextField()
    var nicknameApplyButton: NSButton!
    let nicknameWarningLabel = text("", size: 10.5, weight: .medium, color: Design.warningText, wrap: true)

    struct CommittedState {
        let yearToken: String
        let languageSegmentIndex: Int
        let themeSegmentIndex: Int
        let appliedNickname: String
        let slideIndex: Int
        let report: [String: Any]?
        let reportSnapshotId: String?
        let slides: [[String: Any]]
        let previewPageSvgs: [String]
        let hasData: Bool
        let dataAvailability: String
    }

    var report: [String: Any]?
    var reportSnapshotId: String?
    var slides: [[String: Any]] = []
    var previewPageSvgs: [String] = []
    var committedState: CommittedState?
    var hasData = true
    var dataAvailability: String = "complete"
    var isLoadingPreview = false
    var currentSlideIndex = 0
    var selectedYearToken: String
    var availableYears: [Int]
    var exporting = false
    var reportRequestSeq = 0
    var previewRequestSeq = 0
    var snapshotExpiredRetryCount = 0
    var appliedNickname: String = ""
    var didInvokeDismiss = false

    init(
        app: Assistant,
        availableYears: [Int],
        accountId: String,
        environmentId: String,
        initialYear: Int? = nil,
        scopeLabel: String? = nil
    ) {
        self.app = app
        self.availableYears = availableYears
        self.accountId = accountId
        self.environmentId = environmentId
        self.currentScopeLabel = scopeLabel

        let curYear = Calendar.current.component(.year, from: Date())
        let defaultYear = initialYear ?? availableYears.first ?? curYear
        self.selectedYearToken = "\(defaultYear)"

        let win = AnnualReportWindow(
            contentRect: NSRect(x: 0, y: 0, width: 656, height: 800),
            styleMask: [.titled, .closable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.isReleasedWhenClosed = false
        win.titlebarAppearsTransparent = true
        win.titleVisibility = .hidden
        win.isMovableByWindowBackground = true
        win.backgroundColor = .clear
        win.isOpaque = false
        win.title = L10n.t("annual_report.ui.window_title", fallback: "Antigravity 年度回顾")
        win.standardWindowButton(.miniaturizeButton)?.isHidden = true
        win.standardWindowButton(.zoomButton)?.isHidden = true
        self.sheet = win

        self.themeSegment = DesignSegmentedControl(
            labels: [
                L10n.t("insights.ui.export.theme_dark", fallback: "深色"),
                L10n.t("insights.ui.export.theme_light", fallback: "浅色")
            ],
            trackingMode: .selectOne,
            target: nil,
            action: nil,
            compact: true,
            equalWidthSegments: false,
            segmentHorizontalPadding: 14,
            minSegmentWidth: 50
        )

        self.languageSegment = DesignSegmentedControl(
            labels: [
                L10n.t("annual_report.ui.poster_lang_zh", fallback: "中文"),
                L10n.t("annual_report.ui.poster_lang_en", fallback: "英文")
            ],
            trackingMode: .selectOne,
            target: nil,
            action: nil,
            compact: true,
            equalWidthSegments: false,
            segmentHorizontalPadding: 14,
            minSegmentWidth: 50
        )

        super.init()
        win.delegate = self
        win.onKeyNavigate = { [weak self] delta in self?.stepSlide(delta) }
        win.onJumpToSlide = { [weak self] idx in self?.jumpToSlide(idx) }
        win.onCopyShortcut = { [weak self] in self?.copyCurrentPosterImage() }
        win.onEscape = { [weak self] in self?.handleEscapeKey() }

        // Orbit 星轨主题默认以深色宇宙模式开场；浅色仍保留在样式菜单按需切换。
        themeSegment.selectedSegment = 0
        themeSegment.target = self
        themeSegment.action = #selector(themeChanged)

        languageSegment.selectedSegment = L10n.shared.currentLocale == "en" ? 1 : 0
        languageSegment.target = self
        languageSegment.action = #selector(languageChanged)
        languageSegment.identifier = NSUserInterfaceItemIdentifier("annual-poster-language-segment")

        nicknameField.placeholderString = L10n.t("insights.ui.export.nickname_placeholder", fallback: "可选署名（默认匿名）")
        nicknameField.font = .systemFont(ofSize: 12)
        nicknameField.delegate = self
        nicknameField.translatesAutoresizingMaskIntoConstraints = false
        nicknameField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        nicknameField.identifier = NSUserInterfaceItemIdentifier("annual-nickname-field")
        nicknameApplyButton = button(L10n.t("annual_report.ui.nickname_apply", fallback: "应用"), target: self, action: #selector(applyNicknameAction))
        nicknameApplyButton.controlSize = .small
        nicknameApplyButton.bezelColor = Design.blue
        nicknameApplyButton.keyEquivalent = ""
        nicknameApplyButton.setContentHuggingPriority(.required, for: .horizontal)
        nicknameApplyButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        nicknameApplyButton.identifier = NSUserInterfaceItemIdentifier("annual-nickname-apply-btn")
        nicknameWarningLabel.stringValue = L10n.t("insights.ui.export.nickname_email_rejected", fallback: "海报昵称不支持填写邮箱格式，请使用自定义代号")
        nicknameWarningLabel.isHidden = true

        // Minimal Gallery Top Bar: [Traffic Lights Spacer] Year + Scope | Edit(Icon) + Share
        yearPopup.translatesAutoresizingMaskIntoConstraints = false
        yearPopup.controlSize = .regular
        if let cell = yearPopup.cell as? DesignPopUpCell {
            cell.visualStyle = .headerPill
            cell.customHeight = 25
            cell.fitsSelectedTitleOnly = true
        }
        yearPopup.target = self
        yearPopup.action = #selector(yearChanged)
        rebuildYearPopup()

        scopePillView.translatesAutoresizingMaskIntoConstraints = false
        scopePillLabel.lineBreakMode = .byTruncatingTail
        scopePillLabel.translatesAutoresizingMaskIntoConstraints = false
        scopePillView.addSubview(scopePillLabel)
        NSLayoutConstraint.activate([
            scopePillLabel.leadingAnchor.constraint(equalTo: scopePillView.leadingAnchor, constant: 7),
            scopePillLabel.trailingAnchor.constraint(equalTo: scopePillView.trailingAnchor, constant: -7),
            scopePillLabel.topAnchor.constraint(equalTo: scopePillView.topAnchor, constant: 2.5),
            scopePillLabel.bottomAnchor.constraint(equalTo: scopePillView.bottomAnchor, constant: -2.5),
            scopePillView.widthAnchor.constraint(lessThanOrEqualToConstant: 210)
        ])
        refreshScopePill()

        let edBtn = DesignButton(title: "", target: self, action: #selector(toggleStylePopover))
        edBtn.bezelStyle = .rounded
        edBtn.isBordered = false
        edBtn.imagePosition = .imageOnly
        let editTitle = L10n.t("annual_report.ui.edit_popover", fallback: "编辑")
        edBtn.toolTip = editTitle
        edBtn.setAccessibilityLabel(editTitle)
        if let img = NSImage(systemSymbolName: "slider.horizontal.3", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 12.5, weight: .medium)) {
            img.isTemplate = true
            edBtn.image = img
        }
        edBtn.translatesAutoresizingMaskIntoConstraints = false
        edBtn.widthAnchor.constraint(equalToConstant: 28).isActive = true
        edBtn.heightAnchor.constraint(equalToConstant: 25).isActive = true
        edBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-style-btn")
        self.editButton = edBtn

        shareButton = button(L10n.t("annual_report.ui.share_menu", fallback: "分享"), target: self, action: #selector(showShareMenu))
        shareButton.bezelColor = Design.blue
        shareButton.keyEquivalent = ""
        shareButton.setContentHuggingPriority(.required, for: .horizontal)
        shareButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        shareButton.identifier = NSUserInterfaceItemIdentifier("annual-report-share-btn")

        let headerLeft = horizontal([yearPopup, scopePillView], spacing: 6)
        headerLeft.alignment = .centerY
        headerLeft.detachesHiddenViews = true
        let headerRight = horizontal([edBtn, shareButton], spacing: 6)
        headerRight.alignment = .centerY
        headerRight.detachesHiddenViews = true
        let topBar = horizontal([headerLeft, flexibleSpace(), headerRight], spacing: 8)
        topBar.alignment = .centerY
        topBar.translatesAutoresizingMaskIntoConstraints = false

        // Top 7-Segment Story Progress Bar (6 × 3:4 chapters + Page 7 Annual Chronicle Long Scroll)
        progressContainer.orientation = .horizontal
        progressContainer.distribution = .fillEqually
        progressContainer.spacing = 5
        progressContainer.translatesAutoresizingMaskIntoConstraints = false
        progressContainer.heightAnchor.constraint(equalToConstant: Self.progressHeight).isActive = true
        rebuildProgressBars(count: 7)

        // Full-Height 3:4 Poster Gallery Stage (Zero Footer & Zero Finale Bar Occlusion!)
        stageHost.translatesAutoresizingMaskIntoConstraints = false
        posterStage.translatesAutoresizingMaskIntoConstraints = false
        stageHost.addSubview(posterStage)

        leftTapZone.translatesAutoresizingMaskIntoConstraints = false
        rightTapZone.translatesAutoresizingMaskIntoConstraints = false
        leftTapZone.onTap = { [weak self] in self?.stepSlide(-1) }
        rightTapZone.onTap = { [weak self] in self?.stepSlide(1) }
        stageHost.addSubview(leftTapZone)
        stageHost.addSubview(rightTapZone)

        prevBtn = FloatingCircleNavButton(symbolName: "chevron.left", target: self, action: #selector(prevSlide))
        prevBtn.setAccessibilityLabel(L10n.t("annual_report.ui.prev", fallback: "上一页"))
        prevBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-prev-btn")

        nextBtn = FloatingCircleNavButton(symbolName: "chevron.right", target: self, action: #selector(nextSlide))
        nextBtn.setAccessibilityLabel(L10n.t("annual_report.ui.next", fallback: "下一页"))
        nextBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-next-btn")

        stageHost.addSubview(prevBtn)
        stageHost.addSubview(nextBtn)

        // Theme-adaptive frosted pill loading overlay centered on stage
        loadingOverlay.label.stringValue = L10n.t("annual_report.ui.rendering_preview", fallback: "正在刷新预览…")
        stageHost.addSubview(loadingOverlay)

        // Dedicated Empty State view (shown when has_data == false)
        buildEmptyStateView()
        stageHost.addSubview(emptyStateHost)

        // Floating Toast (only shown transiently during export/copy feedback)
        stageHost.addSubview(toastView)

        let aspectConstraint = posterStage.widthAnchor.constraint(equalTo: posterStage.heightAnchor, multiplier: Self.aspectRatio3x4)
        self.posterAspectConstraint = aspectConstraint

        NSLayoutConstraint.activate([
            posterStage.centerXAnchor.constraint(equalTo: stageHost.centerXAnchor),
            posterStage.centerYAnchor.constraint(equalTo: stageHost.centerYAnchor),
            posterStage.topAnchor.constraint(equalTo: stageHost.topAnchor),
            posterStage.bottomAnchor.constraint(equalTo: stageHost.bottomAnchor),
            posterStage.leadingAnchor.constraint(greaterThanOrEqualTo: stageHost.leadingAnchor, constant: Self.navGutterWidth),
            posterStage.trailingAnchor.constraint(lessThanOrEqualTo: stageHost.trailingAnchor, constant: -Self.navGutterWidth),
            aspectConstraint,

            leftTapZone.leadingAnchor.constraint(equalTo: posterStage.leadingAnchor),
            leftTapZone.topAnchor.constraint(equalTo: posterStage.topAnchor),
            leftTapZone.bottomAnchor.constraint(equalTo: posterStage.bottomAnchor),
            leftTapZone.widthAnchor.constraint(equalTo: posterStage.widthAnchor, multiplier: 0.22),

            rightTapZone.trailingAnchor.constraint(equalTo: posterStage.trailingAnchor),
            rightTapZone.topAnchor.constraint(equalTo: posterStage.topAnchor),
            rightTapZone.bottomAnchor.constraint(equalTo: posterStage.bottomAnchor),
            rightTapZone.widthAnchor.constraint(equalTo: posterStage.widthAnchor, multiplier: 0.22),

            prevBtn.trailingAnchor.constraint(equalTo: posterStage.leadingAnchor, constant: -8),
            prevBtn.centerYAnchor.constraint(equalTo: posterStage.centerYAnchor),
            nextBtn.leadingAnchor.constraint(equalTo: posterStage.trailingAnchor, constant: 8),
            nextBtn.centerYAnchor.constraint(equalTo: posterStage.centerYAnchor),

            loadingOverlay.leadingAnchor.constraint(equalTo: posterStage.leadingAnchor),
            loadingOverlay.trailingAnchor.constraint(equalTo: posterStage.trailingAnchor),
            loadingOverlay.topAnchor.constraint(equalTo: posterStage.topAnchor),
            loadingOverlay.bottomAnchor.constraint(equalTo: posterStage.bottomAnchor),

            emptyStateHost.leadingAnchor.constraint(equalTo: stageHost.leadingAnchor),
            emptyStateHost.trailingAnchor.constraint(equalTo: stageHost.trailingAnchor),
            emptyStateHost.topAnchor.constraint(equalTo: stageHost.topAnchor),
            emptyStateHost.bottomAnchor.constraint(equalTo: stageHost.bottomAnchor),

            toastView.centerXAnchor.constraint(equalTo: posterStage.centerXAnchor),
            toastView.bottomAnchor.constraint(equalTo: posterStage.bottomAnchor, constant: -18)
        ])

        let surface = SheetVisualEffectView()
        for v in [topBar, progressContainer, stageHost] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            surface.addSubview(v)
        }
        NSLayoutConstraint.activate([
            // Leave generous leading clearance for native traffic-light close button
            topBar.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 50),
            topBar.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -Self.stageHorizontalInset),
            topBar.topAnchor.constraint(equalTo: surface.topAnchor, constant: 8),
            topBar.heightAnchor.constraint(equalToConstant: Self.topBarHeight - 8),

            progressContainer.leadingAnchor.constraint(equalTo: posterStage.leadingAnchor),
            progressContainer.trailingAnchor.constraint(equalTo: posterStage.trailingAnchor),
            progressContainer.topAnchor.constraint(equalTo: topBar.bottomAnchor, constant: Self.progressTopGap),

            stageHost.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: Self.stageHorizontalInset),
            stageHost.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -Self.stageHorizontalInset),
            stageHost.topAnchor.constraint(equalTo: progressContainer.bottomAnchor, constant: Self.stageTopGap),
            stageHost.bottomAnchor.constraint(equalTo: surface.bottomAnchor, constant: -Self.stageBottomInset)
        ])

        sheet.contentView = surface
        sheet.initialFirstResponder = stageHost
        Design.applyControls(surface)
        fetchAnnualReport()
    }

    func buildEmptyStateView() {
        emptyStateHost.translatesAutoresizingMaskIntoConstraints = false
        emptyStateHost.isHidden = true
        emptyStateHost.identifier = NSUserInterfaceItemIdentifier("annual-report-empty-state")

        let icon = symbol("sparkles", size: 32, color: Design.secondary)
        emptyTitleLabel = text(L10n.t("annual_report.ui.empty_title", fallback: "所选周期暂无本地记录"), size: 16, weight: .bold)
        emptyTitleLabel.alignment = .center
        emptyBodyLabel = text(
            L10n.t("annual_report.ui.empty_body", fallback: "当前筛选范围内尚无 Antigravity 用量记录，可切换其他有数据的年份或查看全部历史。"),
            size: 12.5,
            color: Design.secondary,
            wrap: true
        )
        emptyBodyLabel.alignment = .center
        emptyBodyLabel.maximumNumberOfLines = 4
        emptyActionsRow.alignment = .centerY

        let stack = vertical([icon, emptyTitleLabel, emptyBodyLabel, emptyActionsRow], spacing: 10)
        stack.alignment = .centerX
        stack.translatesAutoresizingMaskIntoConstraints = false
        emptyStateHost.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: emptyStateHost.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: emptyStateHost.centerYAnchor),
            emptyBodyLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 360)
        ])
    }

    func rebuildEmptyActions() {
        for v in emptyActionsRow.arrangedSubviews {
            emptyActionsRow.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        if dataAvailability == "unavailable" {
            let retryBtn = button(
                L10n.t("insights.ui.retry", fallback: "重试"),
                target: self,
                action: #selector(retryAnnualReport)
            )
            retryBtn.bezelColor = Design.blue
            emptyActionsRow.addArrangedSubview(retryBtn)
        }
        let currentYearInt = Int(selectedYearToken)
        if let altYear = availableYears.first(where: { $0 != currentYearInt }) {
            let btn = button(
                L10n.t("annual_report.ui.switch_year", ["year": "\(altYear)"], fallback: "查看 \(altYear) 年度回顾"),
                target: self,
                action: #selector(switchToSuggestedYear(_:))
            )
            if dataAvailability != "unavailable" {
                btn.bezelColor = Design.blue
            }
            btn.tag = altYear
            emptyActionsRow.addArrangedSubview(btn)
        }
        if selectedYearToken != "all_time" {
            let allBtn = button(
                L10n.t("annual_report.ui.switch_all_time", fallback: "查看全部历史"),
                target: self,
                action: #selector(switchToAllTime)
            )
            emptyActionsRow.addArrangedSubview(allBtn)
        }
    }

    @objc func retryAnnualReport() {
        fetchAnnualReport(preserveSlideIndex: false)
    }

    @objc func switchToSuggestedYear(_ sender: NSButton) {
        selectYearToken("\(sender.tag)")
    }

    @objc func switchToAllTime() {
        selectYearToken("all_time")
    }

    func selectYearToken(_ token: String) {
        selectedYearToken = token
        rebuildYearPopup()
        currentSlideIndex = 0
        fetchAnnualReport(preserveSlideIndex: false)
    }

    func updateWindowSizeForAspect(visibleFrame: NSRect, anchorCenterX: CGFloat, anchorCenterY: CGFloat, animate: Bool) {
        let targetH = min(840, max(640, floor(visibleFrame.height * 0.86)))
        let posterH = max(540, targetH - Self.verticalChromeOverhead)
        let posterW = ceil(posterH * Self.aspectRatio3x4)
        let maxWinW = max(540, floor(visibleFrame.width * 0.90))
        let targetW = min(maxWinW, max(540, posterW + (Self.stageHorizontalInset + Self.navGutterWidth) * 2))

        if let old = posterAspectConstraint {
            old.isActive = false
        }
        let nextAspect = posterStage.widthAnchor.constraint(equalTo: posterStage.heightAnchor, multiplier: Self.aspectRatio3x4)
        nextAspect.isActive = true
        posterAspectConstraint = nextAspect

        let frameSize = sheet.frameRect(forContentRect: NSRect(x: 0, y: 0, width: targetW, height: targetH)).size
        let rawX = anchorCenterX - frameSize.width / 2
        let rawY = anchorCenterY - frameSize.height / 2
        let clampedX = max(visibleFrame.minX + 16, min(visibleFrame.maxX - frameSize.width - 16, rawX))
        let clampedY = max(visibleFrame.minY + 16, min(visibleFrame.maxY - frameSize.height - 16, rawY))
        let nextFrame = NSRect(x: clampedX, y: clampedY, width: frameSize.width, height: frameSize.height)
        sheet.setFrame(nextFrame, display: true, animate: animate && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
    }

    /// 以独立纵向浮动窗口弹出，锁定 3:4 书册安全区并在两侧留出外置翻页通道，零遮挡海报文字。
    func present(on window: NSWindow) {
        didInvokeDismiss = false
        let visibleFrame = (window.screen ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let hostFrame = window.frame
        updateWindowSizeForAspect(visibleFrame: visibleFrame, anchorCenterX: hostFrame.midX, anchorCenterY: hostFrame.midY, animate: false)

        PosterExportRenderer.warmUp()
        #if NATIVE_UI_TEST
        Assistant.configureHeadlessWindowIfNeeded(sheet)
        if Assistant.headlessOffscreenUI {
            sheet.orderBack(nil)
        } else {
            sheet.makeKeyAndOrderFront(nil)
        }
        #else
        if !NSApp.isActive {
            Design.activateApplicationForcingFront()
        }
        sheet.makeKeyAndOrderFront(nil)
        #endif
        sheet.makeFirstResponder(nil)
        app.syncActivationPolicy()
    }

    deinit {
        toastHideWorkItem?.cancel()
        if !didInvokeDismiss {
            didInvokeDismiss = true
            let win = sheet
            if Thread.isMainThread {
                win.delegate = nil
                win.orderOut(nil)
                win.close()
            } else {
                DispatchQueue.main.async {
                    win.delegate = nil
                    win.orderOut(nil)
                    win.close()
                }
            }
        }
    }

    func updateScopeLabel(_ label: String?) {
        currentScopeLabel = label
        refreshScopePill()
    }

    func focusExistingWindow() {
        sheet.makeKeyAndOrderFront(nil)
    }

    func handleEscapeKey() {
        if let pop = stylePopover, pop.isShown {
            pop.performClose(nil)
            return
        }
        if sheet.firstResponder is NSText {
            sheet.makeFirstResponder(nil)
            return
        }
        dismissSheet()
    }

    @objc func dismissSheet() {
        cleanupAndNotifyDismiss(closeWindow: true)
    }

    func windowWillClose(_ notification: Notification) {
        cleanupAndNotifyDismiss(closeWindow: false)
    }

    func cleanupAndNotifyDismiss(closeWindow: Bool) {
        reportRequestSeq += 1
        previewRequestSeq += 1
        toastHideWorkItem?.cancel()
        stylePopover?.performClose(nil)
        posterStage.reset()
        if closeWindow && sheet.isVisible {
            sheet.orderOut(nil)
            sheet.close()
        }
        if !didInvokeDismiss {
            didInvokeDismiss = true
            onDismiss?()
        }
        let hostApp = app
        DispatchQueue.main.async {
            hostApp.syncActivationPolicy()
            hostApp.scheduleIdleWindowRelease()
        }
    }

    func showToast(_ message: String, isError: Bool = false, duration: TimeInterval = 2.2) {
        toastHideWorkItem?.cancel()
        toastView.configure(message: app.maskSensitiveText(message), isError: isError)
        toastView.isHidden = false
        if Design.shouldAnimate(in: toastView) {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                toastView.animator().alphaValue = 1
            }
        } else {
            toastView.alphaValue = 1
        }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            if Design.shouldAnimate(in: self.toastView) {
                NSAnimationContext.runAnimationGroup({ ctx in
                    ctx.duration = 0.22
                    self.toastView.animator().alphaValue = 0
                }, completionHandler: { [weak self] in
                    guard let self else { return }
                    if self.toastView.alphaValue <= 0.01 {
                        self.toastView.isHidden = true
                    }
                })
            } else {
                self.toastView.alphaValue = 0
                self.toastView.isHidden = true
            }
        }
        toastHideWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: work)
    }

    @objc func toggleStylePopover() {
        if let pop = stylePopover, pop.isShown {
            pop.performClose(nil)
            return
        }
        nicknameField.stringValue = appliedNickname
        nicknameWarningLabel.isHidden = true
        nicknameApplyButton.isEnabled = true

        let themeLbl = text(L10n.t("annual_report.ui.poster_theme_label", fallback: "海报主题"), size: 12, weight: .semibold, color: Design.primary)
        let themeRow = horizontal([themeLbl, flexibleSpace(), themeSegment], spacing: 10)
        themeRow.alignment = .centerY

        let langLbl = text(L10n.t("annual_report.ui.poster_language_label", fallback: "海报语言"), size: 12, weight: .semibold, color: Design.primary)
        let langRow = horizontal([langLbl, flexibleSpace(), languageSegment], spacing: 10)
        langRow.alignment = .centerY

        let nickLbl = text(L10n.t("annual_report.ui.nickname_label", fallback: "可选署名"), size: 12, weight: .semibold, color: Design.primary)
        let nickRow = horizontal([nicknameField, nicknameApplyButton], spacing: 6)
        nickRow.alignment = .centerY
        let privacyHint = text(
            L10n.t("annual_report.ui.privacy_hint", fallback: "默认匿名脱敏，不含邮箱、路径或主机名，可安全分享。"),
            size: 10.5,
            color: Design.secondary,
            wrap: true
        )

        let stack = vertical([themeRow, langRow, nickLbl, nickRow, nicknameWarningLabel, privacyHint], spacing: 9)
        stack.detachesHiddenViews = true
        for child in stack.arrangedSubviews { fillWidth(child, in: stack) }

        let vc = NSViewController()
        let content = StylePopoverBackdropView(frame: NSRect(x: 0, y: 0, width: 304, height: 194))
        content.addSubview(stack)
        pin(stack, to: content, inset: 13)
        content.widthAnchor.constraint(equalToConstant: 304).isActive = true
        vc.view = content
        Design.applyControls(content)

        let pop = NSPopover()
        pop.behavior = .transient
        pop.contentViewController = vc
        pop.show(relativeTo: editButton.bounds, of: editButton, preferredEdge: .maxY)
        stylePopover = pop
    }

    func setLoadingOverlayVisible(_ visible: Bool) {
        isLoadingPreview = visible
        loadingOverlay.isHidden = !visible
        if visible {
            loadingOverlay.spinner.startAnimation(nil)
        } else {
            loadingOverlay.spinner.stopAnimation(nil)
        }
    }

    func rebuildProgressBars(count: Int) {
        let safeCount = max(1, count)
        if progressBars.count == safeCount { return }
        for v in progressContainer.arrangedSubviews {
            progressContainer.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        progressBars.removeAll()
        for idx in 0..<safeCount {
            let seg = StoryProgressSegmentButton(frame: .zero)
            seg.tag = idx
            seg.target = self
            seg.action = #selector(jumpToSlideFromControl(_:))
            seg.heightAnchor.constraint(equalToConstant: Self.progressHeight).isActive = true
            seg.setContentHuggingPriority(.defaultLow, for: .horizontal)
            progressContainer.addArrangedSubview(seg)
            progressBars.append(seg)
        }
        if progressBars.count > 1 {
            for bar in progressBars.dropFirst() {
                bar.widthAnchor.constraint(equalTo: progressBars[0].widthAnchor).isActive = true
            }
        }
    }

    func rebuildYearPopup() {
        yearPopup.removeAllItems()
        let curYear = Calendar.current.component(.year, from: Date())
        var years = availableYears
        if let selInt = Int(selectedYearToken), !years.contains(selInt) {
            years.insert(selInt, at: 0)
        }
        if !years.contains(curYear) {
            years.insert(curYear, at: 0)
        }
        years = Array(Set(years)).sorted(by: >)
        let availableSet = Set(availableYears)
        let noDataSuffix = L10n.t("annual_report.ui.year_no_data_suffix", fallback: "（无记录）")
        for y in years {
            let label = (!availableSet.isEmpty && !availableSet.contains(y)) ? "\(y)\(noDataSuffix)" : "\(y)"
            let item = NSMenuItem(title: label, action: nil, keyEquivalent: "")
            item.representedObject = "\(y)"
            yearPopup.menu?.addItem(item)
        }
        let rolling = NSMenuItem(title: L10n.t("annual_report.ui.rolling_365", fallback: "近 365 天"), action: nil, keyEquivalent: "")
        rolling.representedObject = "rolling_365"
        yearPopup.menu?.addItem(rolling)

        let allTime = NSMenuItem(title: L10n.t("annual_report.ui.all_time", fallback: "全部历史"), action: nil, keyEquivalent: "")
        allTime.representedObject = "all_time"
        yearPopup.menu?.addItem(allTime)

        if let idx = yearPopup.itemArray.firstIndex(where: { ($0.representedObject as? String) == selectedYearToken }) {
            yearPopup.selectItem(at: idx)
        } else {
            yearPopup.selectItem(at: 0)
            selectedYearToken = (yearPopup.selectedItem?.representedObject as? String) ?? "\(curYear)"
        }
        _ = Design.syncPopUpWidth(yearPopup, maxWidth: 112)
    }

    @objc func yearChanged() {
        selectedYearToken = (yearPopup.selectedItem?.representedObject as? String) ?? "rolling_365"
        currentSlideIndex = 0
        fetchAnnualReport(preserveSlideIndex: false)
    }

    @objc func themeChanged() {
        guard hasData else { return }
        fetchPreviewSvgs()
    }

    @objc func languageChanged() {
        guard hasData else { return }
        fetchAnnualReport(preserveSlideIndex: true)
    }

    func controlTextDidChange(_ obj: Notification) {
        var current = nicknameField.stringValue
        if current.count > Self.maxNicknameLength {
            current = String(current.prefix(Self.maxNicknameLength))
            nicknameField.stringValue = current
        }
        let isEmail = looksLikeEmailHandle(current)
        nicknameWarningLabel.isHidden = !isEmail
        nicknameApplyButton.isEnabled = !isEmail
    }
}
