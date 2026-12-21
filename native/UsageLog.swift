import Cocoa
import UniformTypeIdentifiers


final class UsageLogController: NSObject, NSTableViewDataSource, NSTableViewDelegate, NSSearchFieldDelegate, NSTextFieldDelegate {
    weak var app: Assistant?
    let sheet = SheetWindow(contentRect: NSRect(x: 0, y: 0, width: 700, height: 540), styleMask: [.titled], backing: .buffered, defer: false)
    let search: NSSearchField = BorderlessSearchField()
    let searchSpinner = NSProgressIndicator()
    let table = NSTableView()
    let listHost = NSView()
    let scroll = TableScrollView()
    let emptyTitle = text(L10n.t("usage_log.loading_rows"), size: 13, weight: .medium, color: Design.secondary)
    let emptyIcon = NSImageView()
    // F08: filtered/searched empty results get an explicit way back instead of a contradictory footer.
    let clearSearchButton = button(L10n.t("usage_log.clear_search"), target: nil, action: #selector(clearSearchOnly))
    let clearFiltersButton = button(L10n.t("usage_log.clear_all_filters"), target: nil, action: #selector(clearFilters))
    let emptyActionsRow = NSStackView()
    let emptyView = NSView()
    var snapshotID: String?
    var loading = false
    var closed = false
    var activeExportWriter: UsageStreamingExportWriter?
    let exportWriteQueue = DispatchQueue(label: "com.gravitybox.usage-export-stream", qos: .userInitiated)
    var handlingJumpToPage = false
    var searchDebounce: DispatchWorkItem?
    let period = DesignSegmentedControl(labels: [L10n.t("usage.period.today"), L10n.t("usage.period.7d"), L10n.t("usage.period.30d"), L10n.t("usage.period.all")], trackingMode: .selectOne, target: nil, action: nil)
    let viewMode = DesignSegmentedControl(labels: [L10n.t("usage_log.mode.events"), L10n.t("usage_log.mode.conversations")], trackingMode: .selectOne, target: nil, action: nil)
    let sortPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    let drillPillButton = button("", target: nil, action: #selector(clearConversationDrilldown))
    let customRangeBadge = pillBadge("", color: Design.blue)
    let environmentPill = EnvironmentContextPill(style: .headerPill, compact: false, minWidth: 68, maxWidth: 180, height: 26)
    let accountPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    let filterRow: NSStackView
    var selectedEnvironmentId: String
    var selectedAccountId: String
    var conversationSortBy = "cost"
    var drillConversationId: String?
    var drillConversationCode: String?
    var drillConversationTitle: String?
    var savedConversationOffset = 0
    var savedConversationQuery = ""
    var isConversationMode: Bool { viewMode.selectedSegment == 1 }
    var currentPageSize: Int { isConversationMode ? 100 : 200 }
    var customStartDate: String?
    var customEndDate: String?
    var customStartSec: Int?
    var customEndExclusiveSec: Int?
    var customRangeLabel: String?
    var localizedCustomRangeLabelProvider: (() -> String?)?
    var hasInheritedCustomRange = false
    var usingCustomRange = false
    var availableEnvironments: [[String: Any]] = []
    var availableAccounts: [[String: Any]] = []
    let status = text(L10n.t("usage_log.loading"), size: 11, color: Design.secondary, wrap: true)
    let previous = button(L10n.t("usage_log.prev_page"), target: nil, action: #selector(previousPage))
    let next = button(L10n.t("usage_log.next_page"), target: nil, action: #selector(nextPage))
    let pageNumber = PageNumberField(string: "1")
    let pageCount = text(L10n.t("usage_log.page_count", ["pages": 1]), size: 11, color: Design.secondary)
    var listScope = ""
    var listScopeFromBackend = false
    var lastReadErrorMessage: String?
    let refreshButton = InlineRefreshButton(L10n.t("common.refresh"), width: 78, target: nil, action: #selector(reloadSnapshot))
    let exportButton = button(L10n.t("usage.export_btn"), target: nil, action: #selector(showExportMenu))
    let headerTitleLabel = text(L10n.t("usage_log.title"), size: 18, weight: .semibold)
    var closeButtonRef: NSButton!
    var languageObserver: NSObjectProtocol?
    var privacyMaskObserver: NSObjectProtocol?
    var cachedHasSshRows = false
    var cachedRemoteHosts: [CanonicalHostEnvironment] = []
    var rows: [[String: Any]] = [] {
        didSet {
            cachedHasSshRows = rows.contains(where: Self.isSshEventRow)
            cachedRemoteHosts = app?.canonicalRemoteHosts() ?? []
        }
    }
    var offset = 0; var total = 0; var requestRevision = 0
    var onDismiss: (() -> Void)?
    let periods = ["today", "7d", "30d", "all"]

    deinit {
        if let writer = activeExportWriter {
            activeExportWriter = nil
            writer.requestCancel()
            exportWriteQueue.async {
                writer.abort()
            }
        }
        searchDebounce?.cancel()
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
        }
        if let privacyMaskObserver {
            NotificationCenter.default.removeObserver(privacyMaskObserver)
        }
    }
    init(
        app: Assistant,
        period selected: String,
        environmentId: String? = nil,
        accountId: String? = nil,
        customStartDate: String? = nil,
        customEndDate: String? = nil,
        customStartSec: Int? = nil,
        customEndExclusiveSec: Int? = nil,
        customRangeLabel: String? = nil,
        localizedCustomRangeLabelProvider: (() -> String?)? = nil
    ) {
        self.app = app
        self.localizedCustomRangeLabelProvider = localizedCustomRangeLabelProvider
        let inheritedEnv = environmentId ?? (app.usagePage?.selectedEnvironmentId ?? app.usageFilterScope.rawEnvironmentId)
        let trimmedEnv = inheritedEnv.trimmingCharacters(in: .whitespacesAndNewlines)
        self.selectedEnvironmentId = trimmedEnv.isEmpty ? "all" : trimmedEnv
        let inheritedAcc = accountId ?? (app.usagePage?.selectedAccountId ?? app.usageSelectedAccount)
        let trimmedAcc = inheritedAcc.trimmingCharacters(in: .whitespacesAndNewlines)
        self.selectedAccountId = (trimmedAcc.isEmpty || trimmedAcc == "unattributed") ? "all" : trimmedAcc
        let s = (customStartDate ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let e = (customEndDate ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let labelTrimmed = (customRangeLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if selected == "custom", let sSec = customStartSec, let eSec = customEndExclusiveSec, eSec > sSec {
            self.customStartDate = s.isEmpty ? nil : s
            self.customEndDate = e.isEmpty ? nil : e
            self.customStartSec = sSec
            self.customEndExclusiveSec = eSec
            self.customRangeLabel = labelTrimmed.isEmpty ? nil : labelTrimmed
            self.hasInheritedCustomRange = true
            self.usingCustomRange = true
            customRangeBadge.title = !labelTrimmed.isEmpty ? labelTrimmed : "\(s) – \(e)"
            customRangeBadge.isHidden = false
        } else if selected == "custom", !s.isEmpty, !e.isEmpty {
            self.customStartDate = s
            self.customEndDate = e
            self.hasInheritedCustomRange = true
            self.usingCustomRange = true
            customRangeBadge.title = "\(s) – \(e)"
            customRangeBadge.isHidden = false
        } else {
            self.hasInheritedCustomRange = false
            self.usingCustomRange = false
            customRangeBadge.isHidden = true
        }
        customRangeBadge.identifier = NSUserInterfaceItemIdentifier("usage-log-custom-range-badge")
        customRangeBadge.label.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        customRangeBadge.translatesAutoresizingMaskIntoConstraints = false
        customRangeBadge.heightAnchor.constraint(equalToConstant: 26).isActive = true
        if let latest = app.usagePage?.latestReport {
            self.availableEnvironments = UsageFilterSupport.extractAvailableEnvironments(from: latest)
            self.availableAccounts = UsageFilterSupport.extractAvailableAccounts(from: latest)
        }
        environmentPill.setAccessibilityLabel(L10n.t("usage_log.env.a11y"))
        accountPopup.controlSize = .regular
        accountPopup.toolTip = nil
        accountPopup.setAccessibilityLabel(L10n.t("usage_log.account.a11y"))
        accountPopup.setContentHuggingPriority(.required, for: .horizontal)
        accountPopup.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        sortPopup.controlSize = .regular
        sortPopup.toolTip = nil
        sortPopup.setAccessibilityLabel(L10n.t("usage_log.sort.a11y"))
        sortPopup.setContentHuggingPriority(.required, for: .horizontal)
        sortPopup.setContentCompressionResistancePriority(.required, for: .horizontal)
        sortPopup.isHidden = true
        drillPillButton.bezelColor = Design.blue
        drillPillButton.controlSize = .small
        drillPillButton.isHidden = true
        drillPillButton.identifier = NSUserInterfaceItemIdentifier("usage-log-drill-pill")
        filterRow = horizontal([drillPillButton, customRangeBadge, environmentPill, accountPopup, flexibleSpace(), sortPopup], spacing: 8)
        filterRow.alignment = .centerY
        filterRow.detachesHiddenViews = true
        filterRow.identifier = NSUserInterfaceItemIdentifier("usage-log-filter-row")
        super.init()
        environmentPill.onSelectScope = { [weak self] scope in
            self?.applyEnvironmentSelection(scope.rawEnvironmentId)
        }
        accountPopup.target = self
        accountPopup.action = #selector(accountChanged(_:))
        sortPopup.target = self
        sortPopup.action = #selector(sortChanged(_:))
        drillPillButton.target = self
        viewMode.selectedSegment = 0
        viewMode.controlSize = .regular
        viewMode.target = self
        viewMode.action = #selector(viewModeChanged)
        viewMode.setAccessibilityLabel(L10n.t("usage_log.mode.a11y"))
        viewMode.identifier = NSUserInterfaceItemIdentifier("usage-log-view-mode")
        viewMode.translatesAutoresizingMaskIntoConstraints = false
        viewMode.heightAnchor.constraint(equalToConstant: 26).isActive = true
        viewMode.setContentHuggingPriority(.required, for: .horizontal)
        viewMode.setContentCompressionResistancePriority(.required, for: .horizontal)
        rebuildSortPopupMenu()
        sheet.title = L10n.t("usage_log.title"); sheet.isReleasedWhenClosed = false; table.rowHeight = 64; table.backgroundColor = .clear
        search.placeholderString = L10n.t("usage_log.search_placeholder"); search.delegate = self; search.setAccessibilityLabel(L10n.t("usage_log.search_a11y"))
        search.isBezeled = false
        search.isBordered = false
        search.drawsBackground = false
        search.focusRingType = .none
        search.font = .systemFont(ofSize: 12)
        search.translatesAutoresizingMaskIntoConstraints = false
        let searchBox = DesignCardBox()
        searchBox.boxType = .custom
        searchBox.cornerRadius = Design.Radius.control
        searchBox.borderWidth = 0.5
        searchBox.borderColor = Design.border
        searchBox.fillColor = Design.subcard
        searchBox.enablesHoverHighlight = false
        searchBox.translatesAutoresizingMaskIntoConstraints = false
        searchBox.addSubview(search)
        NSLayoutConstraint.activate([
            searchBox.heightAnchor.constraint(equalToConstant: 28),
            searchBox.widthAnchor.constraint(greaterThanOrEqualToConstant: 220),
            search.leadingAnchor.constraint(equalTo: searchBox.leadingAnchor, constant: 6),
            search.trailingAnchor.constraint(equalTo: searchBox.trailingAnchor, constant: -6),
            search.topAnchor.constraint(equalTo: searchBox.topAnchor, constant: 2),
            search.bottomAnchor.constraint(equalTo: searchBox.bottomAnchor, constant: -2)
        ])
        if usingCustomRange {
            period.updateSegments(
                labels: [
                    L10n.t("usage.period.today"),
                    L10n.t("usage.period.7d"),
                    L10n.t("usage.period.30d"),
                    L10n.t("usage.period.all"),
                    L10n.t("usage.period.custom")
                ],
                selectedIndex: 4,
                animated: false
            )
        } else {
            period.selectedSegment = periods.firstIndex(of: selected) ?? 0
        }
        period.controlSize = .regular; period.target = self; period.action = #selector(periodChanged)
        period.translatesAutoresizingMaskIntoConstraints = false; period.heightAnchor.constraint(equalToConstant: 28).isActive = true
        table.headerView = nil; table.gridStyleMask = []; table.intercellSpacing = NSSize(width: 0, height: 8)
        table.selectionHighlightStyle = .none; table.focusRingType = .none
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("request")); column.width = 640; column.minWidth = 400; table.addTableColumn(column)
        table.dataSource = self; table.delegate = self
        scroll.tableStyle = .plain; table.style = .plain
        scroll.drawsBackground = false; scroll.hasVerticalScroller = true; scroll.autohidesScrollers = true; scroll.documentView = table
        scroll.automaticallyAdjustsContentInsets = false
        listHost.addSubview(scroll); pin(scroll,to:listHost)
        emptyIcon.image = NSImage(systemSymbolName: "magnifyingglass", accessibilityDescription: nil)
        emptyIcon.contentTintColor = Design.secondary
        emptyIcon.imageScaling = .scaleProportionallyUpOrDown
        emptyIcon.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([emptyIcon.widthAnchor.constraint(equalToConstant: 24), emptyIcon.heightAnchor.constraint(equalToConstant: 24)])
        emptyTitle.alignment = .center
        clearSearchButton.target = self
        clearSearchButton.setAccessibilityLabel(L10n.t("usage_log.clear_search"))
        clearSearchButton.isHidden = true
        clearFiltersButton.target = self
        clearFiltersButton.setAccessibilityLabel(L10n.t("usage_log.clear_all_filters"))
        clearFiltersButton.isHidden = true
        emptyActionsRow.orientation = .horizontal
        emptyActionsRow.alignment = .centerY
        emptyActionsRow.spacing = 8
        emptyActionsRow.detachesHiddenViews = true
        emptyActionsRow.translatesAutoresizingMaskIntoConstraints = false
        emptyActionsRow.addArrangedSubview(clearSearchButton)
        emptyActionsRow.addArrangedSubview(clearFiltersButton)
        emptyActionsRow.isHidden = true
        let empty = vertical([emptyIcon, emptyTitle, emptyActionsRow], spacing: 10); empty.alignment = .centerX
        emptyView.addSubview(empty); empty.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([empty.centerXAnchor.constraint(equalTo:emptyView.centerXAnchor),empty.centerYAnchor.constraint(equalTo:emptyView.centerYAnchor),empty.leadingAnchor.constraint(greaterThanOrEqualTo:emptyView.leadingAnchor,constant:20),empty.trailingAnchor.constraint(lessThanOrEqualTo:emptyView.trailingAnchor,constant:-20)])
        listHost.addSubview(emptyView); pin(emptyView,to:listHost)
        listHost.heightAnchor.constraint(greaterThanOrEqualToConstant: 240).isActive = true
        listHost.setContentHuggingPriority(.defaultLow, for:.vertical)
        previous.target = self; next.target = self; refreshButton.target = self; exportButton.target = self
        previous.isEnabled = false; next.isEnabled = false; exportButton.isEnabled = false
        pageNumber.alignment = .center
        pageNumber.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        pageNumber.focusRingType = .none
        pageNumber.isBezeled = false
        pageNumber.drawsBackground = false
        pageNumber.delegate = self
        pageNumber.setAccessibilityLabel(L10n.t("usage_log.page_a11y"))
        pageNumber.target = self
        pageNumber.action = #selector(jumpToPage)
        pageNumber.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            pageNumber.widthAnchor.constraint(equalToConstant: 46),
            pageNumber.heightAnchor.constraint(equalToConstant: 28)
        ])
        let close = button(L10n.t("usage_log.done"), target: self, action: #selector(closeSheet)); close.bezelColor = Design.blue; close.keyEquivalent = "\r"
        closeButtonRef = close
        searchSpinner.style = .spinning; searchSpinner.controlSize = .small; searchSpinner.isDisplayedWhenStopped = false
        searchSpinner.translatesAutoresizingMaskIntoConstraints = false; searchSpinner.isHidden = true
        NSLayoutConstraint.activate([searchSpinner.widthAnchor.constraint(equalToConstant: 16), searchSpinner.heightAnchor.constraint(equalToConstant: 16)])
        let searchRow = horizontal([searchBox, searchSpinner], spacing: 6); searchRow.alignment = .centerY
        period.setContentHuggingPriority(.required,for:.horizontal); period.setContentCompressionResistancePriority(.required,for:.horizontal)
        let headerLeft = horizontal([headerTitleLabel, viewMode], spacing: 12)
        headerLeft.alignment = .centerY
        let headerActions = horizontal([refreshButton, exportButton], spacing: 8)
        headerActions.alignment = .centerY
        let root = vertical([
            horizontal([headerLeft, flexibleSpace(), headerActions]),
            horizontal([searchRow, period], spacing: 12),
            filterRow,
            listHost,
            status,
            horizontal([previous, next, pageNumber, pageCount, flexibleSpace(), close])
        ], spacing: 12)
        root.detachesHiddenViews = true
        let surface = SheetVisualEffectView(); sheet.isOpaque = false; sheet.backgroundColor = .clear; sheet.contentView = surface
        sheet.onCancelOperation = { [weak self] in self?.closeSheet() }
        let content = fixedPage(root); surface.addSubview(content); pin(content, to: surface); Design.applyControls(surface)
        syncFilterControls()
        languageObserver = NotificationCenter.default.addObserver(
            forName: L10n.didChangeNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            if Thread.isMainThread {
                self?.syncLocalizedChrome()
            } else {
                DispatchQueue.main.async { [weak self] in self?.syncLocalizedChrome() }
            }
        }
        privacyMaskObserver = NotificationCenter.default.addObserver(
            forName: Assistant.privacyMaskDidChangeNotification,
            object: app,
            queue: nil
        ) { [weak self] _ in
            let refresh = {
                guard let self, !self.closed else { return }
                self.syncFilterControls()
                if let err = self.lastReadErrorMessage {
                    let safeErr = self.app?.maskSensitiveText(err) ?? AccountIdentity.maskEmailsInText(err, knownEmails: [], masked: AccountIdentity.isPrivacyMaskEnabled)
                    self.status.stringValue = L10n.t("usage_log.status.read_failed", ["error": safeErr])
                }
                self.table.reloadData()
            }
            if Thread.isMainThread { refresh() } else { DispatchQueue.main.async(execute: refresh) }
        }
    }

    func syncLocalizedChrome() {
        guard !closed, app != nil else { return }
        let title = L10n.t("usage_log.title")
        sheet.title = title
        headerTitleLabel.stringValue = title
        syncSearchPlaceholder()
        var labels = [L10n.t("usage.period.today"), L10n.t("usage.period.7d"), L10n.t("usage.period.30d"), L10n.t("usage.period.all")]
        if hasInheritedCustomRange {
            labels.append(L10n.t("usage.period.custom"))
        }
        for (idx, lbl) in labels.enumerated() where idx < period.segmentCount {
            period.setLabel(lbl, forSegment: idx)
        }
        viewMode.setLabel(L10n.t("usage_log.mode.events"), forSegment: 0)
        viewMode.setLabel(L10n.t("usage_log.mode.conversations"), forSegment: 1)
        viewMode.setAccessibilityLabel(L10n.t("usage_log.mode.a11y"))
        sortPopup.setAccessibilityLabel(L10n.t("usage_log.sort.a11y"))
        rebuildSortPopupMenu()
        if hasInheritedCustomRange {
            if let refreshed = localizedCustomRangeLabelProvider?()?.trimmingCharacters(in: .whitespacesAndNewlines),
               !refreshed.isEmpty {
                customRangeLabel = refreshed
                customRangeBadge.title = refreshed
            } else if let s = customStartDate, let e = customEndDate, !s.isEmpty, !e.isEmpty,
                      (customRangeLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                customRangeBadge.title = "\(s) – \(e)"
            }
            customRangeBadge.invalidateIntrinsicContentSize()
        }
        refreshButton.title = L10n.t("common.refresh")
        refreshButton.invalidateIntrinsicContentSize()
        refreshButton.setAccessibilityLabel(
            refreshButton.isBusy
                ? L10n.t("design.inline_refresh.busy", ["title": refreshButton.title], fallback: "\(refreshButton.title)，刷新中")
                : refreshButton.title
        )
        exportButton.title = L10n.t("usage.export_btn")
        previous.title = L10n.t("usage_log.prev_page")
        next.title = L10n.t("usage_log.next_page")
        closeButtonRef.title = L10n.t("usage_log.done")
        clearSearchButton.title = L10n.t("usage_log.clear_search")
        clearSearchButton.setAccessibilityLabel(L10n.t("usage_log.clear_search"))
        clearFiltersButton.title = L10n.t("usage_log.clear_all_filters")
        clearFiltersButton.setAccessibilityLabel(L10n.t("usage_log.clear_all_filters"))
        pageNumber.setAccessibilityLabel(L10n.t("usage_log.page_a11y"))
        if !listScopeFromBackend && !listScope.isEmpty {
            listScope = L10n.t("usage_log.scope.default")
        }
        let pageSize = currentPageSize
        let pages = max(1, (total + pageSize - 1) / pageSize)
        pageCount.stringValue = L10n.t("usage_log.page_count", ["pages": InterfaceText.formatInteger(pages)])
        if loading {
            status.stringValue = L10n.t("usage_log.loading")
        } else if let err = lastReadErrorMessage {
            let safeErr = app?.maskSensitiveText(err) ?? AccountIdentity.maskEmailsInText(err, knownEmails: [], masked: AccountIdentity.isPrivacyMaskEnabled)
            status.stringValue = L10n.t("usage_log.status.read_failed", ["error": safeErr])
        } else if rows.isEmpty {
            if filterActive {
                status.stringValue = L10n.t("usage_log.status.no_match")
            } else if total == 0 {
                status.stringValue = L10n.t("usage_log.status.no_records_period")
            } else if offset > 0 {
                status.stringValue = L10n.t("usage_log.status.page_empty", ["total": InterfaceText.formatInteger(total)])
            } else {
                status.stringValue = L10n.t("usage_log.status.total", ["total": InterfaceText.formatInteger(total)])
            }
        } else {
            status.stringValue = pageStatus()
        }
        updateEmptyState(failed: lastReadErrorMessage != nil)
        environmentPill.setAccessibilityLabel(L10n.t("usage_log.env.a11y"))
        accountPopup.setAccessibilityLabel(L10n.t("usage_log.account.a11y"))
        syncFilterControls()
        table.reloadData()
    }

    func buildEnvironmentPillItems() -> [EnvironmentContextPill.Item] {
        var items = app?.buildContextPillItems(includeAll: true, includeHistorical: true, includeSharePct: false) ?? [
            EnvironmentContextPill.Item(scope: .all, hostLabel: L10n.t("ssh.scope.all", fallback: "全部")),
            EnvironmentContextPill.Item(scope: .local, hostLabel: L10n.t("ssh.scope.local", fallback: "本机"))
        ]
        var seenIds = Set(items.map(\.id))

        UsageFilterSupport.appendRemoteEnvironmentItems(
            to: &items,
            seenIds: &seenIds,
            environments: availableEnvironments
        )

        for row in rows where Self.isSshEventRow(row) {
            let envId = ((row["environment_id"] as? String) ?? (row["environmentId"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !envId.isEmpty, !seenIds.contains(envId) else { continue }
            seenIds.insert(envId)
            let rawHostLabel = UsageFilterSupport.cleanedHostLabel(
                from: row,
                environments: availableEnvironments,
                canonicalHosts: app?.canonicalRemoteHosts() ?? []
            )
            let hostLabel = SshEnvironmentResolver.displayHostLabel(
                rawHostLabel,
                environmentId: envId,
                masked: AccountIdentity.isPrivacyMaskEnabled
            )
            items.append(EnvironmentContextPill.Item(
                scope: .remote(environmentId: envId),
                hostLabel: hostLabel,
                state: .historicalOnly,
                windowCount: 0
            ))
        }

        UsageFilterSupport.appendFallbackSelectedRemoteItem(
            to: &items,
            seenIds: &seenIds,
            selectedEnvironmentId: selectedEnvironmentId
        )
        return items
    }

    func syncFilterControls() {
        let pillItems = buildEnvironmentPillItems()
        let selectedScope = EnvironmentScope(rawEnvironmentId: selectedEnvironmentId)
        environmentPill.update(items: pillItems, selectedScope: selectedScope)

        let normalizedAcc = UsageFilterSupport.syncAccountPopup(
            accountPopup,
            accounts: availableAccounts,
            cachedAccounts: app?.cachedAccounts ?? [],
            selectedId: selectedAccountId,
            allTitle: L10n.t("usage_log.account.all"),
            maxWidth: 210,
            fitsSelectedTitleOnly: true
        )
        if selectedAccountId == "unattributed"
            || (!(availableAccounts.isEmpty && (app?.cachedAccounts ?? []).isEmpty) && normalizedAcc != selectedAccountId) {
            selectedAccountId = normalizedAcc
        }
        accountPopup.toolTip = nil
        let realAccountIds = Set(
            (accountPopup.menu?.items ?? [])
                .compactMap { $0.representedObject as? String }
                .filter { !$0.isEmpty && $0 != "all" && $0 != "unattributed" }
        )
        accountPopup.isHidden = !(realAccountIds.count > 1 || selectedAccountId != "all")
        sortPopup.isHidden = !isConversationMode
        syncSearchPlaceholder()
        if let code = drillConversationCode, drillConversationId != nil, !isConversationMode {
            let masked = AccountIdentity.isPrivacyMaskEnabled
            let backPrefix = L10n.t("usage_log.conv.back_to_list", fallback: "← 返回对话")
            if !masked, let rawTitle = drillConversationTitle, !rawTitle.isEmpty {
                let compactTitle = rawTitle.count > 22 ? "\(rawTitle.prefix(21))…" : rawTitle
                drillPillButton.title = "\(backPrefix) · \(compactTitle)"
            } else {
                drillPillButton.title = "\(backPrefix) · #\(code)"
            }
            drillPillButton.toolTip = nil
            drillPillButton.setAccessibilityLabel(L10n.t("usage_log.conv.drill_a11y", ["code": code]))
            drillPillButton.isHidden = false
        } else {
            drillPillButton.toolTip = nil
            drillPillButton.isHidden = true
        }
        filterRow.isHidden = drillPillButton.isHidden && customRangeBadge.isHidden && environmentPill.isHidden && accountPopup.isHidden && sortPopup.isHidden
    }

    func syncSearchPlaceholder() {
        if isConversationMode {
            search.placeholderString = L10n.t("usage_log.conv.search_placeholder")
            search.setAccessibilityLabel(L10n.t("usage_log.conv.search_a11y"))
        } else {
            search.placeholderString = L10n.t("usage_log.search_placeholder")
            search.setAccessibilityLabel(L10n.t("usage_log.search_a11y"))
        }
    }

    func rebuildSortPopupMenu() {
        let options: [(String, String)] = [
            ("cost", L10n.t("usage_log.sort.cost")),
            ("tokens", L10n.t("usage_log.sort.tokens")),
            ("requests", L10n.t("usage_log.sort.requests")),
            ("recent", L10n.t("usage_log.sort.recent"))
        ]
        sortPopup.removeAllItems()
        for (key, title) in options {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            item.representedObject = key
            sortPopup.menu?.addItem(item)
        }
        if let idx = options.firstIndex(where: { $0.0 == conversationSortBy }) {
            sortPopup.selectItem(at: idx)
        } else {
            sortPopup.selectItem(at: 0)
        }
        if let cell = sortPopup.cell as? DesignPopUpCell {
            cell.visualStyle = .headerPill
            cell.customHeight = 26
            cell.fitsSelectedTitleOnly = true
            cell.isActiveState = false
        }
        _ = Design.syncPopUpWidth(sortPopup, maxWidth: 160)
        sortPopup.needsDisplay = true
    }

    @objc func viewModeChanged() {
        guard !exporting else { return }
        drillConversationId = nil
        drillConversationCode = nil
        drillConversationTitle = nil
        savedConversationQuery = ""
        offset = 0
        syncFilterControls()
        fetch()
    }

    @objc func sortChanged(_ sender: NSPopUpButton) {
        let next = (sender.selectedItem?.representedObject as? String) ?? "cost"
        _ = Design.syncPopUpWidth(sender, maxWidth: 160)
        guard next != conversationSortBy else { return }
        conversationSortBy = next
        offset = 0
        if isConversationMode { fetch() }
    }

    func openConversationDrilldown(id: String, code: String, title: String?) {
        guard !exporting, !id.isEmpty else { return }
        searchDebounce?.cancel()
        savedConversationOffset = offset
        savedConversationQuery = search.stringValue
        if !search.stringValue.isEmpty {
            search.stringValue = ""
        }
        drillConversationId = id
        drillConversationCode = code
        drillConversationTitle = title
        viewMode.selectedSegment = 0
        offset = 0
        syncFilterControls()
        fetch()
    }

    @objc func clearConversationDrilldown() {
        guard !exporting else { return }
        searchDebounce?.cancel()
        drillConversationId = nil
        drillConversationCode = nil
        drillConversationTitle = nil
        search.stringValue = savedConversationQuery
        savedConversationQuery = ""
        viewMode.selectedSegment = 1
        offset = savedConversationOffset
        syncFilterControls()
        fetch()
    }
    func show(in window: NSWindow, onDismiss: @escaping () -> Void) {
        self.onDismiss = onDismiss
        guard let app else { return }
        app.presentRetainedSheet(controller: self, sheet: sheet, in: window) { [weak self] _ in
            self?.onDismiss?()
        }
        fetch()
    }
    @objc func reloadSnapshot() {
        guard !loading, !exporting else { return }
        if let snapshotID { app?.bridge.send(["command":"usage_snapshot_release","snapshotId":snapshotID]) { _ in } }
        snapshotID = nil; offset = 0; fetch(force: true)
    }
    @objc func closeSheet() {
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
            self.languageObserver = nil
        }
        if let privacyMaskObserver {
            NotificationCenter.default.removeObserver(privacyMaskObserver)
            self.privacyMaskObserver = nil
        }
        if let snapshotID { app?.bridge.send(["command":"usage_snapshot_release","snapshotId":snapshotID]) { _ in } }
        if let writer = activeExportWriter {
            activeExportWriter = nil
            writer.requestCancel()
            exportWriteQueue.async {
                writer.abort()
            }
        }
        snapshotID = nil; closed = true; requestRevision += 1; searchDebounce?.cancel(); sheet.sheetParent?.endSheet(sheet) }
    @objc func periodChanged() {
        let selectedIdx = period.selectedSegment
        let nextUsingCustom = hasInheritedCustomRange && selectedIdx == 4
        if nextUsingCustom {
            guard !usingCustomRange else { return }
            usingCustomRange = true
            customRangeBadge.isHidden = false
            if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
            snapshotID = nil
            syncFilterControls()
        } else if usingCustomRange {
            usingCustomRange = false
            customRangeBadge.isHidden = true
            if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
            snapshotID = nil
            syncFilterControls()
        } else {
            if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
            snapshotID = nil
        }
        offset = 0
        fetch()
    }
    func applyEnvironmentSelection(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.isEmpty ? "all" : trimmed
        guard normalized != selectedEnvironmentId else { return }
        if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
        snapshotID = nil
        selectedEnvironmentId = normalized
        offset = 0
        fetch()
    }
    @objc func accountChanged(_ sender: NSPopUpButton) {
        let next = ((sender.selectedItem?.representedObject as? String) ?? "all").trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = (next.isEmpty || next == "unattributed") ? "all" : next
        if let cell = sender.cell as? DesignPopUpCell {
            cell.visualStyle = .headerPill
            cell.customHeight = 26
            cell.fitsSelectedTitleOnly = true
            cell.isActiveState = (normalized != "all")
        }
        _ = Design.syncPopUpWidth(sender, maxWidth: 210)
        sender.toolTip = nil
        sender.needsDisplay = true
        guard normalized != selectedAccountId else { return }
        if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
        snapshotID = nil
        selectedAccountId = normalized
        offset = 0
        fetch()
    }
    func controlTextDidChange(_ obj: Notification) {
        guard obj.object as? NSSearchField === search else { return }
        searchDebounce?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.offset = 0; self?.fetch(fromSearch: true) }
        searchDebounce = work; DispatchQueue.main.asyncAfter(deadline:.now()+0.18,execute:work)
    }
    func controlTextDidBeginEditing(_ obj: Notification) {
        if obj.object as? NSTextField === pageNumber {
            pageNumber.needsDisplay = true
        }
    }
    func controlTextDidEndEditing(_ obj: Notification) {
        guard !handlingJumpToPage, !loading, !exporting, obj.object as? NSTextField === pageNumber else { return }
        pageNumber.needsDisplay = true
        let pageSize = currentPageSize
        let pages = max(1, (total + pageSize - 1) / pageSize)
        let current = offset / pageSize + 1
        let raw = pageNumber.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let number = Int(raw), (1...pages).contains(number) else {
            pageNumber.stringValue = "\(current)"
            return
        }
        pageNumber.stringValue = "\(number)"
        if number != current {
            offset = (number - 1) * pageSize
            fetch()
        }
    }
    @objc func jumpToPage() {
        guard !handlingJumpToPage, !loading, !exporting else { return }
        handlingJumpToPage = true
        defer { handlingJumpToPage = false }
        let pageSize = currentPageSize
        let pages = max(1, (total + pageSize - 1) / pageSize)
        let current = offset / pageSize + 1
        let raw = pageNumber.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let number = Int(raw), (1...pages).contains(number) else {
            status.stringValue = L10n.t("usage_log.page_range_error", ["pages": InterfaceText.formatInteger(pages)])
            pageNumber.stringValue = "\(current)"
            pageNumber.needsDisplay = true
            return
        }
        pageNumber.stringValue = "\(number)"
        pageNumber.needsDisplay = true
        if number == current {
            sheet.makeFirstResponder(nil)
            return
        }
        offset = (number - 1) * pageSize
        sheet.makeFirstResponder(nil)
        fetch()
    }
    func pageStatus() -> String {
        if rows.isEmpty {
            return isConversationMode ? L10n.t("usage_log.conv.empty") : L10n.t("usage_log.status.empty")
        }
        let key = isConversationMode ? "usage_log.conv.status_page" : "usage_log.status.page"
        return L10n.t(key, [
            "scope": listScope,
            "total": InterfaceText.formatInteger(total),
            "start": InterfaceText.formatInteger(offset + 1),
            "end": InterfaceText.formatInteger(offset + rows.count)
        ])
    }
    @objc func previousPage() { offset = max(0, offset - currentPageSize); fetch() }
    @objc func nextPage() { offset += currentPageSize; fetch() }
    var hasSearchQuery: Bool {
        !search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var hasScopeFilter: Bool {
        selectedEnvironmentId != "all" || selectedAccountId != "all" || drillConversationId != nil
    }

    /// F08: true when a search term or scope filter is narrowing the list.
    var filterActive: Bool {
        hasSearchQuery || hasScopeFilter
    }

    /// 仅清除搜索词，保留当前账号和环境范围（防止误扩大列表与导出范围）。
    @objc func clearSearchOnly() {
        searchDebounce?.cancel()
        search.stringValue = ""
        offset = 0
        fetch()
    }

    @objc func clearFilters() {
        searchDebounce?.cancel()
        search.stringValue = ""
        drillConversationId = nil
        drillConversationCode = nil
        drillConversationTitle = nil
        savedConversationQuery = ""
        if selectedEnvironmentId != "all" || selectedAccountId != "all" {
            if let snapshotID { app?.bridge.send(["command": "usage_snapshot_release", "snapshotId": snapshotID]) { _ in } }
            snapshotID = nil
            selectedEnvironmentId = "all"
            selectedAccountId = "all"
        }
        syncFilterControls()
        offset = 0
        fetch()
    }
    var exporting = false
}
