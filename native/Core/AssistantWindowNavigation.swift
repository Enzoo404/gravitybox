import Cocoa
import ServiceManagement
import Carbon

#if NATIVE_UI_TEST
private final class HeadlessUnconstrainedWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        Assistant.headlessOffscreenUI ? frameRect : super.constrainFrameRect(frameRect, to: screen)
    }
}
#endif

extension Assistant {
    @objc func showPanel() {
        guard !quitting else { return }
        cancelIdleWindowRelease()
        if isMenuPanelShown {
            closeMenuPopover(animated: false)
        }
        if window == nil {
            #if NATIVE_UI_TEST
            let window: NSWindow = HeadlessUnconstrainedWindow(
                contentRect: NSRect(x: 0, y: 0, width: 1024, height: 710),
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            #else
            let window = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 1024, height: 710),
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            #endif
            #if NATIVE_UI_TEST
            Assistant.configureHeadlessWindowIfNeeded(window)
            #endif
            window.titlebarAppearsTransparent = true
            window.isReleasedWhenClosed = false
            window.delegate = self
            window.minSize = NSSize(width: 880, height: 580)
            #if NATIVE_UI_TEST
            if !Assistant.headlessOffscreenUI {
                window.setFrameAutosaveName("GravityBox.MainWindow.v08")
            }
            #else
            window.setFrameAutosaveName("GravityBox.MainWindow.v08")
            #endif
            window.toolbar = nil
            window.titleVisibility = .hidden
            window.title = "GravityBox"
            window.titlebarSeparatorStyle = .none
            window.isMovableByWindowBackground = true

            let rootController = NSViewController()
            let canvas = WindowGlassCanvasView()
            rootController.view = canvas

            let sidebarContainer = NSView()
            sidebarContainer.translatesAutoresizingMaskIntoConstraints = false
            canvas.addSubview(sidebarContainer)

            let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("navigation"))
            column.resizingMask = .autoresizingMask
            sidebar.addTableColumn(column)
            sidebar.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
            sidebar.headerView = nil
            sidebar.rowHeight = 36
            sidebar.style = .plain
            sidebar.backgroundColor = .clear
            sidebar.selectionHighlightStyle = .none
            sidebar.intercellSpacing = NSSize(width: 0, height: 4)
            sidebar.dataSource = self
            sidebar.delegate = self
            sidebar.setAccessibilityLabel(L10n.t("nav.accessibility", fallback: "导航"))
            sidebar.addSubview(pillSelectionView, positioned: .below, relativeTo: nil)
            pillSelectionView.autoresizingMask = [.width]

            let scroll = NSScrollView()
            scroll.documentView = sidebar
            scroll.hasVerticalScroller = false
            scroll.drawsBackground = false

            let brandHeader = NSView()
            let brandIconView: NSImageView = {
                if let mark = Design.brandMarkImage() {
                    let iv = NSImageView(image: mark)
                    iv.imageScaling = .scaleProportionallyUpOrDown
                    return iv
                } else {
                    return symbol("app.fill", size: 16, color: Design.blue)
                }
            }()
            brandIconView.translatesAutoresizingMaskIntoConstraints = false
            let brandLabel = text("GravityBox", size: 14.5, weight: .semibold, color: .labelColor)
            brandLabel.translatesAutoresizingMaskIntoConstraints = false
            brandHeader.addSubview(brandIconView)
            brandHeader.addSubview(brandLabel)
            NSLayoutConstraint.activate([
                brandIconView.leadingAnchor.constraint(equalTo: brandHeader.leadingAnchor, constant: 12),
                brandIconView.centerYAnchor.constraint(equalTo: brandHeader.centerYAnchor),
                brandIconView.widthAnchor.constraint(equalToConstant: 20),
                brandIconView.heightAnchor.constraint(equalToConstant: 20),
                brandLabel.leadingAnchor.constraint(equalTo: brandIconView.trailingAnchor, constant: 8),
                brandLabel.centerYAnchor.constraint(equalTo: brandHeader.centerYAnchor),
                brandLabel.trailingAnchor.constraint(lessThanOrEqualTo: brandHeader.trailingAnchor, constant: -8),
                brandHeader.heightAnchor.constraint(equalToConstant: 28)
            ])

            let installBtn = SidebarLaunchButton(
                title: L10n.t("sidebar.install_update", fallback: "发现新版本"),
                symbolName: "arrow.down.app",
                isUpdatePrompt: true,
                target: self,
                action: #selector(installUpdateFromSidebar)
            )
            installBtn.isHidden = true
            installUpdateButton = installBtn

            let globalOpenBtn = SidebarLaunchButton(title: L10n.t("sidebar.open_antigravity", fallback: "打开 Antigravity"), target: self, action: #selector(openAntigravity))
            launchApplicationButton = globalOpenBtn

            serviceFootnoteLabel.alignment = .left
            serviceFootnoteLabel.lineBreakMode = .byTruncatingTail
            serviceFootnoteLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            updateServiceFootnote()

            let footnoteBox = NSView()
            footnoteBox.addSubview(serviceFootnoteLabel)
            serviceFootnoteLabel.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                serviceFootnoteLabel.leadingAnchor.constraint(equalTo: footnoteBox.leadingAnchor, constant: 12),
                serviceFootnoteLabel.trailingAnchor.constraint(lessThanOrEqualTo: footnoteBox.trailingAnchor, constant: -8),
                serviceFootnoteLabel.topAnchor.constraint(equalTo: footnoteBox.topAnchor),
                serviceFootnoteLabel.bottomAnchor.constraint(equalTo: footnoteBox.bottomAnchor)
            ])

            let bottomStack = vertical([footnoteBox, installBtn, globalOpenBtn], spacing: 6)
            bottomStack.detachesHiddenViews = true
            footnoteBox.isHidden = reachable
            let sideStack = vertical([brandHeader, scroll, bottomStack], spacing: 10)
            sidebarContainer.addSubview(sideStack)
            sideStack.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                sideStack.leadingAnchor.constraint(equalTo: sidebarContainer.leadingAnchor, constant: 12),
                sideStack.trailingAnchor.constraint(equalTo: sidebarContainer.trailingAnchor, constant: -10),
                sideStack.topAnchor.constraint(equalTo: canvas.safeAreaLayoutGuide.topAnchor, constant: 14),
                sideStack.bottomAnchor.constraint(equalTo: sidebarContainer.bottomAnchor, constant: -14)
            ])
            fillWidth(brandHeader, in: sideStack)
            fillWidth(scroll, in: sideStack)
            fillWidth(bottomStack, in: sideStack)
            fillWidth(footnoteBox, in: bottomStack)
            fillWidth(installBtn, in: bottomStack)
            fillWidth(globalOpenBtn, in: bottomStack)
            syncUpdatePromptControls()
            scroll.setContentHuggingPriority(.defaultLow, for: .vertical)

            let contentRoot = ContentDepthBackdropView()
            contentRoot.translatesAutoresizingMaskIntoConstraints = false
            canvas.addSubview(contentRoot)
            let rootStack = vertical([pageHost], spacing: 0)
            contentRoot.addSubview(rootStack)
            rootStack.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                sidebarContainer.leadingAnchor.constraint(equalTo: canvas.leadingAnchor),
                sidebarContainer.topAnchor.constraint(equalTo: canvas.topAnchor),
                sidebarContainer.bottomAnchor.constraint(equalTo: canvas.bottomAnchor),
                sidebarContainer.widthAnchor.constraint(equalToConstant: 204),
                contentRoot.leadingAnchor.constraint(equalTo: sidebarContainer.trailingAnchor),
                contentRoot.trailingAnchor.constraint(equalTo: canvas.trailingAnchor),
                contentRoot.topAnchor.constraint(equalTo: canvas.topAnchor),
                contentRoot.bottomAnchor.constraint(equalTo: canvas.bottomAnchor),
                rootStack.leadingAnchor.constraint(equalTo: contentRoot.leadingAnchor),
                rootStack.trailingAnchor.constraint(equalTo: contentRoot.trailingAnchor),
                rootStack.topAnchor.constraint(equalTo: contentRoot.topAnchor),
                rootStack.bottomAnchor.constraint(equalTo: contentRoot.bottomAnchor)
            ])
            fillWidth(pageHost, in: rootStack)
            pageHost.setContentHuggingPriority(.defaultLow, for: .vertical)
            window.contentViewController = rootController
            self.window = window
            Design.applyControls(canvas)
            currentPage = min(names.count - 1, max(0, configuration.value.lastPage))
            sidebar.selectRowIndexes(IndexSet(integer: currentPage), byExtendingSelection: false)
            navigate(currentPage)
            updateNavigationAppearance()
            #if NATIVE_UI_TEST
            let restored = Assistant.headlessOffscreenUI ? false : window.setFrameUsingName("GravityBox.MainWindow.v08")
            #else
            let restored = window.setFrameUsingName("GravityBox.MainWindow.v08")
            #endif
            if window.frame.width < window.minSize.width || window.frame.height < window.minSize.height {
                var clampedFrame = window.frame
                clampedFrame.size.width = max(clampedFrame.size.width, window.minSize.width)
                clampedFrame.size.height = max(clampedFrame.size.height, window.minSize.height)
                window.setFrame(clampedFrame, display: false)
            }
            #if NATIVE_UI_TEST
            if Assistant.headlessOffscreenUI {
                window.setFrameOrigin(NSPoint(x: -24000, y: -24000))
            } else {
                let visible = NSScreen.screens.contains {
                    $0.visibleFrame.intersection(window.frame).width >= 120 &&
                    $0.visibleFrame.intersection(window.frame).height >= 100
                }
                if !restored || !visible { window.center() }
            }
            #else
            let visible = NSScreen.screens.contains {
                $0.visibleFrame.intersection(window.frame).width >= 120 &&
                $0.visibleFrame.intersection(window.frame).height >= 100
            }
            if !restored || !visible { window.center() }
            #endif
        }
        #if !NATIVE_UI_TEST
        let wasAccessory = NSApp.activationPolicy() != .regular
        if wasAccessory {
            NSApp.setActivationPolicy(.regular)
        }
        if window?.isMiniaturized == true {
            window?.deminiaturize(nil)
        }
        Design.activateApplicationForcingFront()
        window?.makeKeyAndOrderFront(nil)
        if wasAccessory {
            let ensureFrontActivation: () -> Void = { [weak self] in
                guard let self, let win = self.window, win.isVisible, !self.quitting else { return }
                if !NSApp.isActive {
                    Design.activateApplicationForcingFront()
                }
                if !win.isKeyWindow {
                    win.makeKeyAndOrderFront(nil)
                }
            }
            DispatchQueue.main.async(execute: ensureFrontActivation)
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(80), execute: ensureFrontActivation)
        }
        #endif
        configureRefreshTimer()
        if quotaRefreshTimer == nil { configureQuotaRefreshTimer() }
        refresh()
    }
    func numberOfRows(in tableView: NSTableView) -> Int { names.count }
    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        let view = SidebarRowView()
        view.navigationSelected = sidebar.selectedRow == row
        return view
    }
    func navTextColor(selected: Bool) -> NSColor {
        guard selected else { return Design.dynamicAlpha(Design.primary, 0.84) }
        return NSColor(name: nil) { app in
            app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? .white
                : Design.blue
        }
    }
    func navIconColor(selected: Bool) -> NSColor {
        guard selected else { return Design.secondary }
        return Design.activeBlue
    }
    func navSymbolName(row: Int, selected: Bool) -> String {
        let outline = ["square.grid.2x2", "person.2", "chart.bar", "chart.xyaxis.line", "gearshape", "info.circle"][row]
        let filled = ["square.grid.2x2.fill", "person.2.fill", "chart.bar.fill", "chart.xyaxis.line", "gearshape.fill", "info.circle.fill"][row]
        return selected ? filled : outline
    }
    func navSymbolWeight(row: Int, selected: Bool) -> NSFont.Weight {
        guard selected else { return .medium }
        return row == 3 ? .bold : .semibold
    }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let cell = NSTableCellView()
        let selected = sidebar.selectedRow == row
        let label = text(names[row], size: 13, weight: selected ? .semibold : .medium, color: navTextColor(selected: selected))
        cell.textField = label
        let icon = symbol(navSymbolName(row: row, selected: selected), size: 14.5, color: navIconColor(selected: selected))
        icon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 14.5, weight: navSymbolWeight(row: row, selected: selected))
        cell.imageView = icon
        let content = horizontal([icon, label], spacing: 10)
        content.alignment = .centerY
        cell.addSubview(content)
        content.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            content.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 12),
            content.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
            content.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -10)
        ])
        cell.setAccessibilityLabel(names[row])
        return cell
    }
    func tableViewSelectionDidChange(_ notification: Notification) {
        updateNavigationAppearance()
        let row = sidebar.selectedRow
        if row >= 0 { navigate(row) }
    }
    func updateNavigationAppearance() {
        let selected = sidebar.selectedRow
        if selected >= 0 && selected < names.count {
            let rowRect = sidebar.rect(ofRow: selected)
            if rowRect.width > 0 && rowRect.height > 0 {
                pillSelectionView.isHidden = false
                pillSelectionView.slide(to: rowRect, in: sidebar)
            }
        } else {
            pillSelectionView.isHidden = true
        }
        for row in names.indices {
            let isCurrent = row == selected
            (sidebar.rowView(atRow: row, makeIfNecessary: false) as? SidebarRowView)?.navigationSelected = isCurrent
            if let cell = sidebar.view(atColumn: 0, row: row, makeIfNecessary: false) as? NSTableCellView {
                cell.textField?.font = .systemFont(ofSize: 13, weight: isCurrent ? .semibold : .medium)
                cell.textField?.textColor = navTextColor(selected: isCurrent)
                if let image = cell.imageView {
                    image.image = NSImage(systemSymbolName: navSymbolName(row: row, selected: isCurrent), accessibilityDescription: nil)
                    image.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 14.5, weight: navSymbolWeight(row: row, selected: isCurrent))
                    image.contentTintColor = navIconColor(selected: isCurrent)
                }
            }
        }
    }

    func currentContentPage() -> NSView? {
        switch currentPage {
        case 1: return accountsPage?.view
        case 2: return usagePage?.view
        case 3: return insightsPage?.view
        case 4: return preferencesController?.view
        case 5: return aboutPage?.view
        default: return overview?.view
        }
    }

    func flushPendingLocalizedRebuildIfReady() {
        guard pendingLocalizedRebuildAfterMaintenance else { return }
        guard window?.activeSheetWindow == nil,
              preferencesController?.maintenanceSheet == nil,
              preferencesController?.pricingSheet == nil,
              cachePage?.busy != true else {
            return
        }
        pendingLocalizedRebuildAfterMaintenance = false
        applyLocalizedChrome()
    }

    func applyLocalizedChrome() {
        installApplicationMenu()
        if window != nil {
            let hasActiveSheet = window?.activeSheetWindow != nil
            let deferPrefsSheetRebuild = hasActiveSheet || preferencesController?.maintenanceSheet != nil || preferencesController?.pricingSheet != nil
            let deferStorageCacheRebuild = deferPrefsSheetRebuild || cachePage?.busy == true
            sidebar.setAccessibilityLabel(L10n.t("nav.accessibility", fallback: "导航"))
            sidebar.reloadData()
            if names.indices.contains(currentPage) {
                sidebar.selectRowIndexes(IndexSet(integer: currentPage), byExtendingSelection: false)
            }
            updateNavigationAppearance()
            installUpdateButton?.setDisplayTitle(L10n.t("sidebar.install_update", fallback: "发现新版本"))
            launchApplicationButton?.setDisplayTitle(L10n.t("sidebar.open_antigravity", fallback: "打开 Antigravity"))
            if hasActiveSheet {
                pendingLocalizedRebuildAfterMaintenance = true
                preferencesController?.update()
                updateSheetController?.refreshState(animatedResize: false)
            } else {
                if let usagePage {
                    usageSelectedPeriod = usagePage.selectedPeriodIndex
                    usageSelectedEnvironment = usagePage.environmentIdBeforeQuotaCycle ?? usagePage.selectedEnvironmentId
                    usageSelectedAccount = usagePage.accountIdBeforeQuotaCycle ?? usagePage.selectedAccountId
                    if let scroll = usagePage.view as? NSScrollView {
                        usageScrollOrigin = scroll.contentView.bounds.origin
                    }
                }
                if let insightsPage {
                    insightsSelectedRangeIndex = insightsPage.selectedRangeIndex
                    insightsSelectedAccount = insightsPage.selectedAccountId
                    insightsSelectedEnvironment = insightsPage.selectedEnvironmentId
                    insightsPage.annualSheet?.dismissSheet()
                }
                overview = nil
                accountsPage = nil
                usagePage = nil
                insightsPage = nil
                if !deferStorageCacheRebuild {
                    cachePage = nil
                }
                if !deferPrefsSheetRebuild {
                    pendingLocalizedRebuildAfterMaintenance = deferStorageCacheRebuild
                    preferencesController = nil
                } else {
                    pendingLocalizedRebuildAfterMaintenance = true
                    preferencesController?.update()
                }
                aboutPage = nil
                updateSheetController = nil
                navigate(currentPage, force: true)
            }
        }
        menuPanelResizeMotion?.cancel()
        menuPanelResizeMotion = nil
        menuPanelFadeMotion?.cancel()
        menuPanelFadeMotion = nil
        if isMenuPanelShown, let panel = menuPanel {
            menuPanelController = nil
            let refreshed = ensureMenuPanelController()
            attachMenuPanelContent(refreshed, to: panel)
            refreshed.panelWillOpen()
            resizeMenuPanel(to: refreshed.measuredPanelSize, animate: false)
        } else {
            menuPanelController = nil
            menuPanel?.contentView = nil
        }
        updateViews()
    }

    func cancelIdleWindowRelease() {
        idleWindowReleaseWorkItem?.cancel()
        idleWindowReleaseWorkItem = nil
    }

    /// 仅当主窗口处于隐藏且无活跃 Sheet、清理任务、年度回顾或切号事务时允许闲置卸载重型视图树。
    func canReleaseMainWindowIfIdle() -> Bool {
        guard !quitting, let win = window else { return false }
        if win.isVisible || win.isMiniaturized { return false }
        if win.activeSheetWindow != nil { return false }
        if !activeSheetControllers.isEmpty { return false }
        if insightsPage?.annualSheet != nil { return false }
        if cachePage?.busy == true { return false }
        if preferencesController?.maintenanceSheet != nil || preferencesController?.pricingSheet != nil {
            return false
        }
        if updateManager.isInstallLocked { return false }
        if accountSwitchInFlight || pendingAccountTaskId != nil { return false }
        return true
    }

    func scheduleIdleWindowRelease() {
        #if !NATIVE_UI_TEST
        cancelIdleWindowRelease()
        guard canReleaseMainWindowIfIdle() else { return }
        let delay = max(1.0, idleWindowReleaseDelaySeconds)
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.idleWindowReleaseWorkItem = nil
            _ = self.releaseMainWindowIfIdleNow()
        }
        idleWindowReleaseWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
        #endif
    }

    /// 卸载已关闭且闲置的主窗口及 6 页重型视图树，保留导航索引、筛选条件与菜单栏轻量状态。
    @discardableResult
    func releaseMainWindowIfIdleNow() -> Bool {
        cancelIdleWindowRelease()
        guard canReleaseMainWindowIfIdle(), let win = window else { return false }

        if let usagePage {
            usageSelectedPeriod = usagePage.selectedPeriodIndex
            usageSelectedEnvironment = usagePage.environmentIdBeforeQuotaCycle ?? usagePage.selectedEnvironmentId
            usageSelectedAccount = usagePage.accountIdBeforeQuotaCycle ?? usagePage.selectedAccountId
            if let scroll = usagePage.view as? NSScrollView {
                usageScrollOrigin = scroll.contentView.bounds.origin
            }
        }
        if let insightsPage {
            insightsSelectedRangeIndex = insightsPage.selectedRangeIndex
            insightsSelectedAccount = insightsPage.selectedAccountId
            insightsSelectedEnvironment = insightsPage.selectedEnvironmentId
        }
        _ = syncDashboardBootstrapAccountsFromCache()

        pillSelectionView.removeFromSuperview()
        serviceFootnoteLabel.removeFromSuperview()
        sidebar.dataSource = nil
        sidebar.delegate = nil
        sidebar = NSTableView()
        pageHost.subviews.forEach { $0.removeFromSuperview() }
        pageHost = NSView()

        overview = nil
        accountsPage = nil
        usagePage = nil
        insightsPage = nil
        cachePage = nil
        preferencesController = nil
        aboutPage = nil
        updateSheetController = nil
        let activeInsightsKey = activeInsightsBootstrapCacheKey()
        let defaultInsightsKey = defaultInsightsBootstrapCacheKey()
        cachedInsightsBootstrapReports = cachedInsightsBootstrapReports.filter {
            $0.key == activeInsightsKey || $0.key == defaultInsightsKey
        }

        win.delegate = nil
        win.contentViewController = nil
        window = nil
        PosterExportRenderer.releaseOffscreenWebViewIfIdleNow()
        return true
    }

    func selectPage(_ index: Int) {
        guard names.indices.contains(index), window?.activeSheetWindow == nil else { return }; showPanel()
        if sidebar.selectedRow == index { navigate(index) }
        else { sidebar.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false) }
        updateNavigationAppearance()
    }
    @objc func menuNavigate(_ item: NSMenuItem) { selectPage(item.tag) }
    func navigate(_ index: Int, force: Bool = false) {
        guard names.indices.contains(index) else { return }
        let navSignpost = PerformanceSignpost.begin("NavigatePage")
        defer { PerformanceSignpost.end("NavigatePage", navSignpost) }
        let hadContent = !pageHost.subviews.isEmpty
        if index == currentPage && hadContent && !force { return }
        let previousPage = currentPage
        if let usagePage {
            usageSelectedPeriod = usagePage.selectedPeriodIndex
            usageSelectedEnvironment = usagePage.environmentIdBeforeQuotaCycle ?? usagePage.selectedEnvironmentId
            usageSelectedAccount = usagePage.accountIdBeforeQuotaCycle ?? usagePage.selectedAccountId
            if let scroll = usagePage.view as? NSScrollView { usageScrollOrigin = scroll.contentView.bounds.origin }
        }
        if let insightsPage {
            insightsSelectedRangeIndex = insightsPage.selectedRangeIndex
            insightsSelectedAccount = insightsPage.selectedAccountId
            insightsSelectedEnvironment = insightsPage.selectedEnvironmentId
        }
        _ = syncDashboardBootstrapAccountsFromCache()
        currentPage = index
        if configuration.value.lastPage != index {
            configuration.value.lastPage = index
            scheduleConfigurationSave()
        }
        let content: NSView
        let isNewPage: Bool
        switch index {
        case 1:
            isNewPage = accountsPage == nil
            let page = accountsPage ?? AccountsPage(app: self)
            accountsPage = page
            if !isNewPage { page.update() }
            content = page.view
        case 2:
            isNewPage = usagePage == nil
            let page = usagePage ?? UsagePage(app: self)
            usagePage = page
            if !isNewPage { page.update() }
            content = page.view
        case 3:
            isNewPage = insightsPage == nil
            let page = insightsPage ?? InsightsPage(app: self)
            insightsPage = page
            if !isNewPage { page.update() }
            content = page.view
        case 4:
            isNewPage = preferencesController == nil
            let page = preferencesController ?? PreferencesController(app: self)
            preferencesController = page
            page.update()
            content = page.view
        case 5:
            isNewPage = aboutPage == nil
            let page = aboutPage ?? AboutPage(app: self)
            aboutPage = page
            page.update()
            content = page.view
        default:
            isNewPage = overview == nil
            let page = overview ?? DashboardPage(app: self)
            overview = page
            if !isNewPage { page.update() }
            content = page.view
        }
        let oldViews = pageHost.subviews.filter { $0 !== content }
        let animateFade = hadContent && Design.shouldAnimate(in: pageHost)
        if !animateFade {
            for oldView in oldViews {
                oldView.layer?.removeAllAnimations()
                oldView.removeFromSuperview()
                oldView.alphaValue = 1.0
            }
        }
        content.layer?.removeAllAnimations()
        content.wantsLayer = true
        if content.superview !== pageHost {
            pageHost.addSubview(content)
            pin(content, to: pageHost)
        } else {
            pageHost.addSubview(content)
        }
        if isNewPage { Design.applyControls(content) }
        pageHost.layoutSubtreeIfNeeded()
        window?.makeFirstResponder(sidebar); window?.title = "GravityBox"; updateViews()
        if animateFade {
            let offsetY: CGFloat = index > previousPage ? -6.0 : 6.0
            content.alphaValue = 0.0
            content.layer?.transform = CATransform3DMakeTranslation(0, offsetY, 0)
            for oldView in oldViews {
                oldView.layer?.removeAllAnimations()
                oldView.wantsLayer = true
            }
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.22
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                content.animator().alphaValue = 1.0
                content.layer?.transform = CATransform3DIdentity
                for oldView in oldViews {
                    oldView.animator().alphaValue = 0.0
                }
            }, completionHandler: { [weak self] in
                guard let self else { return }
                content.layer?.transform = CATransform3DIdentity
                let active = self.currentContentPage()
                for oldView in oldViews {
                    if oldView !== active && oldView.superview === self.pageHost {
                        oldView.removeFromSuperview()
                        oldView.alphaValue = 1.0
                        oldView.layer?.transform = CATransform3DIdentity
                    }
                }
            })
        } else {
            content.alphaValue = 1.0
            content.layer?.transform = CATransform3DIdentity
        }
    }
}
