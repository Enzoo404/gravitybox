import Cocoa

/// 纯逻辑配额满额等效估算引擎：根据当前配额池消耗比例与本机/SSH 账本按池反推 100% 满额等效 API 价值与 Token。

/// 2×2 双轨平衡布局官方额度估算弹窗（只读账本聚合，打开不触发任何后台配额请求）。
final class QuotaEquivalenceSheetController: NSObject, NSWindowDelegate, NSPopoverDelegate {
    enum RulesSection: Equatable {
        case formula
        case tiers
        case cache
    }

    static let sheetWidth: CGFloat = 640

    weak var app: Assistant?
    let sheet = SheetWindow(
        contentRect: NSRect(x: 0, y: 0, width: QuotaEquivalenceSheetController.sheetWidth, height: 472),
        styleMask: [.titled],
        backing: .buffered,
        defer: false
    )

    var cycleOptions: [UsageQuotaCycleOption]
    var targetAccountId: String?
    var accountDisplayName: String
    var accountEmail: String
    var subscriptionTier: String?
    var estimatesById: [String: QuotaEquivalenceCalculator.PoolEstimate] = [:]
    var loadingOptionIds = Set<String>()
    var rulesPopover: NSPopover?
    var activeRulesSection: RulesSection?
    weak var lastPopoverAnchor: NSView?
    weak var lastClosedAnchor: NSView?
    var lastClosedAt: TimeInterval = 0

    var onInspectCycle: ((UsageQuotaCycleOption) -> Void)?
    var onRequestRefreshQuota: (() -> Void)?
    var onRebuildForLocaleChange: (() -> [UsageQuotaCycleOption]?)?
    var onDismiss: (() -> Void)?

    let titleLabel = text(L10n.t("usage.quota_est.title"), size: 16, weight: .semibold, color: Design.primary, wrap: false)
    let subtitleLabel = text("", size: 11, weight: .regular, color: Design.secondary, wrap: false)
    let tierBadge = TierBadge("", scale: .compact)
    let infoButton = DesignButton(title: "", target: nil, action: #selector(infoButtonClicked(_:)))
    let errorBannerBox = DesignCardBox()
    let errorBannerLabel = text("", size: 11, weight: .medium, color: accessibleWarningColor(), wrap: true)
    let gridScroll = SheetFeatheredScrollView(topFadeHeight: 12.0, bottomFadeHeight: 16.0, rampDistance: 12.0)
    let gridDoc = TopAlignedDocument()
    let gridStack = NSStackView()
    let footnoteLabel = text(L10n.t("usage.quota_est.footnote"), size: 11, weight: .regular, color: Design.secondary, wrap: true)
    let refreshQuotaBtn = DesignButton(title: L10n.t("usage.quota_est.refresh_quota"), target: nil, action: #selector(requestRefreshQuota))
    let doneBtn = button(L10n.t("pricing_sheet.done", fallback: "完成"), target: nil, action: #selector(closeSheet))

    var quotaRefreshErrorMessage: String?
    var preferredMaxHeight: CGFloat = 720
    var gridScrollHeightConstraint: NSLayoutConstraint?
    var loadGeneration: Int = 0
    var quotaRefreshInFlight = false
    var wasReachable = true
    var privacyObserver: NSObjectProtocol?
    var languageObserver: NSObjectProtocol?
    var isClosed = false

    static let amberAccent = Design.color(0xD97706, 0xF59E0B)
    static let neutralTrackTint = Design.dynamicAlpha(Design.secondary, 0.44, 0.40)
    static let mutedCardSurface = Design.subcard
    static let mutedCardBorder = Design.dynamicAlpha(Design.primary, 0.068, 0.065)

    init(
        app: Assistant,
        cycleOptions: [UsageQuotaCycleOption],
        targetAccountId: String?,
        accountDisplayName: String,
        accountEmail: String,
        subscriptionTier: String?,
        onInspectCycle: ((UsageQuotaCycleOption) -> Void)? = nil,
        onRequestRefreshQuota: (() -> Void)? = nil,
        onRebuildForLocaleChange: (() -> [UsageQuotaCycleOption]?)? = nil
    ) {
        self.app = app
        self.cycleOptions = cycleOptions
        self.targetAccountId = targetAccountId
        self.accountDisplayName = accountDisplayName
        self.accountEmail = accountEmail
        self.subscriptionTier = subscriptionTier
        self.onInspectCycle = onInspectCycle
        self.onRequestRefreshQuota = onRequestRefreshQuota
        self.onRebuildForLocaleChange = onRebuildForLocaleChange
        super.init()

        sheet.title = L10n.t("usage.quota_est.title")
        sheet.isReleasedWhenClosed = false
        sheet.backgroundColor = .clear
        sheet.isOpaque = false
        sheet.delegate = self
        sheet.onCancelOperation = { [weak self] in
            guard let self else { return }
            if self.rulesPopover != nil {
                self.dismissRulesPopover(restoreFocus: true)
                return
            }
            self.closeSheet()
        }
        sheet.minSize = NSSize(width: Self.sheetWidth, height: 300)
        sheet.maxSize = NSSize(width: Self.sheetWidth, height: 760)
        sheet.contentMinSize = NSSize(width: Self.sheetWidth, height: 300)
        sheet.contentMaxSize = NSSize(width: Self.sheetWidth, height: 760)

        let surface = SheetVisualEffectView()
        sheet.contentView = surface

        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentHuggingPriority(.required, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        subtitleLabel.lineBreakMode = .byTruncatingMiddle
        subtitleLabel.maximumNumberOfLines = 1
        subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let titleRow = horizontal([titleLabel, tierBadge], spacing: 7)
        titleRow.alignment = .centerY
        titleRow.detachesHiddenViews = true
        titleRow.setHuggingPriority(.required, for: .horizontal)
        titleRow.setContentHuggingPriority(.required, for: .horizontal)

        let headerLeftCol = vertical([titleRow, subtitleLabel], spacing: 3)
        headerLeftCol.alignment = .leading
        headerLeftCol.setContentHuggingPriority(.defaultLow, for: .horizontal)
        headerLeftCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        headerLeftCol.setContentHuggingPriority(.required, for: .vertical)
        headerLeftCol.setContentCompressionResistancePriority(.required, for: .vertical)
        fillWidth(subtitleLabel, in: headerLeftCol)

        infoButton.target = self
        infoButton.isQuietAccessory = true
        infoButton.preferredIconButtonSize = 24
        infoButton.controlSize = .small
        infoButton.imagePosition = .imageOnly
        let infoImg = NSImage(systemSymbolName: "info.circle", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 14, weight: .regular))
        infoImg?.isTemplate = true
        infoButton.image = infoImg
        infoButton.identifier = NSUserInterfaceItemIdentifier("quota-est-info-btn")
        infoButton.setAccessibilityLabel(L10n.t("usage.quota_est.info_a11y"))
        infoButton.setContentHuggingPriority(.required, for: .horizontal)
        infoButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        let headerRow = horizontal([headerLeftCol, flexibleSpace(), infoButton], spacing: 12)
        headerRow.alignment = .top
        headerRow.setContentHuggingPriority(.required, for: .vertical)
        headerRow.setContentCompressionResistancePriority(.required, for: .vertical)

        gridStack.orientation = .vertical
        gridStack.alignment = .leading
        gridStack.spacing = 10
        gridStack.detachesHiddenViews = true
        gridStack.translatesAutoresizingMaskIntoConstraints = false
        gridStack.setContentHuggingPriority(.required, for: .vertical)
        gridStack.setContentCompressionResistancePriority(.required, for: .vertical)
        gridStack.identifier = NSUserInterfaceItemIdentifier("quota-est-grid")

        gridScroll.drawsBackground = false
        gridScroll.borderType = .noBorder
        gridScroll.hasVerticalScroller = true
        gridScroll.hasHorizontalScroller = false
        gridScroll.autohidesScrollers = true
        gridScroll.automaticallyAdjustsContentInsets = false
        gridScroll.translatesAutoresizingMaskIntoConstraints = false
        gridScroll.identifier = NSUserInterfaceItemIdentifier("quota-est-scroll")
        gridDoc.frame = NSRect(x: 0, y: 0, width: max(200, Self.sheetWidth - 48), height: 240)
        gridDoc.translatesAutoresizingMaskIntoConstraints = true
        gridDoc.autoresizingMask = [.width]
        gridDoc.addSubview(gridStack)
        NSLayoutConstraint.activate([
            gridStack.leadingAnchor.constraint(equalTo: gridDoc.leadingAnchor),
            gridStack.trailingAnchor.constraint(equalTo: gridDoc.trailingAnchor),
            gridStack.topAnchor.constraint(equalTo: gridDoc.topAnchor)
        ])
        gridScroll.documentView = gridDoc
        gridScroll.setContentHuggingPriority(.defaultLow, for: .vertical)
        gridScroll.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        let scrollHeight = gridScroll.heightAnchor.constraint(equalToConstant: 240)
        scrollHeight.priority = NSLayoutConstraint.Priority(950)
        scrollHeight.isActive = true
        self.gridScrollHeightConstraint = scrollHeight

        footnoteLabel.maximumNumberOfLines = 3
        footnoteLabel.lineBreakMode = .byWordWrapping
        footnoteLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        footnoteLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        footnoteLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        refreshQuotaBtn.target = self
        refreshQuotaBtn.identifier = NSUserInterfaceItemIdentifier("quota-est-refresh-btn")
        refreshQuotaBtn.setContentHuggingPriority(.required, for: .horizontal)
        refreshQuotaBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        doneBtn.target = self
        doneBtn.bezelColor = Design.blue
        doneBtn.keyEquivalent = "\r"
        doneBtn.identifier = NSUserInterfaceItemIdentifier("quota-est-done-btn")
        doneBtn.setContentHuggingPriority(.required, for: .horizontal)
        doneBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        let buttonGroup = horizontal([refreshQuotaBtn, doneBtn], spacing: 8)
        buttonGroup.alignment = .centerY
        buttonGroup.setHuggingPriority(.required, for: .horizontal)
        buttonGroup.setHuggingPriority(.required, for: .vertical)
        buttonGroup.setContentHuggingPriority(.required, for: .horizontal)
        buttonGroup.setContentCompressionResistancePriority(.required, for: .horizontal)

        let footerSpacer = flexibleSpace()
        footerSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let footerRow = horizontal([footnoteLabel, footerSpacer, buttonGroup], spacing: 14)
        footerRow.alignment = .centerY
        footerRow.setContentHuggingPriority(.required, for: .vertical)
        footerRow.setContentCompressionResistancePriority(.required, for: .vertical)

        let flexGap = NSView()
        flexGap.translatesAutoresizingMaskIntoConstraints = false
        flexGap.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .vertical)
        flexGap.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .vertical)
        let collapseFlexGap = flexGap.heightAnchor.constraint(equalToConstant: 0)
        collapseFlexGap.priority = NSLayoutConstraint.Priority(210)
        collapseFlexGap.isActive = true

        let errIcon = symbol("exclamationmark.triangle.fill", size: 11.5, color: accessibleWarningColor())
        errIcon.setContentHuggingPriority(.required, for: .horizontal)
        errIcon.setContentCompressionResistancePriority(.required, for: .horizontal)
        errorBannerLabel.maximumNumberOfLines = 2
        errorBannerLabel.lineBreakMode = .byWordWrapping
        errorBannerLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let errRow = horizontal([errIcon, errorBannerLabel], spacing: 7)
        errRow.alignment = .centerY
        errorBannerBox.boxType = .custom
        errorBannerBox.cornerRadius = 8
        errorBannerBox.borderWidth = 0.75
        errorBannerBox.borderColor = Design.dynamicAlpha(Self.amberAccent, 0.28, 0.36)
        errorBannerBox.fillColor = Design.dynamicAlpha(Self.amberAccent, 0.08, 0.14)
        errorBannerBox.enablesHoverHighlight = false
        errorBannerBox.contentViewMargins = .zero
        errorBannerBox.identifier = NSUserInterfaceItemIdentifier("quota-est-error-banner")
        errorBannerBox.addSubview(errRow)
        errRow.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            errRow.leadingAnchor.constraint(equalTo: errorBannerBox.leadingAnchor, constant: 10),
            errRow.trailingAnchor.constraint(equalTo: errorBannerBox.trailingAnchor, constant: -10),
            errRow.topAnchor.constraint(equalTo: errorBannerBox.topAnchor, constant: 7),
            errRow.bottomAnchor.constraint(equalTo: errorBannerBox.bottomAnchor, constant: -7)
        ])
        errorBannerBox.isHidden = true

        let footerSep = divider()
        let root = vertical([headerRow, errorBannerBox, gridScroll, flexGap, footerSep, footerRow], spacing: 12)
        root.detachesHiddenViews = true
        root.setCustomSpacing(10, after: errorBannerBox)
        root.setCustomSpacing(0, after: gridScroll)
        root.setCustomSpacing(12, after: flexGap)
        root.setCustomSpacing(11, after: footerSep)
        for child in root.arrangedSubviews { fillWidth(child, in: root) }

        let content = fixedPage(root)
        surface.addSubview(content)
        pin(content, to: surface)
        Design.applyControls(surface)

        syncHeaderChrome()
        rebuildGrid()
        registerObservers()
    }

    func registerObservers() {
        if privacyObserver == nil {
            privacyObserver = NotificationCenter.default.addObserver(
                forName: Assistant.privacyMaskDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.syncPrivacyMaskUI(animated: true)
            }
        }
        if languageObserver == nil {
            languageObserver = NotificationCenter.default.addObserver(
                forName: L10n.didChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.syncLocalizedChrome()
            }
        }
    }

    func unregisterObservers() {
        if let privacyObserver {
            NotificationCenter.default.removeObserver(privacyObserver)
            self.privacyObserver = nil
        }
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
            self.languageObserver = nil
        }
    }

    deinit {
        unregisterObservers()
    }

    func show(in parent: NSWindow, onDismiss: (() -> Void)? = nil) {
        guard let app else { return }
        isClosed = false
        wasReachable = app.reachable
        registerObservers()
        self.onDismiss = onDismiss
        let parentContentHeight = parent.contentLayoutRect.height > 100
            ? parent.contentLayoutRect.height
            : parent.frame.height
        preferredMaxHeight = min(720, max(420, floor(parentContentHeight) - 28))
        syncHeaderChrome()
        beginLoading()
        syncPreferredHeight(maxHeight: preferredMaxHeight)
        gridScroll.contentView.scroll(to: .zero)
        gridScroll.reflectScrolledClipView(gridScroll.contentView)
        if sheet.sheetParent == nil {
            app.presentRetainedSheet(controller: self, sheet: sheet, in: parent) { [weak self] _ in
                guard let self else { return }
                self.isClosed = true
                self.unregisterObservers()
                self.dismissRulesPopover()
                let cb = self.onDismiss
                self.onDismiss = nil
                cb?()
            }
        }
        sheet.makeFirstResponder(nil)
    }

    func reload(
        cycleOptions: [UsageQuotaCycleOption],
        targetAccountId: String?,
        accountDisplayName: String,
        accountEmail: String,
        subscriptionTier: String?
    ) {
        guard !isClosed else { return }
        dismissRulesPopover()
        self.cycleOptions = cycleOptions
        self.targetAccountId = targetAccountId
        self.accountDisplayName = accountDisplayName
        self.accountEmail = accountEmail
        self.subscriptionTier = subscriptionTier
        syncHeaderChrome()
        beginLoading()
    }

    func setQuotaRefreshing(_ refreshing: Bool) {
        guard !isClosed else { return }
        quotaRefreshInFlight = refreshing
        if refreshing {
            setQuotaRefreshError(nil)
        }
        refreshQuotaBtn.isEnabled = !refreshing && (app?.reachable ?? false)
    }

    func setQuotaRefreshError(_ error: String?) {
        guard !isClosed else { return }
        let trimmed = (error ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        quotaRefreshErrorMessage = trimmed.isEmpty ? nil : trimmed
        syncErrorBanner()
        syncPreferredHeight()
    }

    func syncErrorBanner() {
        guard !isClosed, let rawErr = quotaRefreshErrorMessage, !rawErr.isEmpty else {
            errorBannerLabel.stringValue = ""
            errorBannerBox.isHidden = true
            return
        }
        let safeErr = app?.maskSensitiveText(rawErr)
            ?? AccountIdentity.maskEmailsInText(rawErr, knownEmails: [], masked: AccountIdentity.isPrivacyMaskEnabled)
        errorBannerLabel.stringValue = L10n.t("usage.quota_est.quota_refresh_failed", ["error": safeErr])
        errorBannerLabel.textColor = accessibleWarningColor()
        errorBannerBox.isHidden = false
    }

    func syncPrivacyMaskUI(animated: Bool = false) {
        guard !isClosed, app != nil else { return }
        if animated {
            applyPrivacyFadeTransition(to: [subtitleLabel])
        }
        syncHeaderChrome()
        syncErrorBanner()
    }

    func syncPreferredHeight(maxHeight: CGFloat? = nil) {
        guard let surface = sheet.contentView else { return }
        if let maxHeight {
            preferredMaxHeight = max(300, min(760, maxHeight))
        }
        let ceiling = preferredMaxHeight
        gridScrollHeightConstraint?.constant = 0
        surface.layoutSubtreeIfNeeded()
        let chromeHeight = ceil(surface.fittingSize.height)
        let targetGridWidth = max(200, gridScroll.contentView.bounds.width > 1 ? gridScroll.contentView.bounds.width : (Self.sheetWidth - 48))
        gridDoc.frame = NSRect(x: 0, y: 0, width: targetGridWidth, height: max(120, gridDoc.frame.height))
        gridDoc.layoutSubtreeIfNeeded()
        let desiredGridHeight = max(120, ceil(gridStack.fittingSize.height))
        let availableGridHeight = max(120, ceiling - chromeHeight)
        let scrollH = min(desiredGridHeight, availableGridHeight)
        gridScrollHeightConstraint?.constant = scrollH
        gridDoc.frame = NSRect(x: 0, y: 0, width: targetGridWidth, height: max(desiredGridHeight, scrollH))
        surface.layoutSubtreeIfNeeded()
        let fit = surface.fittingSize
        let targetH = max(300, min(ceiling, ceil(fit.height)))
        sheet.setContentSize(NSSize(width: Self.sheetWidth, height: targetH))
        surface.layoutSubtreeIfNeeded()
        let finalGridWidth = max(200, gridScroll.contentView.bounds.width > 1 ? gridScroll.contentView.bounds.width : targetGridWidth)
        let finalDocHeight = max(desiredGridHeight, scrollH)
        if abs(gridDoc.frame.width - finalGridWidth) > 0.5 || abs(gridDoc.frame.height - finalDocHeight) > 0.5 {
            gridDoc.frame = NSRect(x: 0, y: 0, width: finalGridWidth, height: finalDocHeight)
            gridDoc.layoutSubtreeIfNeeded()
        }
    }

    /// 供测试或离线预览直接注入已计算好的池估算结果。
    func applyEvaluatedModelsByRange(_ modelsByRange: [String: [[String: Any]]], failedRangeKeys: Set<String> = []) {
        loadGeneration &+= 1
        loadingOptionIds.removeAll()
        estimatesById.removeAll()
        for opt in cycleOptions {
            if let s = opt.startSec, let e = opt.endExclusiveSec, e > s {
                let key = "\(s):\(e)"
                let failed = failedRangeKeys.contains(key)
                estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(
                    option: opt,
                    models: failed ? [] : (modelsByRange[key] ?? []),
                    ledgerFailed: failed
                )
            } else {
                estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(option: opt, models: [])
            }
        }
        rebuildGrid()
        syncPreferredHeight()
    }

    func beginLoading() {
        guard !isClosed, let app else { return }
        loadGeneration &+= 1
        let gen = loadGeneration
        estimatesById.removeAll()
        loadingOptionIds.removeAll()

        var rangeBuckets: [String: (startSec: Int, endExclusiveSec: Int, accountId: String, options: [UsageQuotaCycleOption])] = [:]
        var orderedRangeKeys: [String] = []

        for opt in cycleOptions {
            if QuotaEquivalenceCalculator.needsLedgerQuery(for: opt),
               let s = opt.startSec,
               let e = opt.endExclusiveSec,
               e > s {
                let rawAcc = (opt.targetAccountId ?? targetAccountId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if rawAcc.isEmpty && app.cachedAccounts.count > 1 {
                    estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(
                        option: opt,
                        models: [],
                        forceUnavailable: true
                    )
                    continue
                }
                if !app.reachable {
                    estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(
                        option: opt,
                        models: [],
                        ledgerFailed: true
                    )
                    continue
                }
                let accId = rawAcc.isEmpty ? "all" : rawAcc
                let key = "\(s):\(e):\(accId)"
                loadingOptionIds.insert(opt.id)
                if var bucket = rangeBuckets[key] {
                    bucket.options.append(opt)
                    rangeBuckets[key] = bucket
                } else {
                    rangeBuckets[key] = (s, e, accId, [opt])
                    orderedRangeKeys.append(key)
                }
            } else {
                estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(option: opt, models: [])
            }
        }

        rebuildGrid()
        syncPreferredHeight()

        guard !orderedRangeKeys.isEmpty else { return }

        var remaining = orderedRangeKeys.count
        var modelsByKey: [String: [[String: Any]]] = [:]

        for key in orderedRangeKeys {
            guard let bucket = rangeBuckets[key] else { continue }
            var req: [String: Any] = [
                "command": "usage_summary",
                "period": "custom",
                "startSec": bucket.startSec,
                "endExclusiveSec": bucket.endExclusiveSec,
                "customStartSec": bucket.startSec,
                "customEndExclusiveSec": bucket.endExclusiveSec,
                "environmentId": "all",
                "accountId": bucket.accountId
            ]
            if bucket.accountId == "all" {
                req["accountId"] = "all"
            }
            app.bridge.send(req) { [weak self] result in
                let finishOnMain = {
                    guard let self, !self.isClosed, self.loadGeneration == gen else { return }
                    let models: [[String: Any]]
                    let ledgerFailed: Bool
                    if case .success(let payload) = result {
                        models = (payload["byModel"] as? [[String: Any]])
                            ?? (payload["models"] as? [[String: Any]])
                            ?? []
                        ledgerFailed = false
                    } else {
                        models = []
                        ledgerFailed = true
                    }
                    modelsByKey[key] = models
                    for opt in bucket.options {
                        self.loadingOptionIds.remove(opt.id)
                        self.estimatesById[opt.id] = QuotaEquivalenceCalculator.evaluate(
                            option: opt,
                            models: models,
                            ledgerFailed: ledgerFailed
                        )
                    }
                    remaining -= 1
                    if remaining <= 0 || self.loadingOptionIds.isEmpty {
                        self.rebuildGrid()
                        self.syncPreferredHeight()
                    }
                }
                if Thread.isMainThread {
                    finishOnMain()
                } else {
                    DispatchQueue.main.async(execute: finishOnMain)
                }
            }
        }
    }

    func syncHeaderChrome() {
        guard !isClosed, let app else { return }
        let masked = AccountIdentity.isPrivacyMaskEnabled

        let normalizedTier = AccountIdentity.normalizeTier(subscriptionTier)
        if normalizedTier.isEmpty {
            tierBadge.isHidden = true
        } else {
            tierBadge.title = normalizedTier
            tierBadge.isHidden = false
        }

        let targetText = AccountIdentity.displayTarget(
            name: accountDisplayName,
            email: accountEmail,
            masked: masked,
            isEnglish: L10n.shared.isEnglish
        )
        let accountLabel = targetText.isEmpty ? L10n.t("usage.quota_est.no_account") : targetText
        subtitleLabel.stringValue = "\(accountLabel) · \(L10n.t("usage.quota_est.scope_note"))"
        refreshQuotaBtn.isEnabled = !quotaRefreshInFlight && app.reachable
    }

    func localizedPoolTitle(for option: UsageQuotaCycleOption) -> String {
        let is5h = (option.window == "5h")
        if !option.familyTitle.isEmpty {
            return L10n.t(
                is5h ? "usage.quota_est.card_title_5h" : "usage.quota_est.card_title_weekly",
                ["family": option.familyTitle]
            )
        }
        if !option.familyKey.isEmpty && option.familyKey != "all" {
            return L10n.t(
                is5h ? "usage.quota_est.card_title_5h" : "usage.quota_est.card_title_weekly",
                ["family": option.familyKey]
            )
        }
        return L10n.t(is5h ? "usage.custom.cycle.5h" : "usage.custom.cycle.weekly")
    }

    func localizedInactiveMetaText(for option: UsageQuotaCycleOption, status: QuotaEquivalenceCalculator.Status) -> String {
        if option.isExpired {
            return L10n.t("usage.custom.cycle.expired_badge")
        }
        if status == .idle || option.isIdle {
            return L10n.t("usage.custom.cycle.idle_badge")
        }
        if status == .unavailable || (!option.isAvailable && !option.isIdle && !option.isExpired) {
            return L10n.t("usage.custom.cycle.unavailable_badge")
        }
        return option.metaText.isEmpty ? L10n.t("usage.quota_est.badge.unavailable") : option.metaText
    }

    func syncLocalizedChrome() {
        guard !isClosed, app != nil else { return }
        dismissRulesPopover()
        let localizedTitle = L10n.t("usage.quota_est.title")
        sheet.title = localizedTitle
        titleLabel.stringValue = localizedTitle
        infoButton.setAccessibilityLabel(L10n.t("usage.quota_est.info_a11y"))
        footnoteLabel.stringValue = L10n.t("usage.quota_est.footnote")
        refreshQuotaBtn.title = L10n.t("usage.quota_est.refresh_quota")
        refreshQuotaBtn.setAccessibilityLabel(refreshQuotaBtn.title)
        refreshQuotaBtn.invalidateIntrinsicContentSize()
        doneBtn.title = L10n.t("pricing_sheet.done", fallback: "完成")
        doneBtn.setAccessibilityLabel(doneBtn.title)
        doneBtn.invalidateIntrinsicContentSize()
        if let rebuilt = onRebuildForLocaleChange?(), rebuilt.count == cycleOptions.count {
            let previousEstimates = estimatesById
            var remappedEstimates: [String: QuotaEquivalenceCalculator.PoolEstimate] = [:]
            for newOpt in rebuilt {
                if let prev = previousEstimates[newOpt.id] {
                    remappedEstimates[newOpt.id] = QuotaEquivalenceCalculator.PoolEstimate(
                        option: newOpt,
                        status: prev.status,
                        usedPct: prev.usedPct,
                        remainingPct: prev.remainingPct,
                        poolTokens: prev.poolTokens,
                        poolInputTokens: prev.poolInputTokens,
                        poolCacheReadTokens: prev.poolCacheReadTokens,
                        poolUsd: prev.poolUsd,
                        impliedFullTokens: prev.impliedFullTokens,
                        impliedFullUsd: prev.impliedFullUsd,
                        cacheRatePct: prev.cacheRatePct,
                        isRough: prev.isRough,
                        isPartialPricing: prev.isPartialPricing,
                        isUnpriced: prev.isUnpriced
                    )
                }
            }
            cycleOptions = rebuilt
            estimatesById = remappedEstimates
        }
        syncHeaderChrome()
        syncErrorBanner()
        rebuildGrid()
        syncPreferredHeight()
    }

    // MARK: - Rules Explanation Popover
    func openRulesPopover(highlight: RulesSection? = nil, relativeTo anchor: NSView? = nil) {
        guard !isClosed else { return }
        let targetAnchor = anchor ?? infoButton
        dismissRulesPopover()

        let contentView = makeRulesPopoverContentView(highlight: highlight)
        Design.applyControls(contentView)
        contentView.layoutSubtreeIfNeeded()

        let vc = NSViewController()
        vc.view = contentView

        let pop = NSPopover()
        pop.contentViewController = vc
        pop.behavior = .transient
        pop.animates = Design.shouldAnimate(in: targetAnchor)
        pop.delegate = self

        rulesPopover = pop
        activeRulesSection = highlight
        lastPopoverAnchor = targetAnchor
        infoButton.contentTintColor = Design.blue

        #if NATIVE_UI_TEST
        let allowPopoverDisplay = !Assistant.headlessOffscreenUI
        #else
        let allowPopoverDisplay = true
        #endif
        if allowPopoverDisplay,
           let hostWindow = targetAnchor.window,
           hostWindow.isVisible,
           targetAnchor.bounds.width > 0,
           targetAnchor.bounds.height > 0 {
            pop.show(relativeTo: targetAnchor.bounds, of: targetAnchor, preferredEdge: .maxY)
        }
    }

    func dismissRulesPopover(restoreFocus: Bool = false) {
        let existing = rulesPopover
        let anchorToRestore = lastPopoverAnchor
        rulesPopover = nil
        activeRulesSection = nil
        lastPopoverAnchor = nil
        lastClosedAnchor = nil
        lastClosedAt = 0
        infoButton.contentTintColor = nil
        if let existing, existing.isShown {
            existing.performClose(nil)
        }
        if restoreFocus, let anchor = anchorToRestore, let win = anchor.window {
            win.makeFirstResponder(anchor)
        }
    }
}
