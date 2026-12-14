import Cocoa
import WebKit
import UniformTypeIdentifiers

private final class AnnualReportWindow: NSWindow {
    var onKeyNavigate: ((Int) -> Void)?
    var onJumpToSlide: ((Int) -> Void)?
    var onCopyShortcut: (() -> Void)?
    var onEscape: (() -> Void)?

    private var swipeAccumX: CGFloat = 0
    private var lastSwipeAt: TimeInterval = 0

    private var isEditingText: Bool {
        firstResponder is NSText
    }

    private func handleEscapeFallback() {
        if let onEscape {
            onEscape()
        } else {
            orderOut(nil)
            close()
        }
    }

    override func cancelOperation(_ sender: Any?) {
        handleEscapeFallback()
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection([.command, .control, .option, .shift])
        if flags == .command, event.charactersIgnoringModifiers?.lowercased() == "c", !isEditingText {
            onCopyShortcut?()
            return true
        }
        if flags == .command, event.charactersIgnoringModifiers?.lowercased() == "w" {
            handleEscapeFallback()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func sendEvent(_ event: NSEvent) {
        // P1-25: Intercept theatre navigation keys & horizontal swipe at the window level so
        // clicking the 7th scrollable WKWebView never traps firstResponder and breaks shortcuts.
        if event.type == .keyDown {
            if event.keyCode == 53 {
                handleEscapeFallback()
                return
            }
            if !isEditingText {
                // R-02: Arrow keys carry `.numericPad | .function` inside `.deviceIndependentFlagsMask`
                // and Caps Lock sets `.capsLock`. Check only active modifier keys so arrows/digits work reliably.
                let mods = event.modifierFlags.intersection([.command, .control, .option, .shift])
                if mods.isEmpty, let ch = event.charactersIgnoringModifiers, ch.count == 1, let digit = Int(ch), digit >= 1, digit <= 7 {
                    onJumpToSlide?(digit - 1)
                    return
                }
                if mods.isEmpty {
                    switch event.keyCode {
                    case 123:
                        onKeyNavigate?(-1)
                        return
                    case 124:
                        onKeyNavigate?(1)
                        return
                    case 49:
                        // Preserve Full Keyboard Access activation when a native NSControl button has focus
                        if !(firstResponder is NSControl) {
                            onKeyNavigate?(1)
                            return
                        }
                    default:
                        break
                    }
                }
            }
        } else if event.type == .scrollWheel, !isEditingText {
            if handleHorizontalSwipeIfTriggered(event) {
                return
            }
        }
        super.sendEvent(event)
    }

    private func handleHorizontalSwipeIfTriggered(_ event: NSEvent) -> Bool {
        if event.phase == .began {
            swipeAccumX = 0
        }
        if event.momentumPhase == [], abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) * 1.35 {
            swipeAccumX += event.scrollingDeltaX
            let now = ProcessInfo.processInfo.systemUptime
            if abs(swipeAccumX) >= 42, now - lastSwipeAt >= 0.34 {
                let delta = swipeAccumX < 0 ? 1 : -1
                swipeAccumX = 0
                lastSwipeAt = now
                onKeyNavigate?(delta)
                return true
            }
        }
        if event.phase == .ended || event.phase == .cancelled {
            swipeAccumX = 0
        }
        return false
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { // Esc
            handleEscapeFallback()
            return
        }
        if !isEditingText {
            let mods = event.modifierFlags.intersection([.command, .control, .option, .shift])
            if mods.isEmpty, let ch = event.charactersIgnoringModifiers, ch.count == 1, let digit = Int(ch), digit >= 1, digit <= 7 {
                onJumpToSlide?(digit - 1)
                return
            }
            if mods.isEmpty {
                switch event.keyCode {
                case 123: // Left arrow
                    onKeyNavigate?(-1)
                    return
                case 124: // Right arrow
                    onKeyNavigate?(1)
                    return
                case 49: // Space
                    if !(firstResponder is NSControl) {
                        onKeyNavigate?(1)
                        return
                    }
                default:
                    break
                }
            }
        }
        super.keyDown(with: event)
    }

    /// D3: 触控板双指横向轻扫翻页统一在 `sendEvent` 前置处理，避免非滚动视图冒泡导致位移双重累加。
    override func scrollWheel(with event: NSEvent) {
        super.scrollWheel(with: event)
    }
}

/// 离线静态 SVG 预览舞台（严格 nonPersistent + baseURL: nil，一次载入 6 页 3:4 单页 + 第 7 页可滚动年度长卷，遵守 Reduce Motion）。
private final class OfflinePosterStageView: NSView, WKNavigationDelegate {
    private let webView: WKWebView
    private var lastDeckHash: Int = 0
    private var isDeckReady = false
    private var pendingSlideIndex: Int = 0
    private var pendingDirection: Int = 0
    private var currentSlideIndex: Int = 0
    private var renderedSlideIndex: Int = 0
    private var scrollableSlideIndex: Int? = nil
    private var deckSlideCount: Int = 0
    private var pendingHydration: (svgs: [String], scrollableIndex: Int?)? = nil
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
        if let scrollIdx = scrollableSlideIndex, currentSlideIndex == scrollIdx {
            return super.hitTest(point)
        }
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

    /// 首帧分级加载：仅将当前激活页的 1 张 SVG 写入 WKWebView 立即渲染首帧，其余槽位留空待后台无闪烁补齐。
    func loadProgressiveFirstFrame(totalCount: Int, activeIndex: Int, svg: String, scrollableIndex: Int? = nil) {
        let trimmed = svg.trimmingCharacters(in: .whitespacesAndNewlines)
        guard totalCount > 0, !trimmed.isEmpty else { return }
        let clamped = max(0, min(totalCount - 1, activeIndex))
        var slots = Array(repeating: "", count: totalCount)
        slots[clamped] = trimmed
        loadSlidesInternal(slots, initialIndex: clamped, scrollableIndex: scrollableIndex, isPartial: true)
    }

    /// 后台无闪烁补齐剩余页面 SVG 到已就绪的 WKWebView 舞台；若舞台尚未初始化或页数不匹配则回退为整包载入。
    func hydrateSlides(_ svgs: [String], activeIndex: Int, scrollableIndex: Int? = nil) {
        let cleaned = svgs.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard !cleaned.isEmpty else { return }
        if deckSlideCount != cleaned.count || lastDeckHash == 0 {
            loadSlides(cleaned, initialIndex: activeIndex, scrollableIndex: scrollableIndex)
            return
        }
        scrollableSlideIndex = scrollableIndex
        var hasher = Hasher()
        for s in cleaned { hasher.combine(s) }
        hasher.combine(scrollableIndex ?? -1)
        lastDeckHash = hasher.finalize()
        guard isDeckReady else {
            pendingHydration = (cleaned, scrollableIndex)
            return
        }
        applyHydrationJavaScript(cleaned, scrollableIndex: scrollableIndex)
    }

    private func applyHydrationJavaScript(_ svgs: [String], scrollableIndex: Int?) {
        guard let jsonData = try? JSONSerialization.data(withJSONObject: svgs),
              let jsonStr = String(data: jsonData, encoding: .utf8) else {
            return
        }
        let scrollArg = scrollableIndex.map(String.init) ?? "-1"
        webView.evaluateJavaScript("window.__gbHydrateSlides && window.__gbHydrateSlides(\(jsonStr), \(scrollArg))", completionHandler: nil)
    }

    func loadSlides(_ svgs: [String], initialIndex: Int, scrollableIndex: Int? = nil) {
        let cleaned = svgs.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard !cleaned.isEmpty else { return }
        loadSlidesInternal(cleaned, initialIndex: initialIndex, scrollableIndex: scrollableIndex, isPartial: false)
    }

    private func loadSlidesInternal(_ slots: [String], initialIndex: Int, scrollableIndex: Int?, isPartial: Bool) {
        guard !slots.isEmpty else { return }
        var hasher = Hasher()
        for s in slots { hasher.combine(s) }
        hasher.combine(scrollableIndex ?? -1)
        hasher.combine(isPartial)
        let h = hasher.finalize()
        let clamped = max(0, min(slots.count - 1, initialIndex))
        scrollableSlideIndex = scrollableIndex
        if h == lastDeckHash && isDeckReady {
            showSlide(index: clamped, direction: 0)
            return
        }
        lastDeckHash = h
        deckSlideCount = slots.count
        pendingHydration = nil
        isDeckReady = false
        pendingSlideIndex = clamped
        pendingDirection = 0
        currentSlideIndex = clamped
        renderedSlideIndex = clamped

        let sections = slots.enumerated().map { idx, svg in
            let isScroll = scrollableIndex == idx
            var cls = isScroll ? "slide slide-scroll" : "slide"
            if idx == clamped { cls += " active" }
            let hydratedAttr = svg.isEmpty ? "0" : "1"
            return "<section class=\"\(cls)\" data-idx=\"\(idx)\" data-hydrated=\"\(hydratedAttr)\">\(svg)</section>"
        }.joined()
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';"><style>
        html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}
        #deck{position:relative;width:100%;height:100%;overflow:hidden;}
        .slide{position:absolute;inset:0;opacity:0;transform:translate3d(0,0,0) scale(0.985);pointer-events:none;will-change:transform,opacity;display:flex;align-items:center;justify-content:center;}
        .slide.slide-scroll{display:block;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;}
        .slide.active{opacity:1;transform:translate3d(0,0,0) scale(1);z-index:2;}
        .slide.slide-scroll.active{pointer-events:auto;}
        .slide.anim{transition:transform 280ms cubic-bezier(0.22,1,0.36,1),opacity 240ms ease;}
        .slide.anim-fade{transition:opacity 140ms ease;}
        svg{display:block;max-width:100%;max-height:100%;width:100%;height:100%;object-fit:contain;}
        .slide.slide-scroll svg{width:100%;height:auto;max-height:none;object-fit:initial;}
        @keyframes gbAnimFade{from{opacity:0;}to{opacity:1;}}
        @keyframes gbAnimRise{from{opacity:0;transform:translateY(12px);}to{opacity:1;transform:translateY(0);}}
        @keyframes gbAnimFlap{from{opacity:0;transform:translateY(-10px) scaleY(0.86);}to{opacity:1;transform:translateY(0) scaleY(1);}}
        @keyframes gbAnimBar{from{opacity:0;transform:scaleY(0.08);}to{opacity:1;transform:scaleY(1);}}
        @keyframes gbAnimDraw{from{stroke-dashoffset:1;}to{stroke-dashoffset:0;}}
        @keyframes gbAnimPop{from{opacity:0;transform:scale(0.76);}to{opacity:1;transform:scale(1);}}
        @keyframes gbTotemOrbitSpin{from{transform:rotate(0deg);}to{transform:rotate(360deg);}}
        .gb-stage-animated .slide:not(.active) .gb-anim-fade,
        .gb-stage-animated .slide:not(.active) .gb-anim-rise,
        .gb-stage-animated .slide:not(.active) .gb-anim-flap,
        .gb-stage-animated .slide:not(.active) .gb-anim-bar,
        .gb-stage-animated .slide:not(.active) .gb-anim-pop{opacity:0;animation:none;}
        .gb-stage-animated .slide:not(.active) .gb-anim-draw{stroke-dasharray:1;stroke-dashoffset:1;animation:none;}
        .gb-stage-animated .slide.active .gb-anim-fade{animation:gbAnimFade 320ms ease-out 0ms both;}
        .gb-stage-animated .slide.active .gb-anim-rise{animation:gbAnimRise 360ms cubic-bezier(0.22,1,0.36,1) calc(120ms + var(--i,0) * 45ms) both;}
        .gb-stage-animated .slide.active .gb-anim-flap{transform-box:fill-box;transform-origin:center;animation:gbAnimFlap 340ms cubic-bezier(0.22,1,0.36,1) calc(120ms + var(--i,0) * 55ms) both;}
        .gb-stage-animated .slide.active .gb-anim-bar{transform-box:fill-box;transform-origin:bottom;animation:gbAnimBar 420ms cubic-bezier(0.22,1,0.36,1) calc(260ms + var(--i,0) * 26ms) both;}
        .gb-stage-animated .slide.active .gb-anim-draw{stroke-dasharray:1;animation:gbAnimDraw 680ms cubic-bezier(0.22,1,0.36,1) 260ms both;}
        .gb-stage-animated .slide.active .gb-anim-pop{transform-box:fill-box;transform-origin:center;animation:gbAnimPop 320ms cubic-bezier(0.34,1.56,0.64,1) calc(260ms + var(--i,0) * 24ms) both;}
        .gb-stage-animated .slide.active .gb-totem-orbit{transform-box:fill-box;transform-origin:center;animation:gbTotemOrbitSpin 32s linear infinite;}
        @media (prefers-reduced-motion: reduce){
          .gb-stage-animated .slide .gb-anim-fade,
          .gb-stage-animated .slide .gb-anim-rise,
          .gb-stage-animated .slide .gb-anim-flap,
          .gb-stage-animated .slide .gb-anim-bar,
          .gb-stage-animated .slide .gb-anim-draw,
          .gb-stage-animated .slide .gb-anim-pop,
          .gb-stage-animated .slide .gb-totem-orbit{animation:none !important;opacity:1 !important;transform:none !important;stroke-dashoffset:0 !important;}
        }
        </style></head><body><div id="deck" class="gb-stage-animated">\(sections)</div>
        <script>
        (function(){
          var cur = \(clamped);
          var slides = Array.prototype.slice.call(document.querySelectorAll('.slide'));
          function baseClass(el){ return el.classList.contains('slide-scroll') ? 'slide slide-scroll' : 'slide'; }
          window.__gbHydrateSlides = function(svgList, scrollIdx) {
            if (!Array.isArray(svgList)) return;
            for (var i = 0; i < slides.length && i < svgList.length; i++) {
              var el = slides[i];
              if (i === scrollIdx && !el.classList.contains('slide-scroll')) {
                el.classList.add('slide-scroll');
              }
              if (el.getAttribute('data-hydrated') === '1' && i === cur) continue;
              if (el.getAttribute('data-hydrated') !== '1' && typeof svgList[i] === 'string' && svgList[i]) {
                el.innerHTML = svgList[i];
                el.setAttribute('data-hydrated', '1');
              }
            }
          };
          window.__gbGoToSlide = function(nextIdx, dir, reduceMotion) {
            if (nextIdx < 0 || nextIdx >= slides.length || nextIdx === cur) return;
            var prevEl = slides[cur];
            var nextEl = slides[nextIdx];
            cur = nextIdx;
            if (nextEl.classList.contains('slide-scroll')) { nextEl.scrollTop = 0; }
            if (reduceMotion) {
              slides.forEach(function(el, i){
                el.className = baseClass(el) + (i === nextIdx ? ' anim-fade active' : ' anim-fade');
                el.style.transform = 'translate3d(0,0,0)';
              });
              return;
            }
            var enterX = dir < 0 ? '-6%' : '6%';
            var exitX = dir < 0 ? '4%' : '-4%';
            nextEl.className = baseClass(nextEl);
            nextEl.style.transform = 'translate3d(' + enterX + ',0,0) scale(0.99)';
            nextEl.style.opacity = '0';
            void nextEl.offsetWidth;
            prevEl.className = baseClass(prevEl) + ' anim';
            prevEl.style.transform = 'translate3d(' + exitX + ',0,0) scale(0.985)';
            prevEl.style.opacity = '0';
            nextEl.className = baseClass(nextEl) + ' anim active';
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
        renderedSlideIndex = index
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        webView.evaluateJavaScript("window.__gbGoToSlide(\(index), \(dir), \(reduceMotion ? "true" : "false"))", completionHandler: nil)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let url = navigationAction.request.url
        let isInitialLocalLoad = navigationAction.navigationType == .other
            && (url == nil || url?.absoluteString == "about:blank")
        decisionHandler(isInitialLocalLoad ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isDeckReady = true
        hasLoadedContent = lastDeckHash != 0
        if let pending = pendingHydration {
            pendingHydration = nil
            applyHydrationJavaScript(pending.svgs, scrollableIndex: pending.scrollableIndex)
        }
        if pendingSlideIndex != renderedSlideIndex {
            showSlide(index: pendingSlideIndex, direction: pendingDirection)
        }
    }

    func clear() {
        lastDeckHash = 0
        deckSlideCount = 0
        pendingHydration = nil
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

/// Appearance-aware 6-segment spoiler-free Story progress segment (supports smooth fillFraction).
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

/// 高可读性自适应磨砂底衬：抑制高透玻璃 Popover 浮在深色/浅色高饱和海报上时的背景透色干扰。
private final class StylePopoverBackdropView: NSView {
    override var isOpaque: Bool { false }
    override var allowsVibrancy: Bool { false }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let reduceTransparency = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        let alpha: CGFloat = reduceTransparency ? 1.0 : 0.90
        let fill: NSColor = isDark
            ? NSColor(srgbRed: 0.135, green: 0.142, blue: 0.175, alpha: alpha)
            : NSColor(srgbRed: 0.972, green: 0.976, blue: 0.988, alpha: alpha)
        let cornerRadius: CGFloat
        if let parentRadius = superview?.layer?.cornerRadius, parentRadius > 0 {
            cornerRadius = parentRadius
        } else {
            let major = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
            cornerRadius = major >= 26 ? 20 : 12
        }
        let path = NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius)
        fill.setFill()
        path.fill()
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

/// 轻透磨砂圆形翻页按钮：位于海报外侧安全区，不遮挡海报任何文字，悬停时亮起。
private final class FloatingCircleNavButton: NSButton {
    private var hovered = false {
        didSet {
            if oldValue != hovered {
                animator().alphaValue = hovered ? 0.98 : 0.62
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
        alphaValue = 0.62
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

/// 主题自适应轻透加载遮罩（居中磨砂胶囊 + 轻柔半透明幕布，替代生硬深灰块）。
private final class PosterLoadingOverlayView: NSView {
    private let pillView = NSVisualEffectView()
    let spinner = NSProgressIndicator()
    let label = text("", size: 12, weight: .semibold, color: Design.primary)

    override var isOpaque: Bool { false }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        wantsLayer = true
        layer?.cornerRadius = 14
        layer?.masksToBounds = true
        isHidden = true

        pillView.translatesAutoresizingMaskIntoConstraints = false
        pillView.material = .popover
        pillView.blendingMode = .withinWindow
        pillView.state = .active
        pillView.wantsLayer = true
        pillView.layer?.cornerRadius = 18
        pillView.layer?.masksToBounds = true
        pillView.layer?.borderWidth = 0.75

        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.translatesAutoresizingMaskIntoConstraints = false

        let stack = horizontal([spinner, label], spacing: 8)
        stack.alignment = .centerY
        stack.translatesAutoresizingMaskIntoConstraints = false
        pillView.addSubview(stack)
        addSubview(pillView)

        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: pillView.leadingAnchor, constant: 16),
            stack.trailingAnchor.constraint(equalTo: pillView.trailingAnchor, constant: -16),
            stack.topAnchor.constraint(equalTo: pillView.topAnchor, constant: 9),
            stack.bottomAnchor.constraint(equalTo: pillView.bottomAnchor, constant: -9),
            pillView.centerXAnchor.constraint(equalTo: centerXAnchor),
            pillView.centerYAnchor.constraint(equalTo: centerYAnchor)
        ])
        refreshAppearance()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private func refreshAppearance() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            layer?.backgroundColor = (isDark
                ? NSColor(calibratedWhite: 0.04, alpha: 0.34)
                : NSColor(calibratedWhite: 0.98, alpha: 0.42)).cgColor
            pillView.layer?.borderColor = (isDark
                ? NSColor(calibratedWhite: 1.0, alpha: 0.16)
                : NSColor(calibratedWhite: 0.0, alpha: 0.10)).cgColor
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshAppearance()
    }
}

/// 透明点击翻页区域（覆盖海报左右 22% 边缘，不阻挡内部控件）。
private final class StageTapZoneView: NSView {
    var onTap: (() -> Void)?
    override func mouseUp(with event: NSEvent) {
        onTap?()
    }
}

/// 独立纵向极简 3:4 画册窗口（前 6 页 3:4 单页 + 第 7 页紧跟可滚动年度长卷，支持深浅色/双语/隐藏等效金额/无底栏零遮挡）。
final class AnnualReportSheetController: NSObject, NSWindowDelegate, NSTextFieldDelegate {
    private static let maxNicknameLength = 24
    private static let topBarHeight: CGFloat = 42
    private static let progressTopGap: CGFloat = 2
    private static let progressHeight: CGFloat = 4
    private static let stageTopGap: CGFloat = 10
    private static let stageHorizontalInset: CGFloat = 14
    private static let navGutterWidth: CGFloat = 42
    private static let stageBottomInset: CGFloat = 14
    private static let verticalChromeOverhead: CGFloat = topBarHeight + progressTopGap + progressHeight + stageTopGap + stageBottomInset
    private static let aspectRatio3x4: CGFloat = 3.0 / 4.0

    unowned let app: Assistant
    let sheet: NSWindow
    let accountId: String
    let environmentId: String
    private var currentScopeLabel: String?
    var onDismiss: (() -> Void)?

    private let yearPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    private let scopePillView = DynamicScopePillView()
    private let scopePillLabel = text("", size: 10.5, weight: .semibold, color: Design.secondary)
    private var editButton: DesignButton!
    private var shareButton: NSButton!

    private let progressContainer = NSStackView()
    private var progressBars: [StoryProgressSegmentButton] = []

    private let stageHost = NSView()
    private let posterStage = OfflinePosterStageView(frame: NSRect(x: 0, y: 0, width: 540, height: 720))
    private var posterAspectConstraint: NSLayoutConstraint?
    private let leftTapZone = StageTapZoneView()
    private let rightTapZone = StageTapZoneView()
    private var prevBtn: FloatingCircleNavButton!
    private var nextBtn: FloatingCircleNavButton!

    private let loadingOverlay = PosterLoadingOverlayView()
    private let emptyStateHost = NSView()
    private var emptyTitleLabel = text("", size: 16, weight: .bold)
    private var emptyBodyLabel = text("", size: 12.5, color: Design.secondary, wrap: true)
    private let emptyActionsRow = horizontal([], spacing: 8)

    private let toastView = FloatingGalleryToastView()
    private var toastHideWorkItem: DispatchWorkItem?

    // Edit Popover controls (Theme + Language + Optional Nickname)
    private var stylePopover: NSPopover?
    private let themeSegment: DesignSegmentedControl
    private let languageSegment: DesignSegmentedControl
    private let nicknameField = NSTextField()
    private var nicknameApplyButton: NSButton!
    private let nicknameWarningLabel = text("", size: 10.5, weight: .medium, color: Design.warningText, wrap: true)

    private var report: [String: Any]?
    private var reportSnapshotId: String?
    private var slides: [[String: Any]] = []
    private var previewPageSvgs: [String] = []
    private var hasData = true
    private var dataAvailability: String = "complete"
    private(set) var isLoadingPreview = false
    private(set) var currentSlideIndex = 0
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
        selectedYearToken = token
        rebuildYearPopup()
        currentSlideIndex = 0
        previewPageSvgs = []
        fetchAnnualReport(preserveSlideIndex: false)
    }

    private func updateWindowSizeForAspect(visibleFrame: NSRect, anchorCenterX: CGFloat, anchorCenterY: CGFloat, animate: Bool) {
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
                win.orderOut(nil)
                win.close()
            } else {
                DispatchQueue.main.async {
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
        }
    }

    private func showToast(_ message: String, isError: Bool = false, duration: TimeInterval = 2.2) {
        toastHideWorkItem?.cancel()
        toastView.configure(message: app.maskSensitiveText(message), isError: isError)
        toastView.isHidden = false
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

    private func setLoadingOverlayVisible(_ visible: Bool) {
        isLoadingPreview = visible
        loadingOverlay.isHidden = !visible
        if visible {
            loadingOverlay.spinner.startAnimation(nil)
        } else {
            loadingOverlay.spinner.stopAnimation(nil)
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
        selectedYearToken = (yearPopup.selectedItem?.representedObject as? String) ?? "rolling_365"
        currentSlideIndex = 0
        previewPageSvgs = []
        fetchAnnualReport(preserveSlideIndex: false)
    }

    @objc private func themeChanged() {
        guard hasData else { return }
        previewPageSvgs = []
        fetchPreviewSvgs()
    }

    @objc private func languageChanged() {
        guard hasData else { return }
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
        jumpToSlide(sender.tag)
    }

    private var totalGalleryPages: Int {
        hasData ? slides.count + 1 : 0
    }

    private var isOnLongScrollPage: Bool {
        hasData && currentSlideIndex == slides.count
    }

    private func jumpToSlide(_ idx: Int) {
        guard hasData, idx >= 0, idx < totalGalleryPages, idx != currentSlideIndex else { return }
        let dir = idx > currentSlideIndex ? 1 : -1
        currentSlideIndex = idx
        renderCurrentSlide(direction: dir)
    }

    @objc private func prevSlide() { stepSlide(-1) }
    @objc private func nextSlide() { stepSlide(1) }

    private func stepSlide(_ delta: Int) {
        guard hasData, totalGalleryPages > 0 else { return }
        let next = max(0, min(totalGalleryPages - 1, currentSlideIndex + delta))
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
                        self.posterStage.clear()
                        self.setLoadingOverlayVisible(false)
                        self.rebuildEmptyActions()
                    }
                }
            }
        }
    }

    private func refreshScopePill() {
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

    private func applyDataAvailabilityState() {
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

    private func updateEdgeArrowVisibility() {
        let total = totalGalleryPages
        prevBtn.isHidden = !hasData || currentSlideIndex <= 0
        nextBtn.isHidden = !hasData || currentSlideIndex >= max(0, total - 1)
        let hideInnerTaps = !hasData || isOnLongScrollPage
        leftTapZone.isHidden = hideInnerTaps
        rightTapZone.isHidden = hideInnerTaps
    }

    private func fetchPreviewSvgs() {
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
        slidesPayload["kind"] = "annual_pdf_pages"
        var longPayload = basePayload
        longPayload["kind"] = "annual_long"

        var fullDeckApplied = false
        var firstFrameApplied = false
        var expiredHandled = false

        let handleExpired = { [weak self] in
            guard let self, reqSeq == self.previewRequestSeq, !expiredHandled else { return }
            expiredHandled = true
            self.setLoadingOverlayVisible(false)
            self.reportSnapshotId = nil
            self.fetchAnnualReport(preserveSlideIndex: true)
        }

        // Stage 1: 首帧优先拉取当前激活页（单页 ~100KB），立即渲染并解除加载遮罩
        if !isLongTarget, slides.indices.contains(targetIdx) {
            var firstPayload = basePayload
            firstPayload["kind"] = "annual_slide"
            firstPayload["slideId"] = (slides[targetIdx]["id"] as? String) ?? "cover"
            app.bridge.send(firstPayload) { [weak self] result in
                DispatchQueue.main.async {
                    guard let self, reqSeq == self.previewRequestSeq, !fullDeckApplied, !expiredHandled else { return }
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

        group.enter()
        app.bridge.send(slidesPayload) { result in
            DispatchQueue.main.async {
                defer { group.leave() }
                if case .failure(let err) = result, (err as? BackendFailure)?.errorCode == "snapshot_expired" {
                    expired = true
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
                if case .failure(let err) = result, (err as? BackendFailure)?.errorCode == "snapshot_expired" {
                    expired = true
                    return
                }
                if case .success(let value) = result, let svg = value["svg"] as? String, !svg.isEmpty {
                    longSvg = svg
                    if let self, isLongTarget, reqSeq == self.previewRequestSeq, !fullDeckApplied, !expiredHandled {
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
            guard let self, reqSeq == self.previewRequestSeq else { return }
            if expired {
                handleExpired()
                return
            }
            fullDeckApplied = true
            self.setLoadingOverlayVisible(false)
            var combined = slideSvgs
            var scrollIdx: Int? = nil
            if let longSvg {
                scrollIdx = combined.count
                combined.append(longSvg)
            }
            self.previewPageSvgs = combined
            if firstFrameApplied {
                self.posterStage.hydrateSlides(combined, activeIndex: self.currentSlideIndex, scrollableIndex: scrollIdx)
            } else {
                self.posterStage.loadSlides(combined, initialIndex: self.currentSlideIndex, scrollableIndex: scrollIdx)
            }
        }
    }

    private func renderCurrentSlide(direction: Int = 0) {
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

    @objc private func showShareMenu() {
        guard hasData, !exporting else { return }
        let menu = NSMenu()
        func addSectionHeader(_ title: String) {
            if #available(macOS 14.0, *) {
                menu.addItem(.sectionHeader(title: title))
            } else {
                let header = NSMenuItem(title: title, action: nil, keyEquivalent: "")
                header.isEnabled = false
                menu.addItem(header)
            }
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
        addAction(L10n.t("annual_report.ui.export_pdf", fallback: "导出 PDF…"), #selector(exportPdf), "doc.richtext")
        Design.popUpMenu(menu, below: shareButton, spacing: 4)
    }

    private var currentSlideId: String {
        slides.indices.contains(currentSlideIndex)
            ? (slides[currentSlideIndex]["id"] as? String ?? "cover")
            : "cover"
    }

    @objc private func shareCurrentPosterViaSystem() {
        guard hasData else { return }
        if isOnLongScrollPage {
            runAnnualExport(kind: "annual_long", isPdf: false, toClipboard: false, toSystemShareAnchor: shareButton)
        } else {
            runAnnualExport(kind: "annual_slide", isPdf: false, toClipboard: false, toSystemShareAnchor: shareButton, slideId: currentSlideId)
        }
    }

    @objc private func copyCurrentPosterImage() {
        guard hasData else { return }
        if isOnLongScrollPage {
            runAnnualExport(kind: "annual_long", isPdf: false, toClipboard: true)
        } else {
            runAnnualExport(kind: "annual_slide", isPdf: false, toClipboard: true, slideId: currentSlideId)
        }
    }

    @objc private func exportCurrentSlidePng() {
        guard hasData else { return }
        if isOnLongScrollPage {
            runAnnualExport(kind: "annual_long", isPdf: false, toClipboard: false)
        } else {
            runAnnualExport(kind: "annual_slide", isPdf: false, toClipboard: false, slideId: currentSlideId)
        }
    }

    @objc private func exportAllSlidesPngBatch() {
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
            guard let self, !self.didInvokeDismiss, self.sheet.isVisible else { return }
            switch folderResult {
            case .failure(let err):
                self.finishExport(error: err.localizedDescription)
            case .success(let folderUrl):
                guard let folderUrl else { return }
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
                let payload: [String: Any] = [
                    "command": "insights_poster_svg",
                    "kind": "annual_pdf_pages",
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
                            var pages: [String] = []
                            if let rawStrings = value["pages"] as? [String] {
                                pages = rawStrings
                            } else if let rawObjs = value["pages"] as? [[String: Any]] {
                                pages = rawObjs.compactMap { $0["svg"] as? String }
                            }
                            PosterExportRenderer.renderPagesToPngDataList(pages: pages, width: w, height: h, scale: 2.0) { [weak self] renderRes in
                                guard let self, !self.didInvokeDismiss, self.sheet.isVisible else { return }
                                switch renderRes {
                                case .failure(let err):
                                    self.finishExport(error: err.localizedDescription)
                                case .success(let pngList):
                                    let yearSlug = self.selectedYearToken.replacingOccurrences(of: "_", with: "-")
                                    do {
                                        for (idx, pngData) in pngList.enumerated() {
                                            let slideSlug = self.slides.indices.contains(idx)
                                                ? ((self.slides[idx]["id"] as? String) ?? "page-\(idx + 1)")
                                                : "page-\(idx + 1)"
                                            let fileName = String(format: "gravitybox-replay-%@-%02d-%@.png", yearSlug, idx + 1, slideSlug)
                                            let fileUrl = folderUrl.appendingPathComponent(fileName)
                                            try pngData.write(to: fileUrl, options: .atomic)
                                        }
                                        self.finishExport(message: L10n.t(
                                            "annual_report.ui.saved_all_pngs",
                                            ["count": "\(pngList.count)", "dir": folderUrl.lastPathComponent],
                                            fallback: "已导出全部 \(pngList.count) 张海报至 \(folderUrl.lastPathComponent)"
                                        ))
                                    } catch {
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

    private func finishExport(message: String? = nil, error: String? = nil) {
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
