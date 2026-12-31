import Cocoa

// MARK: - Segmented Storage Composition Bar (Runtime Cache vs Old Logs vs Protected Core Data)
final class CachePage: NSObject, NSPopoverDelegate {
    enum DetailKind: String, Equatable {
        case runtime
        case history
        case protected
        case snapshot
    }

    static let popoverWidth: CGFloat = 356

    static var retentionChoices: [(title: String, days: Int)] {
        [
            (L10n.t("maintenance.simple.retention_7d"), 7),
            (L10n.t("maintenance.simple.retention_30d"), 30),
            (L10n.t("maintenance.simple.retention_0d"), 0)
        ]
    }

    static func elasticSpacer() -> NSView {
        let spacer = NSView()
        spacer.translatesAutoresizingMaskIntoConstraints = false
        spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        return spacer
    }

    static let catalogSpecByName: [String: (prefix: String, icon: String)] = [
        "Cache": ("maintenance.catalog.cache", "tray.full"),
        "Code Cache": ("maintenance.catalog.code_cache", "chevron.left.forwardslash.chevron.right"),
        "GPUCache": ("maintenance.catalog.gpu_cache", "display"),
        "GPUPersistentCache": ("maintenance.catalog.gpu_persistent_cache", "display"),
        "DawnCache": ("maintenance.catalog.dawn_cache", "cube.transparent"),
        "DawnWebGPUCache": ("maintenance.catalog.dawn_webgpu_cache", "cube"),
        "DawnGraphiteCache": ("maintenance.catalog.dawn_graphite_cache", "paintbrush.pointed"),
        "GraphiteDawnCache": ("maintenance.catalog.graphite_dawn_cache", "wand.and.rays"),
        "ShaderCache": ("maintenance.catalog.shader_cache", "circle.hexagongrid"),
        "CachedData": ("maintenance.catalog.cached_data", "doc.zipper"),
        "CachedExtensionVSIXs": ("maintenance.catalog.cached_vsix", "puzzlepiece.extension"),
        "CachedProfilesData": ("maintenance.catalog.cached_profiles", "person.crop.square"),
        "Crashpad": ("maintenance.catalog.crashpad", "waveform.path.ecg"),
        "logs": ("maintenance.catalog.logs", "doc.text"),
        "blob_storage": ("maintenance.catalog.blob_storage", "archivebox"),
        "PartitionsCache": ("maintenance.catalog.partitions_cache", "square.split.2x2"),
        "AgentBrowserCache": ("maintenance.catalog.agent_browser_cache", "safari"),
        "OrphanAgentData": ("maintenance.catalog.orphan_agent_data", "trash.slash"),
        "AgentTaskStepLogs": ("maintenance.catalog.task_step_logs", "terminal"),
        "AgentVerboseTranscripts": ("maintenance.catalog.verbose_transcripts", "doc.on.doc"),
        "AgentSubagentDatabases": ("maintenance.catalog.subagent_dbs", "arrow.triangle.branch"),
        "Service Worker": ("maintenance.catalog.service_worker", "gearshape.2"),
        "Session Storage": ("maintenance.catalog.session_storage", "rectangle.stack"),
        "WebStorage": ("maintenance.catalog.web_storage", "externaldrive"),
        "Local Storage": ("maintenance.catalog.local_storage", "cylinder"),
        "Cookies": ("maintenance.catalog.cookies", "key"),
        "Network Persistent State": ("maintenance.catalog.network_state", "antenna.radiowaves.left.and.right")
    ]

    weak var app: Assistant?
    let view: NSView

    // Header & Primary Action Controls (C12: Workspace sheet title tier = 18pt)
    let pageTitleLabel = text(L10n.t("maintenance.title"), size: 18, weight: .semibold)
    let scanButton: InlineRefreshButton
    let clearButton: NSButton
    let sheetDoneButton: NSButton

    // Card 1: Hero Space Overview & Composition Controls
    let reclaimableTitleLabel = text(L10n.t("maintenance.simple.hero_title"), size: 11.5, weight: .medium, color: Design.secondary)
    let reclaimableValueLabel = text(L10n.t("maintenance.hero.scanning"), size: 30, weight: .semibold)
    let heroSubtitleLabel = text(L10n.t("maintenance.simple.hero_subtitle"), size: 11.5, color: Design.secondary)
    let compositionBar = CacheCompositionBar()
    let safeLegendLabel = text(L10n.t("maintenance.simple.legend_runtime", ["size": "—"]), size: 11, color: Design.secondary)
    let statefulLegendLabel = text(L10n.t("maintenance.simple.legend_history", ["size": "—"]), size: 11, color: Design.secondary)
    let protectedLegendLabel = text(L10n.t("maintenance.simple.legend_protected_empty"), size: 11, color: Design.secondary)
    let legendRuntimeTrigger: MaintenanceInteractiveGroup
    let legendHistoryTrigger: MaintenanceInteractiveGroup
    let legendProtectedTrigger: MaintenanceInteractiveGroup

    // Card 2: 2-Switch Foolproof Scope Card Controls
    let scopeStack = NSStackView()
    let runtimeTitleLabel = text(L10n.t("maintenance.simple.scope_runtime_title"), size: 13, weight: .semibold, color: .labelColor)
    let runtimeInfoButton: MaintenanceInfoButton
    let runtimeSubtitleLabel = text(L10n.t("maintenance.simple.scope_runtime_sub"), size: 11, color: Design.secondary)
    let runtimeSizeLabel = text("0 B", size: 13, weight: .semibold, color: Design.secondary)
    let runtimeCacheSwitch = DesignSwitch()

    let historyTitleLabel = text(L10n.t("maintenance.simple.scope_history_title"), size: 13, weight: .semibold, color: .labelColor)
    let retentionPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    let historyInfoButton: MaintenanceInfoButton
    let historySubtitleLabel = text(L10n.t("maintenance.simple.scope_history_sub", ["days": 7]), size: 11, color: Design.secondary)
    let historySizeLabel = text("0 B", size: 13, weight: .semibold, color: Design.secondary)
    let historyLogsSwitch = DesignSwitch()

    // Card 3: Safety & Single-Click Undo Footer Card Controls
    let recoveryIconBox: NSBox
    let recoveryIconView: NSImageView
    let recoveryTitleLabel = text(L10n.t("maintenance.simple.safety_idle_title"), size: 13, weight: .semibold, color: .labelColor)
    let recoverySubtitleLabel = text(L10n.t("maintenance.simple.safety_idle_sub"), size: 11, color: Design.secondary)
    let recoveryTriggerView: MaintenanceInteractiveGroup
    let restoreLatestButton: NSButton
    let openTrashButton: NSButton
    let feedbackLabel = text("", size: 11.5, color: Design.secondary)

    // Popover Audit State
    var detailPopover: NSPopover?
    var activePopoverKind: DetailKind?
    weak var lastPopoverAnchor: NSView?
    var languageObserver: NSObjectProtocol?

    // State
    var entries: [[String: Any]] = []
    var protectedEntries: [[String: Any]] = []
    var snapshots: [[String: Any]] = []
    var runtimeCacheEnabled = true
    var historyLogsEnabled = false
    var userToggledRuntimeSwitch = false
    var userToggledHistorySwitch = false
    var hasCompletedScan = false
    var wasOffline = false
    var selectedRetentionDays: Int = 7
    var runtimeBucketBytes: Int64 = 0
    var historyBucketBytes: Int64 = 0
    var runtimeBucketFileCount: Int = 0
    var historyBucketFileCount: Int = 0
    var historyBucketSubagentCount: Int = 0
    var totalProtectedBytes: Int64 = 0
    var appRunning = false
    var browserBusy = false
    var activeTrashPath = ""
    var usingFallbackTrash = false
    var scannedAt: Int = 0
    var busy = false
    var confirmDialogOpen = false
    var lastScanError: String? = nil

    func resetScopeSelectionsForSession() {
        guard !busy else { return }
        userToggledRuntimeSwitch = false
        userToggledHistorySwitch = false
        runtimeCacheEnabled = true
        historyLogsEnabled = false
    }
    var latestRestorableSnapshotId: String = ""
    var latestUndoSnapshot: [String: Any]?
    var lastFetchTime: Date = .distantPast

    static let snapshotDateFormatter: DateFormatter = InterfaceText.shortDateTimeFormatter

    var selectedScopes: [String] {
        var scopes: [String] = []
        if runtimeCacheEnabled && runtimeBucketBytes > 0 {
            scopes.append("runtime_cache")
        }
        if historyLogsEnabled && historyBucketBytes > 0 {
            scopes.append("history_logs")
        }
        return scopes
    }

    var selectedReclaimableBytes: Int64 {
        var sum: Int64 = 0
        if runtimeCacheEnabled && runtimeBucketBytes > 0 {
            sum += runtimeBucketBytes
        }
        if historyLogsEnabled && historyBucketBytes > 0 {
            sum += historyBucketBytes
        }
        return sum
    }

    init(app: Assistant) {
        self.app = app
        scanButton = InlineRefreshButton(L10n.t("common.refresh"), width: 78, target: nil, action: #selector(scanNow))
        clearButton = button(L10n.t("maintenance.simple.btn_clean_now"), target: nil, action: #selector(clearSelectedCaches))
        clearButton.bezelColor = Design.blue
        clearButton.font = .systemFont(ofSize: 13, weight: .semibold)
        clearButton.isEnabled = false
        clearButton.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            clearButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 106),
            clearButton.heightAnchor.constraint(equalToConstant: 32)
        ])

        retentionPopup.controlSize = .small
        retentionPopup.font = .systemFont(ofSize: 11, weight: .medium)
        retentionPopup.addItems(withTitles: Self.retentionChoices.map(\.title))
        retentionPopup.selectItem(at: 0)
        retentionPopup.setAccessibilityLabel(L10n.t("maintenance.retention_a11y"))
        retentionPopup.translatesAutoresizingMaskIntoConstraints = false

        runtimeInfoButton = MaintenanceInfoButton(
            accessibilityLabel: L10n.t("maintenance.popover.runtime_a11y"),
            target: nil,
            action: #selector(runtimeInfoPressed(_:))
        )
        historyInfoButton = MaintenanceInfoButton(
            accessibilityLabel: L10n.t("maintenance.popover.history_a11y"),
            target: nil,
            action: #selector(historyInfoPressed(_:))
        )

        runtimeCacheSwitch.controlSize = .small
        runtimeCacheSwitch.state = .on
        runtimeCacheSwitch.isEnabled = false
        runtimeCacheSwitch.setAccessibilityLabel(L10n.t("maintenance.simple.scope_runtime_a11y"))

        historyLogsSwitch.controlSize = .small
        historyLogsSwitch.state = .off
        historyLogsSwitch.isEnabled = false
        historyLogsSwitch.setAccessibilityLabel(L10n.t("maintenance.simple.scope_history_a11y"))

        let (recBox, recIcon) = Self.makeDynamicIconBadge(symbolName: "checkmark.shield", tint: .systemGreen)
        recoveryIconBox = recBox
        recoveryIconView = recIcon

        restoreLatestButton = button(L10n.t("maintenance.simple.btn_undo"), target: nil, action: #selector(restoreLatestSnapshot))
        restoreLatestButton.controlSize = .small
        restoreLatestButton.isHidden = true

        openTrashButton = button(L10n.t("maintenance.simple.btn_show_finder"), target: nil, action: #selector(openTrashFolder))
        openTrashButton.controlSize = .small

        sheetDoneButton = button(L10n.t("maintenance.btn.done"), target: nil, action: #selector(MaintenanceSheetController.closeSheet))
        sheetDoneButton.controlSize = .regular
        sheetDoneButton.keyEquivalent = "\r"
        sheetDoneButton.isHidden = true

        let headerTitle = pageTitleLabel
        headerTitle.identifier = NSUserInterfaceItemIdentifier("page-title")
        let headerRow = horizontal([headerTitle, Self.elasticSpacer(), scanButton], spacing: 10)
        headerRow.alignment = .centerY

        // 1. Hero Space Overview & One-Click Action Card
        reclaimableValueLabel.font = .monospacedDigitSystemFont(ofSize: 30, weight: .semibold)
        reclaimableValueLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        safeLegendLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        statefulLegendLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        protectedLegendLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)

        let textCompressionPriority = NSLayoutConstraint.Priority(480)
        for lbl in [
            reclaimableTitleLabel, heroSubtitleLabel,
            safeLegendLabel, statefulLegendLabel, protectedLegendLabel,
            runtimeTitleLabel, historyTitleLabel, feedbackLabel
        ] {
            lbl.maximumNumberOfLines = 1
            lbl.lineBreakMode = .byTruncatingTail
            lbl.cell?.wraps = false
            lbl.cell?.truncatesLastVisibleLine = true
            lbl.toolTip = nil
            lbl.setContentHuggingPriority(.defaultLow, for: .horizontal)
            lbl.setContentCompressionResistancePriority(textCompressionPriority, for: .horizontal)
        }
        for lbl in [runtimeSubtitleLabel, historySubtitleLabel, recoveryTitleLabel, recoverySubtitleLabel] {
            lbl.maximumNumberOfLines = 2
            lbl.lineBreakMode = .byWordWrapping
            lbl.cell?.wraps = true
            lbl.cell?.truncatesLastVisibleLine = true
            lbl.toolTip = nil
            lbl.setContentHuggingPriority(.defaultLow, for: .horizontal)
            lbl.setContentCompressionResistancePriority(textCompressionPriority, for: .horizontal)
        }

        let heroLeftCol = vertical([reclaimableTitleLabel, reclaimableValueLabel, heroSubtitleLabel], spacing: 3)
        heroLeftCol.setCustomSpacing(4, after: reclaimableValueLabel)
        heroLeftCol.alignment = .leading
        heroLeftCol.setContentHuggingPriority(.defaultLow, for: .horizontal)
        heroLeftCol.setContentCompressionResistancePriority(textCompressionPriority, for: .horizontal)

        clearButton.setContentHuggingPriority(.required, for: .horizontal)
        clearButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        let heroTopRow = horizontal([heroLeftCol, Self.elasticSpacer(), clearButton], spacing: 14)
        heroTopRow.alignment = .centerY

        let blueDot = Self.makeLegendDot(color: Design.blue)
        let amberDot = Self.makeLegendDot(color: Design.color(0xD97706, 0xFBBF24))
        let grayDot = Self.makeLegendDot(color: Design.color(0x8E8E93, 0x98989D))

        let protectedHintIcon = NSImageView(image: NSImage(systemSymbolName: "info.circle", accessibilityDescription: nil) ?? NSImage())
        protectedHintIcon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 10.5, weight: .medium)
        protectedHintIcon.contentTintColor = Design.dynamicAlpha(Design.secondary, 0.62, 0.62)
        protectedHintIcon.toolTip = nil
        protectedHintIcon.setAccessibilityElement(false)
        protectedHintIcon.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            protectedHintIcon.widthAnchor.constraint(equalToConstant: 12),
            protectedHintIcon.heightAnchor.constraint(equalToConstant: 12)
        ])

        let legendSafe = horizontal([blueDot, safeLegendLabel], spacing: 5)
        legendSafe.alignment = .centerY
        let legendHistory = horizontal([amberDot, statefulLegendLabel], spacing: 5)
        legendHistory.alignment = .centerY
        let legendProtected = horizontal([grayDot, protectedLegendLabel, protectedHintIcon], spacing: 5)
        legendProtected.setCustomSpacing(3.5, after: protectedLegendLabel)
        legendProtected.alignment = .centerY

        legendRuntimeTrigger = MaintenanceInteractiveGroup(
            content: legendSafe,
            accessibilityLabel: L10n.t("maintenance.popover.runtime_a11y")
        )
        legendHistoryTrigger = MaintenanceInteractiveGroup(
            content: legendHistory,
            accessibilityLabel: L10n.t("maintenance.popover.history_a11y")
        )
        legendProtectedTrigger = MaintenanceInteractiveGroup(
            content: legendProtected,
            accessibilityLabel: L10n.t("maintenance.popover.protected_a11y")
        )
        for trigger in [legendRuntimeTrigger, legendHistoryTrigger, legendProtectedTrigger] {
            trigger.setContentHuggingPriority(.required, for: .horizontal)
            trigger.setContentCompressionResistancePriority(textCompressionPriority, for: .horizontal)
        }

        let legendRow = horizontal([legendRuntimeTrigger, legendHistoryTrigger, legendProtectedTrigger, Self.elasticSpacer()], spacing: 14)
        legendRow.alignment = .centerY

        let heroCard = group([heroTopRow, compositionBar, legendRow], inset: 14, spacing: 10)
        heroCard.cornerRadius = Design.Radius.card

        // 2. Two-Switch Foolproof Scope Card
        runtimeSizeLabel.font = .monospacedDigitSystemFont(ofSize: 13, weight: .semibold)
        runtimeSizeLabel.alignment = .right
        runtimeSizeLabel.setContentHuggingPriority(.required, for: .horizontal)
        runtimeSizeLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        historySizeLabel.font = .monospacedDigitSystemFont(ofSize: 13, weight: .semibold)
        historySizeLabel.alignment = .right
        historySizeLabel.setContentHuggingPriority(.required, for: .horizontal)
        historySizeLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        let runtimeIcon = Self.makeIconBadge(symbolName: "memorychip", tint: Design.blue)
        runtimeTitleLabel.setContentHuggingPriority(.required, for: .horizontal)
        runtimeTitleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        let runtimeTitleRow = horizontal([runtimeTitleLabel, runtimeInfoButton], spacing: 5)
        runtimeTitleRow.alignment = .centerY
        let runtimeCaptions = vertical([runtimeTitleRow, runtimeSubtitleLabel], spacing: 2)
        runtimeCaptions.alignment = .leading
        runtimeCaptions.setContentHuggingPriority(.defaultLow, for: .horizontal)
        runtimeCaptions.setContentCompressionResistancePriority(textCompressionPriority, for: .horizontal)
        let runtimeRight = horizontal([runtimeSizeLabel, runtimeCacheSwitch], spacing: 10)
        runtimeRight.alignment = .centerY
        runtimeRight.setContentHuggingPriority(.required, for: .horizontal)
        runtimeRight.setContentCompressionResistancePriority(.required, for: .horizontal)
        let runtimeRow = horizontal([runtimeIcon, runtimeCaptions, Self.elasticSpacer(), runtimeRight], spacing: 11)
        runtimeRow.alignment = .centerY

        let amberTint = Design.color(0xD97706, 0xFBBF24)
        let historyIcon = Self.makeIconBadge(symbolName: "list.bullet.rectangle.portrait", tint: amberTint)
        historyTitleLabel.setContentHuggingPriority(.required, for: .horizontal)
        historyTitleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        retentionPopup.setContentHuggingPriority(.required, for: .horizontal)
        retentionPopup.setContentCompressionResistancePriority(.required, for: .horizontal)
        let historyTitleRow = horizontal([historyTitleLabel, retentionPopup, historyInfoButton], spacing: 8)
        historyTitleRow.setCustomSpacing(5, after: retentionPopup)
        historyTitleRow.alignment = .centerY
        let historyCaptions = vertical([historyTitleRow, historySubtitleLabel], spacing: 2)
        historyCaptions.alignment = .leading
        historyCaptions.setContentHuggingPriority(.defaultLow, for: .horizontal)
        historyCaptions.setContentCompressionResistancePriority(textCompressionPriority, for: .horizontal)
        let historyRight = horizontal([historySizeLabel, historyLogsSwitch], spacing: 10)
        historyRight.alignment = .centerY
        historyRight.setContentHuggingPriority(.required, for: .horizontal)
        historyRight.setContentCompressionResistancePriority(.required, for: .horizontal)
        let historyRow = horizontal([historyIcon, historyCaptions, Self.elasticSpacer(), historyRight], spacing: 11)
        historyRow.alignment = .centerY

        let scopeDivider = divider()
        scopeStack.orientation = .vertical
        scopeStack.alignment = .leading
        scopeStack.spacing = 11
        for rowView in [runtimeRow, scopeDivider, historyRow] {
            scopeStack.addArrangedSubview(rowView)
            fillWidth(rowView, in: scopeStack)
        }
        let scopeCard = group([scopeStack], inset: 14)
        scopeCard.cornerRadius = Design.Radius.card

        // 3. Safety & Single-Click Undo Footer Card (allow 2-line wrapping so English timestamps never truncate)
        recoveryTitleLabel.lineBreakMode = .byWordWrapping
        recoveryTitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        recoverySubtitleLabel.lineBreakMode = .byWordWrapping
        recoverySubtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let recoveryTextCol = vertical([recoveryTitleLabel, recoverySubtitleLabel], spacing: 2)
        recoveryTextCol.alignment = .leading
        recoveryTextCol.setContentHuggingPriority(.defaultLow, for: .horizontal)
        recoveryTextCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        fillWidth(recoveryTitleLabel, in: recoveryTextCol)
        fillWidth(recoverySubtitleLabel, in: recoveryTextCol)

        let recoveryLeadRow = horizontal([recoveryIconBox, recoveryTextCol], spacing: 11)
        recoveryLeadRow.alignment = .centerY
        recoveryLeadRow.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        recoveryTriggerView = MaintenanceInteractiveGroup(
            content: recoveryLeadRow,
            accessibilityLabel: L10n.t("maintenance.popover.protected_a11y")
        )
        recoveryTriggerView.setContentHuggingPriority(.defaultLow, for: .horizontal)
        recoveryTriggerView.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let recoveryActions = horizontal([restoreLatestButton, openTrashButton], spacing: 8)
        recoveryActions.detachesHiddenViews = true
        recoveryActions.alignment = .centerY
        recoveryActions.setContentHuggingPriority(.required, for: .horizontal)
        recoveryActions.setContentCompressionResistancePriority(.required, for: .horizontal)

        let recoveryRow = horizontal([recoveryTriggerView, Self.elasticSpacer(), recoveryActions], spacing: 11)
        recoveryRow.alignment = .centerY
        let recoveryCard = group([recoveryRow], inset: 12)
        recoveryCard.cornerRadius = Design.Radius.card

        let rootStack = vertical([headerRow, heroCard, scopeCard, recoveryCard], spacing: 10)
        rootStack.setCustomSpacing(12, after: headerRow)
        for child in rootStack.arrangedSubviews {
            fillWidth(child, in: rootStack)
        }

        let container = NSView()
        container.addSubview(rootStack)
        rootStack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            rootStack.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 22),
            rootStack.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -22),
            rootStack.topAnchor.constraint(equalTo: container.topAnchor, constant: 16),
            rootStack.bottomAnchor.constraint(lessThanOrEqualTo: container.bottomAnchor, constant: -12)
        ])

        feedbackLabel.isHidden = true
        view = container
        super.init()

        scanButton.target = self
        clearButton.target = self
        runtimeInfoButton.target = self
        historyInfoButton.target = self
        runtimeCacheSwitch.target = self
        runtimeCacheSwitch.action = #selector(runtimeScopeToggled)
        historyLogsSwitch.target = self
        historyLogsSwitch.action = #selector(historyScopeToggled)
        retentionPopup.target = self
        retentionPopup.action = #selector(retentionWindowChanged)
        restoreLatestButton.target = self
        openTrashButton.target = self

        legendRuntimeTrigger.onActivate = { [weak self] anchor in
            self?.toggleDetailPopover(.runtime, relativeTo: anchor, preferredEdge: .maxY)
        }
        legendHistoryTrigger.onActivate = { [weak self] anchor in
            self?.toggleDetailPopover(.history, relativeTo: anchor, preferredEdge: .maxY)
        }
        legendProtectedTrigger.onActivate = { [weak self] anchor in
            self?.toggleDetailPopover(.protected, relativeTo: anchor, preferredEdge: .maxY)
        }
        recoveryTriggerView.onActivate = { [weak self] anchor in
            guard let self else { return }
            let targetKind: DetailKind = (self.latestUndoSnapshot != nil || !self.snapshots.isEmpty) ? .snapshot : .protected
            self.toggleDetailPopover(targetKind, relativeTo: anchor, preferredEdge: .minY)
        }

        languageObserver = NotificationCenter.default.addObserver(
            forName: L10n.didChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self, self.app != nil else { return }
            self.dismissDetailPopover()
            self.applyLocalizedChrome()
        }

        Design.applyControls(view)
        (retentionPopup.cell as? DesignPopUpCell)?.fitsSelectedTitleOnly = true
        _ = Design.syncPopUpWidth(retentionPopup)
        Self.stripTooltipsRecursively(view)
    }

    deinit {
        detailPopover?.delegate = nil
        detailPopover?.close()
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
        }
    }

    static func stripTooltipsRecursively(_ root: NSView) {
        root.toolTip = nil
        for sub in root.subviews {
            stripTooltipsRecursively(sub)
        }
    }

    func applyLocalizedChrome() {
        pageTitleLabel.stringValue = L10n.t("maintenance.title")
        let refreshTitle = L10n.t("common.refresh")
        scanButton.title = refreshTitle
        scanButton.setAccessibilityLabel(refreshTitle)
        scanButton.invalidateIntrinsicContentSize()
        runtimeTitleLabel.stringValue = L10n.t("maintenance.simple.scope_runtime_title")
        historyTitleLabel.stringValue = L10n.t("maintenance.simple.scope_history_title")
        runtimeCacheSwitch.setAccessibilityLabel(L10n.t("maintenance.simple.scope_runtime_a11y"))
        historyLogsSwitch.setAccessibilityLabel(L10n.t("maintenance.simple.scope_history_a11y"))

        retentionPopup.removeAllItems()
        retentionPopup.addItems(withTitles: Self.retentionChoices.map(\.title))
        let matchIdx = Self.retentionChoices.firstIndex(where: { $0.days == selectedRetentionDays }) ?? 0
        retentionPopup.selectItem(at: matchIdx)
        retentionPopup.setAccessibilityLabel(L10n.t("maintenance.retention_a11y"))
        _ = Design.syncPopUpWidth(retentionPopup)

        restoreLatestButton.title = L10n.t("maintenance.simple.btn_undo")
        restoreLatestButton.invalidateIntrinsicContentSize()
        openTrashButton.title = L10n.t("maintenance.simple.btn_show_finder")
        openTrashButton.invalidateIntrinsicContentSize()
        sheetDoneButton.title = L10n.t("maintenance.btn.done")
        sheetDoneButton.invalidateIntrinsicContentSize()
        syncLocalizedTriggerLabels()
        updateSummaryAndControls()
        updateRecoveryFooter()
        view.window?.title = L10n.t("maintenance.sheet_title")
        view.layoutSubtreeIfNeeded()
    }

    func syncLocalizedTriggerLabels() {
        runtimeInfoButton.setAccessibilityLabel(L10n.t("maintenance.popover.runtime_a11y"))
        historyInfoButton.setAccessibilityLabel(L10n.t("maintenance.popover.history_a11y"))
        legendRuntimeTrigger.setAccessibilityLabel(L10n.t("maintenance.popover.runtime_a11y"))
        legendHistoryTrigger.setAccessibilityLabel(L10n.t("maintenance.popover.history_a11y"))
        legendProtectedTrigger.setAccessibilityLabel(L10n.t("maintenance.popover.protected_a11y"))
        let hasSnap = (latestUndoSnapshot != nil || !snapshots.isEmpty)
        recoveryTriggerView.setAccessibilityLabel(
            L10n.t(hasSnap ? "maintenance.popover.snapshot_a11y" : "maintenance.popover.protected_a11y")
        )
    }

    // MARK: - Stage 2 Dynamic Running-Cleanup Scope Summary
    func buildRunningClearConfirmationBody() -> String {
        var activeItemCount = 0
        var activeFileCount = 0

        if runtimeCacheEnabled && runtimeBucketBytes > 0 {
            let rtEntries = entries.filter { !isStatefulItem($0) && ($0["clearable"] as? Bool != false) && intVal($0, "bytes") > 0 }
            activeItemCount += max(1, rtEntries.count)
            let rtFiles = runtimeBucketFileCount > 0
                ? runtimeBucketFileCount
                : rtEntries.reduce(0) { $0 + intVal($1, "fileCount") }
            activeFileCount += rtFiles
        }
        if historyLogsEnabled && historyBucketBytes > 0 {
            let histEntries = entries.filter { isStatefulItem($0) && ($0["clearable"] as? Bool != false) && intVal($0, "bytes") > 0 }
            activeItemCount += max(1, histEntries.count)
            let histFiles = historyBucketFileCount > 0
                ? historyBucketFileCount
                : histEntries.reduce(0) { $0 + intVal($1, "fileCount") }
            activeFileCount += histFiles
        }

        let targetBytes = selectedReclaimableBytes
        guard activeItemCount > 0, activeFileCount > 0, targetBytes > 0 else {
            return L10n.t("maintenance.simple.confirm_running_body")
        }
        return L10n.t("maintenance.simple.confirm_running_detail", [
            "items": activeItemCount,
            "files": formatCount(activeFileCount),
            "size": formatBytes(targetBytes)
        ])
    }

    static func makeLegendDot(color: NSColor) -> NSBox {
        let dot = NSBox()
        dot.boxType = .custom
        dot.cornerRadius = 3.5
        dot.borderWidth = 0
        dot.fillColor = color
        dot.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            dot.widthAnchor.constraint(equalToConstant: 7),
            dot.heightAnchor.constraint(equalToConstant: 7)
        ])
        return dot
    }

    static func makeIconBadge(symbolName: String, tint: NSColor) -> NSBox {
        let (box, _) = makeDynamicIconBadge(symbolName: symbolName, tint: tint)
        return box
    }

    static func makeDynamicIconBadge(symbolName: String, tint: NSColor) -> (NSBox, NSImageView) {
        let box = tintedIconBox(size: 28, cornerRadius: 7.5, tint: tint, neutral: false)
        let iconView = symbol(symbolName, size: 13.5, color: tint)
        iconView.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 13.5, weight: .medium)
        box.addSubview(iconView)
        NSLayoutConstraint.activate([
            iconView.centerXAnchor.constraint(equalTo: box.centerXAnchor),
            iconView.centerYAnchor.constraint(equalTo: box.centerYAnchor)
        ])
        return (box, iconView)
    }

    func applyRecoveryBadgeTheme(symbolName: String, tint: NSColor) {
        recoveryIconBox.fillColor = NSColor(name: nil) { app in
            let isDark = app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            var resolved = tint
            app.performAsCurrentDrawingAppearance {
                resolved = tint.withAlphaComponent(isDark ? 0.18 : 0.10)
            }
            return resolved
        }
        recoveryIconBox.borderColor = NSColor(name: nil) { app in
            let isDark = app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            var resolved = tint
            app.performAsCurrentDrawingAppearance {
                resolved = tint.withAlphaComponent(isDark ? 0.32 : 0.18)
            }
            return resolved
        }
        recoveryIconView.image = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)
        recoveryIconView.contentTintColor = tint
    }

    func clearTransientFeedback() {
        feedbackLabel.stringValue = ""
        feedbackLabel.toolTip = nil
        feedbackLabel.menu = nil
        feedbackLabel.setAccessibilityLabel("")
        feedbackLabel.isHidden = true
    }

    func setFeedback(_ message: String, color: NSColor, isError: Bool = false) {
        let safe = AccountIdentity.maskEmailsInText(message, knownEmails: [], masked: AccountIdentity.isPrivacyMaskEnabled)
        feedbackLabel.stringValue = safe
        feedbackLabel.textColor = color
        feedbackLabel.isHidden = safe.isEmpty
        let needsOverflowAssist = !safe.isEmpty && (isError || safe.count > 36)
        feedbackLabel.toolTip = needsOverflowAssist ? safe : nil
        feedbackLabel.setAccessibilityLabel(safe)
        if !safe.isEmpty {
            enableTextCopy(feedbackLabel, value: safe)
        } else {
            feedbackLabel.menu = nil
        }
    }

    func formatBytes(_ bytes: Int64) -> String {
        if bytes <= 0 { return "0 B" }
        return ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }

    func update(force: Bool = false) {
        guard !busy, !confirmDialogOpen else { return }
        let online = app?.reachable == true
        let expired = Date().timeIntervalSince(lastFetchTime) >= 60.0
        if online && !wasOffline && !force && !expired && hasCompletedScan { return }
        fetch(force: force || (online && wasOffline))
    }

    @objc func scanNow() {
        guard !busy, !confirmDialogOpen, app?.reachable == true else { return }
        dismissDetailPopover()
        clearTransientFeedback()
        fetch(force: true)
    }

    func setBusy(_ isBusy: Bool) {
        let reachable = app?.reachable ?? false
        busy = isBusy
        scanButton.setBusy(isBusy, available: reachable)
        retentionPopup.isEnabled = !isBusy && reachable
        restoreLatestButton.isEnabled = !isBusy && reachable
        sheetDoneButton.isEnabled = !isBusy
        if isBusy {
            clearButton.isEnabled = false
            runtimeCacheSwitch.isEnabled = false
            historyLogsSwitch.isEnabled = false
        } else {
            updateSummaryAndControls()
            updateRecoveryFooter()
            if let app, app.pendingLocalizedRebuildAfterMaintenance && app.preferencesController?.maintenanceSheet == nil {
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.busy,
                          let app = self.app,
                          app.pendingLocalizedRebuildAfterMaintenance,
                          app.preferencesController?.maintenanceSheet == nil else { return }
                    app.pendingLocalizedRebuildAfterMaintenance = false
                    app.cachePage = nil
                    app.preferencesController = nil
                    if app.currentPage == 4 {
                        app.navigate(4, force: true)
                    }
                }
            }
        }
    }
}
