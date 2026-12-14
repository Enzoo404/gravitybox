import Cocoa


#if NATIVE_UI_TEST
/// @testonly 仅保留供 Wave 3 更新 `test/native-ui.swift:5605-5638` 前保持类型检查通过；业务侧已全量迁移至 `EnvironmentContextPill`。
final class EnvironmentPickerControl: NSView {
    struct Option: Equatable {
        enum Kind: Equatable {
            case all
            case local
            case ssh
        }

        let id: String
        let hostLabel: String
        let kind: Kind
        let state: SshHostState
        let windowCount: Int
        let tooltip: String?

        init(
            id: String,
            hostLabel: String,
            kind: Kind,
            state: SshHostState = .online,
            windowCount: Int = 1,
            tooltip: String? = nil
        ) {
            self.id = id
            self.hostLabel = hostLabel
            self.kind = kind
            self.state = state
            self.windowCount = windowCount
            self.tooltip = tooltip
        }
    }

    private struct RenderFingerprint: Equatable {
        let options: [Option]
        var selectedId: String
        let usePopUp: Bool
        let locale: String
        var fitsSelectedTitleOnly: Bool
        var popUpMaxWidth: CGFloat?
    }

    var includeAll: Bool
    let compact: Bool
    var allTitle: String
    var localTitle: String
    var maxSegmentedRemoteCount: Int
    var maxSegmentedWidth: CGFloat?
    var fitsSelectedTitleOnly: Bool {
        didSet {
            guard oldValue != fitsSelectedTitleOnly else { return }
            if let cell = popUpButton.cell as? DesignPopUpCell {
                cell.fitsSelectedTitleOnly = fitsSelectedTitleOnly
            }
            if isUsingPopUp && !isHidden {
                syncPopUpLayoutWidth()
                invalidateIntrinsicContentSize()
            }
            renderedFingerprint?.fitsSelectedTitleOnly = fitsSelectedTitleOnly
        }
    }
    var popUpMaxWidth: CGFloat? {
        didSet {
            guard oldValue != popUpMaxWidth else { return }
            if isUsingPopUp && !isHidden {
                syncPopUpLayoutWidth()
                invalidateIntrinsicContentSize()
            }
            renderedFingerprint?.popUpMaxWidth = popUpMaxWidth
        }
    }
    var forcePopUpOnly: Bool {
        didSet {
            guard oldValue != forcePopUpOnly, !isHidden, !options.isEmpty else { return }
            let usePopUp = evaluateShouldUsePopUp(for: options)
            if usePopUp != isUsingPopUp {
                applyPresentationMode(options: options, selectedId: selectedId, animated: false, usePopUp: usePopUp)
                renderedFingerprint = RenderFingerprint(
                    options: options,
                    selectedId: selectedId,
                    usePopUp: usePopUp,
                    locale: L10n.shared.currentLocale,
                    fitsSelectedTitleOnly: fitsSelectedTitleOnly,
                    popUpMaxWidth: popUpMaxWidth
                )
            }
        }
    }

    let segmentedControl: DesignSegmentedControl
    let popUpButton: NSPopUpButton
    var onSelect: ((String) -> Void)?

    private let contentStack = NSStackView()
    private(set) var options: [Option] = []
    private(set) var selectedId: String = "local"
    private(set) var isUsingPopUp: Bool = false
    private var segmentIds: [String] = []
    private var renderedFingerprint: RenderFingerprint?

    init(
        includeAll: Bool = true,
        compact: Bool = false,
        allTitle: String = L10n.t("ssh.context.all", fallback: "总计"),
        localTitle: String = L10n.t("ssh.context.local", fallback: "本机"),
        maxSegmentedRemoteCount: Int = 1,
        maxSegmentedWidth: CGFloat? = nil,
        forcePopUpOnly: Bool = false,
        fitsSelectedTitleOnly: Bool = false,
        popUpMaxWidth: CGFloat? = nil
    ) {
        self.includeAll = includeAll
        self.compact = compact
        self.allTitle = allTitle
        self.localTitle = localTitle
        self.maxSegmentedRemoteCount = max(0, maxSegmentedRemoteCount)
        self.maxSegmentedWidth = maxSegmentedWidth
        self.forcePopUpOnly = forcePopUpOnly
        self.fitsSelectedTitleOnly = fitsSelectedTitleOnly
        self.popUpMaxWidth = popUpMaxWidth

        let segMaxW: CGFloat = compact ? 132 : 185
        self.segmentedControl = DesignSegmentedControl(
            labels: [],
            trackingMode: .selectOne,
            target: nil,
            action: nil,
            compact: compact,
            equalWidthSegments: false,
            maxSegmentWidth: segMaxW
        )
        self.popUpButton = DesignPopUpButton(frame: .zero, pullsDown: false)

        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false

        segmentedControl.target = self
        segmentedControl.action = #selector(segmentSelectionChanged(_:))

        popUpButton.controlSize = compact ? .small : .regular
        popUpButton.autoenablesItems = false
        popUpButton.target = self
        popUpButton.action = #selector(popUpSelectionChanged(_:))
        Design.applyControls(popUpButton)
        if let cell = popUpButton.cell as? DesignPopUpCell {
            cell.leadingSymbolName = nil
            cell.leadingImage = SshTerminalIcon.image(pointSize: compact ? 11.5 : 12.5)
            cell.fitsSelectedTitleOnly = fitsSelectedTitleOnly
        }

        contentStack.orientation = .horizontal
        contentStack.alignment = .centerY
        contentStack.spacing = 0
        contentStack.detachesHiddenViews = true
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        contentStack.addArrangedSubview(segmentedControl)
        contentStack.addArrangedSubview(popUpButton)
        addSubview(contentStack)
        NSLayoutConstraint.activate([
            contentStack.leadingAnchor.constraint(equalTo: leadingAnchor),
            contentStack.trailingAnchor.constraint(equalTo: trailingAnchor),
            contentStack.topAnchor.constraint(equalTo: topAnchor),
            contentStack.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])

        popUpButton.isHidden = true
        let defaultA11y = L10n.t("ssh.picker.a11y", fallback: "切换环境视角")
        segmentedControl.setAccessibilityLabel(defaultA11y)
        popUpButton.setAccessibilityLabel(defaultA11y)
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func setAccessibilityLabel(_ accessibilityLabel: String?) {
        super.setAccessibilityLabel(accessibilityLabel)
        let resolved = (accessibilityLabel?.isEmpty == false)
            ? accessibilityLabel
            : L10n.t("ssh.picker.a11y", fallback: "切换环境视角")
        segmentedControl.setAccessibilityLabel(resolved)
        popUpButton.setAccessibilityLabel(resolved)
    }

    override var intrinsicContentSize: NSSize {
        if isHidden {
            return .zero
        }
        return isUsingPopUp ? popUpButton.intrinsicContentSize : segmentedControl.intrinsicContentSize
    }

    override func layout() {
        super.layout()
        if !isHidden && !options.isEmpty {
            let shouldUsePopUp = evaluateShouldUsePopUp(for: options)
            if shouldUsePopUp != isUsingPopUp {
                applyPresentationMode(options: options, selectedId: selectedId, animated: false, usePopUp: shouldUsePopUp)
                renderedFingerprint = RenderFingerprint(
                    options: options,
                    selectedId: selectedId,
                    usePopUp: shouldUsePopUp,
                    locale: L10n.shared.currentLocale,
                    fitsSelectedTitleOnly: fitsSelectedTitleOnly,
                    popUpMaxWidth: popUpMaxWidth
                )
            }
        }
    }

    func update(options incoming: [Option], selectedId rawSelectedId: String, animated: Bool = false) {
        let effectiveOptions = includeAll ? incoming : incoming.filter { $0.kind != .all }
        let sshOptions = effectiveOptions.filter { $0.kind == .ssh }
        let normalizedSelected = rawSelectedId.trimmingCharacters(in: .whitespacesAndNewlines)

        if sshOptions.isEmpty && (normalizedSelected.isEmpty || normalizedSelected == "all" || normalizedSelected == "local" || !effectiveOptions.contains(where: { $0.id == normalizedSelected })) {
            let wasHidden = isHidden
            self.options = effectiveOptions
            self.selectedId = normalizedSelected.isEmpty ? (includeAll ? "all" : "local") : normalizedSelected
            self.segmentIds = []
            self.renderedFingerprint = nil
            if !wasHidden {
                self.isHidden = true
                invalidateIntrinsicContentSize()
            }
            return
        }

        let wasHidden = isHidden
        if wasHidden {
            self.isHidden = false
        }
        self.options = effectiveOptions
        let resolvedSelectedId: String
        if effectiveOptions.contains(where: { $0.id == normalizedSelected }) {
            resolvedSelectedId = normalizedSelected
        } else {
            resolvedSelectedId = effectiveOptions.first?.id ?? (includeAll ? "all" : "local")
        }
        self.selectedId = resolvedSelectedId

        let usePopUp = evaluateShouldUsePopUp(for: effectiveOptions)
        let fingerprint = RenderFingerprint(
            options: effectiveOptions,
            selectedId: resolvedSelectedId,
            usePopUp: usePopUp,
            locale: L10n.shared.currentLocale,
            fitsSelectedTitleOnly: fitsSelectedTitleOnly,
            popUpMaxWidth: popUpMaxWidth
        )
        if !wasHidden, renderedFingerprint == fingerprint {
            return
        }
        renderedFingerprint = fingerprint
        applyPresentationMode(options: effectiveOptions, selectedId: resolvedSelectedId, animated: animated, usePopUp: usePopUp)
    }

    private func evaluateShouldUsePopUp(for effectiveOptions: [Option]) -> Bool {
        let sshCount = effectiveOptions.filter { $0.kind == .ssh }.count
        if forcePopUpOnly && sshCount > 0 {
            return true
        }
        if sshCount > maxSegmentedRemoteCount {
            return true
        }
        let labels = effectiveOptions.map { segmentDisplayTitle(for: $0) }
        let estimatedWidth = estimatedSegmentedWidth(for: labels)
        let availableWidth = resolvedWidthBudget()
        return estimatedWidth > availableWidth
    }

    private func resolvedWidthBudget() -> CGFloat {
        let viewWidth = bounds.width > 40 ? bounds.width : (superview?.bounds.width ?? 0)
        if let maxSegmentedWidth {
            return viewWidth > 40 ? min(viewWidth, maxSegmentedWidth) : maxSegmentedWidth
        }
        if viewWidth > 40 {
            return viewWidth
        }
        return compact ? 250 : 380
    }

    private func estimatedSegmentedWidth(for labels: [String]) -> CGFloat {
        guard !labels.isEmpty else { return 0 }
        let fontSize: CGFloat = compact ? 11.5 : 12
        let hPad: CGFloat = compact ? 18 : 22
        let minW: CGFloat = compact ? 44 : 54
        let segMaxW: CGFloat = compact ? 132 : 185
        let font = NSFont.systemFont(ofSize: fontSize, weight: .semibold)
        var total: CGFloat = 6
        for (idx, label) in labels.enumerated() {
            let textW = ceil((label as NSString).size(withAttributes: [.font: font]).width) + hPad
            total += min(segMaxW, max(minW, textW))
            if idx > 0 { total += 2 }
        }
        return total
    }

    private func applyPresentationMode(
        options effectiveOptions: [Option],
        selectedId resolvedSelectedId: String,
        animated: Bool,
        usePopUp: Bool
    ) {
        isUsingPopUp = usePopUp
        if usePopUp {
            segmentedControl.isHidden = true
            popUpButton.isHidden = false
            rebuildPopUpMenu(options: effectiveOptions, selectedId: resolvedSelectedId)
        } else {
            popUpButton.isHidden = true
            segmentedControl.isHidden = false
            segmentIds = effectiveOptions.map(\.id)
            let labels = effectiveOptions.map { segmentDisplayTitle(for: $0) }
            let selectedIdx = segmentIds.firstIndex(of: resolvedSelectedId) ?? 0
            segmentedControl.updateSegments(
                labels: labels,
                tooltips: nil,
                selectedIndex: selectedIdx,
                animated: animated && Design.shouldAnimate(in: segmentedControl)
            )
        }
        invalidateIntrinsicContentSize()
    }

    private func segmentDisplayTitle(for option: Option) -> String {
        switch option.kind {
        case .all:
            return option.hostLabel.isEmpty ? allTitle : option.hostLabel
        case .local:
            return option.hostLabel.isEmpty ? localTitle : option.hostLabel
        case .ssh:
            let resolved = Self.resolvedDisplayHostLabel(option.hostLabel, fallbackId: option.id)
            return Self.compactHostLabel(resolved, maxLength: compact ? 12 : 16)
        }
    }

    private func rebuildPopUpMenu(options effectiveOptions: [Option], selectedId resolvedSelectedId: String) {
        let menu = NSMenu()
        menu.autoenablesItems = false

        let baseGroup = effectiveOptions.filter { $0.kind == .all || $0.kind == .local }
        let onlineSshGroup = effectiveOptions.filter { $0.kind == .ssh && $0.state.isOnlineOrAuthExpired }
        let offlineSshGroup = effectiveOptions.filter { $0.kind == .ssh && $0.state.isOfflineLike }

        for opt in baseGroup {
            menu.addItem(makeMenuItem(for: opt))
        }

        if !onlineSshGroup.isEmpty {
            if !menu.items.isEmpty {
                menu.addItem(.separator())
            }
            menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("ssh.picker.group.online", fallback: "在线 SSH")))
            for opt in onlineSshGroup {
                menu.addItem(makeMenuItem(for: opt))
            }
        }

        if !offlineSshGroup.isEmpty {
            if !menu.items.isEmpty {
                menu.addItem(.separator())
            }
            menu.addItem(NSMenuItem.sectionHeader(title: L10n.t("ssh.picker.group.offline", fallback: "离线 / 历史 SSH")))
            for opt in offlineSshGroup {
                menu.addItem(makeMenuItem(for: opt))
            }
        }

        popUpButton.menu = menu
        if let targetItem = menu.items.first(where: { ($0.representedObject as? String) == resolvedSelectedId }) {
            popUpButton.select(targetItem)
        } else if let firstSelectable = menu.items.first(where: { $0.representedObject != nil }) {
            popUpButton.select(firstSelectable)
        }

        let selectedOption = effectiveOptions.first(where: { $0.id == resolvedSelectedId }) ?? effectiveOptions.first
        if let cell = popUpButton.cell as? DesignPopUpCell {
            cell.fitsSelectedTitleOnly = fitsSelectedTitleOnly
            applyLeadingIcon(for: selectedOption?.kind ?? .ssh, to: cell)
        }

        syncPopUpLayoutWidth()
    }

    private func resolvedPopUpMaxWidth() -> CGFloat {
        if let popUpMaxWidth {
            return popUpMaxWidth
        }
        return maxSegmentedWidth ?? (compact ? 210 : 280)
    }

    private func syncPopUpLayoutWidth() {
        let maxPopupW = resolvedPopUpMaxWidth()
        _ = Design.syncPopUpWidth(popUpButton, maxWidth: maxPopupW)
        if let existingMax = popUpButton.constraints.first(where: { $0.identifier == "env-picker-popup-max-width" }) {
            existingMax.constant = maxPopupW
        } else {
            let maxC = popUpButton.widthAnchor.constraint(lessThanOrEqualToConstant: maxPopupW)
            maxC.identifier = "env-picker-popup-max-width"
            maxC.priority = NSLayoutConstraint.Priority(999)
            maxC.isActive = true
        }
        popUpButton.invalidateIntrinsicContentSize()
    }

    private func applyLeadingIcon(for kind: Option.Kind, to cell: DesignPopUpCell) {
        switch kind {
        case .all:
            cell.leadingImage = nil
            cell.leadingSymbolName = "square.3.layers.3d"
        case .local:
            cell.leadingImage = nil
            cell.leadingSymbolName = "laptopcomputer"
        case .ssh:
            cell.leadingImage = SshTerminalIcon.image(pointSize: compact ? 11.5 : 12.5)
            cell.leadingSymbolName = nil
        }
    }

    private func makeMenuItem(for option: Option) -> NSMenuItem {
        let plainTitle: String
        let iconKind: EnvironmentContextPill.Item.Kind
        switch option.kind {
        case .all:
            plainTitle = option.hostLabel.isEmpty ? allTitle : option.hostLabel
            iconKind = .all
        case .local:
            plainTitle = option.hostLabel.isEmpty ? localTitle : option.hostLabel
            iconKind = .local
        case .ssh:
            let host = Self.resolvedDisplayHostLabel(option.hostLabel, fallbackId: option.id)
            iconKind = .ssh
            switch option.state {
            case .online:
                plainTitle = option.windowCount > 1 ? "\(host) (\(option.windowCount))" : host
            case .authExpired, .offlineRecent, .historicalOnly:
                plainTitle = "\(host) · \(option.state.localizedStateLabel)"
            }
        }

        let item = NSMenuItem(title: plainTitle, action: nil, keyEquivalent: "")
        item.representedObject = option.id
        item.isEnabled = true
        item.toolTip = nil
        item.image = SshEnvironmentVisuals.leadingIcon(for: iconKind, pointSize: 12)
        if option.kind == .ssh {
            item.attributedTitle = makeAttributedSshMenuTitle(for: option, plainTitle: plainTitle)
        }
        return item
    }

    private func makeAttributedSshMenuTitle(for option: Option, plainTitle: String) -> NSAttributedString {
        let dotColor = SshEnvironmentVisuals.statusDotColor(for: option.state)
        let dotChar = "\(SshEnvironmentVisuals.statusDotChar(for: option.state)) "
        let font = NSFont.menuFont(ofSize: compact ? 12 : 13)
        let dotFont = NSFont.systemFont(ofSize: 8.5, weight: .bold)
        let attr = NSMutableAttributedString(
            string: dotChar,
            attributes: [.foregroundColor: dotColor, .font: dotFont, .baselineOffset: 1.0]
        )
        let textColor: NSColor = option.state.isOfflineLike ? NSColor.secondaryLabelColor : NSColor.labelColor
        attr.append(NSAttributedString(string: plainTitle, attributes: [.foregroundColor: textColor, .font: font]))
        return attr
    }

    static func cleanHostLabel(_ raw: String) -> String {
        SshEnvironmentResolver.cleanHostLabel(raw)
    }

    private static func resolvedDisplayHostLabel(_ rawHost: String, fallbackId: String) -> String {
        SshEnvironmentResolver.displayHostLabel(
            rawHost,
            environmentId: fallbackId,
            masked: AccountIdentity.isPrivacyMaskEnabled
        )
    }

    private static func compactHostLabel(_ raw: String, maxLength: Int) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return L10n.t("ssh.remote_fallback", fallback: "远端") }
        guard trimmed.count > maxLength, maxLength > 3 else { return trimmed }
        return String(trimmed.prefix(maxLength - 1)) + "…"
    }

    @objc private func segmentSelectionChanged(_ sender: DesignSegmentedControl) {
        let idx = sender.selectedSegment
        guard segmentIds.indices.contains(idx) else { return }
        let nextId = segmentIds[idx]
        selectedId = nextId
        renderedFingerprint?.selectedId = nextId
        onSelect?(nextId)
    }

    @objc private func popUpSelectionChanged(_ sender: NSPopUpButton) {
        guard let nextId = sender.selectedItem?.representedObject as? String else { return }
        selectedId = nextId
        if let cell = sender.cell as? DesignPopUpCell,
           let matched = options.first(where: { $0.id == nextId }) {
            applyLeadingIcon(for: matched.kind, to: cell)
            if fitsSelectedTitleOnly {
                syncPopUpLayoutWidth()
                invalidateIntrinsicContentSize()
            }
            sender.needsDisplay = true
        }
        renderedFingerprint?.selectedId = nextId
        onSelect?(nextId)
    }
}
#endif
