import Cocoa
import UniformTypeIdentifiers

struct ExportAccountOption {
    let id: String
    let title: String
    let tooltip: String
}

private final class ExportAccountListDocumentView: NSView {
    override var isFlipped: Bool { true }
}

final class ExportAccountPickerView: NSView {
    static let pickerWidth: CGFloat = 380
    private static let rowHeight: CGFloat = 26
    private static let verticalPadding: CGFloat = 6
    private static let maxListHeight: CGFloat = 182
    private static let headerHeight: CGFloat = 24
    private static let headerSpacing: CGFloat = 8

    let options: [ExportAccountOption]
    private(set) var checkboxes: [NSButton] = []
    let summaryLabel: NSTextField
    private let selectAllButton: NSButton
    private let selectNoneButton: NSButton
    private let containerView: NSView
    var onSelectionChange: (([String]) -> Void)?

    var selectedIds: [String] {
        zip(options, checkboxes).compactMap { opt, box in
            box.state == .on ? opt.id : nil
        }
    }

    init(options: [ExportAccountOption]) {
        self.options = options
        let contentHeight = CGFloat(options.count) * Self.rowHeight + Self.verticalPadding * 2
        let listHeight = min(Self.maxListHeight, max(Self.rowHeight + Self.verticalPadding * 2, contentHeight))
        let totalHeight = Self.headerHeight + Self.headerSpacing + listHeight

        self.summaryLabel = text("", size: 11.5, weight: .medium, color: Design.secondary)
        self.selectAllButton = NSButton(title: L10n.t("accounts.export.select_all", fallback: "全选"), target: nil, action: nil)
        self.selectNoneButton = NSButton(title: L10n.t("accounts.export.select_none", fallback: "清空"), target: nil, action: nil)
        self.containerView = NSView(frame: NSRect(x: 0, y: 0, width: Self.pickerWidth, height: listHeight))

        super.init(frame: NSRect(x: 0, y: 0, width: Self.pickerWidth, height: totalHeight))

        summaryLabel.lineBreakMode = .byTruncatingTail
        addSubview(summaryLabel)

        for btn in [selectAllButton, selectNoneButton] {
            btn.bezelStyle = .rounded
            btn.controlSize = .small
            btn.font = .systemFont(ofSize: 11, weight: .medium)
            btn.target = self
        }
        selectAllButton.action = #selector(selectAllClicked)
        selectNoneButton.action = #selector(selectNoneClicked)
        selectAllButton.sizeToFit()
        selectNoneButton.sizeToFit()
        let noneWidth = max(44, ceil(selectNoneButton.frame.width))
        let allWidth = max(44, ceil(selectAllButton.frame.width))
        let btnY = listHeight + Self.headerSpacing + 1
        selectNoneButton.frame = NSRect(x: Self.pickerWidth - noneWidth, y: btnY, width: noneWidth, height: 22)
        selectAllButton.frame = NSRect(x: Self.pickerWidth - noneWidth - 6 - allWidth, y: btnY, width: allWidth, height: 22)
        summaryLabel.frame = NSRect(
            x: 0,
            y: listHeight + Self.headerSpacing + 3,
            width: max(80, selectAllButton.frame.minX - 8),
            height: 18
        )
        addSubview(selectAllButton)
        addSubview(selectNoneButton)

        containerView.wantsLayer = true
        containerView.layer?.cornerRadius = 8
        containerView.layer?.borderWidth = 1
        applyContainerColors()
        addSubview(containerView)

        let scrollView = NSScrollView(frame: containerView.bounds.insetBy(dx: 1, dy: 1))
        scrollView.drawsBackground = false
        scrollView.hasVerticalScroller = contentHeight > listHeight
        scrollView.autohidesScrollers = true
        scrollView.borderType = .noBorder
        containerView.addSubview(scrollView)

        let docWidth = scrollView.contentSize.width
        let docView = ExportAccountListDocumentView(frame: NSRect(x: 0, y: 0, width: docWidth, height: contentHeight))
        for (idx, opt) in options.enumerated() {
            let box = NSButton(checkboxWithTitle: opt.title, target: self, action: #selector(checkboxToggled(_:)))
            box.state = .on
            box.font = .systemFont(ofSize: 12, weight: .regular)
            box.lineBreakMode = .byTruncatingMiddle
            box.toolTip = opt.tooltip
            box.frame = NSRect(
                x: 10,
                y: Self.verticalPadding + CGFloat(idx) * Self.rowHeight,
                width: max(120, docWidth - 20),
                height: Self.rowHeight
            )
            docView.addSubview(box)
            checkboxes.append(box)
        }
        scrollView.documentView = docView
        docView.scroll(NSPoint(x: 0, y: 0))

        updateSummaryAndButtons()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func applyContainerColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            containerView.layer?.borderColor = NSColor.separatorColor.cgColor
            containerView.layer?.backgroundColor = NSColor.controlBackgroundColor.cgColor
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyContainerColors()
    }

    @objc private func checkboxToggled(_ sender: NSButton) {
        notifySelectionChanged()
    }

    @objc func selectAllClicked() {
        for box in checkboxes { box.state = .on }
        notifySelectionChanged()
    }

    @objc func selectNoneClicked() {
        for box in checkboxes { box.state = .off }
        notifySelectionChanged()
    }

    func setSelected(_ selected: Bool, forId id: String) {
        for (opt, box) in zip(options, checkboxes) where opt.id == id {
            box.state = selected ? .on : .off
        }
        notifySelectionChanged()
    }

    private func updateSummaryAndButtons() {
        let selected = selectedIds.count
        let total = options.count
        summaryLabel.stringValue = L10n.t(
            "accounts.export.select_title",
            ["selected": selected, "total": total],
            fallback: "选择要导出的账号（已选 \(selected)/\(total)）"
        )
        selectAllButton.isEnabled = selected < total
        selectNoneButton.isEnabled = selected > 0
    }

    private func notifySelectionChanged() {
        updateSummaryAndButtons()
        onSelectionChange?(selectedIds)
    }
}

final class AddAccountSheet: NSObject {
    static let sheetWidth: CGFloat = 460
    static let initialHeight: CGFloat = 370

    private weak var app: Assistant?
    let accountCount: Int
    private let providedAccounts: [[String: Any]]?
    let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: AddAccountSheet.sheetWidth, height: AddAccountSheet.initialHeight),
        styleMask: [.titled],
        backing: .buffered,
        defer: false
    )
    let status = text("", size: 12, color: Design.secondary, wrap: true)
    let spinner = NSProgressIndicator()
    let currentButton = button(L10n.t("add_account.save_current", fallback: "保存当前账号"), target: nil, action: #selector(saveCurrent))
    let importJsonButton = button(L10n.t("add_account.import_menu_btn", fallback: "导入"), target: nil, action: #selector(showImportMenu(_:)))
    let exportButton = button(L10n.t("add_account.export_btn", fallback: "导出文件…"), target: nil, action: #selector(exportAccounts))
    let cancelButton = button(L10n.t("common.cancel", fallback: "取消"), target: nil, action: #selector(cancel))
    private var feedback: NSStackView!
    private var languageObserver: NSObjectProtocol?
    private var privacyMaskObserver: NSObjectProtocol?
    private var isClosed = false
    private var rawCurrentEmail = ""
    private var headerTitleLabel: NSTextField!
    private var saveCurrentTitleLabel: NSTextField!
    private var saveCurrentSubLabel: NSTextField!
    private var transferSectionLabel: NSTextField!
    private var importJsonTitleLabel: NSTextField!
    private var importJsonSubLabel: NSTextField!
    private var exportTitleLabel: NSTextField!
    private var exportSubLabel: NSTextField!
    private var saveEmailCopyTitle: NSTextField?
    private var contentViewRef: NSView?
    private var rawFailureMessage: String?
    private var postDismissAction: (() -> Void)?
    var saved: () -> Void
    var onDismiss: (() -> Void)?
    var filePickerHook: (() -> [URL]?)?
    var localScanConfirmHook: (([String]) -> Bool)?
    var expiredNoticeHook: ((String, String) -> Void)?
    var exportConfirmHook: (() -> Bool)?
    var exportSelectionHook: (([ExportAccountOption]) -> [String]?)?
    var exportSavePanelHook: ((String) -> URL?)?

    private static let exportDateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyyMMdd"
        return f
    }()

    init(app: Assistant, accountCount: Int? = nil, accounts: [[String: Any]]? = nil, saved: @escaping () -> Void) {
        self.app = app
        self.providedAccounts = accounts
        self.accountCount = max(0, accountCount ?? accounts?.count ?? app.cachedAccounts.count)
        self.saved = saved
        super.init()
        window.title = L10n.t("add_account.title", fallback: "管理账号")
        window.isReleasedWhenClosed = false

        let currentEmail = app.statusValue.liveAccountEmail.isEmpty ? app.statusValue.activeAccountEmail : app.statusValue.liveAccountEmail
        self.rawCurrentEmail = currentEmail
        let minPrimaryActionWidth: CGFloat = 108
        currentButton.target = self
        currentButton.title = L10n.t("add_account.save_current", fallback: "保存当前账号")
        currentButton.isEnabled = true
        currentButton.bezelColor = Design.blue
        currentButton.keyEquivalent = "\r"
        currentButton.toolTip = nil
        currentButton.setAccessibilityLabel(currentButton.title)
        currentButton.setContentHuggingPriority(.required, for: .horizontal)
        currentButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        currentButton.widthAnchor.constraint(greaterThanOrEqualToConstant: minPrimaryActionWidth).isActive = true

        importJsonButton.target = self
        importJsonButton.title = L10n.t("add_account.import_menu_btn", fallback: "导入")
        importJsonButton.image = NSImage(systemSymbolName: "chevron.down", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 9, weight: .semibold))
        importJsonButton.image?.isTemplate = true
        importJsonButton.imagePosition = .imageTrailing
        importJsonButton.isEnabled = true
        importJsonButton.toolTip = nil
        importJsonButton.setAccessibilityLabel(L10n.t("add_account.import_json_title", fallback: "导入账号"))
        importJsonButton.setContentHuggingPriority(.required, for: .horizontal)
        importJsonButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        importJsonButton.widthAnchor.constraint(greaterThanOrEqualToConstant: minPrimaryActionWidth).isActive = true

        exportButton.target = self
        exportButton.title = L10n.t("add_account.export_btn", fallback: "导出文件…")
        exportButton.isEnabled = self.accountCount > 0
        exportButton.toolTip = nil
        exportButton.setAccessibilityLabel(L10n.t("accounts.a11y.export_backup", fallback: "导出全部已保存账号为 JSON 文件"))
        exportButton.setContentHuggingPriority(.required, for: .horizontal)
        exportButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        exportButton.widthAnchor.constraint(greaterThanOrEqualToConstant: minPrimaryActionWidth).isActive = true

        cancelButton.title = L10n.t("common.cancel", fallback: "取消")
        cancelButton.target = self
        cancelButton.keyEquivalent = "\u{1b}"
        cancelButton.toolTip = nil
        cancelButton.setAccessibilityLabel(cancelButton.title)
        window.initialFirstResponder = currentButton

        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        spinner.isHidden = true
        spinner.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            spinner.widthAnchor.constraint(equalToConstant: 16),
            spinner.heightAnchor.constraint(equalToConstant: 16)
        ])

        func makeActionRow(
            icon: String,
            title: String,
            subtitle: String,
            extraViews: [NSView] = [],
            actionView: NSView
        ) -> (row: NSStackView, titleLbl: NSTextField, subLbl: NSTextField) {
            let titleLbl = text(title, size: 13, weight: .semibold, color: .labelColor)
            let subLbl = text(subtitle, size: 11, color: Design.secondary, wrap: true)
            subLbl.setContentHuggingPriority(.defaultLow, for: .horizontal)
            subLbl.setContentHuggingPriority(.required, for: .vertical)
            subLbl.setContentCompressionResistancePriority(.required, for: .vertical)
            let textViews: [NSView] = [titleLbl, subLbl] + extraViews
            let textCol = vertical(textViews, spacing: 2.5)
            textCol.alignment = .leading
            textCol.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
            textCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            for v in textViews {
                v.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
                fillWidth(v, in: textCol)
            }
            let row = horizontal([iconBadge(icon, tint: Design.GlassIconTone.blue.color, size: 30), textCol, actionView], spacing: 12)
            row.alignment = .centerY
            return (row, titleLbl, subLbl)
        }

        // 分组一（独立主卡）：保存当前 Antigravity 登录账号
        var saveExtras: [NSView] = []
        if !currentEmail.isEmpty {
            let shownEmail = AccountIdentity.displayEmail(currentEmail, masked: app.privacyMaskAccounts)
            let emailLbl = text(shownEmail, size: 10.5, color: .secondaryLabelColor)
            enableTextCopy(emailLbl, value: currentEmail, title: L10n.t("common.copy_full_email", fallback: "复制完整邮箱"))
            emailLbl.font = .systemFont(ofSize: 11.5, weight: .regular)
            emailLbl.lineBreakMode = .byTruncatingMiddle
            emailLbl.setContentHuggingPriority(.defaultLow, for: .horizontal)
            emailLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            saveEmailCopyTitle = emailLbl
            saveExtras.append(emailLbl)
        }
        let saveRowBuilt = makeActionRow(
            icon: "person.crop.rectangle",
            title: L10n.t("add_account.current_card_title", fallback: "当前 Antigravity 账号"),
            subtitle: L10n.t("add_account.save_current_sub", fallback: "导入当前 Antigravity 登录账号"),
            extraViews: saveExtras,
            actionView: currentButton
        )
        let saveCard = group([saveRowBuilt.row], inset: 13)
        saveCard.cornerRadius = Design.Radius.card
        saveCard.setContentHuggingPriority(.required, for: .vertical)
        saveCard.setContentCompressionResistancePriority(.required, for: .vertical)
        saveCurrentTitleLabel = saveRowBuilt.titleLbl
        saveCurrentSubLabel = saveRowBuilt.subLbl

        // 分组二（Apple 原生 Inset Grouped 双行合并卡）：备份与迁移（导入 + 发丝线 + 导出）
        let sectionLbl = text(L10n.t("add_account.transfer_section", fallback: "备份与迁移"), size: 11.5, weight: .semibold, color: Design.secondary)
        transferSectionLabel = sectionLbl
        let sectionHeader = horizontal([sectionLbl, flexibleSpace()], spacing: 0)
        sectionHeader.edgeInsets = NSEdgeInsets(top: 4, left: 4, bottom: 0, right: 0)

        let importRowBuilt = makeActionRow(
            icon: "doc.badge.plus",
            title: L10n.t("add_account.import_json_title", fallback: "导入账号"),
            subtitle: L10n.t("add_account.import_json_sub", fallback: "导入 JSON 备份与文件夹，或自动扫描其他工具的本机账号"),
            actionView: importJsonButton
        )
        importJsonTitleLabel = importRowBuilt.titleLbl
        importJsonSubLabel = importRowBuilt.subLbl

        let insetDividerWrap = NSView()
        insetDividerWrap.translatesAutoresizingMaskIntoConstraints = false
        let insetDivider = divider()
        insetDivider.translatesAutoresizingMaskIntoConstraints = false
        insetDividerWrap.addSubview(insetDivider)
        NSLayoutConstraint.activate([
            insetDivider.leadingAnchor.constraint(equalTo: insetDividerWrap.leadingAnchor, constant: 42),
            insetDivider.trailingAnchor.constraint(equalTo: insetDividerWrap.trailingAnchor),
            insetDivider.topAnchor.constraint(equalTo: insetDividerWrap.topAnchor, constant: 11),
            insetDivider.bottomAnchor.constraint(equalTo: insetDividerWrap.bottomAnchor, constant: -11),
        ])

        let exportSubtitle = self.accountCount > 0
            ? L10n.t("add_account.export_sub", ["count": self.accountCount], fallback: "将已保存的 \(self.accountCount) 个账号导出为 JSON 文件（含登录凭据，请妥善保管）")
            : L10n.t("add_account.export_sub_empty", fallback: "暂无已保存账号，添加账号后可导出为 JSON 备份")
        let exportRowBuilt = makeActionRow(
            icon: "square.and.arrow.up",
            title: L10n.t("add_account.export_title", fallback: "导出账号"),
            subtitle: exportSubtitle,
            actionView: exportButton
        )
        exportTitleLabel = exportRowBuilt.titleLbl
        exportSubLabel = exportRowBuilt.subLbl

        let transferCard = group([importRowBuilt.row, insetDividerWrap, exportRowBuilt.row], inset: 13, spacing: 0)
        transferCard.cornerRadius = Design.Radius.card
        transferCard.setContentHuggingPriority(.required, for: .vertical)
        transferCard.setContentCompressionResistancePriority(.required, for: .vertical)

        let transferSection = vertical([sectionHeader, transferCard], spacing: 6)
        fillWidth(sectionHeader, in: transferSection)
        fillWidth(transferCard, in: transferSection)

        status.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        status.setContentHuggingPriority(.required, for: .vertical)
        status.setContentCompressionResistancePriority(.required, for: .vertical)
        feedback = horizontal([spinner, status], spacing: 8)
        feedback.isHidden = true
        let headerBadge = iconBadge("person.badge.plus", tint: Design.GlassIconTone.blue.color, size: 30)
        let headerTitle = text(L10n.t("add_account.title", fallback: "管理账号"), size: 16, weight: .semibold, color: .labelColor)
        headerTitleLabel = headerTitle
        let headerRow = horizontal([headerBadge, headerTitle, flexibleSpace()], spacing: 10)
        headerRow.alignment = .centerY

        let footer = horizontal([flexibleSpace(), cancelButton], spacing: 8)
        footer.alignment = .centerY

        let root = vertical([headerRow, saveCard, transferSection, feedback, footer], spacing: 10)
        root.detachesHiddenViews = true
        let surface = SheetVisualEffectView()
        let content = fixedPage(root)
        contentViewRef = content
        surface.addSubview(content)
        content.translatesAutoresizingMaskIntoConstraints = false
        let contentBottom = content.bottomAnchor.constraint(equalTo: surface.bottomAnchor)
        contentBottom.priority = .defaultHigh
        NSLayoutConstraint.activate([
            content.leadingAnchor.constraint(equalTo: surface.leadingAnchor),
            content.trailingAnchor.constraint(equalTo: surface.trailingAnchor),
            content.topAnchor.constraint(equalTo: surface.topAnchor),
            contentBottom
        ])
        window.isOpaque = false
        window.backgroundColor = .clear
        window.contentView = surface
        Design.applyControls(surface)
        resizeSheetToFit()
        registerObservers()
    }

    private func registerObservers() {
        if languageObserver == nil {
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
        }
        if privacyMaskObserver == nil, let app {
            privacyMaskObserver = NotificationCenter.default.addObserver(
                forName: Assistant.privacyMaskDidChangeNotification,
                object: app,
                queue: nil
            ) { [weak self] _ in
                let update = {
                    guard let self, !self.isClosed, let app = self.app else { return }
                    if let emailLbl = self.saveEmailCopyTitle, !self.rawCurrentEmail.isEmpty {
                        emailLbl.stringValue = AccountIdentity.displayEmail(self.rawCurrentEmail, masked: app.privacyMaskAccounts)
                        enableTextCopy(emailLbl, value: self.rawCurrentEmail, title: L10n.t("common.copy_full_email", fallback: "复制完整邮箱"))
                    }
                    if let rawErr = self.rawFailureMessage {
                        self.status.stringValue = AccountIdentity.maskEmailsInText(rawErr, knownEmails: [], masked: app.privacyMaskAccounts)
                    }
                }
                if Thread.isMainThread { update() } else { DispatchQueue.main.async(execute: update) }
            }
        }
    }

    private func unregisterObservers() {
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
            self.languageObserver = nil
        }
        if let privacyMaskObserver {
            NotificationCenter.default.removeObserver(privacyMaskObserver)
            self.privacyMaskObserver = nil
        }
    }

    deinit {
        unregisterObservers()
    }

    private static func syncWrappingLabelWidths(in view: NSView) {
        if let tf = view as? NSTextField, !tf.isEditable, tf.cell?.wraps == true, !tf.isHidden, tf.bounds.width > 1 {
            // NSTextFieldCell 左右共保留约 4pt 内边距，按可绘制文本宽设置换行上限避免末行被裁剪
            let targetW = max(1, floor(tf.bounds.width) - 4)
            if abs(tf.preferredMaxLayoutWidth - targetW) > 0.5 {
                tf.preferredMaxLayoutWidth = targetW
            }
            tf.invalidateIntrinsicContentSize()
        }
        for sub in view.subviews {
            syncWrappingLabelWidths(in: sub)
        }
    }

    private func resizeSheetToFit() {
        guard let surface = window.contentView, let content = contentViewRef else { return }
        if abs(surface.frame.width - Self.sheetWidth) > 0.5 {
            surface.frame.size.width = Self.sheetWidth
        }
        surface.layoutSubtreeIfNeeded()
        Self.syncWrappingLabelWidths(in: surface)
        surface.layoutSubtreeIfNeeded()
        let targetH = max(1, ceil(content.fittingSize.height))
        if abs(surface.frame.width - Self.sheetWidth) > 0.5 || abs(surface.frame.height - targetH) > 0.5 {
            window.setContentSize(NSSize(width: Self.sheetWidth, height: targetH))
        }
        surface.layoutSubtreeIfNeeded()
    }

    func buildImportMenu() -> NSMenu {
        let menu = NSMenu()
        let fileItem = NSMenuItem(
            title: L10n.t("add_account.import_choose_any", fallback: "选择文件或文件夹…"),
            action: #selector(importFromJson),
            keyEquivalent: ""
        )
        fileItem.target = self
        fileItem.image = NSImage(systemSymbolName: "doc.badge.plus", accessibilityDescription: nil)
        menu.addItem(fileItem)

        menu.addItem(NSMenuItem.separator())

        let scanItem = NSMenuItem(
            title: L10n.t("add_account.auto_scan_btn", fallback: "自动扫描本机目录…"),
            action: #selector(autoScanLocalAccounts),
            keyEquivalent: ""
        )
        scanItem.target = self
        scanItem.image = NSImage(systemSymbolName: "magnifyingglass", accessibilityDescription: nil)
        menu.addItem(scanItem)
        return menu
    }

    @objc func showImportMenu(_ sender: NSButton) {
        guard !isClosed, sender.isEnabled else { return }
        let menu = buildImportMenu()
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: sender.bounds.height + 4), in: sender)
    }

    private func syncLocalizedChrome() {
        guard !isClosed, app != nil else { return }
        let title = L10n.t("add_account.title", fallback: "管理账号")
        window.title = title
        headerTitleLabel.stringValue = title
        saveCurrentTitleLabel.stringValue = L10n.t("add_account.current_card_title", fallback: "当前 Antigravity 账号")
        saveCurrentSubLabel.stringValue = L10n.t("add_account.save_current_sub", fallback: "导入当前 Antigravity 登录账号")
        transferSectionLabel.stringValue = L10n.t("add_account.transfer_section", fallback: "备份与迁移")
        importJsonTitleLabel.stringValue = L10n.t("add_account.import_json_title", fallback: "导入账号")
        importJsonSubLabel.stringValue = L10n.t("add_account.import_json_sub", fallback: "导入 JSON 备份与文件夹，或自动扫描其他工具的本机账号")
        exportTitleLabel.stringValue = L10n.t("add_account.export_title", fallback: "导出账号")
        exportSubLabel.stringValue = accountCount > 0
            ? L10n.t("add_account.export_sub", ["count": accountCount], fallback: "将已保存的 \(accountCount) 个账号导出为 JSON 文件（含登录凭据，请妥善保管）")
            : L10n.t("add_account.export_sub_empty", fallback: "暂无已保存账号，添加账号后可导出为 JSON 备份")
        currentButton.title = L10n.t("add_account.save_current", fallback: "保存当前账号")
        currentButton.setAccessibilityLabel(currentButton.title)
        importJsonButton.title = L10n.t("add_account.import_menu_btn", fallback: "导入")
        importJsonButton.setAccessibilityLabel(L10n.t("add_account.import_json_title", fallback: "导入账号"))
        exportButton.title = L10n.t("add_account.export_btn", fallback: "导出文件…")
        exportButton.setAccessibilityLabel(L10n.t("accounts.a11y.export_backup", fallback: "导出全部已保存账号为 JSON 文件"))
        cancelButton.title = L10n.t("common.cancel", fallback: "取消")
        cancelButton.setAccessibilityLabel(cancelButton.title)
        if let saveEmailCopyTitle {
            enableTextCopy(saveEmailCopyTitle, value: rawCurrentEmail, title: L10n.t("common.copy_full_email", fallback: "复制完整邮箱"))
        }
        resizeSheetToFit()
    }

    func show(in parent: NSWindow, onDismiss: @escaping () -> Void) {
        guard let app else { return }
        isClosed = false
        registerObservers()
        self.onDismiss = onDismiss
        resizeSheetToFit()
        app.presentRetainedSheet(controller: self, sheet: window, in: parent) { [weak self] _ in
            guard let self else { return }
            self.isClosed = true
            self.unregisterObservers()
            let cb = self.onDismiss
            self.onDismiss = nil
            cb?()
            let deferred = self.postDismissAction
            self.postDismissAction = nil
            deferred?()
        }
        // F06: Sheet 成为 key 后再锁定一次初始焦点，避免 AppKit 按视图顺序落到次级按钮。
        DispatchQueue.main.async { [weak self] in
            guard let self, self.window.sheetParent != nil else { return }
            self.window.makeFirstResponder(self.currentButton)
        }
    }

    func busy(_ value: Bool) {
        feedback.isHidden = status.stringValue.isEmpty
        resizeSheetToFit()
        currentButton.isEnabled = !value
        importJsonButton.isEnabled = !value
        exportButton.isEnabled = !value && accountCount > 0
        spinner.isHidden = !value
        if value {
            spinner.startAnimation(nil)
        } else {
            spinner.stopAnimation(nil)
        }
    }

    func fail(_ message: String) {
        rawFailureMessage = message
        status.stringValue = AccountIdentity.maskEmailsInText(
            message,
            knownEmails: [],
            masked: AccountIdentity.isPrivacyMaskEnabled
        )
        status.textColor = accessibleDangerColor()
        busy(false)
        cancelButton.isEnabled = true
    }

    @objc func saveCurrent() {
        guard !isClosed, let app else { return }
        rawFailureMessage = nil
        status.stringValue = L10n.t("add_account.status.reading_current")
        status.textColor = Design.secondary
        busy(true)
        cancelButton.isEnabled = false
        app.bridge.send(["command": "account_save_current"]) { [weak self] response in
            guard let self, !self.isClosed else { return }
            switch response {
            case .success:
                self.saved()
                self.dismiss()
            case .failure(let error):
                self.fail(error.localizedDescription)
            }
        }
    }

    @objc func importFromJson() {
        if let picker = filePickerHook {
            guard let urls = picker(), !urls.isEmpty else { return }
            performJsonImport(urls: urls)
            return
        }
        let panel = NSOpenPanel()
        panel.title = L10n.t("add_account.import_panel_title", fallback: "选择账号 JSON 文件或文件夹")
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = true
        panel.resolvesAliases = false
        if #available(macOS 11.0, *) {
            panel.allowedContentTypes = [.json, .folder]
        } else {
            panel.allowedFileTypes = ["json"]
        }
        let handleSelection: (NSApplication.ModalResponse) -> Void = { [weak self] resp in
            guard let self, resp == .OK, !panel.urls.isEmpty else { return }
            self.performJsonImport(urls: panel.urls)
        }
        if window.sheetParent != nil {
            panel.beginSheetModal(for: window, completionHandler: handleSelection)
        } else {
            handleSelection(panel.runModal())
        }
    }

    private func handleImportReply(_ value: [String: Any]) {
        let imported = intVal(value, "imported", fallback: 0)
        let updated = intVal(value, "updated", fallback: 0)
        let expiredCount = intVal(value, "expiredWithoutRefreshConfig", fallback: 0)
        let skipped = value["skipped"] as? [[String: Any]] ?? []
        let totalProcessed = imported + updated
        if totalProcessed == 0 {
            let firstReason = (skipped.first?["reason"] as? String)
                ?? L10n.t("accounts.import.err.empty_records", fallback: "未找到任何账号记录")
            let msg = L10n.t(
                "add_account.import.none_imported",
                ["skipped": max(1, skipped.count), "reason": firstReason],
                fallback: "未能导入有效账号（跳过 \(max(1, skipped.count)) 项：\(firstReason)）"
            )
            self.fail(msg)
            return
        }
        var summary = L10n.t(
            "add_account.import.success_summary",
            ["imported": imported, "updated": updated],
            fallback: "已成功导入 \(imported) 个新账号，更新 \(updated) 个已有账号"
        )
        if !skipped.isEmpty {
            summary += L10n.t(
                "add_account.import.skipped_suffix",
                ["skipped": skipped.count],
                fallback: "（已跳过 \(skipped.count) 项无效记录）"
            )
        }
        self.app?.showMessage(summary)
        self.saved()
        if expiredCount > 0 {
            let noticeTitle = L10n.t("add_account.import.expired_notice_title", fallback: "部分导入账号的短期凭据已过期")
            let noticeBody = L10n.t(
                "add_account.import.expired_notice_body",
                ["total": totalProcessed, "expired": expiredCount],
                fallback: "共处理 \(totalProcessed) 个账号，其中 \(expiredCount) 个账号的短期访问令牌（access_token）已过期且本机未配置后台刷新凭据。您仍可随时切换至这些账号，启动 Antigravity 后将自动续期并更新配额。"
            )
            if let hook = self.expiredNoticeHook {
                self.dismiss()
                hook(noticeTitle, noticeBody)
                return
            } else if let hostWindow = self.app?.window {
                let presentNotice = {
                    let alert = NSAlert()
                    alert.alertStyle = .informational
                    alert.messageText = noticeTitle
                    alert.informativeText = noticeBody
                    alert.addButton(withTitle: L10n.t("common.ok", fallback: "好"))
                    alert.beginSheetModal(for: hostWindow, completionHandler: nil)
                }
                if self.window.sheetParent != nil {
                    self.postDismissAction = presentNotice
                } else {
                    DispatchQueue.main.async(execute: presentNotice)
                }
            }
        }
        self.dismiss()
    }

    func performJsonImport(urls: [URL]) {
        guard !isClosed, let app else { return }
        let paths = urls.map(\.path).filter { !$0.isEmpty }
        guard !paths.isEmpty else { return }
        rawFailureMessage = nil
        status.stringValue = L10n.t("add_account.status.importing_json", fallback: "正在从 JSON 导入账号…")
        status.textColor = Design.secondary
        busy(true)
        cancelButton.isEnabled = false
        app.bridge.send(["command": "account_import_json", "paths": paths]) { [weak self] response in
            guard let self, !self.isClosed else { return }
            switch response {
            case .success(let value):
                self.handleImportReply(value)
            case .failure(let error):
                self.fail(error.localizedDescription)
            }
        }
    }

    @objc func autoScanLocalAccounts() {
        guard !isClosed, let app else { return }
        rawFailureMessage = nil
        status.stringValue = L10n.t("add_account.status.scanning_local", fallback: "正在扫描本机常见账号目录…")
        status.textColor = Design.secondary
        busy(true)
        cancelButton.isEnabled = false
        app.bridge.send(["command": "account_import_local_scan", "dryRun": true]) { [weak self] response in
            guard let self, !self.isClosed else { return }
            switch response {
            case .success(let value):
                let found = (value["found"] as? Bool) ?? false
                let displayPaths = (value["displayPaths"] as? [String] ?? []).filter { !$0.isEmpty }
                let scanToken = value["scanToken"] as? String
                guard found, !displayPaths.isEmpty else {
                    self.fail(L10n.t("add_account.scan.not_found", fallback: "未在本机常见目录中检测到可导入的账号文件，请手动选择文件或文件夹。"))
                    return
                }
                self.status.stringValue = ""
                self.busy(false)
                self.cancelButton.isEnabled = true
                if let confirmHook = self.localScanConfirmHook {
                    guard confirmHook(displayPaths) else { return }
                    self.performLocalScanImport(scanToken: scanToken)
                    return
                }
                let pathLines = displayPaths.map { "• \($0)" }.joined(separator: "\n")
                let alert = NSAlert()
                alert.alertStyle = .informational
                alert.messageText = L10n.t("add_account.scan.confirm_title", fallback: "检测到本机可导入的账号文件")
                alert.informativeText = L10n.t(
                    "add_account.scan.confirm_body",
                    ["paths": pathLines],
                    fallback: "在以下本机目录中检测到可导入的账号数据：\n\(pathLines)\n\n是否按邮箱去重并安全合并到 GravityBox？"
                )
                alert.addButton(withTitle: L10n.t("add_account.scan.confirm_action", fallback: "导入账号"))
                alert.addButton(withTitle: L10n.t("common.cancel", fallback: "取消"))
                if self.window.sheetParent != nil {
                    alert.beginSheetModal(for: self.window) { [weak self] resp in
                        guard let self, resp == .alertFirstButtonReturn else { return }
                        DispatchQueue.main.async {
                            self.performLocalScanImport(scanToken: scanToken)
                        }
                    }
                } else if alert.runModal() == .alertFirstButtonReturn {
                    self.performLocalScanImport(scanToken: scanToken)
                }
            case .failure(let error):
                self.fail(error.localizedDescription)
            }
        }
    }

    private func performLocalScanImport(scanToken: String? = nil) {
        guard !isClosed, let app else { return }
        rawFailureMessage = nil
        status.stringValue = L10n.t("add_account.status.importing_json", fallback: "正在从 JSON 导入账号…")
        status.textColor = Design.secondary
        busy(true)
        cancelButton.isEnabled = false
        var req: [String: Any] = ["command": "account_import_local_scan"]
        if let scanToken, !scanToken.isEmpty {
            req["scanToken"] = scanToken
        }
        app.bridge.send(req) { [weak self] response in
            guard let self, !self.isClosed else { return }
            switch response {
            case .success(let value):
                if (value["found"] as? Bool) == false {
                    self.fail(L10n.t("add_account.scan.not_found", fallback: "未在本机常见目录中检测到可导入的账号文件，请手动选择文件或文件夹。"))
                    return
                }
                self.handleImportReply(value)
            case .failure(let error):
                self.fail(error.localizedDescription)
            }
        }
    }

    func resolvedExportOptions() -> [ExportAccountOption] {
        guard let app else { return [] }
        let source: [[String: Any]]
        if let providedAccounts, !providedAccounts.isEmpty {
            source = providedAccounts
        } else if !app.cachedAccounts.isEmpty {
            source = app.cachedAccounts
        } else {
            source = app.accountsPage?.accounts ?? []
        }
        let activeId = app.activeAccountId
        let liveEmail = app.statusValue.liveAccountEmail
        let masked = app.privacyMaskAccounts
        let currentTag = L10n.t("accounts.export.current_tag", fallback: "当前")
        var seen = Set<String>()
        var options: [ExportAccountOption] = []
        for item in source {
            guard let id = item["id"] as? String, !id.isEmpty, seen.insert(id).inserted else { continue }
            let email = (item["email"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let customLabel = (item["custom_label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawName = customLabel.isEmpty ? (item["name"] as? String ?? "") : customLabel
            let baseDisplay = AccountIdentity.displayTarget(name: rawName, email: email, masked: masked)
            let fallbackTitle = baseDisplay.isEmpty ? id : baseDisplay
            let isActive = (!activeId.isEmpty && id == activeId)
                || (!liveEmail.isEmpty && !email.isEmpty && email.caseInsensitiveCompare(liveEmail) == .orderedSame)
            let title = isActive ? "\(fallbackTitle) · \(currentTag)" : fallbackTitle
            options.append(ExportAccountOption(id: id, title: title, tooltip: title))
        }
        return options
    }

    @objc func exportAccounts() {
        guard accountCount > 0 else { return }
        let options = resolvedExportOptions()
        if let selectionHook = exportSelectionHook {
            guard let chosenIds = selectionHook(options), !chosenIds.isEmpty else { return }
            presentExportSavePanel(selectedAccountIds: chosenIds)
            return
        }
        if let confirmHook = exportConfirmHook {
            guard confirmHook() else { return }
            presentExportSavePanel(selectedAccountIds: nil)
            return
        }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = L10n.t("accounts.export.confirm_title", fallback: "导出未加密的账号凭据？")
        alert.informativeText = L10n.t("accounts.export.confirm_body", fallback: "导出的 JSON 文件包含未加密的 OAuth 登录凭据（access_token 与 refresh_token）。请妥善保管在安全的本地位置，切勿上传至公开网盘或分享给他人。")

        let picker: ExportAccountPickerView?
        let confirmButton: NSButton
        if !options.isEmpty {
            let p = ExportAccountPickerView(options: options)
            picker = p
            alert.accessoryView = p
            confirmButton = alert.addButton(withTitle: L10n.t(
                "accounts.export.confirm_action_count",
                ["count": options.count],
                fallback: "继续导出（\(options.count) 个）…"
            ))
            p.onSelectionChange = { [weak confirmButton] ids in
                confirmButton?.isEnabled = !ids.isEmpty
                confirmButton?.title = ids.isEmpty
                    ? L10n.t("accounts.export.confirm_action", fallback: "继续导出…")
                    : L10n.t("accounts.export.confirm_action_count", ["count": ids.count], fallback: "继续导出（\(ids.count) 个）…")
            }
        } else {
            picker = nil
            confirmButton = alert.addButton(withTitle: L10n.t("accounts.export.confirm_action", fallback: "继续导出…"))
        }
        _ = confirmButton
        alert.addButton(withTitle: L10n.t("common.cancel", fallback: "取消"))

        let proceedWithPicker: () -> Void = { [weak self] in
            guard let self else { return }
            if let picker {
                let ids = picker.selectedIds
                guard !ids.isEmpty else { return }
                self.presentExportSavePanel(selectedAccountIds: ids)
            } else {
                self.presentExportSavePanel(selectedAccountIds: nil)
            }
        }
        if window.sheetParent != nil {
            alert.beginSheetModal(for: window) { resp in
                guard resp == .alertFirstButtonReturn else { return }
                DispatchQueue.main.async(execute: proceedWithPicker)
            }
        } else if alert.runModal() == .alertFirstButtonReturn {
            proceedWithPicker()
        }
    }

    private func presentExportSavePanel(selectedAccountIds: [String]?) {
        let dateTag = Self.exportDateFormatter.string(from: Date())
        let defaultFileName = "gravitybox-accounts-backup-\(dateTag).json"
        if let saveHook = exportSavePanelHook {
            guard let url = saveHook(defaultFileName) else { return }
            executeExportAccounts(to: url, selectedAccountIds: selectedAccountIds)
            return
        }
        let panel = NSSavePanel()
        panel.title = L10n.t("accounts.export.panel_title", fallback: "导出账号")
        panel.nameFieldStringValue = defaultFileName
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        if #available(macOS 11.0, *) {
            panel.allowedContentTypes = [.json]
        } else {
            panel.allowedFileTypes = ["json"]
        }
        let handleSave: (NSApplication.ModalResponse) -> Void = { [weak self] resp in
            guard let self, resp == .OK, let url = panel.url else { return }
            self.executeExportAccounts(to: url, selectedAccountIds: selectedAccountIds)
        }
        if window.sheetParent != nil {
            panel.beginSheetModal(for: window, completionHandler: handleSave)
        } else {
            handleSave(panel.runModal())
        }
    }

    private func executeExportAccounts(to url: URL, selectedAccountIds: [String]?) {
        guard !isClosed, let app else { return }
        rawFailureMessage = nil
        status.stringValue = L10n.t("add_account.status.exporting_json", fallback: "正在导出账号…")
        status.textColor = Design.secondary
        busy(true)
        cancelButton.isEnabled = false
        var payload: [String: Any] = [
            "command": "account_export_backup",
            "path": url.path,
            "confirmed": true
        ]
        if let selectedAccountIds {
            payload["accountIds"] = selectedAccountIds
        }
        app.bridge.send(payload) { [weak self] response in
            guard let self, !self.isClosed else { return }
            switch response {
            case .success(let value):
                let count = intVal(value, "count", fallback: selectedAccountIds?.count ?? self.accountCount)
                self.app?.showMessage(L10n.t("accounts.export.success", ["count": count, "name": url.lastPathComponent], fallback: "已导出 \(count) 个账号至 \(url.lastPathComponent)"))
                self.dismiss()
            case .failure(let error):
                self.fail(L10n.t("accounts.export.failed", ["error": error.localizedDescription], fallback: "导出账号失败：\(error.localizedDescription)"))
            }
        }
    }

    @objc func cancel() {
        guard cancelButton.isEnabled else { return }
        dismiss()
    }

    func dismiss() {
        isClosed = true
        unregisterObservers()
        window.sheetParent?.endSheet(window)
    }
}
