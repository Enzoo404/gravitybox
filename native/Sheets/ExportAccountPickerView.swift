import Cocoa
import UniformTypeIdentifiers

struct ExportAccountOption {
    let id: String
    let title: String
    let tooltip: String
}

final class ExportAccountListDocumentView: NSView {
    override var isFlipped: Bool { true }
}

final class ExportAccountPickerView: NSView {
    static let pickerWidth: CGFloat = 380
    static let rowHeight: CGFloat = 26
    static let verticalPadding: CGFloat = 6
    static let maxListHeight: CGFloat = 182
    static let headerHeight: CGFloat = 24
    static let headerSpacing: CGFloat = 8

    let options: [ExportAccountOption]
    var checkboxes: [NSButton] = []
    let summaryLabel: NSTextField
    let selectAllButton: NSButton
    let selectNoneButton: NSButton
    let containerView: NSView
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

    func applyContainerColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            containerView.layer?.borderColor = NSColor.separatorColor.cgColor
            containerView.layer?.backgroundColor = NSColor.controlBackgroundColor.cgColor
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyContainerColors()
    }

    @objc func checkboxToggled(_ sender: NSButton) {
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

    func updateSummaryAndButtons() {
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

    func notifySelectionChanged() {
        updateSummaryAndButtons()
        onSelectionChange?(selectedIds)
    }
}


