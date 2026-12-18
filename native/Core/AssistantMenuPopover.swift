import Cocoa
import ServiceManagement
import Carbon

extension Assistant {
    func baseMenuConnectedIcon() -> NSImage? {
        if let cached = cachedBaseMenuIcon { return cached }
        guard let base = NSImage(contentsOf: resources.appendingPathComponent("icons/menu-connected.png")) else { return nil }
        base.size = NSSize(width: 20, height: 20)
        base.isTemplate = true
        cachedBaseMenuIcon = base
        return base
    }

    func ensureStatusItemAttentionBadge(in button: NSButton) -> StatusItemAttentionDotView {
        if let existing = button.subviews.compactMap({ $0 as? StatusItemAttentionDotView }).first {
            if existing.frame != button.bounds {
                existing.frame = button.bounds
            }
            return existing
        }
        let dotView = StatusItemAttentionDotView(frame: button.bounds)
        dotView.identifier = NSUserInterfaceItemIdentifier("status-item-attention-dot")
        dotView.autoresizingMask = [.width, .height]
        dotView.isHidden = true
        dotView.setAccessibilityElement(false)
        button.addSubview(dotView)
        if button === item?.button {
            statusItemAttentionBadgeView = dotView
        }
        return dotView
    }

    static let breathingOpacityAnimKey = "gb.statusItem.breatheOpacity"

    func stopBreathingPulseAnimation(on button: NSButton, targetAlpha: CGFloat) {
        breathingMotion?.cancel()
        breathingMotion = nil
        button.layer?.removeAnimation(forKey: Self.breathingOpacityAnimKey)
        button.alphaValue = targetAlpha
    }

    func updateStatusItemState(buttonOverride: NSButton? = nil) {
        guard let button = buttonOverride ?? item?.button else { return }
        let baseIcon = baseMenuConnectedIcon()
        if button.image !== baseIcon {
            button.image = baseIcon
        }

        let needsDebugPortAttention = reachable && statusValue.mode == "debug-port-missing"
        let dotView = ensureStatusItemAttentionBadge(in: button)
        if dotView.isHidden == needsDebugPortAttention {
            dotView.isHidden = !needsDebugPortAttention
            dotView.needsDisplay = true
        }

        let targetAlpha: CGFloat = reachable ? 1.0 : 0.50
        #if NATIVE_UI_TEST
        button.alphaValue = targetAlpha
        #else
        if quotaRefreshing && reachable && Design.shouldAnimate(in: button) {
            if !isBreathing {
                isBreathing = true
                startBreathingPulse(baseAlpha: targetAlpha, buttonOverride: buttonOverride)
            }
        } else {
            if isBreathing {
                isBreathing = false
                stopBreathingPulseAnimation(on: button, targetAlpha: targetAlpha)
            } else if abs(button.alphaValue - targetAlpha) > 0.02 {
                button.alphaValue = targetAlpha
            }
        }
        #endif
    }

    func startBreathingPulse(baseAlpha: CGFloat, buttonOverride: NSButton? = nil) {
        guard isBreathing, let button = buttonOverride ?? item?.button else { return }
        guard Design.shouldAnimate(in: button) else {
            isBreathing = false
            stopBreathingPulseAnimation(on: button, targetAlpha: baseAlpha)
            return
        }
        breathingMotion?.cancel()
        breathingMotion = nil
        // 使用 GPU 合成层 CABasicAnimation 替代 120Hz 主线程 CADisplayLink 回调，零主线程唤醒开销。
        button.wantsLayer = true
        button.alphaValue = baseAlpha
        if let layer = button.layer {
            layer.removeAnimation(forKey: Self.breathingOpacityAnimKey)
            let anim = CABasicAnimation(keyPath: "opacity")
            anim.fromValue = Float(baseAlpha)
            anim.toValue = Float(max(0.35, baseAlpha * 0.55))
            anim.duration = 0.9
            anim.autoreverses = true
            anim.repeatCount = .infinity
            anim.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            anim.isRemovedOnCompletion = false
            layer.add(anim, forKey: Self.breathingOpacityAnimKey)
        }
    }
    #if NATIVE_UI_TEST
    func triggerBreathingPulseForTesting(baseAlpha: CGFloat, button: NSButton) {
        isBreathing = true
        startBreathingPulse(baseAlpha: baseAlpha, buttonOverride: button)
    }
    #endif
    func scheduleConfigurationSave() {
        configSaveWorkItem?.cancel()
        let saveWork = DispatchWorkItem { [weak self] in try? self?.configuration.save() }
        configSaveWorkItem = saveWork
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: saveWork)
    }

    @objc func statusItemClicked(_ sender: Any?) {
        toggleMenuPopover()
    }

    func toggleMenuPopover() {
        if isMenuPanelShown {
            closeMenuPopover()
        } else {
            openMenuPopover()
        }
    }

    func ensureMenuPanelController() -> MenuPanelController {
        if let existing = menuPanelController { return existing }
        let controller = MenuPanelController(app: self)
        menuPanelController = controller
        return controller
    }

    func attachMenuPanelContent(_ controller: MenuPanelController, to panel: MenuFloatingPanel) {
        let view = controller.view
        if controller.preferredContentSize != .zero {
            controller.preferredContentSize = .zero
        }
        view.translatesAutoresizingMaskIntoConstraints = true
        view.autoresizingMask = [.width, .height]
        let contentSize = panel.contentRect(forFrameRect: panel.frame).size
        if abs(view.frame.width - contentSize.width) > 0.5 || abs(view.frame.height - contentSize.height) > 0.5 || view.frame.origin != .zero {
            view.frame = NSRect(origin: .zero, size: contentSize)
        }
        if panel.contentView !== view {
            panel.contentView = view
        }
    }

    func ensureMenuPanel(hosting controller: MenuPanelController) -> MenuFloatingPanel {
        if let existing = menuPanel {
            attachMenuPanelContent(controller, to: existing)
            return existing
        }
        let panel = MenuFloatingPanel(
            contentRect: NSRect(x: 0, y: 0, width: MenuPanelController.panelWidth, height: MenuPanelController.defaultPanelHeight),
            styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered,
            defer: false
        )
        panel.isFloatingPanel = true
        panel.becomesKeyOnlyIfNeeded = false
        panel.worksWhenModal = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.minSize = NSSize(width: MenuPanelController.panelWidth, height: 240)
        panel.maxSize = NSSize(width: MenuPanelController.panelWidth, height: 1200)
        panel.contentMinSize = NSSize(width: MenuPanelController.panelWidth, height: 240)
        panel.contentMaxSize = NSSize(width: MenuPanelController.panelWidth, height: 1200)
        // Match NSPopover/statusBar layer (25) so screenshot window pickers (e.g. WeChat) can snap to the card while NSMenu popups (.popUpMenu) remain above it.
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .canJoinAllApplications, .ignoresCycle]
        #if NATIVE_UI_TEST
        Assistant.configureHeadlessWindowIfNeeded(panel)
        #endif
        attachMenuPanelContent(controller, to: panel)
        menuPanel = panel
        return panel
    }

    func resizeMenuPanel(to newSize: NSSize, animate: Bool) {
        menuPanelResizeMotion?.cancel()
        menuPanelResizeMotion = nil
        if let fade = menuPanelFadeMotion {
            fade.cancel()
            menuPanelFadeMotion = nil
            menuPanel?.alphaValue = 1.0
        }
        menuPanelTargetSize = newSize
        guard let panel = menuPanel else { return }
        let current = panel.frame
        let anchorMaxY = menuPanelAnchorMaxY ?? current.maxY
        let screenFrame = (panel.screen ?? item?.button?.window?.screen ?? NSScreen.main)?.visibleFrame
            ?? NSScreen.screens.first?.visibleFrame
        var nextX = current.origin.x
        if let screenFrame {
            nextX = min(max(screenFrame.minX + 8, nextX), screenFrame.maxX - newSize.width - 8)
        }
        let minAllowedY = screenFrame.map { $0.minY + 8 } ?? -CGFloat.greatestFiniteMagnitude
        let maxAllowedH = screenFrame.map { max(300, anchorMaxY - ($0.minY + 8)) } ?? CGFloat.greatestFiniteMagnitude
        let frameForHeight: (CGFloat) -> NSRect = { rawH in
            let clampedH = round(min(rawH, maxAllowedH))
            let nextY = max(minAllowedY, round(anchorMaxY - clampedH))
            return NSRect(x: nextX, y: nextY, width: newSize.width, height: clampedH)
        }
        let targetFrame = frameForHeight(newSize.height)
        if abs(current.width - targetFrame.width) <= 0.5
            && abs(current.height - targetFrame.height) <= 0.5
            && abs(current.origin.x - targetFrame.origin.x) <= 0.5
            && abs(current.origin.y - targetFrame.origin.y) <= 0.5 {
            return
        }
        guard animate, Design.shouldAnimate(in: panel.contentView), panel.isVisible else {
            panel.setFrame(targetFrame, display: true)
            panel.invalidateShadow()
            return
        }
        let motion = DesignMotion()
        menuPanelResizeMotion = motion
        motion.animate(in: panel.contentView, from: current.height, to: targetFrame.height, curve: .slide, threshold: 0.5) { [weak panel] h in
            guard let panel else { return }
            panel.setFrame(frameForHeight(h), display: true)
        } completion: { [weak self, weak panel] in
            self?.menuPanelResizeMotion = nil
            guard let panel else { return }
            panel.setFrame(targetFrame, display: true)
            panel.invalidateShadow()
        }
    }

    func retainSheetController(_ controller: AnyObject, for sheetWindow: NSWindow) {
        activeSheetControllers[ObjectIdentifier(sheetWindow)] = controller
    }

    func releaseSheetController(for sheetWindow: NSWindow) {
        activeSheetControllers.removeValue(forKey: ObjectIdentifier(sheetWindow))
        scheduleIdleWindowRelease()
    }

    func presentRetainedSheet(
        controller: AnyObject,
        sheet sheetWindow: NSWindow,
        in parent: NSWindow,
        completionHandler: ((NSApplication.ModalResponse) -> Void)? = nil
    ) {
        if isMenuPanelShown {
            closeMenuPopover(animated: false)
        }
        retainSheetController(controller, for: sheetWindow)
        #if NATIVE_UI_TEST
        Assistant.configureHeadlessWindowIfNeeded(parent)
        Assistant.configureHeadlessWindowIfNeeded(sheetWindow)
        #else
        if !NSApp.isActive {
            Design.activateApplicationForcingFront()
        }
        #endif
        let borderlessReturnButtons = Self.collectBorderlessReturnButtons(in: sheetWindow.contentView)
        parent.beginSheet(sheetWindow) { [weak self, weak sheetWindow] response in
            if let sheetWindow {
                self?.releaseSheetController(for: sheetWindow)
            }
            completionHandler?(response)
            DispatchQueue.main.async { [weak self] in
                self?.flushPendingLocalizedRebuildIfReady()
            }
        }
        // P1-27: AppKit beginSheet may reset keyEquivalent="\r" on borderless NSButtons; restore uniformly.
        for btn in borderlessReturnButtons {
            btn.keyEquivalent = "\r"
        }
    }

    static func collectBorderlessReturnButtons(in view: NSView?) -> [NSButton] {
        guard let view else { return [] }
        var result: [NSButton] = []
        if let btn = view as? NSButton, !btn.isBordered, btn.keyEquivalent == "\r" {
            result.append(btn)
        }
        for sub in view.subviews {
            result.append(contentsOf: collectBorderlessReturnButtons(in: sub))
        }
        return result
    }

    func openMenuPopover() {
        guard let button = item?.button else { return }
        menuPanelVisibilityGeneration &+= 1
        let openGen = menuPanelVisibilityGeneration
        isClosingMenuPanel = false
        menuPanelResizeMotion?.cancel()
        menuPanelResizeMotion = nil
        menuPanelFadeMotion?.cancel()
        menuPanelFadeMotion = nil

        let controller = ensureMenuPanelController()
        let panel = ensureMenuPanel(hosting: controller)
        menuTracking = true
        configureRefreshTimer()
        controller.panelWillOpen()

        let desiredSize = controller.measuredPanelSize
        var finalFrame = NSRect(origin: panel.frame.origin, size: desiredSize)
        var resolvedTopY: CGFloat?
        if let btnWin = button.window {
            let btnRect = btnWin.convertToScreen(button.convert(button.bounds, to: nil))
            let fallbackScreen = NSScreen.screens.first(where: { NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) })
                ?? NSScreen.main
                ?? NSScreen.screens.first
            let screen = btnWin.screen ?? fallbackScreen
            let screenFrame = screen?.visibleFrame
                ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            // P2-24: When Bartender / Ice hides or moves the status item off-screen (e.g. negative Y),
            // anchor safely to the active screen's top-right safe area instead of squashing to 300pt at bottom-left.
            let isValidAnchor = !btnRect.isEmpty
                && btnRect.minY >= screenFrame.minY + 120
                && btnRect.minY <= screenFrame.maxY + 80
                && btnRect.maxX >= screenFrame.minX
                && btnRect.minX <= screenFrame.maxX
            let topY: CGFloat
            let x: CGFloat
            if isValidAnchor {
                topY = min(round(btnRect.minY - 5), round(screenFrame.maxY - 4))
                let maxAvailableH = max(300, topY - (screenFrame.minY + 8))
                let finalSize = NSSize(width: desiredSize.width, height: min(desiredSize.height, maxAvailableH))
                x = min(max(screenFrame.minX + 8, round(btnRect.midX - finalSize.width / 2)), screenFrame.maxX - finalSize.width - 8)
                let y = max(screenFrame.minY + 8, round(topY - finalSize.height))
                finalFrame = NSRect(origin: NSPoint(x: x, y: y), size: finalSize)
            } else {
                topY = round(screenFrame.maxY - 4)
                let maxAvailableH = max(300, topY - (screenFrame.minY + 8))
                let finalSize = NSSize(width: desiredSize.width, height: min(desiredSize.height, maxAvailableH))
                x = max(screenFrame.minX + 8, round(screenFrame.maxX - finalSize.width - 8))
                let y = max(screenFrame.minY + 8, round(topY - finalSize.height))
                finalFrame = NSRect(origin: NSPoint(x: x, y: y), size: finalSize)
            }
            resolvedTopY = topY
        }
        menuPanelAnchorMaxY = resolvedTopY
        menuPanelTargetSize = finalFrame.size

        #if !NATIVE_UI_TEST
        let shouldFade = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if panel.isVisible {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0
                ctx.allowsImplicitAnimation = false
                panel.animator().alphaValue = shouldFade ? 0.0 : 1.0
            }
        }
        if shouldFade {
            panel.alphaValue = 0.0
            panel.setFrame(NSRect(x: finalFrame.origin.x, y: finalFrame.origin.y + 4, width: finalFrame.width, height: finalFrame.height), display: true)
            panel.orderFrontRegardless()
            panel.makeKey()
            panel.invalidateShadow()
            let fadeMotion = DesignMotion()
            menuPanelFadeMotion = fadeMotion
            fadeMotion.animate(in: panel.contentView, from: 0.0, to: 1.0, curve: .press, threshold: 0.005) { [weak self, weak panel] t in
                guard let self, self.menuPanelVisibilityGeneration == openGen, let panel else { return }
                panel.alphaValue = t
                panel.setFrameOrigin(NSPoint(x: finalFrame.origin.x, y: round(finalFrame.origin.y + 4.0 * (1.0 - t))))
            } completion: { [weak self, weak panel] in
                guard let self, self.menuPanelVisibilityGeneration == openGen else { return }
                self.menuPanelFadeMotion = nil
                guard let panel else { return }
                panel.alphaValue = 1.0
                panel.setFrameOrigin(finalFrame.origin)
                panel.invalidateShadow()
            }
        } else {
            panel.alphaValue = 1.0
            panel.setFrame(finalFrame, display: true)
            panel.orderFrontRegardless()
            panel.makeKey()
            panel.invalidateShadow()
        }
        button.highlight(true)
        DispatchQueue.main.async { [weak self] in
            guard let self, self.menuPanelVisibilityGeneration == openGen, self.isMenuPanelShown else { return }
            self.item?.button?.highlight(true)
        }
        #else
        panel.setFrame(finalFrame, display: false)
        panel.alphaValue = Assistant.headlessOffscreenUI ? 0.0 : 1.0
        #endif

        controller.view.window?.makeFirstResponder(nil)
        installPopoverMonitors()
        refresh()
        checkAndTriggerOverdueQuotaRefreshIfNeeded()
    }

    func closeMenuPopover(animated: Bool = true) {
        menuPanelVisibilityGeneration &+= 1
        let closeGen = menuPanelVisibilityGeneration
        menuPanelResizeMotion?.cancel()
        menuPanelResizeMotion = nil
        menuPanelFadeMotion?.cancel()
        menuPanelFadeMotion = nil
        menuPanelAnchorMaxY = nil
        menuPanelTargetSize = nil
        removePopoverMonitors()
        item?.button?.highlight(false)
        if menuTracking {
            menuTracking = false
            configureRefreshTimer()
            menuPanelController?.panelDidClose()
        }
        guard let panel = menuPanel, panel.isVisible else {
            isClosingMenuPanel = false
            return
        }
        #if !NATIVE_UI_TEST
        if animated && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            isClosingMenuPanel = true
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.10
                ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
                panel.animator().alphaValue = 0.0
            }, completionHandler: { [weak self, weak panel] in
                DispatchQueue.main.async {
                    guard let self, self.menuPanelVisibilityGeneration == closeGen else { return }
                    self.isClosingMenuPanel = false
                    panel?.orderOut(nil)
                    panel?.alphaValue = 1.0
                }
            })
            return
        }
        #endif
        isClosingMenuPanel = false
        panel.orderOut(nil)
        #if NATIVE_UI_TEST
        panel.alphaValue = Assistant.headlessOffscreenUI ? 0.0 : 1.0
        #else
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0
            ctx.allowsImplicitAnimation = false
            panel.animator().alphaValue = 1.0
        }
        panel.alphaValue = 1.0
        #endif
    }

    static func shouldSuppressMenuPopoverDismiss(isTrackingPopUpMenu: Bool = Design.isTrackingPopUpMenu) -> Bool {
        isTrackingPopUpMenu
    }

    func installPopoverMonitors() {
        removePopoverMonitors()
        popoverGlobalClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] _ in
            guard let self, self.isMenuPanelShown else { return }
            if Self.shouldSuppressMenuPopoverDismiss() { return }
            if NSApp.windows.contains(where: { $0.isVisible && $0.level.rawValue >= NSWindow.Level.popUpMenu.rawValue }) { return }
            let mouseLoc = NSEvent.mouseLocation
            if let popWin = self.menuPanel, popWin.frame.contains(mouseLoc) { return }
            if let btnWin = self.item?.button?.window, btnWin.frame.contains(mouseLoc) { return }
            self.closeMenuPopover()
        }
        popoverLocalClickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] event in
            guard let self, self.isMenuPanelShown else { return event }
            if Self.shouldSuppressMenuPopoverDismiss() { return event }
            if event.window === self.menuPanel { return event }
            if let btnWin = self.item?.button?.window, event.window === btnWin { return event }
            if let win = event.window, win.level.rawValue >= NSWindow.Level.popUpMenu.rawValue { return event }
            self.closeMenuPopover()
            return event
        }
        popoverLocalKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.isMenuPanelShown,
                  let popWin = self.menuPanel,
                  event.window === popWin else { return event }
            if event.keyCode == 53 { // Escape
                self.closeMenuPopover()
                return nil
            }
            let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if mods == [.command, .shift], event.charactersIgnoringModifiers?.lowercased() == "m" {
                self.togglePrivacyMaskAccounts()
                return nil
            }
            if mods == .command,
               let key = event.charactersIgnoringModifiers?.lowercased() {
                switch key {
                case "1":
                    self.menuPanelController?.selectTab(0, persist: true)
                    return nil
                case "2":
                    self.menuPanelController?.selectTab(1, persist: true)
                    return nil
                case "3":
                    self.menuPanelController?.selectTab(2, persist: true)
                    return nil
                case ",":
                    self.closeMenuPopover()
                    self.showSettings()
                    return nil
                case "o":
                    let tab = self.menuPanelController?.selectedTab ?? 0
                    let scope: EnvironmentScope = tab == 1
                        ? self.activeNodeScope
                        : EnvironmentScope(rawEnvironmentId: self.menuPanelController?.selectedEnvironmentId)
                    self.openMainWindowFromMenuPanel(
                        tab: tab,
                        scope: scope,
                        usagePeriod: self.menuPanelController?.selectedPeriod ?? 0,
                        carryLocalToOverview: true
                    )
                    return nil
                case "r":
                    self.menuPanelController?.refreshCurrentTab()
                    return nil
                case "q":
                    self.closeMenuPopover()
                    self.quit()
                    return nil
                default:
                    break
                }
            }
            return event
        }
        let wsCenter = NSWorkspace.shared.notificationCenter
        let myPid = ProcessInfo.processInfo.processIdentifier
        popoverWorkspaceObservers = [
            wsCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
                guard let self, self.isMenuPanelShown else { return }
                guard !Self.shouldSuppressMenuPopoverDismiss() else { return }
                let activeApp = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                guard let activePid = activeApp?.processIdentifier, activePid != myPid else { return }
                // Allow non-activating overlay/screenshot capture utilities (WeChat capture, macOS Screenshot, CleanShot, Xnip) to inspect and snap to the menu panel without auto-closing it; real clicks outside are already handled by popoverGlobalClickMonitor.
                let bundleId = (activeApp?.bundleIdentifier ?? "").lowercased()
                let isOverlayCaptureHelper = activeApp?.activationPolicy != .regular
                    || bundleId.contains("screencapture")
                    || bundleId.contains("screenshot")
                    || bundleId.contains("cleanshot")
                    || bundleId.contains("snip")
                    || bundleId.contains("xnip")
                if !isOverlayCaptureHelper {
                    self.closeMenuPopover()
                }
            },
            wsCenter.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self, self.isMenuPanelShown else { return }
                self.closeMenuPopover()
            }
        ]
        popoverAppObservers = [
            NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification, object: nil, queue: .main) { [weak self] note in
                guard let self, self.isMenuPanelShown,
                      let win = note.object as? NSWindow,
                      win === self.window else { return }
                self.closeMenuPopover()
            }
        ]
    }

    func removePopoverMonitors() {
        if let monitor = popoverGlobalClickMonitor {
            NSEvent.removeMonitor(monitor)
            popoverGlobalClickMonitor = nil
        }
        if let monitor = popoverLocalClickMonitor {
            NSEvent.removeMonitor(monitor)
            popoverLocalClickMonitor = nil
        }
        if let monitor = popoverLocalKeyMonitor {
            NSEvent.removeMonitor(monitor)
            popoverLocalKeyMonitor = nil
        }
        let wsCenter = NSWorkspace.shared.notificationCenter
        for obs in popoverWorkspaceObservers { wsCenter.removeObserver(obs) }
        popoverWorkspaceObservers.removeAll()
        for obs in popoverAppObservers { NotificationCenter.default.removeObserver(obs) }
        popoverAppObservers.removeAll()
    }

    func buildMoreMenu() -> NSMenu {
        let menu = NSMenu(title: L10n.t("menu.more_actions"))
        menu.showsStateColumn = true
        let stateSize = NSSize(width: 13, height: 13)
        let checkmark = NSImage(systemSymbolName: "checkmark", accessibilityDescription: nil)
        checkmark?.size = stateSize; checkmark?.isTemplate = true
        let emptyCheck = NSImage(size: stateSize, flipped: false) { _ in true }

        let langSubmenu = NSMenu(title: L10n.t("menu.language"))
        langSubmenu.showsStateColumn = true
        let configured = pendingLanguageTarget ?? configuration?.value.appLanguage ?? L10n.shared.configuredLanguage
        let sysItem = NSMenuItem(title: L10n.t("language.system"), action: #selector(selectGlobalLanguageFromMenu(_:)), keyEquivalent: "")
        sysItem.target = self
        sysItem.representedObject = "system"
        sysItem.onStateImage = checkmark
        sysItem.offStateImage = emptyCheck
        sysItem.state = configured == "system" ? .on : .off
        langSubmenu.addItem(sysItem)
        langSubmenu.addItem(.separator())
        for meta in L10n.shared.supportedLocales {
            let entry = NSMenuItem(title: meta.nativeName, action: #selector(selectGlobalLanguageFromMenu(_:)), keyEquivalent: "")
            entry.target = self
            entry.representedObject = meta.code
            entry.onStateImage = checkmark
            entry.offStateImage = emptyCheck
            entry.state = configured == meta.code ? .on : .off
            langSubmenu.addItem(entry)
        }
        let langItem = NSMenuItem(title: L10n.t("menu.language"), action: nil, keyEquivalent: "")
        langItem.submenu = langSubmenu
        menu.addItem(langItem)

        let hudToggle = add(menu, L10n.t("settings.hud.title"), #selector(toggleHud))
        hudToggle.onStateImage = checkmark
        hudToggle.offStateImage = emptyCheck
        hudToggle.state = effectiveHudEnabled() ? NSControl.StateValue.on : NSControl.StateValue.off
        hudToggle.isEnabled = reachable

        menu.addItem(.separator())
        add(menu, L10n.t("menu.settings"), #selector(showSettingsFromMenuPanel), ",")
        menu.addItem(.separator())
        add(menu, L10n.t("menu.quit"), #selector(quitFromMenuPanel), "q")
        return menu
    }

    @objc func showSettingsFromMenuPanel() {
        closeMenuPopover(animated: false)
        showSettings()
    }

    @objc func quitFromMenuPanel() {
        closeMenuPopover(animated: false)
        quit()
    }

    func openMainWindowFromMenuPanel(tab: Int, usagePeriod: Int, usageEnvironmentId: String? = nil) {
        let scope = EnvironmentScope(rawEnvironmentId: usageEnvironmentId)
        openMainWindowFromMenuPanel(
            tab: tab,
            scope: tab == 1 ? activeNodeScope : scope,
            usagePeriod: usagePeriod,
            carryLocalToOverview: false
        )
    }

    /// Wave 2 symmetrical entry: carries the active environment scope from MenuPanel into Usage or Overview.
    func openMainWindowFromMenuPanel(
        tab: Int,
        scope: EnvironmentScope,
        usagePeriod: Int = 0,
        carryLocalToOverview: Bool = true
    ) {
        closeMenuPopover(animated: false)
        switch tab {
        case 0:
            let targetPeriod = max(0, min(3, usagePeriod))
            usageSelectedPeriod = targetPeriod
            let resolvedEnv = scope.rawEnvironmentId
            usageSelectedEnvironment = resolvedEnv
            usageFilterScope = scope
            if let configuration, configuration.value.menuUsageEnvironmentId != resolvedEnv {
                configuration.value.menuUsageEnvironmentId = resolvedEnv
                scheduleConfigurationSave()
            }
            usageScrollOrigin = .zero
            usagePage?.periodSegment.selectedSegment = targetPeriod
            let hadUsagePage = (usagePage != nil)
            selectPage(2)
            if hadUsagePage, let usagePage {
                usagePage.applyExternalFilter(period: targetPeriod, environmentId: resolvedEnv)
            }
        case 1:
            switch scope {
            case .remote(let envId):
                if canonicalRemoteHosts().contains(where: { $0.environmentId == envId }) {
                    selectOverviewEnvironment("env:\(envId)")
                } else {
                    selectOverviewEnvironment("all")
                }
            case .local:
                selectOverviewEnvironment(carryLocalToOverview ? "local" : "all")
            case .all:
                selectOverviewEnvironment("all")
            }
            selectPage(0)
        case 2:
            selectPage(1)
        default:
            selectPage(0)
        }
    }
}
