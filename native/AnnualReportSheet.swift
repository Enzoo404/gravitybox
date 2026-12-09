import Cocoa
import WebKit
import UniformTypeIdentifiers

private final class AnnualReportWindow: NSWindow {
    var onKeyNavigate: ((Int) -> Void)?
    var onCopyShortcut: (() -> Void)?
    var onEscape: (() -> Void)?

    private var swipeAccumX: CGFloat = 0
    private var lastSwipeAt: TimeInterval = 0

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
        if flags == .command, event.charactersIgnoringModifiers?.lowercased() == "w" {
            onEscape?()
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

    /// D3: 支持触控板双指横向轻扫翻页（手势防抖 + 阈值判定，防止一次滑动连翻多页）。
    override func scrollWheel(with event: NSEvent) {
        guard !isEditingText else {
            super.scrollWheel(with: event)
            return
        }
        if event.phase == .began {
            swipeAccumX = 0
        }
        // 仅在主动触控阶段响应，忽略惯性余波（momentumPhase）避免误连翻
        if event.momentumPhase == [], abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) {
            swipeAccumX += event.scrollingDeltaX
            let now = ProcessInfo.processInfo.systemUptime
            if abs(swipeAccumX) >= 42, now - lastSwipeAt >= 0.34 {
                let delta = swipeAccumX < 0 ? 1 : -1
                swipeAccumX = 0
                lastSwipeAt = now
                onKeyNavigate?(delta)
                return
            }
        }
        if event.phase == .ended || event.phase == .cancelled {
            swipeAccumX = 0
        }
        super.scrollWheel(with: event)
    }
}

/// 离线静态 SVG 预览舞台（严格 nonPersistent + baseURL: nil，一次载入 8 页实现无闪烁硬件加速横移转场，遵守 Reduce Motion）。
private final class OfflinePosterStageView: NSView, WKNavigationDelegate {
    private let webView: WKWebView
    private var lastDeckHash: Int = 0
    private var isDeckReady = false
    private var pendingSlideIndex: Int = 0
    private var pendingDirection: Int = 0
    private var currentSlideIndex: Int = 0
    private(set) var hasLoadedContent = false

    override init(frame frameRect: NSRect) {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.suppressesIncrementalRendering = true
        self.webView = WKWebView(frame: frameRect, configuration: cfg)
        super.init(frame: frameRect)

        wantsLayer = true
        layer?.cornerRadius = 14
        layer?.masksToBounds = true
        layer?.borderWidth = 0.75
        refreshBorderColor()

        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.setValue(false, forKey: "drawsBackground")
        webView.navigationDelegate = self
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

    func loadSlides(_ svgs: [String], initialIndex: Int) {
        let cleaned = svgs.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard !cleaned.isEmpty else { return }
        var hasher = Hasher()
        for s in cleaned { hasher.combine(s) }
        let h = hasher.finalize()
        let clamped = max(0, min(cleaned.count - 1, initialIndex))
        if h == lastDeckHash && isDeckReady {
            showSlide(index: clamped, direction: 0)
            return
        }
        lastDeckHash = h
        isDeckReady = false
        pendingSlideIndex = clamped
        pendingDirection = 0
        currentSlideIndex = clamped

        let sections = cleaned.enumerated().map { idx, svg in
            let cls = idx == clamped ? "slide active" : "slide"
            return "<section class=\"\(cls)\" data-idx=\"\(idx)\">\(svg)</section>"
        }.joined()
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><style>
        html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}
        #deck{position:relative;width:100%;height:100%;overflow:hidden;}
        .slide{position:absolute;inset:0;opacity:0;transform:translate3d(0,0,0) scale(0.985);pointer-events:none;will-change:transform,opacity;display:flex;align-items:center;justify-content:center;}
        .slide.active{opacity:1;transform:translate3d(0,0,0) scale(1);z-index:2;}
        .slide.anim{transition:transform 280ms cubic-bezier(0.22,1,0.36,1),opacity 240ms ease;}
        .slide.anim-fade{transition:opacity 140ms ease;}
        svg{display:block;max-width:100%;max-height:100%;width:100%;height:100%;object-fit:contain;}
        @keyframes gbTotemOrbitSpin{from{transform:rotate(0deg);}to{transform:rotate(360deg);}}
        .slide.active .gb-totem-orbit{animation:gbTotemOrbitSpin 32s linear infinite;}
        @media (prefers-reduced-motion: reduce){.slide.active .gb-totem-orbit{animation:none !important;}}
        </style></head><body><div id="deck">\(sections)</div>
        <script>
        (function(){
          var cur = \(clamped);
          var slides = Array.prototype.slice.call(document.querySelectorAll('.slide'));
          window.__gbGoToSlide = function(nextIdx, dir, reduceMotion) {
            if (nextIdx < 0 || nextIdx >= slides.length || nextIdx === cur) return;
            var prevEl = slides[cur];
            var nextEl = slides[nextIdx];
            cur = nextIdx;
            if (reduceMotion) {
              slides.forEach(function(el, i){
                el.className = i === nextIdx ? 'slide anim-fade active' : 'slide anim-fade';
                el.style.transform = 'translate3d(0,0,0)';
              });
              return;
            }
            var enterX = dir < 0 ? '-6%' : '6%';
            var exitX = dir < 0 ? '4%' : '-4%';
            nextEl.className = 'slide';
            nextEl.style.transform = 'translate3d(' + enterX + ',0,0) scale(0.99)';
            nextEl.style.opacity = '0';
            void nextEl.offsetWidth;
            prevEl.className = 'slide anim';
            prevEl.style.transform = 'translate3d(' + exitX + ',0,0) scale(0.985)';
            prevEl.style.opacity = '0';
            nextEl.className = 'slide anim active';
            nextEl.style.transform = 'translate3d(0,0,0) scale(1)';
            nextEl.style.opacity = '1';
          };
        })();
        </script></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    func showSlide(index: Int, direction: Int) {
        let dir = direction != 0 ? direction : (index >= currentSlideIndex ? 1 : -1)
        currentSlideIndex = index
        pendingSlideIndex = index
        pendingDirection = dir
        guard isDeckReady else { return }
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        webView.evaluateJavaScript("window.__gbGoToSlide(\(index), \(dir), \(reduceMotion ? "true" : "false"))", completionHandler: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isDeckReady = true
        hasLoadedContent = lastDeckHash != 0
        if pendingSlideIndex != currentSlideIndex {
            showSlide(index: pendingSlideIndex, direction: pendingDirection)
        }
    }

    func clear() {
        lastDeckHash = 0
        isDeckReady = false
        hasLoadedContent = false
        webView.stopLoading()
        webView.loadHTMLString("<!doctype html><html><body style='margin:0;background:transparent;'></body></html>", baseURL: nil)
    }

    func reset() {
        lastDeckHash = 0
        isDeckReady = false
        hasLoadedContent = false
        webView.stopLoading()
    }

    func captureSnapshot(completion: @escaping (NSImage?) -> Void) {
        let cfg = WKSnapshotConfiguration()
        cfg.rect = webView.bounds
        webView.takeSnapshot(with: cfg) { image, _ in
            DispatchQueue.main.async {
                completion(image)
            }
        }
    }
}

/// Appearance-aware 8-segment spoiler-free Story progress segment (supports smooth autoplay fillFraction).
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

    /// 0..1 fill progress for active segment during Story autoplay mode.
    var fillFraction: CGFloat = 1.0 {
        didSet {
            if abs(oldValue - fillFraction) > 0.005 { needsDisplay = true }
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
        let radius = bounds.height / 2
        switch segmentState {
        case .active:
            Design.track.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill()
            let clamped = max(0, min(1, fillFraction))
            if clamped > 0 {
                Design.blue.setFill()
                let fillRect = NSRect(x: 0, y: 0, width: bounds.width * clamped, height: bounds.height)
                NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius).fill()
            }
        case .visited:
            Design.blue.withAlphaComponent(0.50).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill()
        case .upcoming:
            Design.track.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill()
        }
    }
}

private final class DynamicScopePillView: NSView {
    override var isOpaque: Bool { false }
    override func draw(_ dirtyRect: NSRect) {
        Design.subcard.setFill()
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 7.5, yRadius: 7.5)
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

/// 轻透磨砂圆形翻页按钮：平时低透明不抢海报焦点，悬停时亮起。
private final class FloatingCircleNavButton: NSButton {
    private var hovered = false {
        didSet {
            if oldValue != hovered {
                animator().alphaValue = hovered ? 0.96 : 0.34
                needsDisplay = true
            }
        }
    }
    private var tracking: NSTrackingArea?

    override var isOpaque: Bool { false }

    init(symbolName: String, target: AnyObject?, action: Selector?) {
        super.init(frame: NSRect(x: 0, y: 0, width: 34, height: 34))
        self.target = target
        self.action = action
        isBordered = false
        title = ""
        focusRingType = .none
        wantsLayer = true
        alphaValue = 0.34
        translatesAutoresizingMaskIntoConstraints = false
        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)) {
            img.isTemplate = true
            image = img
        }
        imagePosition = .imageOnly
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 34),
            heightAnchor.constraint(equalToConstant: 34)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let bg = isDark
            ? NSColor(calibratedWhite: hovered ? 0.18 : 0.12, alpha: hovered ? 0.92 : 0.72)
            : NSColor(calibratedWhite: 1.0, alpha: hovered ? 0.96 : 0.80)
        let stroke = isDark
            ? NSColor(calibratedWhite: 1.0, alpha: 0.20)
            : NSColor(calibratedWhite: 0.0, alpha: 0.12)
        let path = NSBezierPath(ovalIn: bounds.insetBy(dx: 0.75, dy: 0.75))
        bg.setFill()
        path.fill()
        stroke.setStroke()
        path.lineWidth = 0.8
        path.stroke()
        contentTintColor = isDark ? .white : NSColor(calibratedWhite: 0.10, alpha: 1.0)
        super.draw(dirtyRect)
    }
}

/// 底部轻量悬浮 Toast（替代常驻底栏，平时零占位）。
private final class FloatingGalleryToastView: NSView {
    private let label = text("", size: 12, weight: .semibold, color: .white)
    private var isErrorTone = false

    override var isOpaque: Bool { false }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        alphaValue = 0
        isHidden = true
        translatesAutoresizingMaskIntoConstraints = false

        label.lineBreakMode = .byTruncatingTail
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 7),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -7),
            widthAnchor.constraint(lessThanOrEqualToConstant: 420)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    func configure(message: String, isError: Bool) {
        isErrorTone = isError
        label.stringValue = message
        refreshColors()
        needsDisplay = true
    }

    private func refreshColors() {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if isErrorTone {
            label.textColor = .white
        } else {
            label.textColor = isDark ? NSColor(calibratedWhite: 0.08, alpha: 1) : .white
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshColors()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let bg: NSColor
        if isErrorTone {
            bg = NSColor(calibratedRed: 0.82, green: 0.18, blue: 0.18, alpha: 0.94)
        } else {
            bg = isDark
                ? NSColor(calibratedWhite: 0.96, alpha: 0.94)
                : NSColor(calibratedRed: 0.07, green: 0.09, blue: 0.14, alpha: 0.90)
        }
        let path = NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2)
        bg.setFill()
        path.fill()
    }
}

/// 透明点击翻页区域（覆盖海报左右 22% 边缘，不阻挡内部控件）。
private final class StageTapZoneView: NSView {
    var onTap: (() -> Void)?
    override func mouseUp(with event: NSEvent) {
        onTap?()
    }
}

/// 末页悬浮收尾动作条（仅在第 8 页淡入：分享这一年 + 再看一遍，不占常规底栏空间）。
private final class FloatingFinaleBarView: NSView {
    let shareButton: NSButton
    let replayButton: NSButton

    override var isOpaque: Bool { false }

    init(target: AnyObject?, shareAction: Selector, replayAction: Selector) {
        self.shareButton = button(L10n.t("annual_report.ui.share_year", fallback: "分享这一年"), target: target, action: shareAction)
        self.replayButton = button(L10n.t("annual_report.ui.replay_again", fallback: "再看一遍"), target: target, action: replayAction)
        super.init(frame: .zero)
        wantsLayer = true
        alphaValue = 0
        isHidden = true
        translatesAutoresizingMaskIntoConstraints = false

        shareButton.bezelColor = Design.blue
        shareButton.controlSize = .small
        shareButton.keyEquivalent = ""
        shareButton.identifier = NSUserInterfaceItemIdentifier("annual-finale-share-btn")

        replayButton.controlSize = .small
        replayButton.keyEquivalent = ""
        replayButton.identifier = NSUserInterfaceItemIdentifier("annual-finale-replay-btn")

        let row = horizontal([shareButton, replayButton], spacing: 6)
        row.alignment = .centerY
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 5),
            row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -5)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let bg = isDark
            ? NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.88)
            : NSColor(calibratedWhite: 1.0, alpha: 0.94)
        let stroke = isDark
            ? NSColor(calibratedWhite: 1.0, alpha: 0.18)
            : NSColor(calibratedWhite: 0.0, alpha: 0.12)
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: bounds.height / 2, yRadius: bounds.height / 2)
        bg.setFill()
        path.fill()
        stroke.setStroke()
        path.lineWidth = 0.8
        path.stroke()
    }
}

/// 独立纵向极简画廊窗口（脱离主窗口 580pt 高度限制、锁定 3:4 严丝合缝、无底栏、平滑转场与自动播放、悬浮 Toast、精简样式、系统分享与 4 项导出菜单）。
final class AnnualReportSheetController: NSObject, NSWindowDelegate, NSTextFieldDelegate {
    private static let maxNicknameLength = 24
    private static let topBarHeight: CGFloat = 42
    private static let progressTopGap: CGFloat = 2
    private static let progressHeight: CGFloat = 4
    private static let stageTopGap: CGFloat = 10
    private static let stageHorizontalInset: CGFloat = 14
    private static let stageBottomInset: CGFloat = 14
    private static let verticalChromeOverhead: CGFloat = topBarHeight + progressTopGap + progressHeight + stageTopGap + stageBottomInset
    private static let autoplaySlideDuration: TimeInterval = 6.0

    unowned let app: Assistant
    let sheet: NSWindow
    let accountId: String
    let environmentId: String
    private let initialScopeLabel: String?
    var onDismiss: (() -> Void)?

    private let yearPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    private let scopePillView = DynamicScopePillView()
    private let scopePillLabel = text("", size: 10.5, weight: .semibold, color: Design.secondary)
    private let pageIndicator = text("01 / 08", size: 11.5, weight: .semibold, color: Design.secondary)
    private var playButton: DesignButton!
    private var styleButton: DesignButton!
    private var shareButton: DesignButton!
    private var copyButton: DesignButton!
    private var exportButton: NSButton!

    private let progressContainer = NSStackView()
    private var progressBars: [StoryProgressSegmentButton] = []

    private let stageHost = NSView()
    private let posterStage = OfflinePosterStageView(frame: NSRect(x: 0, y: 0, width: 492, height: 656))
    private let leftTapZone = StageTapZoneView()
    private let rightTapZone = StageTapZoneView()
    private var prevBtn: FloatingCircleNavButton!
    private var nextBtn: FloatingCircleNavButton!

    private let loadingOverlay = NSView()
    private let loadingSpinner = NSProgressIndicator()
    private let loadingLabel = text("", size: 12, weight: .medium, color: Design.secondary)
    private let emptyStateHost = NSView()
    private var emptyTitleLabel = text("", size: 16, weight: .bold)
    private var emptyBodyLabel = text("", size: 12.5, color: Design.secondary, wrap: true)
    private let emptyActionsRow = horizontal([], spacing: 8)

    private let toastView = FloatingGalleryToastView()
    private var toastHideWorkItem: DispatchWorkItem?
    private var finaleBar: FloatingFinaleBarView!

    private var isAutoPlaying = false
    private var autoplayTimer: Timer?
    private var autoplayElapsed: TimeInterval = 0
    private var lastAutoplayTickAt: TimeInterval = 0

    // Style Popover controls (Preview Mode + Theme + Language + Optional Nickname; forced QR)
    private var stylePopover: NSPopover?
    private let previewModeSegment: DesignSegmentedControl
    private let themeSegment: DesignSegmentedControl
    private let languageSegment: DesignSegmentedControl
    private var isShareCardPreview = false
    private let nicknameField = NSTextField()
    private var nicknameApplyButton: NSButton!
    private let nicknameWarningLabel = text("", size: 10.5, weight: .medium, color: Design.warningText, wrap: true)

    private var report: [String: Any]?
    private var reportSnapshotId: String?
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
    private var appliedNickname: String = ""
    private var didInvokeDismiss = false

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
            contentRect: NSRect(x: 0, y: 0, width: 580, height: 800),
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

        self.previewModeSegment = DesignSegmentedControl(
            labels: [
                L10n.t("annual_report.ui.preview_mode_chapters", fallback: "章节 3:4"),
                L10n.t("annual_report.ui.preview_mode_share", fallback: "分享卡 9:16")
            ],
            trackingMode: .selectOne,
            target: nil,
            action: nil,
            compact: true,
            equalWidthSegments: false,
            segmentHorizontalPadding: 11,
            minSegmentWidth: 68
        )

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
        win.onCopyShortcut = { [weak self] in self?.copyCurrentPosterImage() }
        win.onEscape = { [weak self] in self?.handleEscapeKey() }

        previewModeSegment.selectedSegment = 0
        previewModeSegment.target = self
        previewModeSegment.action = #selector(previewModeChanged)
        previewModeSegment.identifier = NSUserInterfaceItemIdentifier("annual-preview-mode-segment")

        let isDarkApp = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        themeSegment.selectedSegment = isDarkApp ? 0 : 1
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

        // Minimal Gallery Top Bar: [Traffic Lights Spacer] Year + Scope | Page + Style(Icon) + Copy(Icon) + Export…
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
            scopePillView.widthAnchor.constraint(lessThanOrEqualToConstant: 112)
        ])
        if let scopeLabel, !scopeLabel.isEmpty, (accountId != "all" || environmentId != "all") {
            scopePillLabel.stringValue = scopeLabel
            scopePillView.isHidden = false
        } else {
            scopePillView.isHidden = true
        }

        pageIndicator.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
        pageIndicator.alphaValue = 0.78
        pageIndicator.setContentHuggingPriority(.required, for: .horizontal)
        pageIndicator.setContentCompressionResistancePriority(.required, for: .horizontal)

        let plBtn = DesignButton(title: "", target: self, action: #selector(toggleAutoplay))
        plBtn.bezelStyle = .rounded
        plBtn.isBordered = false
        plBtn.imagePosition = .imageOnly
        plBtn.toolTip = L10n.t("annual_report.ui.play", fallback: "自动播放")
        plBtn.setAccessibilityLabel(L10n.t("annual_report.ui.play", fallback: "自动播放"))
        if let img = NSImage(systemSymbolName: "play.fill", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold)) {
            img.isTemplate = true
            plBtn.image = img
        }
        plBtn.translatesAutoresizingMaskIntoConstraints = false
        plBtn.widthAnchor.constraint(equalToConstant: 26).isActive = true
        plBtn.heightAnchor.constraint(equalToConstant: 25).isActive = true
        plBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-play-btn")
        self.playButton = plBtn

        let stBtn = DesignButton(title: "", target: self, action: #selector(toggleStylePopover))
        stBtn.bezelStyle = .rounded
        stBtn.isBordered = false
        stBtn.imagePosition = .imageOnly
        stBtn.toolTip = L10n.t("annual_report.ui.style_popover", fallback: "样式")
        stBtn.setAccessibilityLabel(L10n.t("annual_report.ui.style_popover", fallback: "样式"))
        if let img = NSImage(systemSymbolName: "slider.horizontal.3", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 12.5, weight: .medium)) {
            img.isTemplate = true
            stBtn.image = img
        }
        stBtn.translatesAutoresizingMaskIntoConstraints = false
        stBtn.widthAnchor.constraint(equalToConstant: 26).isActive = true
        stBtn.heightAnchor.constraint(equalToConstant: 25).isActive = true
        stBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-style-btn")
        self.styleButton = stBtn

        let shBtn = DesignButton(title: "", target: self, action: #selector(shareCurrentPosterViaSystem))
        shBtn.bezelStyle = .rounded
        shBtn.isBordered = false
        shBtn.imagePosition = .imageOnly
        shBtn.toolTip = L10n.t("annual_report.ui.share_system", fallback: "系统分享")
        shBtn.setAccessibilityLabel(L10n.t("annual_report.ui.share_system", fallback: "系统分享"))
        if let img = NSImage(systemSymbolName: "square.and.arrow.up", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 12, weight: .medium)) {
            img.isTemplate = true
            shBtn.image = img
        }
        shBtn.translatesAutoresizingMaskIntoConstraints = false
        shBtn.widthAnchor.constraint(equalToConstant: 26).isActive = true
        shBtn.heightAnchor.constraint(equalToConstant: 25).isActive = true
        shBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-share-btn")
        self.shareButton = shBtn

        let cpBtn = DesignButton(title: "", target: self, action: #selector(copyCurrentPosterImage))
        cpBtn.bezelStyle = .rounded
        cpBtn.isBordered = false
        cpBtn.imagePosition = .imageOnly
        cpBtn.toolTip = L10n.t("annual_report.ui.copy_image", fallback: "复制图片")
        cpBtn.setAccessibilityLabel(L10n.t("annual_report.ui.copy_image", fallback: "复制图片"))
        if let img = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 12, weight: .medium)) {
            img.isTemplate = true
            cpBtn.image = img
        }
        cpBtn.translatesAutoresizingMaskIntoConstraints = false
        cpBtn.widthAnchor.constraint(equalToConstant: 26).isActive = true
        cpBtn.heightAnchor.constraint(equalToConstant: 25).isActive = true
        cpBtn.identifier = NSUserInterfaceItemIdentifier("annual-report-copy-btn")
        self.copyButton = cpBtn

        exportButton = button(L10n.t("usage.export_btn", fallback: "导出…"), target: self, action: #selector(showExportMenu))
        exportButton.bezelColor = Design.blue
        exportButton.keyEquivalent = ""
        exportButton.setContentHuggingPriority(.required, for: .horizontal)
        exportButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        exportButton.identifier = NSUserInterfaceItemIdentifier("annual-report-export-btn")

        let headerLeft = horizontal([yearPopup, scopePillView], spacing: 6)
        headerLeft.alignment = .centerY
        headerLeft.detachesHiddenViews = true
        let headerRight = horizontal([pageIndicator, plBtn, stBtn, shBtn, cpBtn, exportButton], spacing: 5)
        headerRight.alignment = .centerY
        headerRight.detachesHiddenViews = true
        let topBar = horizontal([headerLeft, flexibleSpace(), headerRight], spacing: 8)
        topBar.alignment = .centerY
        topBar.translatesAutoresizingMaskIntoConstraints = false

        // Top 8-Segment Spoiler-Free Story Progress Bar
        progressContainer.orientation = .horizontal
        progressContainer.distribution = .fillEqually
        progressContainer.spacing = 5
        progressContainer.translatesAutoresizingMaskIntoConstraints = false
        progressContainer.heightAnchor.constraint(equalToConstant: Self.progressHeight).isActive = true
        rebuildProgressBars(count: 8)

        // Full-Height Poster Gallery Stage (Zero Footer!)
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

        // Loading overlay centered on stage (soft scrim preserves previous poster during theme/lang refresh!)
        loadingOverlay.translatesAutoresizingMaskIntoConstraints = false
        loadingOverlay.wantsLayer = true
        loadingOverlay.layer?.cornerRadius = 14
        loadingOverlay.layer?.backgroundColor = NSColor(calibratedWhite: 0.0, alpha: 0.22).cgColor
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

        // Finale floating action pill (shown only on the last slide)
        finaleBar = FloatingFinaleBarView(target: self, shareAction: #selector(shareSummaryCardViaSystem), replayAction: #selector(replayFromBeginning))
        stageHost.addSubview(finaleBar)

        // Floating Toast (replaces permanent footer bar)
        stageHost.addSubview(toastView)

        let aspectConstraint = posterStage.widthAnchor.constraint(equalTo: posterStage.heightAnchor, multiplier: 0.75)

        NSLayoutConstraint.activate([
            posterStage.centerXAnchor.constraint(equalTo: stageHost.centerXAnchor),
            posterStage.centerYAnchor.constraint(equalTo: stageHost.centerYAnchor),
            posterStage.topAnchor.constraint(equalTo: stageHost.topAnchor),
            posterStage.bottomAnchor.constraint(equalTo: stageHost.bottomAnchor),
            posterStage.leadingAnchor.constraint(greaterThanOrEqualTo: stageHost.leadingAnchor),
            posterStage.trailingAnchor.constraint(lessThanOrEqualTo: stageHost.trailingAnchor),
            aspectConstraint,

            leftTapZone.leadingAnchor.constraint(equalTo: posterStage.leadingAnchor),
            leftTapZone.topAnchor.constraint(equalTo: posterStage.topAnchor),
            leftTapZone.bottomAnchor.constraint(equalTo: posterStage.bottomAnchor),
            leftTapZone.widthAnchor.constraint(equalTo: posterStage.widthAnchor, multiplier: 0.22),

            rightTapZone.trailingAnchor.constraint(equalTo: posterStage.trailingAnchor),
            rightTapZone.topAnchor.constraint(equalTo: posterStage.topAnchor),
            rightTapZone.bottomAnchor.constraint(equalTo: posterStage.bottomAnchor),
            rightTapZone.widthAnchor.constraint(equalTo: posterStage.widthAnchor, multiplier: 0.22),

            prevBtn.leadingAnchor.constraint(equalTo: posterStage.leadingAnchor, constant: 10),
            prevBtn.centerYAnchor.constraint(equalTo: posterStage.centerYAnchor),
            nextBtn.trailingAnchor.constraint(equalTo: posterStage.trailingAnchor, constant: -10),
            nextBtn.centerYAnchor.constraint(equalTo: posterStage.centerYAnchor),

            loadingOverlay.leadingAnchor.constraint(equalTo: posterStage.leadingAnchor),
            loadingOverlay.trailingAnchor.constraint(equalTo: posterStage.trailingAnchor),
            loadingOverlay.topAnchor.constraint(equalTo: posterStage.topAnchor),
            loadingOverlay.bottomAnchor.constraint(equalTo: posterStage.bottomAnchor),

            emptyStateHost.leadingAnchor.constraint(equalTo: stageHost.leadingAnchor),
            emptyStateHost.trailingAnchor.constraint(equalTo: stageHost.trailingAnchor),
            emptyStateHost.topAnchor.constraint(equalTo: stageHost.topAnchor),
            emptyStateHost.bottomAnchor.constraint(equalTo: stageHost.bottomAnchor),

            finaleBar.centerXAnchor.constraint(equalTo: posterStage.centerXAnchor),
            finaleBar.bottomAnchor.constraint(equalTo: posterStage.bottomAnchor, constant: -20),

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

            progressContainer.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: Self.stageHorizontalInset),
            progressContainer.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -Self.stageHorizontalInset),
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

    private func buildEmptyStateView() {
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
        stopAutoplay()
        selectedYearToken = token
        rebuildYearPopup()
        currentSlideIndex = 0
        previewPageSvgs = []
        fetchAnnualReport(preserveSlideIndex: false)
    }

    /// 以独立纵向浮动窗口弹出，脱离主窗口 580pt 高度限制，宽度严格按 3:4 海报比例严丝合缝贴合。
    func present(on window: NSWindow) {
        didInvokeDismiss = false
        let visibleFrame = (window.screen ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let targetH = min(860, max(620, floor(visibleFrame.height * 0.86)))
        let posterH = max(520, targetH - Self.verticalChromeOverhead)
        let posterW = floor(posterH * 0.75)
        let targetW = posterW + Self.stageHorizontalInset * 2

        sheet.setContentSize(NSSize(width: targetW, height: targetH))

        let hostFrame = window.frame
        let rawX = hostFrame.midX - targetW / 2
        let rawY = hostFrame.midY - targetH / 2
        let clampedX = max(visibleFrame.minX + 16, min(visibleFrame.maxX - targetW - 16, rawX))
        let clampedY = max(visibleFrame.minY + 16, min(visibleFrame.maxY - targetH - 16, rawY))
        sheet.setFrameOrigin(NSPoint(x: clampedX, y: clampedY))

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
    }

    func focusExistingWindow() {
        sheet.makeKeyAndOrderFront(nil)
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
        cleanupAndNotifyDismiss(closeWindow: true)
    }

    func windowWillClose(_ notification: Notification) {
        cleanupAndNotifyDismiss(closeWindow: false)
    }

    private func cleanupAndNotifyDismiss(closeWindow: Bool) {
        stopAutoplay()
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
    }

    @objc private func toggleAutoplay() {
        guard hasData, slides.count > 1 else { return }
        if isAutoPlaying {
            stopAutoplay()
            return
        }
        if currentSlideIndex >= slides.count - 1 {
            currentSlideIndex = 0
            renderCurrentSlide(direction: -1)
        }
        isAutoPlaying = true
        autoplayElapsed = 0
        lastAutoplayTickAt = ProcessInfo.processInfo.systemUptime
        updatePlayButtonAppearance()
        autoplayTimer?.invalidate()
        let timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
            self?.tickAutoplay()
        }
        RunLoop.main.add(timer, forMode: .common)
        autoplayTimer = timer
    }

    private func stopAutoplay() {
        autoplayTimer?.invalidate()
        autoplayTimer = nil
        if isAutoPlaying {
            isAutoPlaying = false
            autoplayElapsed = 0
            updatePlayButtonAppearance()
            if progressBars.indices.contains(currentSlideIndex) {
                progressBars[currentSlideIndex].fillFraction = 1.0
            }
        }
    }

    private func updatePlayButtonAppearance() {
        let symName = isAutoPlaying ? "pause.fill" : "play.fill"
        let tip = isAutoPlaying
            ? L10n.t("annual_report.ui.pause", fallback: "暂停播放")
            : L10n.t("annual_report.ui.play", fallback: "自动播放")
        playButton.toolTip = tip
        playButton.setAccessibilityLabel(tip)
        if let img = NSImage(systemSymbolName: symName, accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold)) {
            img.isTemplate = true
            playButton.image = img
        }
        playButton.softAccentTint = isAutoPlaying ? Design.blue : nil
        playButton.softAccentForeground = isAutoPlaying ? Design.blue : nil
        playButton.contentTintColor = isAutoPlaying ? Design.blue : nil
    }

    private func tickAutoplay() {
        guard isAutoPlaying, hasData, !slides.isEmpty else {
            stopAutoplay()
            return
        }
        // 弹窗打开、导出中或鼠标悬停舞台时自动暂停计时
        if exporting || (stylePopover?.isShown ?? false) || isPointerInsideStage() {
            lastAutoplayTickAt = ProcessInfo.processInfo.systemUptime
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        let dt = max(0, min(0.25, now - lastAutoplayTickAt))
        lastAutoplayTickAt = now
        autoplayElapsed += dt

        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if progressBars.indices.contains(currentSlideIndex) {
            progressBars[currentSlideIndex].fillFraction = reduceMotion
                ? 1.0
                : CGFloat(min(1.0, autoplayElapsed / Self.autoplaySlideDuration))
        }
        if autoplayElapsed >= Self.autoplaySlideDuration {
            autoplayElapsed = 0
            if currentSlideIndex + 1 < slides.count {
                currentSlideIndex += 1
                renderCurrentSlide(direction: 1)
            } else {
                stopAutoplay()
            }
        }
    }

    private func isPointerInsideStage() -> Bool {
        let ptInWin = sheet.mouseLocationOutsideOfEventStream
        let ptInStage = stageHost.convert(ptInWin, from: nil)
        return stageHost.bounds.contains(ptInStage)
    }

    private func updateFinaleBarVisibility() {
        guard let finaleBar else { return }
        let isLast = hasData && !isShareCardPreview && !slides.isEmpty && currentSlideIndex == slides.count - 1
        let shouldShow = isLast && toastView.isHidden
        if shouldShow {
            finaleBar.isHidden = false
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0.08 : 0.20
                finaleBar.animator().alphaValue = 1
            }
        } else {
            finaleBar.alphaValue = 0
            finaleBar.isHidden = true
        }
    }

    private func showToast(_ message: String, isError: Bool = false, duration: TimeInterval = 2.2) {
        toastHideWorkItem?.cancel()
        toastView.configure(message: message, isError: isError)
        toastView.isHidden = false
        updateFinaleBarVisibility()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.16
            toastView.animator().alphaValue = 1
        }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.22
                self.toastView.animator().alphaValue = 0
            }, completionHandler: {
                if self.toastView.alphaValue <= 0.01 {
                    self.toastView.isHidden = true
                    self.updateFinaleBarVisibility()
                }
            })
        }
        toastHideWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: work)
    }

    @objc private func toggleStylePopover() {
        if let pop = stylePopover, pop.isShown {
            pop.performClose(nil)
            return
        }
        nicknameField.stringValue = appliedNickname
        nicknameWarningLabel.isHidden = true
        nicknameApplyButton.isEnabled = true

        let modeLbl = text(L10n.t("annual_report.ui.preview_mode_label", fallback: "预览画幅"), size: 12, weight: .semibold, color: Design.secondary)
        let modeRow = horizontal([modeLbl, flexibleSpace(), previewModeSegment], spacing: 10)
        modeRow.alignment = .centerY

        let themeLbl = text(L10n.t("annual_report.ui.poster_theme_label", fallback: "海报主题"), size: 12, weight: .semibold, color: Design.secondary)
        let themeRow = horizontal([themeLbl, flexibleSpace(), themeSegment], spacing: 10)
        themeRow.alignment = .centerY

        let langLbl = text(L10n.t("annual_report.ui.poster_language_label", fallback: "海报语言"), size: 12, weight: .semibold, color: Design.secondary)
        let langRow = horizontal([langLbl, flexibleSpace(), languageSegment], spacing: 10)
        langRow.alignment = .centerY

        let nickLbl = text(L10n.t("annual_report.ui.nickname_label", fallback: "可选署名"), size: 12, weight: .semibold, color: Design.secondary)
        let nickRow = horizontal([nicknameField, nicknameApplyButton], spacing: 6)
        nickRow.alignment = .centerY
        let privacyHint = text(
            L10n.t("annual_report.ui.privacy_hint", fallback: "默认匿名脱敏，不含邮箱、路径或主机名，可安全分享。"),
            size: 10.5,
            color: Design.secondary,
            wrap: true
        )

        let stack = vertical([modeRow, themeRow, langRow, nickLbl, nickRow, nicknameWarningLabel, privacyHint], spacing: 8)
        stack.detachesHiddenViews = true
        for child in stack.arrangedSubviews { fillWidth(child, in: stack) }

        let vc = NSViewController()
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 296, height: 222))
        content.addSubview(stack)
        pin(stack, to: content, inset: 13)
        content.widthAnchor.constraint(equalToConstant: 296).isActive = true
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

    @objc private func yearChanged() {
        stopAutoplay()
        selectedYearToken = (yearPopup.selectedItem?.representedObject as? String) ?? "rolling_365"
        currentSlideIndex = 0
        previewPageSvgs = []
        fetchAnnualReport(preserveSlideIndex: false)
    }

    @objc private func previewModeChanged() {
        stopAutoplay()
        isShareCardPreview = previewModeSegment.selectedSegment == 1
        previewPageSvgs = []
        applyDataAvailabilityState()
        if hasData {
            renderCurrentSlide(direction: 0)
            fetchPreviewSvgs()
        }
    }

    @objc private func themeChanged() {
        guard hasData else { return }
        // D8: 保留旧画面叠柔和加载遮罩，避免先清空变空白闪烁
        previewPageSvgs = []
        fetchPreviewSvgs()
    }

    @objc private func languageChanged() {
        guard hasData else { return }
        // D7: 切换海报语言时同步重拉报告元数据，保证进度条 tooltip 与 VoiceOver 朗读语言一致，且保留当前页码
        previewPageSvgs = []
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

    @objc private func applyNicknameAction() {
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
            previewPageSvgs = []
            fetchPreviewSvgs()
        }
    }

    private func validNicknameForExport() -> String? {
        if looksLikeEmailHandle(appliedNickname) {
            return nil
        }
        return appliedNickname
    }

    @objc private func jumpToSlideFromControl(_ sender: NSButton) {
        stopAutoplay()
        jumpToSlide(sender.tag)
    }

    private func jumpToSlide(_ idx: Int) {
        guard hasData, slides.indices.contains(idx), idx != currentSlideIndex else { return }
        let dir = idx > currentSlideIndex ? 1 : -1
        currentSlideIndex = idx
        renderCurrentSlide(direction: dir)
    }

    @objc private func prevSlide() { stopAutoplay(); stepSlide(-1) }
    @objc private func nextSlide() { stopAutoplay(); stepSlide(1) }

    @objc private func replayFromBeginning() {
        stopAutoplay()
        guard hasData, !slides.isEmpty else { return }
        currentSlideIndex = 0
        renderCurrentSlide(direction: -1)
    }

    private func stepSlide(_ delta: Int) {
        guard hasData, !slides.isEmpty else { return }
        let next = max(0, min(slides.count - 1, currentSlideIndex + delta))
        if next != currentSlideIndex {
            currentSlideIndex = next
            renderCurrentSlide(direction: delta)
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

    private func activePosterLocale() -> String {
        languageSegment.selectedSegment == 1 ? "en" : "zh-Hans"
    }

    private func fetchAnnualReport(preserveSlideIndex: Bool = false) {
        reportRequestSeq += 1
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
                guard let self, reqSeq == self.reportRequestSeq else { return }
                switch result {
                case .failure(let err):
                    self.setLoadingOverlayVisible(false)
                    self.showToast(err.localizedDescription, isError: true)
                case .success(let value):
                    guard let rep = value["report"] as? [String: Any] else {
                        self.setLoadingOverlayVisible(false)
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
                    self.hasData = reportHasData && !self.slides.isEmpty
                    self.applyDataAvailabilityState()

                    if self.hasData {
                        self.rebuildProgressBars(count: max(1, self.slides.count))
                        self.currentSlideIndex = preserveSlideIndex
                            ? max(0, min(self.slides.count - 1, self.currentSlideIndex))
                            : 0
                        self.renderCurrentSlide(direction: 0)
                        self.fetchPreviewSvgs()
                    } else {
                        self.posterStage.clear()
                        self.setLoadingOverlayVisible(false)
                        self.rebuildEmptyActions()
                    }
                }
            }
        }
    }

    private func applyDataAvailabilityState() {
        posterStage.isHidden = !hasData
        leftTapZone.isHidden = !hasData || isShareCardPreview
        rightTapZone.isHidden = !hasData || isShareCardPreview
        progressContainer.isHidden = !hasData || isShareCardPreview
        pageIndicator.isHidden = !hasData
        emptyStateHost.isHidden = hasData
        playButton.isEnabled = hasData && !isShareCardPreview && !exporting
        shareButton.isEnabled = hasData && !exporting
        copyButton.isEnabled = hasData && !exporting
        exportButton.isEnabled = hasData && !exporting
        updateEdgeArrowVisibility()
        updateFinaleBarVisibility()
    }

    private func updateEdgeArrowVisibility() {
        let total = slides.count
        prevBtn.isHidden = !hasData || isShareCardPreview || currentSlideIndex <= 0
        nextBtn.isHidden = !hasData || isShareCardPreview || currentSlideIndex >= max(0, total - 1)
    }

    private func fetchPreviewSvgs() {
        guard hasData else { return }
        previewRequestSeq += 1
        let reqSeq = previewRequestSeq
        setLoadingOverlayVisible(true)
        let nickname = validNicknameForExport() ?? ""
        var payload: [String: Any] = [
            "command": "insights_poster_svg",
            "kind": isShareCardPreview ? "annual_summary" : "annual_pdf_pages",
            "year": yearPayloadValue(),
            "accountId": accountId,
            "environmentId": environmentId,
            "theme": activePosterTheme(),
            "locale": activePosterLocale(),
            "showQrCode": true,
            "qrOnAllPages": true,
            "aspect": isShareCardPreview ? "9:16" : "3:4",
            "nickname": nickname
        ]
        if let snapId = reportSnapshotId, !snapId.isEmpty {
            payload["snapshotId"] = snapId
        }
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
                    let targetIdx = self.isShareCardPreview ? 0 : self.currentSlideIndex
                    self.posterStage.loadSlides(svgs, initialIndex: targetIdx)
                    self.updateFinaleBarVisibility()
                }
            }
        }
    }

    private func renderCurrentSlide(direction: Int = 0) {
        guard hasData, slides.indices.contains(currentSlideIndex) else { return }
        let total = slides.count
        pageIndicator.stringValue = isShareCardPreview
            ? "9:16"
            : String(format: "%02d / %02d", currentSlideIndex + 1, total)
        updateEdgeArrowVisibility()
        updateFinaleBarVisibility()

        for (idx, bar) in progressBars.enumerated() {
            if idx == currentSlideIndex {
                bar.segmentState = .active
                bar.fillFraction = isAutoPlaying && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0.0 : 1.0
            } else if idx < currentSlideIndex {
                bar.segmentState = .visited
                bar.fillFraction = 1.0
            } else {
                bar.segmentState = .upcoming
                bar.fillFraction = 0.0
            }
            let title = slides.indices.contains(idx) ? (slides[idx]["title"] as? String ?? "") : ""
            bar.toolTip = title.isEmpty ? nil : String(format: "%02d · %@", idx + 1, title)
            bar.setAccessibilityLabel(L10n.t(
                "annual_report.ui.slide_a11y",
                ["index": "\(idx + 1)", "total": "\(total)", "title": title],
                fallback: "第 \(idx + 1) 页（共 \(total) 页）：\(title)"
            ))
        }

        // E1: VoiceOver 朗读当前海报真实标题、说明与要点
        let cur = slides[currentSlideIndex]
        let curTitle = cur["title"] as? String ?? ""
        let curCaption = cur["caption"] as? String ?? ""
        let curBullets = (cur["bullets"] as? [String] ?? []).joined(separator: "；")
        let spoken = [curTitle, curCaption, curBullets].filter { !$0.isEmpty }.joined(separator: "。")
        stageHost.setAccessibilityElement(true)
        stageHost.setAccessibilityRole(.group)
        stageHost.setAccessibilityLabel(L10n.t(
            "annual_report.ui.slide_a11y",
            ["index": "\(currentSlideIndex + 1)", "total": "\(total)", "title": curTitle],
            fallback: "第 \(currentSlideIndex + 1) 页（共 \(total) 页）：\(curTitle)"
        ))
        stageHost.setAccessibilityValue(spoken)

        if !previewPageSvgs.isEmpty && !isShareCardPreview {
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

    private func buildZeroPiiShareCaption() -> String {
        let isEn = activePosterLocale() == "en"
        let period = (report?["period_label"] as? String) ?? selectedYearToken
        let totals = report?["totals"] as? [String: Any]
        let totalTokens = (totals?["total_tokens"] as? NSNumber)?.doubleValue ?? 0
        let hitPct = (totals?["overall_cache_hit_pct"] as? NSNumber)?.doubleValue ?? 0
        let savedUsd = (totals?["total_cache_saved_usd"] as? NSNumber)?.doubleValue ?? 0
        let coverage = (totals?["pricing_coverage"] as? String) ?? ""
        let profile = report?["profile"] as? [String: Any]
        let archetype = (profile?["archetype_title"] as? String) ?? ""

        let tokenStr: String
        if totalTokens >= 1_000_000_000 {
            tokenStr = String(format: "%.2fB", totalTokens / 1_000_000_000)
        } else if totalTokens >= 1_000_000 {
            tokenStr = String(format: "%.1fM", totalTokens / 1_000_000)
        } else if totalTokens >= 1_000 {
            tokenStr = String(format: "%.1fK", totalTokens / 1_000)
        } else {
            tokenStr = "\(Int(totalTokens.rounded()))"
        }
        let savedStr: String
        if savedUsd >= 100 {
            savedStr = "$\(Int(savedUsd.rounded()).formatted(.number.grouping(.automatic)))"
        } else {
            savedStr = String(format: "$%.2f", savedUsd)
        }
        let hasSaved = coverage != "unpriced" && coverage != "empty" && savedUsd > 0
        let hitStr = String(format: "%.0f%%", hitPct)
        let repo = "github.com/Enzoo404/gravitybox"

        if isEn {
            let cachePart = hasSaved
                ? "\(hitStr) cache hit (API-equiv. \(savedStr) saved)"
                : "\(hitStr) prompt cache hit"
            let rolePart = archetype.isEmpty ? "" : ", unlocked \"\(archetype)\""
            return "My \(period) Antigravity Replay: \(tokenStr) tokens processed, \(cachePart)\(rolePart). Generated locally with zero upload by open-source GravityBox → \(repo)"
        }
        let cachePart = hasSaved
            ? "\(hitStr) 缓存命中（API 等效省下 \(savedStr)）"
            : "\(hitStr) 缓存命中率"
        let rolePart = archetype.isEmpty ? "" : "，解锁「\(archetype)」画像"
        return "我的 \(period) Antigravity 年度编码报告：累计吞吐 \(tokenStr) Tokens，\(cachePart)\(rolePart)。由开源本地伴侣 GravityBox 零上传生成 → \(repo)"
    }

    @objc private func copyShareCaption() {
        guard hasData else { return }
        let caption = buildZeroPiiShareCaption()
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(caption, forType: .string)
        showToast(L10n.t("annual_report.ui.copied_share_caption", fallback: "已复制零隐私分享文案到剪贴板"))
    }

    @objc private func showExportMenu() {
        stopAutoplay()
        guard hasData, !exporting else { return }
        let menu = NSMenu()
        let entries: [(String, Selector, String)] = [
            (L10n.t("annual_report.ui.export_current_png", fallback: "当前页 PNG"), #selector(exportCurrentSlidePng), "photo"),
            (L10n.t("annual_report.ui.export_summary", fallback: "年度分享卡 PNG（9:16 竖屏）"), #selector(exportSummaryPng), "sparkles"),
            (L10n.t("annual_report.ui.export_long", fallback: "整年拼接长图 PNG"), #selector(exportLongPng), "photo.stack"),
            (L10n.t("annual_report.ui.export_pdf", fallback: "完整报告 PDF（8 页）"), #selector(exportPdf), "doc.richtext"),
            (L10n.t("annual_report.ui.copy_share_caption", fallback: "复制分享文案"), #selector(copyShareCaption), "text.quote")
        ]
        for (idx, entry) in entries.enumerated() {
            if idx == 3 || idx == 4 { menu.addItem(.separator()) }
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

    @objc private func shareCurrentPosterViaSystem() {
        stopAutoplay()
        guard hasData else { return }
        if isShareCardPreview {
            runAnnualExport(kind: "annual_summary", isPdf: false, toClipboard: false, toSystemShareAnchor: shareButton, aspect: "9:16")
        } else {
            runAnnualExport(kind: "annual_slide", isPdf: false, toClipboard: false, toSystemShareAnchor: shareButton, slideId: currentSlideId, aspect: "3:4")
        }
    }

    @objc private func shareSummaryCardViaSystem() {
        stopAutoplay()
        guard hasData else { return }
        runAnnualExport(kind: "annual_summary", isPdf: false, toClipboard: false, toSystemShareAnchor: finaleBar.shareButton, aspect: "9:16")
    }

    @objc private func copyCurrentPosterImage() {
        guard hasData else { return }
        if isShareCardPreview {
            runAnnualExport(kind: "annual_summary", isPdf: false, toClipboard: true, aspect: "9:16")
        } else {
            runAnnualExport(kind: "annual_slide", isPdf: false, toClipboard: true, slideId: currentSlideId, aspect: "3:4")
        }
    }

    @objc private func exportCurrentSlidePng() {
        runAnnualExport(kind: "annual_slide", isPdf: false, toClipboard: false, slideId: currentSlideId, aspect: "3:4")
    }

    @objc private func exportSummaryPng() {
        runAnnualExport(kind: "annual_summary", isPdf: false, toClipboard: false, aspect: "9:16")
    }

    @objc private func exportLongPng() {
        runAnnualExport(kind: "annual_long", isPdf: false, toClipboard: false, aspect: "3:4")
    }

    @objc private func exportPdf() {
        runAnnualExport(kind: "annual_pdf_pages", isPdf: true, toClipboard: false, aspect: "3:4")
    }

    private func runAnnualExport(
        kind: String,
        isPdf: Bool,
        toClipboard: Bool,
        toSystemShareAnchor: NSView? = nil,
        slideId: String? = nil,
        aspect: String = "3:4"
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
        shareButton.isEnabled = false
        playButton.isEnabled = false
        showToast(L10n.t("insights.ui.export.generating", fallback: "正在生成高清矢量海报…"), duration: 10.0)

        var payload: [String: Any] = [
            "command": "insights_poster_svg",
            "kind": kind,
            "year": yearPayloadValue(),
            "accountId": accountId,
            "environmentId": environmentId,
            "theme": activePosterTheme(),
            "locale": activePosterLocale(),
            "showQrCode": true,
            "aspect": aspect,
            "nickname": validNickname
        ]
        if let snapId = reportSnapshotId, !snapId.isEmpty {
            payload["snapshotId"] = snapId
        }
        if let slideId { payload["slideId"] = slideId }

        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                switch result {
                case .failure(let err):
                    self.finishExport(error: err.localizedDescription)
                case .success(let value):
                    let w = CGFloat((value["width"] as? NSNumber)?.doubleValue ?? 1080)
                    let h = CGFloat((value["height"] as? NSNumber)?.doubleValue ?? 1440)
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
                            if let anchor = toSystemShareAnchor, let img = NSImage(data: data) {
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
        shareButton.isEnabled = hasData
        playButton.isEnabled = hasData
        if let error {
            showToast(error, isError: true, duration: 3.2)
        } else if let message, !message.isEmpty {
            showToast(message, isError: false, duration: 2.2)
        } else {
            toastHideWorkItem?.cancel()
            toastView.isHidden = true
            toastView.alphaValue = 0
            updateFinaleBarVisibility()
        }
    }
}
