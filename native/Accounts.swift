import Cocoa

/// Lightweight micro-badge indicating the currently active local account when SSH hosts are present.
final class LocalActiveMicroBadge: NSView {
    override var allowsVibrancy: Bool { false }
    let iconView = NSImageView()
    let label = text("", size: 10.5, weight: .semibold)

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        let img = NSImage(systemSymbolName: "laptopcomputer", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10.5, weight: .medium))
        img?.isTemplate = true
        iconView.image = img
        iconView.setAccessibilityElement(false)
        iconView.translatesAutoresizingMaskIntoConstraints = false

        label.setAccessibilityElement(false)
        label.font = .systemFont(ofSize: 10.5, weight: .semibold)
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        label.translatesAutoresizingMaskIntoConstraints = false

        addSubview(iconView)
        addSubview(label)
        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: 19),
            iconView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 6),
            iconView.centerYAnchor.constraint(equalTo: centerYAnchor),
            iconView.widthAnchor.constraint(equalToConstant: 12),
            iconView.heightAnchor.constraint(equalToConstant: 11),
            label.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 3.5),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6.5),
            label.centerYAnchor.constraint(equalTo: centerYAnchor)
        ])
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
        refreshTitleAndColors()
    }

    required init?(coder: NSCoder) { fatalError() }

    static let tintColor = Design.color(0x1262D6, 0x6EB5FF)
    static let fillColor = Design.dynamicAlpha(Design.blue, 0.095, 0.16)
    static let strokeColor = Design.dynamicAlpha(Design.blue, 0.22, 0.32)

    func refreshTitleAndColors() {
        let title = L10n.t("ssh.presence.active_locally", fallback: "本机使用中")
        if label.stringValue != title {
            label.stringValue = title
            invalidateIntrinsicContentSize()
        }
        setAccessibilityLabel(title)
        iconView.contentTintColor = Self.tintColor
        label.textColor = Self.tintColor
    }

    override var intrinsicContentSize: NSSize {
        NSSize(width: 6.0 + 12.0 + 3.5 + ceil(label.intrinsicContentSize.width) + 6.5, height: 19)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshTitleAndColors()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 2 && bounds.height > 2 else { return }
        let outerRect = bounds.insetBy(dx: 0.25, dy: 0.25)
        let path = NSBezierPath(roundedRect: outerRect, xRadius: 5.25, yRadius: 5.25)
        Self.fillColor.setFill()
        path.fill()
        Self.strokeColor.setStroke()
        path.lineWidth = 0.5
        path.stroke()
    }
}

final class AccountsPage: NSObject {
    var policySheet: AccountPolicySheet?
    var addAccountSheet: AddAccountSheet?
    var syncRenameSheetReachability: (() -> Void)?
    weak var emptyStateAddButton: NSButton?
    var rollbackInFlight = false
    unowned let app: Assistant
    let view: NSView

    let autoSwitchToggle = DesignSwitch()
    let autoSwitchBadgeBox = GlassTintedIconBox()
    let autoSwitchBadgeIcon = symbol("arrow.left.arrow.right", size: 13.5, color: Design.blue)
    let autoSwitchStatusBadge = pillBadge(L10n.t("accounts.smart_switch.disabled"), color: Design.inactivePill)
    let policySubtitleLabel = text("", size: 11, color: Design.secondary, wrap: true)
    let configButton = button(L10n.t("accounts.smart_switch.config_btn"), target: nil, action: #selector(showPolicySettings))
    let privacyEyeButton = makePrivacyEyeButton(target: nil, action: #selector(togglePrivacyMask), symbolSize: 14, buttonSize: 26)
    let toggleCollapseAllButton = button(L10n.t("accounts.collapse_all"), target: nil, action: #selector(toggleCollapseAllAccounts))
    let manageAccountsButton = button(L10n.t("accounts.manage_btn", fallback: "管理账号…"), target: nil, action: #selector(addAccount))
    let policyBox: NSBox
    let recommendationDivider = divider()
    let localSectionTitleLabel = text(
        L10n.t("accounts.ssh.local_section_title", fallback: "本机已保存账号"),
        size: 13.5,
        weight: .semibold,
        color: .labelColor
    )
    let localSectionMetaLabel = text("", size: 11.5, color: Design.secondary)
    let localSectionHeaderRow: NSStackView
    let cardsStack = NSStackView()
    let remoteSectionStack = NSStackView()
    let remoteSectionTitleLabel = text(
        L10n.t("accounts.ssh.remote_section_header", fallback: "远端 SSH 活跃账号"),
        size: 13.5,
        weight: .semibold,
        color: .labelColor
    )
    let remoteSectionMetaLabel = text("", size: 11.5, color: Design.secondary)
    let remoteCardsStack = NSStackView()
    // B01: 页面顶部提示“N 个账号的分组沿用上次记录”（仅在没有挂载底部页脚的前提下提供轻量汇总）。
    let staleGroupsSummary = text("", size: 11, color: .secondaryLabelColor, wrap: true)

    var accounts: [[String: Any]] = []
    var activeId = ""
    var recommendedAccountId: String? = nil
    var autoSwitchConfig: [String: Any] = [:]
    var collapsedAccountIds = Set<String>()
    var collapsedRemoteEnvIds = Set<String>()
    var userExpandedRemoteEnvIds = Set<String>()
    var userCollapsedRemoteEnvIds = Set<String>()
    var isAllCollapsedMode = false
    var renderedFingerprint = ""
    var recommendationFingerprint = ""
    var lastRecommendationState: (shouldSwitch: Bool, candidate: [String: Any]?, reason: String)?
    var accountReadError: String?
    var policyInFlight = false
    var savingPolicy = false
    var deletingAccountIds = Set<String>()
    var remoteSessionsObserver: NSObjectProtocol?
    // A05: per-account refresh feedback lives on the page (data source), not on a button instance:
    // cards are updated in place by id, and page-level state is applied to each mounted button.
    var accountRefreshErrors: [String: String] = [:]
    // 失败时的配额时间戳：后续任一成功刷新（含“刷新全部”）更新了该账号配额后自动清掉旧错误。
    var accountRefreshErrorStamps: [String: Int] = [:]
    // 当前挂载的卡片刷新按钮，用于把页面级状态贴到对应按钮上。
    var refreshControlsById: [String: QuotaRefreshButton] = [:]

    final class AccountCardViews {
        let id: String
        let cardBox: NSBox
        let titleLbl: NSTextField
        let tierPill: TierBadge
        let localActiveBadge: LocalActiveMicroBadge
        let statusBadge: PillBadge
        let hostTagBadge: SshHostTagBadge
        let emailLbl: NSTextField
        let collapsedSummaryLabel: NSTextField
        let switchButton: NSButton
        let singleRefreshBtn: QuotaRefreshButton
        let actionsButton: NSButton
        let collapseButton: NSButton
        let actionStack: NSStackView
        let cardDivider: NSView
        let coreQuotaStack: NSStackView
        let standaloneQuotaStack: NSStackView
        let authWarningLabel: NSTextField
        let quotaWarningLabel: NSTextField
        let refreshErrorLabel: NSTextField
        let staleLabel: NSTextField
        let updateLabel: NSTextField

        init(
            id: String,
            cardBox: NSBox,
            titleLbl: NSTextField,
            tierPill: TierBadge,
            localActiveBadge: LocalActiveMicroBadge,
            statusBadge: PillBadge,
            hostTagBadge: SshHostTagBadge,
            emailLbl: NSTextField,
            collapsedSummaryLabel: NSTextField,
            switchButton: NSButton,
            singleRefreshBtn: QuotaRefreshButton,
            actionsButton: NSButton,
            collapseButton: NSButton,
            actionStack: NSStackView,
            cardDivider: NSView,
            coreQuotaStack: NSStackView,
            standaloneQuotaStack: NSStackView,
            authWarningLabel: NSTextField,
            quotaWarningLabel: NSTextField,
            refreshErrorLabel: NSTextField,
            staleLabel: NSTextField,
            updateLabel: NSTextField
        ) {
            self.id = id
            self.cardBox = cardBox
            self.titleLbl = titleLbl
            self.tierPill = tierPill
            self.localActiveBadge = localActiveBadge
            self.statusBadge = statusBadge
            self.hostTagBadge = hostTagBadge
            self.emailLbl = emailLbl
            self.collapsedSummaryLabel = collapsedSummaryLabel
            self.switchButton = switchButton
            self.singleRefreshBtn = singleRefreshBtn
            self.actionsButton = actionsButton
            self.collapseButton = collapseButton
            self.actionStack = actionStack
            self.cardDivider = cardDivider
            self.coreQuotaStack = coreQuotaStack
            self.standaloneQuotaStack = standaloneQuotaStack
            self.authWarningLabel = authWarningLabel
            self.quotaWarningLabel = quotaWarningLabel
            self.refreshErrorLabel = refreshErrorLabel
            self.staleLabel = staleLabel
            self.updateLabel = updateLabel
        }
    }
    var cardViewsById: [String: AccountCardViews] = [:]

    final class RemoteStatusDotView: NSView {
        var state: SshHostState = .online { didSet { if oldValue != state { needsDisplay = true } } }
        override var allowsVibrancy: Bool { false }
        override var intrinsicContentSize: NSSize { NSSize(width: 6, height: 6) }
        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                widthAnchor.constraint(equalToConstant: 6),
                heightAnchor.constraint(equalToConstant: 6)
            ])
            setAccessibilityElement(false)
        }
        required init?(coder: NSCoder) { fatalError() }
        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            needsDisplay = true
        }
        override func draw(_ dirtyRect: NSRect) {
            let dotColor = SshEnvironmentVisuals.statusDotColor(for: state, appearance: effectiveAppearance)
            let dotRect = bounds.insetBy(dx: 0.25, dy: 0.25)
            let path = NSBezierPath(ovalIn: dotRect)
            if state.isOfflineLike {
                dotColor.setStroke()
                path.lineWidth = 1.1
                path.stroke()
            } else {
                dotColor.setFill()
                path.fill()
            }
        }
    }

    final class RemoteAccountCardViews {
        let environmentId: String
        var primaryRemoteKey: String
        let cardBox: NSBox
        let titleLbl: NSTextField
        let tierPill: TierBadge
        let hostTagBadge: SshHostTagBadge
        let statusDotView: RemoteStatusDotView
        let emailLbl: NSTextField
        let subRow: NSStackView
        let collapsedSummaryLabel: NSTextField
        let singleRefreshBtn: InlineRefreshButton
        let collapseButton: NSButton
        let cardDivider: NSView
        let coreQuotaStack: NSStackView
        let standaloneQuotaStack: NSStackView
        let statusWarningLabel: NSTextField
        let quotaWarningLabel: NSTextField
        let updateLabel: NSTextField

        init(
            environmentId: String,
            primaryRemoteKey: String,
            cardBox: NSBox,
            titleLbl: NSTextField,
            tierPill: TierBadge,
            hostTagBadge: SshHostTagBadge,
            statusDotView: RemoteStatusDotView,
            emailLbl: NSTextField,
            subRow: NSStackView,
            collapsedSummaryLabel: NSTextField,
            singleRefreshBtn: InlineRefreshButton,
            collapseButton: NSButton,
            cardDivider: NSView,
            coreQuotaStack: NSStackView,
            standaloneQuotaStack: NSStackView,
            statusWarningLabel: NSTextField,
            quotaWarningLabel: NSTextField,
            updateLabel: NSTextField
        ) {
            self.environmentId = environmentId
            self.primaryRemoteKey = primaryRemoteKey
            self.cardBox = cardBox
            self.titleLbl = titleLbl
            self.tierPill = tierPill
            self.hostTagBadge = hostTagBadge
            self.statusDotView = statusDotView
            self.emailLbl = emailLbl
            self.subRow = subRow
            self.collapsedSummaryLabel = collapsedSummaryLabel
            self.singleRefreshBtn = singleRefreshBtn
            self.collapseButton = collapseButton
            self.cardDivider = cardDivider
            self.coreQuotaStack = coreQuotaStack
            self.standaloneQuotaStack = standaloneQuotaStack
            self.statusWarningLabel = statusWarningLabel
            self.quotaWarningLabel = quotaWarningLabel
            self.updateLabel = updateLabel
        }
    }
    var remoteCardViewsByEnvId: [String: RemoteAccountCardViews] = [:]


    // B12: 待生效与回滚横幅
    let pendingRecoveryBox: NSBox
    let pendingTextLabel = text(L10n.t("accounts.pending_recovery"), size: 12, color: .labelColor)
    let rollbackButton = button(L10n.t("accounts.rollback_btn"), target: nil, action: #selector(rollbackSwitch))
    var hasPendingSwitch: Bool = false

    // B10 & U15: 推荐候选提示条
    let recommendationRow = horizontal([], spacing: 10)
    let recommendationLabel = text("", size: 12, color: .secondaryLabelColor, wrap: true)
    let switchRecommendedBtn = button(L10n.t("accounts.switch_recommended_btn"), target: nil, action: #selector(switchRecommendedAccount))

    static let dateFormatter: DateFormatter = InterfaceText.shortDateTimeFormatter

    init(app: Assistant) {
        self.app = app
        self.isAllCollapsedMode = app.configuration?.value.accountsCollapsed ?? false
        manageAccountsButton.title = L10n.t("accounts.manage_btn", fallback: "管理账号…")
        manageAccountsButton.bezelColor = .controlAccentColor
        let refreshQuotaBtn = QuotaRefreshButton(target: nil, action: #selector(refreshAllQuotas))

        toggleCollapseAllButton.image = NSImage(
            systemSymbolName: isAllCollapsedMode ? "chevron.down" : "chevron.up",
            accessibilityDescription: nil
        )?.withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10.5, weight: .semibold))
        toggleCollapseAllButton.image?.isTemplate = true
        toggleCollapseAllButton.imagePosition = .imageLeading
        toggleCollapseAllButton.title = isAllCollapsedMode ? L10n.t("accounts.expand_all") : L10n.t("accounts.collapse_all")
        toggleCollapseAllButton.toolTip = nil
        toggleCollapseAllButton.setAccessibilityLabel(isAllCollapsedMode ? L10n.t("accounts.a11y.expand_all") : L10n.t("accounts.a11y.collapse_all"))

        let headerActions = horizontal([toggleCollapseAllButton, refreshQuotaBtn, manageAccountsButton], spacing: 8)
        headerActions.detachesHiddenViews = true
        let root = pageStack(title: L10n.t("accounts.title"), titleAccessory: privacyEyeButton, actions: headerActions)
        root.spacing = Design.Spacing.page

        // B12: 待生效横幅
        let pendingIcon = symbol("person.crop.circle.badge.exclamationmark", size: 16, color: Design.blue)
        rollbackButton.controlSize = .small
        rollbackButton.bezelColor = .controlAccentColor
        rollbackButton.action = #selector(rollbackSwitch)
        let pendingContent = horizontal([pendingIcon, pendingTextLabel, flexibleSpace(), rollbackButton], spacing: 10)
        pendingContent.alignment = .centerY
        let pendingBox = group([pendingContent], inset: 10)
        pendingBox.cornerRadius = 10
        pendingBox.borderWidth = 1
        pendingBox.borderColor = Design.dynamicAlpha(Design.blue, 0.3)
        pendingBox.isHidden = true
        pendingRecoveryBox = pendingBox
        root.addArrangedSubview(pendingBox)

        // 1. 紧凑备用推荐设置卡片
        autoSwitchBadgeBox.boxType = .custom
        autoSwitchBadgeBox.cornerRadius = 7.5
        autoSwitchBadgeBox.borderWidth = 0.5
        autoSwitchBadgeBox.contentViewMargins = .zero
        autoSwitchBadgeBox.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            autoSwitchBadgeBox.widthAnchor.constraint(equalToConstant: 28),
            autoSwitchBadgeBox.heightAnchor.constraint(equalToConstant: 28)
        ])
        autoSwitchBadgeBox.setAccessibilityElement(false)
        autoSwitchBadgeIcon.translatesAutoresizingMaskIntoConstraints = false
        autoSwitchBadgeIcon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 13.5, weight: .medium)
        autoSwitchBadgeBox.addSubview(autoSwitchBadgeIcon)
        NSLayoutConstraint.activate([
            autoSwitchBadgeIcon.centerXAnchor.constraint(equalTo: autoSwitchBadgeBox.centerXAnchor),
            autoSwitchBadgeIcon.centerYAnchor.constraint(equalTo: autoSwitchBadgeBox.centerYAnchor)
        ])

        let policyTitle = text(L10n.t("accounts.smart_switch.title"), size: 13, weight: .semibold)
        policyTitle.setContentCompressionResistancePriority(.required, for: .horizontal)
        policyTitle.setContentHuggingPriority(.required, for: .horizontal)
        autoSwitchStatusBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        autoSwitchStatusBadge.setContentHuggingPriority(.required, for: .horizontal)
        let titleRow = horizontal([policyTitle, autoSwitchStatusBadge], spacing: 6)
        titleRow.alignment = .centerY
        titleRow.detachesHiddenViews = true

        policySubtitleLabel.lineBreakMode = .byWordWrapping
        policySubtitleLabel.maximumNumberOfLines = 2
        policySubtitleLabel.usesSingleLineMode = false
        policySubtitleLabel.cell?.wraps = true
        policySubtitleLabel.cell?.truncatesLastVisibleLine = true
        policySubtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        policySubtitleLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        let typographyColumn = vertical([titleRow, policySubtitleLabel], spacing: 2)
        typographyColumn.alignment = .leading
        typographyColumn.setContentHuggingPriority(.defaultLow, for: .horizontal)
        typographyColumn.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        fillWidth(policySubtitleLabel, in: typographyColumn)

        configButton.image = NSImage(systemSymbolName: "slider.horizontal.3", accessibilityDescription: nil)?.withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .medium))
        configButton.image?.isTemplate = true
        configButton.imagePosition = .imageLeading
        configButton.controlSize = .small
        configButton.font = .systemFont(ofSize: 11.5, weight: .medium)
        configButton.translatesAutoresizingMaskIntoConstraints = false
        configButton.heightAnchor.constraint(equalToConstant: 24).isActive = true
        configButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        configButton.setContentHuggingPriority(.required, for: .horizontal)
        configButton.setAccessibilityLabel(L10n.t("accounts.smart_switch.config_a11y"))

        autoSwitchToggle.controlSize = .small
        autoSwitchToggle.setContentCompressionResistancePriority(.required, for: .horizontal)
        autoSwitchToggle.setContentHuggingPriority(.required, for: .horizontal)

        let rightControlGroup = horizontal([configButton, autoSwitchToggle], spacing: 8)
        rightControlGroup.alignment = .centerY
        rightControlGroup.setContentHuggingPriority(.required, for: .horizontal)
        rightControlGroup.setContentCompressionResistancePriority(.required, for: .horizontal)

        let policySpacer = flexibleSpace()
        policySpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let policyRow = horizontal([autoSwitchBadgeBox, typographyColumn, policySpacer, rightControlGroup], spacing: 10)
        policyRow.alignment = .centerY
        policyRow.heightAnchor.constraint(greaterThanOrEqualToConstant: 32).isActive = true

        // 推荐候选提示行
        recommendationDivider.isHidden = true
        recommendationRow.alignment = .centerY
        recommendationLabel.font = .systemFont(ofSize: 11.5, weight: .regular)
        recommendationLabel.textColor = Design.secondary
        recommendationLabel.maximumNumberOfLines = 1
        recommendationLabel.lineBreakMode = .byTruncatingTail
        recommendationLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        switchRecommendedBtn.controlSize = .small
        switchRecommendedBtn.bezelColor = Design.blue
        switchRecommendedBtn.action = #selector(switchRecommendedAccount)
        switchRecommendedBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
        let recIcon = symbol("gauge.with.needle", size: 13.5, color: Design.blue)
        recommendationRow.setViews([recIcon, recommendationLabel, flexibleSpace(), switchRecommendedBtn], in: .leading)
        recommendationRow.isHidden = true

        let policyContent = vertical([policyRow, recommendationDivider, recommendationRow], spacing: 8)
        policyContent.detachesHiddenViews = true
        fillWidth(policyRow, in: policyContent)
        fillWidth(recommendationDivider, in: policyContent)
        fillWidth(recommendationRow, in: policyContent)
        let box = group([policyContent], inset: 14)
        box.cornerRadius = Design.Radius.card
        box.fillColor = Design.card
        (box as? DesignCardBox)?.enablesHoverHighlight = true
        policyBox = box
        root.detachesHiddenViews = true
        root.addArrangedSubview(policyBox)
        staleGroupsSummary.isHidden = true
        staleGroupsSummary.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        root.addArrangedSubview(staleGroupsSummary)

        // 2. 条件分区头（仅 ≥ 1 台 SSH 时展示）：明确本机账号池范围
        localSectionTitleLabel.setContentHuggingPriority(.required, for: .horizontal)
        localSectionTitleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        localSectionMetaLabel.lineBreakMode = .byTruncatingTail
        localSectionMetaLabel.maximumNumberOfLines = 1
        localSectionMetaLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        localSectionMetaLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        localSectionHeaderRow = horizontal([localSectionTitleLabel, localSectionMetaLabel, flexibleSpace()], spacing: 6)
        localSectionHeaderRow.alignment = .centerY
        localSectionHeaderRow.detachesHiddenViews = true
        localSectionHeaderRow.isHidden = true
        root.addArrangedSubview(localSectionHeaderRow)
        root.setCustomSpacing(8, after: localSectionHeaderRow)

        // 3. 卡片式多账号列表 (取代生硬的 NSTableView)
        cardsStack.orientation = .vertical
        cardsStack.alignment = .leading
        cardsStack.spacing = 12
        root.addArrangedSubview(cardsStack)

        // 4. 条件分区：SSH 远端活跃账号（只读），仅存在未托管远端主机时展示
        remoteSectionTitleLabel.setContentHuggingPriority(.required, for: .horizontal)
        remoteSectionTitleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        remoteSectionMetaLabel.lineBreakMode = .byTruncatingTail
        remoteSectionMetaLabel.maximumNumberOfLines = 1
        remoteSectionMetaLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        remoteSectionMetaLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let remoteHeaderRow = horizontal([remoteSectionTitleLabel, remoteSectionMetaLabel, flexibleSpace()], spacing: 6)
        remoteHeaderRow.alignment = .centerY
        remoteCardsStack.orientation = .vertical
        remoteCardsStack.alignment = .leading
        remoteCardsStack.spacing = 10
        remoteSectionStack.orientation = .vertical
        remoteSectionStack.alignment = .leading
        remoteSectionStack.spacing = 8
        remoteSectionStack.detachesHiddenViews = true
        remoteSectionStack.addArrangedSubview(remoteHeaderRow)
        remoteSectionStack.addArrangedSubview(remoteCardsStack)
        fillWidth(remoteHeaderRow, in: remoteSectionStack)
        fillWidth(remoteCardsStack, in: remoteSectionStack)
        remoteSectionStack.isHidden = true
        root.addArrangedSubview(remoteSectionStack)

        view = scrollPage(root)
        super.init()

        remoteSessionsObserver = NotificationCenter.default.addObserver(
            forName: Assistant.remoteSessionsDidChangeNotification,
            object: app,
            queue: nil
        ) { [weak self, weak app] _ in
            if Thread.isMainThread {
                guard let self, app != nil else { return }
                self.syncRemoteSessionsUI()
            } else {
                DispatchQueue.main.async { [weak self, weak app] in
                    guard let self, app != nil else { return }
                    self.syncRemoteSessionsUI()
                }
            }
        }

        privacyEyeButton.target = self
        applyPrivacyEyeButtonState(privacyEyeButton, masked: app.privacyMaskAccounts, symbolSize: 14)
        toggleCollapseAllButton.target = self
        manageAccountsButton.target = self
        refreshQuotaBtn.target = self
        rollbackButton.target = self
        switchRecommendedBtn.target = self
        configButton.target = self
        autoSwitchToggle.target = self
        autoSwitchToggle.action = #selector(savePolicy)
        autoSwitchToggle.setAccessibilityLabel(L10n.t("accounts.smart_switch.a11y"))

        updateAutoSwitchState()
        if let boot = app.cachedAccountsBootstrapPayload {
            fetch(boot)
        } else if !app.cachedAccounts.isEmpty {
            fetch(["accounts": app.cachedAccounts, "activeId": app.activeAccountId, "pendingSwitch": false])
        }
        syncRemoteSessionsUI()
        syncReachabilityState()
        fetch()
        fetchPolicy()
    }

    func syncReachabilityState() {
        let reachable = app.reachable
        manageAccountsButton.isEnabled = reachable
        rollbackButton.isEnabled = reachable && !rollbackInFlight
        switchRecommendedBtn.isEnabled = reachable
        emptyStateAddButton?.isEnabled = reachable
        updateAutoSwitchState()
        for card in cardViewsById.values {
            card.switchButton.isEnabled = reachable && !app.accountSwitchInFlight
            card.actionsButton.isEnabled = reachable
        }
        applyCardRefreshState()
        applyRemoteCardRefreshState()
        policySheet?.syncReachabilityState()
        addAccountSheet?.syncReachabilityState()
        syncRenameSheetReachability?()
    }

    deinit {
        if let remoteSessionsObserver {
            NotificationCenter.default.removeObserver(remoteSessionsObserver)
        }
    }

    static func formatCollapsedQuotaSummary(_ contract: QuotaPresentation.Contract) -> String {
        let now = Date()
        var parts: [String] = []
        var hasOtherStale = false
        for group in contract.displayGroups {
            if let summary = group.compactSummary(at: now) {
                let label = summary.groupLabel
                let periodPrefix = summary.periodBadge.map { " \($0)" } ?? ""
                let staleSuffix = summary.stale
                    ? " (\(L10n.t("quota.stale", fallback: "已过期")))"
                    : ""
                if !summary.stale && summary.hasOtherStaleWindow {
                    hasOtherStale = true
                }
                parts.append("\(label)\(periodPrefix) \(summary.percentage)%\(staleSuffix)")
            }
        }
        guard !parts.isEmpty else { return L10n.t("accounts.collapsed_pending") }
        if hasOtherStale {
            let otherStaleNote = L10n.shared.isEnglish
                ? "Other window stale"
                : "另有周期已过期"
            parts.append(otherStaleNote)
        }
        return "· " + parts.joined(separator: " · ")
    }

    func syncCollapseHeaderButtonState() {
        let validIds = Set(accounts.compactMap { $0["id"] as? String }.filter { !$0.isEmpty })
        guard !validIds.isEmpty else {
            toggleCollapseAllButton.isHidden = true
            return
        }
        toggleCollapseAllButton.isHidden = false

        let allCollapsed = validIds.isSubset(of: collapsedAccountIds)
        isAllCollapsedMode = allCollapsed
        let title = allCollapsed ? L10n.t("accounts.expand_all") : L10n.t("accounts.collapse_all")
        let symbolName = allCollapsed ? "chevron.down" : "chevron.up"
        if toggleCollapseAllButton.title != title {
            toggleCollapseAllButton.title = title
        }
        toggleCollapseAllButton.setAccessibilityLabel(allCollapsed ? L10n.t("accounts.a11y.expand_all") : L10n.t("accounts.a11y.collapse_all"))
        toggleCollapseAllButton.image = NSImage(
            systemSymbolName: symbolName,
            accessibilityDescription: nil
        )?.withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10.5, weight: .semibold))
        toggleCollapseAllButton.image?.isTemplate = true
        toggleCollapseAllButton.toolTip = nil
        toggleCollapseAllButton.invalidateIntrinsicContentSize()
    }
}
