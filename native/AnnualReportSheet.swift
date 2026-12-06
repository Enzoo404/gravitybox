import Cocoa
import WebKit
import UniformTypeIdentifiers

private final class AnnualReportWindow: NSWindow {
    var onKeyNavigate: ((Int) -> Void)?
    var onCopyShortcut: (() -> Void)?
    var onEscape: (() -> Void)?

    private var isEditingText: Bool {
        firstResponder is NSText
    }

    override func cancelOperation(_ sender: Any?) {
        onEscape?()
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags == .command, event.charactersIgnoringModifiers?.lowercased() == "c", !isEditingText {
            onCopyShortcut?()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { // Esc
            onEscape?()
            return
        }
        if !isEditingText {
            switch event.keyCode {
            case 123: // Left arrow
                onKeyNavigate?(-1)
                return
            case 124, 49: // Right arrow or Space
                onKeyNavigate?(1)
                return
            default:
                break
            }
        }
        super.keyDown(with: event)
    }
}

/// 离线静态 SVG 预览舞台（严格 nonPersistent + baseURL: nil，不拦截键盘翻页事件，切年/切主题即刻清空防残留）。
private final class OfflinePosterStageView: NSView {
    private let webView: WKWebView
    private var lastRenderedHash: Int = 0

    override init(frame frameRect: NSRect) {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.suppressesIncrementalRendering = true
        self.webView = WKWebView(frame: frameRect, configuration: cfg)
        super.init(frame: frameRect)

        wantsLayer = true
        layer?.cornerRadius = 16
        layer?.masksToBounds = true
        layer?.borderWidth = 0.75
        refreshBorderColor()

        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.setValue(false, forKey: "drawsBackground")
        addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: trailingAnchor),
            webView.topAnchor.constraint(equalTo: topAnchor),
            webView.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func hitTest(_ point: NSPoint) -> NSView? {
        return nil
    }

    private func refreshBorderColor() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.borderColor = Design.border.cgColor
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshBorderColor()
    }

    func render(svg: String) {
        let trimmed = svg.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let h = trimmed.hashValue
        if h == lastRenderedHash { return }
        lastRenderedHash = h
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><style>
        html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}
        svg{display:block;width:100%;height:100%;}
        </style></head><body>\(trimmed)</body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    func clear() {
        lastRenderedHash = 0
        webView.stopLoading()
        webView.loadHTMLString("<!doctype html><html><body style='margin:0;background:transparent;'></body></html>", baseURL: nil)
    }

    func reset() {
        lastRenderedHash = 0
        webView.stopLoading()
    }
}

/// Appearance-aware 8-segment spoiler-free Story progress segment.
private final class StoryProgressSegmentButton: NSButton {
    enum SegmentState {
        case active
        case visited
        case upcoming
    }

    var segmentState: SegmentState = .upcoming {
        didSet {
            if oldValue != segmentState { needsDisplay = true }
        }
    }

    override var isOpaque: Bool { false }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isBordered = false
        title = ""
        focusRingType = .none
        translatesAutoresizingMaskIntoConstraints = false
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let color: NSColor
        switch segmentState {
        case .active:
            color = Design.blue
        case .visited:
            color = Design.blue.withAlphaComponent(0.50)
        case .upcoming:
            color = Design.track
        }
        color.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
    }
}

private final class DynamicScopePillView: NSView {
    override var isOpaque: Bool { false }
    override func draw(_ dirtyRect: NSRect) {
        Design.subcard.setFill()
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 8.5, yRadius: 8.5)
        path.fill()
        Design.border.setStroke()
        path.lineWidth = 0.65
        path.stroke()
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

/// 对标 Apple Music Replay 的 8 章去剧透剧场弹窗（自适应 880×580 最小窗口、顶部 Story 进度条、样式 Popover、一键复制与场景化导出）。
final class AnnualReportSheetController: NSObject, NSWindowDelegate, NSTextFieldDelegate {
    private static let maxNicknameLength = 24

    unowned let app: Assistant
    let sheet: NSWindow
    let accountId: String
    let environmentId: String
    private let initialScopeLabel: String?
    var onDismiss: (() -> Void)?

    private let yearPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    private let scopePillView = DynamicScopePillView()
    private let scopePillLabel = text("", size: 10.5, weight: .medium, color: Design.secondary)
    private let pageIndicator = text("01 / 08", size: 11.5, weight: .semibold, color: Design.secondary)
    private var styleButton: DesignButton!
    private var copyButton: DesignButton!
    private var exportButton: NSButton!

    private let progressContainer = NSStackView()
    private var progressBars: [StoryProgressSegmentButton] = []

    private let stageHost = NSView()
    private let posterStage = OfflinePosterStageView(frame: NSRect(x: 0, y: 0, width: 315, height: 420))
    private var posterAspectConstraint: NSLayoutConstraint?
    private let loadingOverlay = NSView()
    private let loadingSpinner = NSProgressIndicator()
    private let loadingLabel = text("", size: 11.5, weight: .medium, color: Design.secondary)
    private let emptyStateHost = NSView()
    private var emptyTitleLabel = text("", size: 16, weight: .bold)
    private var emptyBodyLabel = text("", size: 12, color: Design.secondary, wrap: true)
    private let emptyActionsRow = horizontal([], spacing: 8)

    private var prevBtn: DesignButton!
    private var nextBtn: DesignButton!
    private let exportStatusLabel = text("", size: 11.5, color: Design.secondary)

    // Style Popover controls (lazy / persistent state across popover open/close)
    private var stylePopover: NSPopover?
    private let themeSegment: DesignSegmentedControl
    private let aspectSegment: DesignSegmentedControl
    private let qrToggle = NSButton(checkboxWithTitle: L10n.t("insights.ui.export.qr_toggle", fallback: "附带二维码"), target: nil, action: nil)
    private let nicknameField = NSTextField()
    private let nicknameWarningLabel = text("", size: 10.5, weight: .medium, color: Design.warningText, wrap: true)

    private var report: [String: Any]?
    private var slides: [[String: Any]] = []
    private var previewPageSvgs: [String] = []
    private var hasData = true
    private(set) var isLoadingPreview = false
    private var currentSlideIndex = 0
    private var selectedYearToken: String
    private var availableYears: [Int]
    private var exporting = false
    private var reportRequestSeq = 0
    private var previewRequestSeq = 0
    private var nicknameDebounceWorkItem: DispatchWorkItem?
    private weak var hostWindow: NSWindow?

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
        self.initialScopeLabel = scopeLabel

        let curYear = Calendar.current.component(.year, from: Date())
        let defaultYear = initialYear ?? availableYears.first ?? curYear
        self.selectedYearToken = "\(defaultYear)"

        let win = AnnualReportWindow(
            contentRect: NSRect(x: 0, y: 0, width: 790, height: 552),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        win.isReleasedWhenClosed = false
        win.backgroundColor = .clear
        win.isOpaque = false
        win.title = L10n.t("annual_report.ui.window_title", fallback: "Antigravity 年度回顾")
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
            segmentHorizontalPadding: 16,
            minSegmentWidth: 52
        )

        self.aspectSegment = DesignSegmentedControl(
            labels: [
                L10n.t("annual_report.ui.aspect_3_4", fallback: "3:4 卡片"),
                L10n.t("annual_report.ui.aspect_9_16", fallback: "9:16 故事")
            ],
            trackingMode: .selectOne,
            target: nil,
            action: nil,
            compact: true,
            equalWidthSegments: false,
            segmentHorizontalPadding: 12,
            minSegmentWidth: 64
        )

        super.init()
        win.delegate = self
        win.onKeyNavigate = { [weak self] delta in self?.stepSlide(delta) }
        win.onCopyShortcut = { [weak self] in self?.copyCurrentPosterImage() }
        win.onEscape = { [weak self] in self?.handleEscapeKey() }

        let isDarkApp = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        themeSegment.selectedSegment = isDarkApp ? 0 : 1
        themeSegment.target = self
        themeSegment.action = #selector(themeOrQrChanged)

        aspectSegment.selectedSegment = 0 // default 3:4
        aspectSegment.target = self
        aspectSegment.action = #selector(aspectChanged)

        qrToggle.state = .on
        qrToggle.font = .systemFont(ofSize: 12)
        qrToggle.target = self
        qrToggle.action = #selector(themeOrQrChanged)

        nicknameField.placeholderString = L10n.t("insights.ui.export.nickname_placeholder", fallback: "可选署名（默认匿名）")
        nicknameField.font = .systemFont(ofSize: 12)
        nicknameField.delegate = self
        nicknameField.translatesAutoresizingMaskIntoConstraints = false
        nicknameWarningLabel.stringValue = L10n.t("insights.ui.export.nickname_email_rejected", fallback: "海报昵称不支持填写邮箱格式，请使用自定义代号")
        nicknameWarningLabel.isHidden = true

        // Top Bar: Title + Year Picker + Sanitized Scope Pill | Page Indicator + Style Popover + Copy Image + Export…
        let titleIcon = symbol("sparkles", size: 15, color: Design.blue)
        let sheetTitleLabel = text(L10n.t("annual_report.ui.window_title", fallback: "Antigravity 年度回顾"), size: 16.5, weight: .bold)
        sheetTitleLabel.lineBreakMode = .byTruncatingTail
        sheetTitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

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
            scopePillLabel.topAnchor.constraint(equalTo: scopePillView.topAnchor, constant: 2),
            scopePillLabel.bottomAnchor.constraint(equalTo: scopePillView.bottomAnchor, constant: -2),
            scopePillView.widthAnchor.constraint(lessThanOrEqualToConstant: 140)
        ])
        if let scopeLabel, !scopeLabel.isEmpty, (accountId != "all" || environmentId != "all") {
            scopePillLabel.stringValue = scopeLabel
            scopePillView.isHidden = false
        } else {
            scopePillView.isHidden = true
        }

        pageIndicator.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
        pageIndicator.setContentHuggingPriority(.required, for: .horizontal)
        pageIndicator.setContentCompressionResistancePriority(.required, for: .horizontal)

        let stBtn = DesignButton(
            title: L10n.t("annual_report.ui.style_popover", fallback: "样式"),
            target: self,
            action: #selector(toggleStylePopover)
        )
        stBtn.bezelStyle = .rounded
        stBtn.isBordered = false
        stBtn.font = .systemFont(ofSize: 11.5, weight: .medium)
        stBtn.imagePosition = .imageLeading
        if let img = NSImage(systemSymbolName: "slider.horizontal.3", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .medium)) {
            img.isTemplate = true
            stBtn.image = img
        }
        stBtn.setContentHuggingPriority(.required, for: .horizontal)
        stBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
        stBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-style-btn")
        self.styleButton = stBtn

        let cpBtn = DesignButton(
            title: L10n.t("annual_report.ui.copy_image", fallback: "复制图片"),
            target: self,
            action: #selector(copyCurrentPosterImage)
        )
        cpBtn.bezelStyle = .rounded
        cpBtn.isBordered = false
        cpBtn.font = .systemFont(ofSize: 11.5, weight: .medium)
        cpBtn.imagePosition = .imageLeading
        if let img = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .medium)) {
            img.isTemplate = true
            cpBtn.image = img
        }
        cpBtn.setContentHuggingPriority(.required, for: .horizontal)
        cpBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
        cpBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-copy-btn")
        self.copyButton = cpBtn

        exportButton = button(L10n.t("usage.export_btn", fallback: "导出…"), target: self, action: #selector(showExportMenu))
        exportButton.setContentHuggingPriority(.required, for: .horizontal)
        exportButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        exportButton.identifier = NSUserInterfaceItemIdentifier("annual-report-export-btn")

        let headerLeft = horizontal([titleIcon, sheetTitleLabel, yearPopup, scopePillView], spacing: 8)
        headerLeft.alignment = .centerY
        headerLeft.detachesHiddenViews = true
        let headerRight = horizontal([pageIndicator, stBtn, cpBtn, exportButton], spacing: 8)
        headerRight.alignment = .centerY
        headerRight.detachesHiddenViews = true
        let topBar = horizontal([headerLeft, flexibleSpace(), headerRight], spacing: 10)
        topBar.alignment = .centerY

        // Top 8-Segment Spoiler-Free Story Progress Bar
        progressContainer.orientation = .horizontal
        progressContainer.distribution = .fillEqually
        progressContainer.spacing = 6
        progressContainer.translatesAutoresizingMaskIntoConstraints = false
        progressContainer.heightAnchor.constraint(equalToConstant: 4.5).isActive = true
        rebuildProgressBars(count: 8)

        // Center Theater Stage (Responsive height-driven poster + Prev/Next controls + Loading + Empty State)
        stageHost.translatesAutoresizingMaskIntoConstraints = false

        posterStage.translatesAutoresizingMaskIntoConstraints = false
        stageHost.addSubview(posterStage)

        prevBtn = makeNavButton(
            title: L10n.t("annual_report.ui.prev", fallback: "上一页"),
            symbolName: "chevron.left",
            imageLeading: true,
            action: #selector(prevSlide)
        )
        prevBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-prev-btn")

        nextBtn = makeNavButton(
            title: L10n.t("annual_report.ui.next", fallback: "下一页"),
            symbolName: "chevron.right",
            imageLeading: false,
            action: #selector(nextSlide)
        )
        nextBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-next-btn")

        stageHost.addSubview(prevBtn)
        stageHost.addSubview(nextBtn)

        // Loading overlay centered on stage
        loadingOverlay.translatesAutoresizingMaskIntoConstraints = false
        loadingOverlay.isHidden = true
        loadingSpinner.style = .spinning
        loadingSpinner.controlSize = .small
        loadingSpinner.translatesAutoresizingMaskIntoConstraints = false
        loadingLabel.stringValue = L10n.t("annual_report.ui.rendering_preview", fallback: "正在刷新预览…")
        let loadStack = horizontal([loadingSpinner, loadingLabel], spacing: 8)
        loadStack.alignment = .centerY
        loadStack.translatesAutoresizingMaskIntoConstraints = false
        loadingOverlay.addSubview(loadStack)
        NSLayoutConstraint.activate([
            loadStack.centerXAnchor.constraint(equalTo: loadingOverlay.centerXAnchor),
            loadStack.centerYAnchor.constraint(equalTo: loadingOverlay.centerYAnchor)
        ])
        stageHost.addSubview(loadingOverlay)

        // Dedicated Empty State view (shown when has_data == false)
        buildEmptyStateView()
        stageHost.addSubview(emptyStateHost)

        let aspectConstraint = posterStage.widthAnchor.constraint(equalTo: posterStage.heightAnchor, multiplier: 0.75)
        self.posterAspectConstraint = aspectConstraint

        NSLayoutConstraint.activate([
            posterStage.centerXAnchor.constraint(equalTo: stageHost.centerXAnchor),
            posterStage.centerYAnchor.constraint(equalTo: stageHost.centerYAnchor),
            posterStage.topAnchor.constraint(equalTo: stageHost.topAnchor, constant: 4),
            posterStage.bottomAnchor.constraint(equalTo: stageHost.bottomAnchor, constant: -4),
            aspectConstraint,

            prevBtn.leadingAnchor.constraint(equalTo: stageHost.leadingAnchor, constant: 6),
            prevBtn.centerYAnchor.constraint(equalTo: stageHost.centerYAnchor),
            nextBtn.trailingAnchor.constraint(equalTo: stageHost.trailingAnchor, constant: -6),
            nextBtn.centerYAnchor.constraint(equalTo: stageHost.centerYAnchor),

            loadingOverlay.leadingAnchor.constraint(equalTo: posterStage.leadingAnchor),
            loadingOverlay.trailingAnchor.constraint(equalTo: posterStage.trailingAnchor),
            loadingOverlay.topAnchor.constraint(equalTo: posterStage.topAnchor),
            loadingOverlay.bottomAnchor.constraint(equalTo: posterStage.bottomAnchor),

            emptyStateHost.leadingAnchor.constraint(equalTo: stageHost.leadingAnchor),
            emptyStateHost.trailingAnchor.constraint(equalTo: stageHost.trailingAnchor),
            emptyStateHost.topAnchor.constraint(equalTo: stageHost.topAnchor),
            emptyStateHost.bottomAnchor.constraint(equalTo: stageHost.bottomAnchor)
        ])

        // Clean Global Footer: Status Left, Done Right (NO Enter keyEquivalent!)
        let footerSep = divider()
        exportStatusLabel.stringValue = L10n.t("insights.ui.detail.footer_note", fallback: "基于本地数据核算，零云端上报")
        exportStatusLabel.lineBreakMode = .byTruncatingTail
        exportStatusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let doneBtn = button(L10n.t("pricing_sheet.done", fallback: "完成"), target: self, action: #selector(dismissSheet))
        doneBtn.bezelColor = Design.blue
        doneBtn.keyEquivalent = "" // Explicitly disabled so Return never accidentally closes Replay theater
        doneBtn.setContentHuggingPriority(.required, for: .horizontal)
        doneBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        let footerBar = horizontal([exportStatusLabel, flexibleSpace(), doneBtn], spacing: 12)
        footerBar.alignment = .centerY

        let surface = SheetVisualEffectView()
        for v in [topBar, progressContainer, stageHost, footerSep, footerBar] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            surface.addSubview(v)
        }
        NSLayoutConstraint.activate([
            topBar.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 18),
            topBar.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -18),
            topBar.topAnchor.constraint(equalTo: surface.topAnchor, constant: 14),

            progressContainer.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 18),
            progressContainer.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -18),
            progressContainer.topAnchor.constraint(equalTo: topBar.bottomAnchor, constant: 10),

            stageHost.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 18),
            stageHost.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -18),
            stageHost.topAnchor.constraint(equalTo: progressContainer.bottomAnchor, constant: 10),
            stageHost.bottomAnchor.constraint(equalTo: footerSep.topAnchor, constant: -10),

            footerSep.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 18),
            footerSep.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -18),
            footerSep.bottomAnchor.constraint(equalTo: footerBar.topAnchor, constant: -9),

            footerBar.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 18),
            footerBar.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -18),
            footerBar.bottomAnchor.constraint(equalTo: surface.bottomAnchor, constant: -13)
        ])

        sheet.contentView = surface
        sheet.initialFirstResponder = stageHost
        Design.applyControls(surface)
        fetchAnnualReport()
    }

    private func makeNavButton(title: String, symbolName: String, imageLeading: Bool, action: Selector) -> DesignButton {
        let btn = DesignButton(title: title, target: self, action: action)
        btn.bezelStyle = .rounded
        btn.isBordered = false
        btn.font = .systemFont(ofSize: 12, weight: .medium)
        btn.imagePosition = imageLeading ? .imageLeading : .imageTrailing
        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold)) {
            img.isTemplate = true
            btn.image = img
        }
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.setContentHuggingPriority(.required, for: .horizontal)
        btn.setContentCompressionResistancePriority(.required, for: .horizontal)
        return btn
    }

    private func buildEmptyStateView() {
        emptyStateHost.translatesAutoresizingMaskIntoConstraints = false
        emptyStateHost.isHidden = true
        emptyStateHost.identifier = NSUserInterfaceItemIdentifier("annual-report-empty-state")

        let icon = symbol("sparkles", size: 32, color: Design.secondary)
        emptyTitleLabel = text(L10n.t("annual_report.ui.empty_title", fallback: "所选周期暂无本地记录"), size: 16, weight: .bold)
        emptyTitleLabel.alignment = .center
        emptyBodyLabel = text(
            L10n.t("annual_report.ui.empty_body", fallback: "当前筛选范围内尚无 Antigravity 用量记录，可切换其他有数据的年份或查看全部历史。"),
            size: 12,
            color: Design.secondary,
            wrap: true
        )
        emptyBodyLabel.alignment = .center
        emptyBodyLabel.maximumNumberOfLines = 3
        emptyActionsRow.alignment = .centerY

        let stack = vertical([icon, emptyTitleLabel, emptyBodyLabel, emptyActionsRow], spacing: 10)
        stack.alignment = .centerX
        stack.translatesAutoresizingMaskIntoConstraints = false
        emptyStateHost.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: emptyStateHost.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: emptyStateHost.centerYAnchor),
            emptyBodyLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 420)
        ])
    }

    private func rebuildEmptyActions() {
        for v in emptyActionsRow.arrangedSubviews {
            emptyActionsRow.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        let currentYearInt = Int(selectedYearToken)
        if let altYear = availableYears.first(where: { $0 != currentYearInt }) {
            let btn = button(
                L10n.t("annual_report.ui.switch_year", ["year": "\(altYear)"], fallback: "查看 \(altYear) 年度回顾"),
                target: self,
                action: #selector(switchToSuggestedYear(_:))
            )
            btn.bezelColor = Design.blue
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

    @objc private func switchToSuggestedYear(_ sender: NSButton) {
        selectYearToken("\(sender.tag)")
    }

    @objc private func switchToAllTime() {
        selectYearToken("all_time")
    }

    private func selectYearToken(_ token: String) {
        selectedYearToken = token
        rebuildYearPopup()
        currentSlideIndex = 0
        previewPageSvgs = []
        posterStage.clear()
        fetchAnnualReport()
    }

    func present(on window: NSWindow) {
        hostWindow = window
        // Dynamic sizing strictly inside host window (880×580 safe: max height 556 <= 580 - 24)
        let hostSize = window.frame.size
        let targetW = min(820, max(660, hostSize.width - 56))
        let targetH = min(620, max(516, hostSize.height - 24))
        sheet.setContentSize(NSSize(width: targetW, height: targetH))

        PosterExportRenderer.warmUp()
        app.presentRetainedSheet(controller: self, sheet: sheet, in: window) { [weak self] _ in
            self?.stylePopover?.performClose(nil)
            self?.posterStage.reset()
            self?.onDismiss?()
        }
        sheet.makeFirstResponder(nil)
    }

    private func handleEscapeKey() {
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
        nicknameDebounceWorkItem?.cancel()
        stylePopover?.performClose(nil)
        posterStage.reset()
        if let hostWindow {
            hostWindow.endSheet(sheet)
        } else {
            sheet.close()
        }
    }

    @objc private func toggleStylePopover() {
        if let pop = stylePopover, pop.isShown {
            pop.performClose(nil)
            return
        }
        let heading = text(L10n.t("annual_report.ui.customize_heading", fallback: "海报样式"), size: 12.5, weight: .semibold)
        let themeRow = horizontal([themeSegment, flexibleSpace(), qrToggle], spacing: 10)
        themeRow.alignment = .centerY

        let aspectLbl = text(L10n.t("annual_report.ui.aspect_label", fallback: "预览比例"), size: 11.5, weight: .medium, color: Design.secondary)
        let aspectRow = horizontal([aspectLbl, flexibleSpace(), aspectSegment], spacing: 8)
        aspectRow.alignment = .centerY

        let privacyHint = text(
            L10n.t("annual_report.ui.privacy_hint", fallback: "默认匿名脱敏，不含邮箱、路径或主机名，可安全分享。"),
            size: 10.5,
            color: Design.secondary,
            wrap: true
        )

        let stack = vertical([heading, themeRow, aspectRow, nicknameField, nicknameWarningLabel, privacyHint], spacing: 9)
        stack.detachesHiddenViews = true
        for child in stack.arrangedSubviews { fillWidth(child, in: stack) }

        let vc = NSViewController()
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 292, height: 196))
        content.addSubview(stack)
        pin(stack, to: content, inset: 14)
        content.widthAnchor.constraint(equalToConstant: 292).isActive = true
        vc.view = content
        Design.applyControls(content)

        let pop = NSPopover()
        pop.behavior = .transient
        pop.contentViewController = vc
        pop.show(relativeTo: styleButton.bounds, of: styleButton, preferredEdge: .maxY)
        stylePopover = pop
    }

    private func setLoadingOverlayVisible(_ visible: Bool) {
        isLoadingPreview = visible
        loadingOverlay.isHidden = !visible
        if visible {
            loadingSpinner.startAnimation(nil)
        } else {
            loadingSpinner.stopAnimation(nil)
        }
    }

    private func rebuildProgressBars(count: Int) {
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
            seg.heightAnchor.constraint(equalToConstant: 4.5).isActive = true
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

    private func rebuildYearPopup() {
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
        for y in years {
            let item = NSMenuItem(title: "\(y)", action: nil, keyEquivalent: "")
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
        _ = Design.syncPopUpWidth(yearPopup, maxWidth: 118)
    }

    @objc private func yearChanged() {
        selectedYearToken = (yearPopup.selectedItem?.representedObject as? String) ?? "rolling_365"
        currentSlideIndex = 0
        previewPageSvgs = []
        posterStage.clear()
        fetchAnnualReport()
    }

    @objc private func themeOrQrChanged() {
        guard hasData else { return }
        previewPageSvgs = []
        posterStage.clear()
        fetchPreviewSvgs()
    }

    @objc private func aspectChanged() {
        let ratio: CGFloat = (activeAspect() == "9:16") ? (9.0 / 16.0) : (3.0 / 4.0)
        if let old = posterAspectConstraint {
            old.isActive = false
        }
        let next = posterStage.widthAnchor.constraint(equalTo: posterStage.heightAnchor, multiplier: ratio)
        next.isActive = true
        posterAspectConstraint = next
        stageHost.needsLayout = true
        guard hasData else { return }
        previewPageSvgs = []
        posterStage.clear()
        fetchPreviewSvgs()
    }

    func controlTextDidChange(_ obj: Notification) {
        var current = nicknameField.stringValue
        if current.count > Self.maxNicknameLength {
            current = String(current.prefix(Self.maxNicknameLength))
            nicknameField.stringValue = current
        }
        let isEmail = looksLikeEmailHandle(current)
        nicknameWarningLabel.isHidden = !isEmail

        nicknameDebounceWorkItem?.cancel()
        guard hasData, !isEmail else { return }
        let work = DispatchWorkItem { [weak self] in
            self?.fetchPreviewSvgs()
        }
        nicknameDebounceWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
    }

    private func validNicknameForExport() -> String? {
        let trimmed = String(nicknameField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.maxNicknameLength))
        if looksLikeEmailHandle(trimmed) {
            return nil
        }
        return trimmed
    }

    @objc private func jumpToSlideFromControl(_ sender: NSButton) {
        jumpToSlide(sender.tag)
    }

    private func jumpToSlide(_ idx: Int) {
        guard hasData, slides.indices.contains(idx), idx != currentSlideIndex else { return }
        currentSlideIndex = idx
        renderCurrentSlide()
    }

    @objc private func prevSlide() { stepSlide(-1) }
    @objc private func nextSlide() { stepSlide(1) }

    private func stepSlide(_ delta: Int) {
        guard hasData, !slides.isEmpty else { return }
        let next = max(0, min(slides.count - 1, currentSlideIndex + delta))
        if next != currentSlideIndex {
            currentSlideIndex = next
            renderCurrentSlide()
        }
    }

    private func yearPayloadValue() -> Any {
        if selectedYearToken == "rolling_365" { return "rolling_365" }
        if selectedYearToken == "all_time" { return "all_time" }
        return Int(selectedYearToken) ?? Calendar.current.component(.year, from: Date())
    }

    private func activePosterTheme() -> String {
        themeSegment.selectedSegment == 1 ? "light" : "dark"
    }

    private func activeAspect() -> String {
        aspectSegment.selectedSegment == 1 ? "9:16" : "3:4"
    }

    private func fetchAnnualReport() {
        reportRequestSeq += 1
        let reqSeq = reportRequestSeq
        setLoadingOverlayVisible(true)
        exportStatusLabel.textColor = Design.secondary
        exportStatusLabel.stringValue = L10n.t("insights.ui.loading", fallback: "正在基于本地账本核算洞察…")

        let payload: [String: Any] = [
            "command": "annual_report",
            "year": yearPayloadValue(),
            "accountId": accountId,
            "environmentId": environmentId
        ]
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, reqSeq == self.reportRequestSeq else { return }
                switch result {
                case .failure(let err):
                    self.setLoadingOverlayVisible(false)
                    self.exportStatusLabel.textColor = accessibleWarningColor()
                    self.exportStatusLabel.stringValue = err.localizedDescription
                case .success(let value):
                    guard let rep = value["report"] as? [String: Any] else {
                        self.setLoadingOverlayVisible(false)
                        return
                    }
                    self.report = rep
                    self.slides = rep["slides"] as? [[String: Any]] ?? []
                    if let yrs = (rep["available_years"] as? [NSNumber])?.map(\.intValue), !yrs.isEmpty {
                        self.availableYears = yrs
                        self.rebuildYearPopup()
                    }
                    let reportHasData = (rep["has_data"] as? Bool) ?? !self.slides.isEmpty
                    self.hasData = reportHasData && !self.slides.isEmpty
                    self.applyDataAvailabilityState()

                    if self.hasData {
                        self.rebuildProgressBars(count: max(1, self.slides.count))
                        self.currentSlideIndex = 0
                        self.exportStatusLabel.textColor = Design.secondary
                        self.exportStatusLabel.stringValue = L10n.t("insights.ui.detail.footer_note", fallback: "基于本地数据核算，零云端上报")
                        self.renderCurrentSlide()
                        self.fetchPreviewSvgs()
                    } else {
                        self.setLoadingOverlayVisible(false)
                        self.rebuildEmptyActions()
                        self.exportStatusLabel.textColor = Design.secondary
                        self.exportStatusLabel.stringValue = L10n.t("annual_report.ui.empty_title", fallback: "所选周期暂无本地记录")
                    }
                }
            }
        }
    }

    private func applyDataAvailabilityState() {
        posterStage.isHidden = !hasData
        prevBtn.isHidden = !hasData
        nextBtn.isHidden = !hasData
        progressContainer.isHidden = !hasData
        pageIndicator.isHidden = !hasData
        emptyStateHost.isHidden = hasData
        copyButton.isEnabled = hasData && !exporting
        exportButton.isEnabled = hasData && !exporting
    }

    private func fetchPreviewSvgs() {
        guard hasData else { return }
        previewRequestSeq += 1
        let reqSeq = previewRequestSeq
        setLoadingOverlayVisible(true)
        let nickname = validNicknameForExport() ?? ""
        let payload: [String: Any] = [
            "command": "insights_poster_svg",
            "kind": "annual_pdf_pages",
            "year": yearPayloadValue(),
            "accountId": accountId,
            "environmentId": environmentId,
            "theme": activePosterTheme(),
            "showQrCode": qrToggle.state == .on,
            "qrOnAllPages": true,
            "aspect": activeAspect(),
            "nickname": nickname
        ]
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, reqSeq == self.previewRequestSeq else { return }
                self.setLoadingOverlayVisible(false)
                if case .success(let value) = result {
                    var svgs: [String] = []
                    if let rawStrings = value["pages"] as? [String] {
                        svgs = rawStrings
                    } else if let rawObjs = value["pages"] as? [[String: Any]] {
                        svgs = rawObjs.compactMap { $0["svg"] as? String }
                    } else if let single = value["svg"] as? String {
                        svgs = [single]
                    }
                    self.previewPageSvgs = svgs
                    self.renderCurrentStageSvg()
                }
            }
        }
    }

    private func renderCurrentStageSvg() {
        if previewPageSvgs.indices.contains(currentSlideIndex) {
            posterStage.render(svg: previewPageSvgs[currentSlideIndex])
        } else if let fallback = previewPageSvgs.first {
            posterStage.render(svg: fallback)
        }
    }

    private func renderCurrentSlide() {
        guard hasData, slides.indices.contains(currentSlideIndex) else { return }
        let total = slides.count
        pageIndicator.stringValue = String(format: "%02d / %02d", currentSlideIndex + 1, total)
        prevBtn.isEnabled = currentSlideIndex > 0
        nextBtn.isEnabled = currentSlideIndex < total - 1

        for (idx, bar) in progressBars.enumerated() {
            if idx == currentSlideIndex {
                bar.segmentState = .active
            } else if idx < currentSlideIndex {
                bar.segmentState = .visited
            } else {
                bar.segmentState = .upcoming
            }
            let title = slides.indices.contains(idx) ? (slides[idx]["title"] as? String ?? "") : ""
            // Spoiler-free tooltip & accessibility label: chapter title only (zero headline value spoilers)
            bar.toolTip = title.isEmpty ? nil : String(format: "%02d · %@", idx + 1, title)
            bar.setAccessibilityLabel(L10n.t(
                "annual_report.ui.slide_a11y",
                ["index": "\(idx + 1)", "total": "\(total)", "title": title],
                fallback: "第 \(idx + 1) 页（共 \(total) 页）：\(title)"
            ))
        }
        renderCurrentStageSvg()
    }

    @objc private func showExportMenu() {
        guard hasData, !exporting else { return }
        let menu = NSMenu()
        let entries: [(String, Selector, String)] = [
            (L10n.t("annual_report.ui.export_story_9_16", fallback: "当前页 9:16 故事"), #selector(exportCurrentStory916Png), "rectangle.portrait"),
            (L10n.t("annual_report.ui.export_card_3_4", fallback: "当前页 3:4 卡片"), #selector(exportCurrentCard34Png), "rectangle.ratio.3.to.4"),
            (L10n.t("annual_report.ui.export_summary", fallback: "年度护照 PNG"), #selector(exportSummaryPng), "person.text.rectangle"),
            (L10n.t("annual_report.ui.export_long", fallback: "叙事长图 PNG"), #selector(exportLongPng), "photo.stack"),
            (L10n.t("annual_report.ui.export_pdf", fallback: "8 页 PDF 画册"), #selector(exportPdf), "doc.richtext")
        ]
        for (idx, entry) in entries.enumerated() {
            if idx == 4 { menu.addItem(.separator()) }
            let item = NSMenuItem(title: entry.0, action: entry.1, keyEquivalent: "")
            item.target = self
            if let img = NSImage(systemSymbolName: entry.2, accessibilityDescription: nil) {
                img.isTemplate = true
                item.image = img
            }
            menu.addItem(item)
        }
        Design.popUpMenu(menu, below: exportButton, spacing: 4)
    }

    private var currentSlideId: String {
        slides.indices.contains(currentSlideIndex)
            ? (slides[currentSlideIndex]["id"] as? String ?? "cover")
            : "cover"
    }

    @objc private func copyCurrentPosterImage() {
        guard hasData else { return }
        runAnnualExport(kind: "annual_slide", isPdf: false, toClipboard: true, slideId: currentSlideId, aspect: activeAspect())
    }

    @objc private func exportCurrentStory916Png() {
        runAnnualExport(kind: "annual_slide", isPdf: false, toClipboard: false, slideId: currentSlideId, aspect: "9:16")
    }

    @objc private func exportCurrentCard34Png() {
        runAnnualExport(kind: "annual_slide", isPdf: false, toClipboard: false, slideId: currentSlideId, aspect: "3:4")
    }

    @objc private func exportSummaryPng() {
        runAnnualExport(kind: "annual_summary", isPdf: false, toClipboard: false)
    }

    @objc private func exportLongPng() {
        runAnnualExport(kind: "annual_long", isPdf: false, toClipboard: false)
    }

    @objc private func exportPdf() {
        runAnnualExport(kind: "annual_pdf_pages", isPdf: true, toClipboard: false)
    }

    private func runAnnualExport(
        kind: String,
        isPdf: Bool,
        toClipboard: Bool,
        slideId: String? = nil,
        aspect: String? = nil
    ) {
        guard hasData, !exporting else { return }
        guard let validNickname = validNicknameForExport() else {
            nicknameWarningLabel.isHidden = false
            finishExport(error: L10n.t("insights.ui.export.nickname_email_rejected", fallback: "海报昵称不支持填写邮箱格式，请使用自定义代号"))
            return
        }

        exporting = true
        exportButton.isEnabled = false
        copyButton.isEnabled = false
        exportStatusLabel.textColor = Design.secondary
        exportStatusLabel.stringValue = L10n.t("insights.ui.export.generating", fallback: "正在生成高清矢量海报…")

        var payload: [String: Any] = [
            "command": "insights_poster_svg",
            "kind": kind,
            "year": yearPayloadValue(),
            "accountId": accountId,
            "environmentId": environmentId,
            "theme": activePosterTheme(),
            "showQrCode": qrToggle.state == .on,
            "nickname": validNickname
        ]
        if let slideId { payload["slideId"] = slideId }
        if let aspect { payload["aspect"] = aspect }

        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                switch result {
                case .failure(let err):
                    self.finishExport(error: err.localizedDescription)
                case .success(let value):
                    let w = CGFloat((value["width"] as? NSNumber)?.doubleValue ?? 1080)
                    let h = CGFloat((value["height"] as? NSNumber)?.doubleValue ?? (aspect == "9:16" ? 1920 : 1440))
                    let fileName = (value["suggestedFilename"] as? String) ?? (isPdf ? "gravitybox-annual.pdf" : "gravitybox-annual.png")
                    let handleRendered: (Result<Data, Error>) -> Void = { r in
                        switch r {
                        case .failure(let err):
                            self.finishExport(error: err.localizedDescription)
                        case .success(let data):
                            if toClipboard {
                                if PosterExportRenderer.copyPngDataToPasteboard(data) {
                                    self.finishExport(message: L10n.t("annual_report.ui.copied_image", fallback: "已复制海报图片到剪贴板"))
                                } else {
                                    self.finishExport(error: L10n.t("annual_report.ui.copy_failed", fallback: "复制图片失败，请重试"))
                                }
                                return
                            }
                            PosterExportRenderer.presentSavePanel(
                                window: self.sheet,
                                suggestedFilename: fileName,
                                contentType: isPdf ? .pdf : .png,
                                stateDir: self.app.state
                            ) { saveResult in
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

    private func finishExport(message: String? = nil, error: String? = nil) {
        exporting = false
        exportButton.isEnabled = hasData
        copyButton.isEnabled = hasData
        if let error {
            exportStatusLabel.textColor = accessibleWarningColor()
            exportStatusLabel.stringValue = error
        } else if let message, !message.isEmpty {
            exportStatusLabel.textColor = Design.GlassIconTone.emerald.color
            exportStatusLabel.stringValue = message
        } else {
            exportStatusLabel.textColor = Design.secondary
            exportStatusLabel.stringValue = L10n.t("insights.ui.detail.footer_note", fallback: "基于本地数据核算，零云端上报")
        }
    }
}
