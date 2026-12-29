import Cocoa
import WebKit
import UniformTypeIdentifiers

final class AnnualReportWindow: NSWindow {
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
final class OfflinePosterStageView: NSView, WKNavigationDelegate {
    private let webView: WKWebView
    private var lastDeckHash: Int = 0
    private var isDeckReady = false
    private var pendingSlideIndex: Int = 0
    private var pendingDirection: Int = 0
    private var currentSlideIndex: Int = 0
    private var renderedSlideIndex: Int = 0
    private var scrollableSlideIndex: Int? = nil
    private var deckSlideCount: Int = 0
    private var pendingInitialSlots: [String] = []
    private var pendingHydration: (svgs: [String], scrollableIndex: Int?)? = nil
    private(set) var hasLoadedContent = false

    override init(frame frameRect: NSRect) {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = false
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
        let cleaned = svgs.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard cleaned.contains(where: { !$0.isEmpty }) else { return }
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

    private func applyHydrationJavaScript(_ svgs: [String], scrollableIndex: Int?, replaceExisting: Bool = false) {
        guard let jsonData = try? JSONSerialization.data(withJSONObject: svgs),
              let jsonStr = String(data: jsonData, encoding: .utf8) else {
            return
        }
        let scrollArg = scrollableIndex.map(String.init) ?? "-1"
        let replaceFlag = replaceExisting ? "true" : "false"
        let script = """
        (function(svgList, scrollIdx, curIdx, forceReplace) {
          if (!Array.isArray(svgList)) return;
          var slides = Array.prototype.slice.call(document.querySelectorAll('.slide'));
          var parser = new DOMParser();
          function mountSvg(container, rawSvg) {
            var doc = parser.parseFromString(rawSvg, 'image/svg+xml');
            if (!doc || doc.querySelector('parsererror')) return false;
            var root = doc.documentElement;
            if (!root || String(root.nodeName).toLowerCase() !== 'svg') return false;
            var blocked = root.querySelectorAll('script, foreignObject, iframe, object, embed');
            for (var b = 0; b < blocked.length; b++) { blocked[b].remove(); }
            var allEls = [root].concat(Array.prototype.slice.call(root.querySelectorAll('*')));
            for (var k = 0; k < allEls.length; k++) {
              var attrs = Array.prototype.slice.call(allEls[k].attributes || []);
              for (var a = 0; a < attrs.length; a++) {
                var name = String(attrs[a].name || '').toLowerCase();
                var val = String(attrs[a].value || '').trim().toLowerCase();
                if (name.indexOf('on') === 0 || val.indexOf('javascript:') === 0) {
                  allEls[k].removeAttribute(attrs[a].name);
                }
              }
            }
            container.replaceChildren(document.importNode(root, true));
            return true;
          }
          for (var i = 0; i < slides.length && i < svgList.length; i++) {
            var el = slides[i];
            if (i === scrollIdx && !el.classList.contains('slide-scroll')) {
              el.classList.add('slide-scroll');
            }
            if (!forceReplace && el.getAttribute('data-hydrated') === '1' && i === curIdx) continue;
            if ((forceReplace || el.getAttribute('data-hydrated') !== '1') && typeof svgList[i] === 'string' && svgList[i]) {
              if (mountSvg(el, svgList[i])) {
                el.setAttribute('data-hydrated', '1');
              }
            }
          }
        })(\(jsonStr), \(scrollArg), \(currentSlideIndex), \(replaceFlag));
        """
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    func loadSlides(_ svgs: [String], initialIndex: Int, scrollableIndex: Int? = nil) {
        let cleaned = svgs.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard cleaned.contains(where: { !$0.isEmpty }) else { return }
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
        pendingInitialSlots = slots
        pendingHydration = nil
        isDeckReady = false
        pendingSlideIndex = clamped
        pendingDirection = 0
        currentSlideIndex = clamped
        renderedSlideIndex = clamped

        let sections = slots.indices.map { idx in
            let isScroll = scrollableIndex == idx
            var cls = isScroll ? "slide slide-scroll" : "slide"
            if idx == clamped { cls += " active" }
            return "<section class=\"\(cls)\" data-idx=\"\(idx)\" data-hydrated=\"0\"></section>"
        }.joined()
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'none';"><style>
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
        </style></head><body><div id="deck" class="gb-stage-animated">\(sections)</div></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    func showSlide(index: Int, direction: Int) {
        let prevIdx = renderedSlideIndex
        let dir = direction != 0 ? direction : (index >= currentSlideIndex ? 1 : -1)
        currentSlideIndex = index
        pendingSlideIndex = index
        pendingDirection = dir
        guard isDeckReady else { return }
        renderedSlideIndex = index
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let script = """
        (function(prevIdx, nextIdx, dir, reduceMotion) {
          var slides = Array.prototype.slice.call(document.querySelectorAll('.slide'));
          function baseClass(el){ return el.classList.contains('slide-scroll') ? 'slide slide-scroll' : 'slide'; }
          if (nextIdx < 0 || nextIdx >= slides.length || nextIdx === prevIdx) return;
          var prevEl = slides[prevIdx];
          var nextEl = slides[nextIdx];
          if (!nextEl) return;
          var seq = (window.__gbSlideTransitionSeq || 0) + 1;
          window.__gbSlideTransitionSeq = seq;
          if (window.__gbSlideTransitionCleanup) {
            try { window.__gbSlideTransitionCleanup(); } catch (_) {}
            window.__gbSlideTransitionCleanup = null;
          }
          if (nextEl.classList.contains('slide-scroll')) { nextEl.scrollTop = 0; }
          function resetInactive(keepA, keepB) {
            slides.forEach(function(el) {
              if (el === keepA || el === keepB) return;
              el.className = baseClass(el);
              el.style.transform = '';
              el.style.opacity = '';
            });
          }
          if (reduceMotion || !prevEl) {
            slides.forEach(function(el, i){
              el.className = baseClass(el) + (i === nextIdx ? ' active' : '');
              el.style.transform = '';
              el.style.opacity = '';
            });
            return;
          }
          resetInactive(prevEl, nextEl);
          var enterX = dir < 0 ? '-6%' : '6%';
          var exitX = dir < 0 ? '4%' : '-4%';
          nextEl.className = baseClass(nextEl);
          nextEl.style.transform = 'translate3d(' + enterX + ',0,0) scale(0.99)';
          nextEl.style.opacity = '0';
          prevEl.className = baseClass(prevEl) + ' active';
          prevEl.style.transform = 'translate3d(0,0,0) scale(1)';
          prevEl.style.opacity = '1';
          var rafId = 0;
          var timerId = 0;
          var finished = false;
          function settle() {
            if (finished) return;
            finished = true;
            if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
            if (timerId) { clearTimeout(timerId); timerId = 0; }
            nextEl.removeEventListener('transitionend', onTransitionEnd);
            if (window.__gbSlideTransitionSeq !== seq) return;
            window.__gbSlideTransitionCleanup = null;
            prevEl.className = baseClass(prevEl);
            prevEl.style.transform = '';
            prevEl.style.opacity = '';
            nextEl.className = baseClass(nextEl) + ' active';
            nextEl.style.transform = '';
            nextEl.style.opacity = '';
          }
          function onTransitionEnd(ev) {
            if (ev.target !== nextEl) return;
            if (ev.propertyName !== 'transform' && ev.propertyName !== 'opacity') return;
            settle();
          }
          window.__gbSlideTransitionCleanup = function() {
            if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
            if (timerId) { clearTimeout(timerId); timerId = 0; }
            nextEl.removeEventListener('transitionend', onTransitionEnd);
          };
          rafId = requestAnimationFrame(function() {
            rafId = 0;
            if (window.__gbSlideTransitionSeq !== seq) return;
            nextEl.addEventListener('transitionend', onTransitionEnd);
            prevEl.className = baseClass(prevEl) + ' anim';
            prevEl.style.transform = 'translate3d(' + exitX + ',0,0) scale(0.985)';
            prevEl.style.opacity = '0';
            nextEl.className = baseClass(nextEl) + ' anim active';
            nextEl.style.transform = 'translate3d(0,0,0) scale(1)';
            nextEl.style.opacity = '1';
            timerId = setTimeout(settle, 340);
          });
        })(\(prevIdx), \(index), \(dir), \(reduceMotion ? "true" : "false"));
        """
        webView.evaluateJavaScript(script, completionHandler: nil)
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
        if !pendingInitialSlots.isEmpty {
            let initial = pendingInitialSlots
            pendingInitialSlots = []
            applyHydrationJavaScript(initial, scrollableIndex: scrollableSlideIndex, replaceExisting: true)
        }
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
        pendingInitialSlots = []
        pendingHydration = nil
        isDeckReady = false
        hasLoadedContent = false
        webView.stopLoading()
        webView.loadHTMLString("<!doctype html><html><body style='margin:0;background:transparent;'></body></html>", baseURL: nil)
    }

    func reset() {
        lastDeckHash = 0
        pendingInitialSlots = []
        pendingHydration = nil
        isDeckReady = false
        hasLoadedContent = false
        webView.stopLoading()
    }

    deinit {
        webView.navigationDelegate = nil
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
