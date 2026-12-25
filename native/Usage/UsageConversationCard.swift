import Cocoa

/// 对话卡片与下钻上下文共享的中性浅灰项目微标（与 `UsageEventCard` 本机标签同材质同比例）。
final class UsageWorkspaceTagBadge: NSView {
    override var allowsVibrancy: Bool { false }
    private let label = text("", size: 10, weight: .medium)
    private var maxWidthConstraint: NSLayoutConstraint?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        label.font = .systemFont(ofSize: 10, weight: .medium)
        label.textColor = Design.secondary
        label.maximumNumberOfLines = 1
        label.lineBreakMode = .byTruncatingMiddle
        label.cell?.wraps = false
        label.setAccessibilityElement(false)
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 6),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6),
            label.centerYAnchor.constraint(equalTo: centerYAnchor),
            heightAnchor.constraint(equalToConstant: 16.5)
        ])
        let maxW = widthAnchor.constraint(lessThanOrEqualToConstant: 132)
        maxW.priority = NSLayoutConstraint.Priority(740)
        maxW.isActive = true
        maxWidthConstraint = maxW
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(NSLayoutConstraint.Priority(720), for: .horizontal)
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
    }

    required init?(coder: NSCoder) { fatalError() }

    func update(title: String, highlight: String = "", maxWidth: CGFloat = 132) {
        maxWidthConstraint?.constant = maxWidth
        if !highlight.isEmpty, let range = title.range(of: highlight, options: .caseInsensitive) {
            let pStyle = NSMutableParagraphStyle()
            pStyle.lineBreakMode = .byTruncatingMiddle
            let attr = NSMutableAttributedString(string: title, attributes: [
                .font: NSFont.systemFont(ofSize: 10, weight: .medium),
                .foregroundColor: Design.secondary,
                .paragraphStyle: pStyle
            ])
            attr.addAttributes([
                .foregroundColor: Design.blue,
                .underlineStyle: NSUnderlineStyle.single.rawValue
            ], range: NSRange(range, in: title))
            label.attributedStringValue = attr
        } else {
            let pStyle = NSMutableParagraphStyle()
            pStyle.lineBreakMode = .byTruncatingMiddle
            label.attributedStringValue = NSAttributedString(string: title, attributes: [
                .font: NSFont.systemFont(ofSize: 10, weight: .medium),
                .foregroundColor: Design.secondary,
                .paragraphStyle: pStyle
            ])
        }
        setAccessibilityLabel(title)
        invalidateIntrinsicContentSize()
        needsDisplay = true
    }

    override var intrinsicContentSize: NSSize {
        let textW = ceil(label.intrinsicContentSize.width)
        return NSSize(width: min(maxWidthConstraint?.constant ?? 132, textW + 12), height: 16.5)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    private static let badgeBackgroundColor = Design.dynamicAlpha(Design.color(0xF7F8FA, 0xFFFFFF), 1.0, 0.05)
    private static let badgeBorderColor = Design.dynamicAlpha(Design.color(0x000000, 0xFFFFFF), 0.06, 0.09)

    override func draw(_ rect: NSRect) {
        guard !isHidden, bounds.width > 2, bounds.height > 2 else { return }
        let outerRect = bounds.insetBy(dx: 0.25, dy: 0.25)
        let path = NSBezierPath(roundedRect: outerRect, xRadius: 4.25, yRadius: 4.25)
        Self.badgeBackgroundColor.setFill()
        path.fill()
        Self.badgeBorderColor.setStroke()
        path.lineWidth = 0.5
        path.stroke()
    }
}

/// 按对话下钻后的轻量化二级上下文栏：次级轻玻璃「返回」按钮 + 自适应截断的对话标题与项目微标。
final class UsageDrillContextView: NSView {
    let backButton = DesignButton(title: "", target: nil, action: nil)
    private let divider = NSView()
    let titleLabel = text("", size: 12, weight: .medium, color: Design.primary)
    private let workspaceBadge = UsageWorkspaceTagBadge()
    private let stack: NSStackView

    init(target: AnyObject?, action: Selector) {
        stack = NSStackView()
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        identifier = NSUserInterfaceItemIdentifier("usage-log-drill-context")

        backButton.target = target
        backButton.action = action
        backButton.controlSize = .small
        backButton.font = .systemFont(ofSize: 11.5, weight: .medium)
        backButton.imagePosition = .imageLeading
        if let sym = NSImage(systemSymbolName: "chevron.left", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10, weight: .semibold)) {
            sym.isTemplate = true
            backButton.image = sym
        }
        backButton.identifier = NSUserInterfaceItemIdentifier("usage-log-drill-pill")
        backButton.translatesAutoresizingMaskIntoConstraints = false
        backButton.heightAnchor.constraint(equalToConstant: 26).isActive = true
        backButton.setContentHuggingPriority(.required, for: .horizontal)
        backButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        divider.wantsLayer = true
        divider.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            divider.widthAnchor.constraint(equalToConstant: 1),
            divider.heightAnchor.constraint(equalToConstant: 13)
        ])

        titleLabel.maximumNumberOfLines = 1
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.cell?.wraps = false
        titleLabel.setContentHuggingPriority(NSLayoutConstraint.Priority(265), for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(350), for: .horizontal)

        workspaceBadge.isHidden = true

        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.spacing = 8
        stack.detachesHiddenViews = true
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.addArrangedSubview(backButton)
        stack.addArrangedSubview(divider)
        stack.addArrangedSubview(titleLabel)
        stack.addArrangedSubview(workspaceBadge)
        stack.setCustomSpacing(6, after: titleLabel)

        addSubview(stack)
        pin(stack, to: self)
        heightAnchor.constraint(equalToConstant: 26).isActive = true
        setContentHuggingPriority(NSLayoutConstraint.Priority(260), for: .horizontal)
        setContentCompressionResistancePriority(NSLayoutConstraint.Priority(340), for: .horizontal)
        updateDividerColor()
    }

    required init?(coder: NSCoder) { fatalError() }

    private func updateDividerColor() {
        divider.layer?.backgroundColor = Design.border.cgColor
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateDividerColor()
    }

    func setEnabled(_ enabled: Bool) {
        backButton.isEnabled = enabled
    }

    func update(backTitle: String, conversationTitle: String?, shortCode: String, workspaceName: String?, masked: Bool) {
        backButton.title = backTitle
        backButton.toolTip = nil
        backButton.setAccessibilityLabel(L10n.t("usage_log.conv.drill_a11y", ["code": shortCode]))
        backButton.invalidateIntrinsicContentSize()

        let resolvedTitle: String
        if !masked, let raw = conversationTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            resolvedTitle = raw
        } else {
            resolvedTitle = "#\(shortCode)"
        }
        titleLabel.stringValue = resolvedTitle
        titleLabel.toolTip = resolvedTitle
        titleLabel.setAccessibilityLabel(resolvedTitle)

        if !masked, let ws = workspaceName?.trimmingCharacters(in: .whitespacesAndNewlines), !ws.isEmpty {
            workspaceBadge.update(title: ws, maxWidth: 112)
            workspaceBadge.isHidden = false
        } else {
            workspaceBadge.isHidden = true
        }
    }
}

final class UsageConversationCard: NSView {
    private let titleLabel = text("", size: 12, weight: .semibold)
    private let workspaceBadge = UsageWorkspaceTagBadge()
    private let sshTag = SshHostTagBadge(scale: .compact, showStatusDot: false)
    private let costLabel = text("", size: 12, weight: .semibold)
    private let chevron = symbol("chevron.right", size: 11, color: Design.secondary)

    private let metaLabel = text("", size: 11, color: Design.secondary)
    private let tokensLabel = text("", size: 11, color: Design.secondary)

    private let card = DesignCardBox()
    private var hoverTracking: NSTrackingArea?
    private let hoverMotion = DesignMotion()
    private let pressMotion = DesignMotion()
    private var hoverProgress: CGFloat = 0
    private var pressProgress: CGFloat = 0
    private var hovered = false
    private var pressed = false
    private var pressStartPoint: NSPoint = .zero

    private var conversationId = ""
    private var shortCode = ""
    private var rawTitleForDrilldown: String?
    private var rawWorkspaceForDrilldown: String?
    var onSelect: ((String, String, String?, String?) -> Void)?

    private static let titleParagraphStyle: NSParagraphStyle = {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        style.allowsDefaultTighteningForTruncation = true
        return style
    }()

    private static let dateTimeFormat: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.dateFormat = "MM-dd HH:mm"
        return f
    }()

    private static let timeOnlyFormat: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.dateFormat = "HH:mm"
        return f
    }()

    private static let dayFormat: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    deinit {
        hoverMotion.cancel()
        pressMotion.cancel()
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        identifier = NSUserInterfaceItemIdentifier("usage-conversation-card")

        titleLabel.maximumNumberOfLines = 1
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.cell?.wraps = false
        titleLabel.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(420), for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        workspaceBadge.isHidden = true

        sshTag.isHidden = true
        let sshMaxWidth = sshTag.widthAnchor.constraint(lessThanOrEqualToConstant: 114)
        sshMaxWidth.priority = NSLayoutConstraint.Priority(740)
        sshMaxWidth.isActive = true

        costLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        costLabel.alignment = .right
        costLabel.setContentHuggingPriority(.required, for: .horizontal)
        costLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        costLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        tokensLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        tokensLabel.textColor = Design.secondary
        tokensLabel.alignment = .right
        tokensLabel.setContentHuggingPriority(.required, for: .horizontal)
        tokensLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        tokensLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        chevron.alphaValue = 0.65
        chevron.setContentHuggingPriority(.required, for: .horizontal)
        chevron.setContentCompressionResistancePriority(.required, for: .horizontal)

        metaLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        metaLabel.maximumNumberOfLines = 1
        metaLabel.lineBreakMode = .byTruncatingTail
        metaLabel.cell?.wraps = false
        metaLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        metaLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(460), for: .horizontal)
        metaLabel.setContentCompressionResistancePriority(.required, for: .vertical)

        let topRow = horizontal([titleLabel, workspaceBadge, sshTag], spacing: 6)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        let leftColumn = vertical([topRow, metaLabel], spacing: 9)
        leftColumn.alignment = .leading
        leftColumn.setContentHuggingPriority(.defaultLow, for: .horizontal)
        leftColumn.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(400), for: .horizontal)

        let rightMetrics = vertical([costLabel, tokensLabel], spacing: 9)
        rightMetrics.alignment = .trailing
        rightMetrics.setContentHuggingPriority(.required, for: .horizontal)
        rightMetrics.setContentCompressionResistancePriority(.required, for: .horizontal)

        let spacer = flexibleSpace()
        spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let body = horizontal([leftColumn, spacer, rightMetrics, chevron], spacing: 10)
        body.alignment = .centerY
        body.setCustomSpacing(8, after: rightMetrics)

        card.boxType = .custom
        card.cornerRadius = Design.Radius.medium
        card.borderWidth = 0.5
        card.borderColor = Design.border
        card.fillColor = Design.card
        card.shadow = Design.cardShadow()
        card.contentViewMargins = .zero
        card.addSubview(body)
        body.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            body.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 14),
            body.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -14),
            body.centerYAnchor.constraint(equalTo: card.centerYAnchor),
            body.topAnchor.constraint(greaterThanOrEqualTo: card.topAnchor, constant: 9),
            body.bottomAnchor.constraint(lessThanOrEqualTo: card.bottomAnchor, constant: -9)
        ])
        addSubview(card)
        pin(card, to: self, inset: 1)

        setAccessibilityElement(true)
        setAccessibilityRole(.button)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden, alphaValue > 0.01, let superview else { return nil }
        let local = convert(point, from: superview)
        return bounds.contains(local) ? self : nil
    }

    private func applyInteractiveVisualState() {
        let hoverVal = hoverProgress
        let pressVal = pressProgress
        if pressVal > 0.01 {
            card.borderColor = Design.dynamicAlpha(Design.blue, 0.28 + 0.16 * pressVal)
            card.fillColor = Design.card.blended(withFraction: 0.05 * pressVal, of: Design.primary) ?? Design.card
        } else if hoverVal > 0.01 {
            card.borderColor = Design.dynamicAlpha(Design.primary, 0.085 + 0.135 * hoverVal)
            card.fillColor = Design.card
        } else {
            card.borderColor = Design.border
            card.fillColor = Design.card
        }
        card.needsDisplay = true
    }

    private func setHovered(_ next: Bool, animated: Bool) {
        if !animated {
            hoverMotion.cancel()
            hovered = next
            hoverProgress = next ? 1.0 : 0.0
            applyInteractiveVisualState()
            return
        }
        guard hovered != next else { return }
        hovered = next
        let target: CGFloat = next ? 1.0 : 0.0
        hoverMotion.animate(in: self, from: hoverProgress, to: target, curve: .hover) { [weak self] val in
            guard let self else { return }
            self.hoverProgress = val
            self.applyInteractiveVisualState()
        }
    }

    private func setPressed(_ next: Bool, animated: Bool) {
        if !animated {
            pressMotion.cancel()
            pressed = next
            pressProgress = next ? 1.0 : 0.0
            applyInteractiveVisualState()
            return
        }
        guard pressed != next else { return }
        pressed = next
        let target: CGFloat = next ? 1.0 : 0.0
        pressMotion.animate(in: self, from: pressProgress, to: target, curve: .press) { [weak self] val in
            guard let self else { return }
            self.pressProgress = val
            self.applyInteractiveVisualState()
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverTracking { removeTrackingArea(hoverTracking) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(area)
        hoverTracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        super.mouseEntered(with: event)
        NSCursor.pointingHand.set()
        setHovered(true, animated: true)
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        NSCursor.arrow.set()
        setHovered(false, animated: true)
        setPressed(false, animated: true)
    }

    // 拦截 mouseDown 且不透传给 NSTableView，避免表格同步追踪循环吞掉 mouseUp 导致卡片点击无效
    override func mouseDown(with event: NSEvent) {
        guard !conversationId.isEmpty else { return }
        pressStartPoint = convert(event.locationInWindow, from: nil)
        setPressed(true, animated: true)
    }

    override func mouseDragged(with event: NSEvent) {
        guard pressed else { return }
        let loc = convert(event.locationInWindow, from: nil)
        let dx = loc.x - pressStartPoint.x
        let dy = loc.y - pressStartPoint.y
        if !bounds.contains(loc) || hypot(dx, dy) > 10 {
            setPressed(false, animated: true)
        }
    }

    override func mouseUp(with event: NSEvent) {
        let wasPressed = pressed
        setPressed(false, animated: true)
        guard wasPressed, !conversationId.isEmpty else { return }
        let loc = convert(event.locationInWindow, from: nil)
        if bounds.contains(loc) {
            onSelect?(conversationId, shortCode, rawTitleForDrilldown, rawWorkspaceForDrilldown)
        }
    }

    override func accessibilityPerformPress() -> Bool {
        guard !conversationId.isEmpty else { return false }
        onSelect?(conversationId, shortCode, rawTitleForDrilldown, rawWorkspaceForDrilldown)
        return true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            if hovered { NSCursor.arrow.set() }
            setHovered(false, animated: false)
            setPressed(false, animated: false)
        }
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        if hovered { NSCursor.arrow.set() }
        setHovered(false, animated: false)
        setPressed(false, animated: false)
        onSelect = nil
        conversationId = ""
        shortCode = ""
        rawTitleForDrilldown = nil
        rawWorkspaceForDrilldown = nil
        toolTip = nil
        workspaceBadge.isHidden = true
        sshTag.isHidden = true
    }

    private static func formatTimeRange(firstTs: Double, lastTs: Double) -> String {
        guard lastTs > 0 else { return L10n.t("usage_event.time_unknown") }
        let lastDate = Date(timeIntervalSince1970: lastTs)
        let lastStr = dateTimeFormat.string(from: lastDate)
        guard firstTs > 0, lastTs - firstTs >= 60 else { return lastStr }
        let firstDate = Date(timeIntervalSince1970: firstTs)
        let firstStr = dateTimeFormat.string(from: firstDate)
        if firstStr == lastStr { return lastStr }
        if dayFormat.string(from: firstDate) == dayFormat.string(from: lastDate) {
            return "\(firstStr)–\(timeOnlyFormat.string(from: lastDate))"
        }
        return "\(firstStr)–\(lastStr)"
    }

    func configure(_ row: [String: Any], highlight: String = "", onSelect: @escaping (String, String, String?, String?) -> Void) {
        self.onSelect = onSelect
        let masked = AccountIdentity.isPrivacyMaskEnabled
        let convId = (row["conversation_id"] as? String) ?? ""
        let code = (row["short_code"] as? String) ?? String(convId.prefix(6)).uppercased()
        self.conversationId = convId
        self.shortCode = code

        let rawTitle = ((row["title"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawWorkspace = ((row["workspace_name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let sourceKind = ((row["source_kind"] as? String) ?? "ide").trimmingCharacters(in: .whitespacesAndNewlines)
        self.rawTitleForDrilldown = rawTitle.isEmpty ? nil : rawTitle
        self.rawWorkspaceForDrilldown = rawWorkspace.isEmpty ? nil : rawWorkspace

        let resolvedTitle: String
        if masked {
            resolvedTitle = L10n.t("usage_log.conv.masked_title", ["code": code])
            workspaceBadge.isHidden = true
        } else {
            if !rawTitle.isEmpty {
                resolvedTitle = rawTitle
            } else if sourceKind == "cli" {
                resolvedTitle = L10n.t("usage_log.conv.cli_title", ["code": code])
            } else {
                resolvedTitle = L10n.t("usage_log.conv.untitled", ["code": code])
            }
            if !rawWorkspace.isEmpty {
                workspaceBadge.update(title: rawWorkspace, highlight: highlight)
                workspaceBadge.isHidden = false
            } else {
                workspaceBadge.isHidden = true
            }
        }
        if !highlight.isEmpty, let range = resolvedTitle.range(of: highlight, options: .caseInsensitive) {
            let attr = NSMutableAttributedString(string: resolvedTitle, attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .semibold),
                .foregroundColor: Design.primary,
                .paragraphStyle: Self.titleParagraphStyle
            ])
            attr.addAttributes([
                .foregroundColor: Design.blue,
                .underlineStyle: NSUnderlineStyle.single.rawValue
            ], range: NSRange(range, in: resolvedTitle))
            titleLabel.attributedStringValue = attr
        } else {
            titleLabel.attributedStringValue = NSAttributedString(string: resolvedTitle, attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .semibold),
                .foregroundColor: Design.primary,
                .paragraphStyle: Self.titleParagraphStyle
            ])
        }

        let rawEnvKind = ((row["environment_kind"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawEnvId = ((row["environment_id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawEnvLabel = ((row["environment_label"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if rawEnvKind == "ssh" || rawEnvId.hasPrefix("ssh:") {
            let resolvedHost = SshEnvironmentResolver.displayHostLabel(
                rawEnvLabel.isEmpty ? rawEnvId : rawEnvLabel,
                environmentId: rawEnvId.isEmpty ? nil : rawEnvId,
                masked: masked
            )
            sshTag.update(
                hostLabel: resolvedHost,
                environmentId: rawEnvId.isEmpty ? nil : rawEnvId,
                state: .online,
                windowCount: 1,
                extraCount: 0,
                showStatusDot: false,
                masked: masked
            )
            sshTag.isHidden = false
        } else {
            sshTag.isHidden = true
        }

        let firstTs = doubleVal(row, "first_timestamp_seconds")
        let lastTs = doubleVal(row, "last_timestamp_seconds")
        let turnCount = intVal(row, "turn_count")
        let reqCount = intVal(row, "request_count")
        let subagentCount = intVal(row, "subagent_count")

        var metaParts: [String] = [Self.formatTimeRange(firstTs: firstTs, lastTs: lastTs)]
        if turnCount > 0 {
            metaParts.append(L10n.t("usage_log.conv.turns", ["count": InterfaceText.formatInteger(turnCount)]))
        }
        metaParts.append(L10n.t("usage_log.conv.requests", ["count": InterfaceText.formatInteger(reqCount)]))
        if subagentCount > 0 {
            metaParts.append(L10n.t("usage_log.conv.subagents", ["count": InterfaceText.formatInteger(subagentCount)]))
        }
        metaLabel.stringValue = metaParts.joined(separator: " · ")

        let totalTok = intVal(row, "total_tokens")
        tokensLabel.stringValue = "\(InterfaceText.formatCompactTokens(totalTok)) tok"

        let priced = (row["priced"] as? Bool) ?? false
        if priced, let usd = (row["estimated_usd"] as? NSNumber)?.doubleValue, usd.isFinite {
            costLabel.stringValue = InterfaceText.formatUsd(usd)
            costLabel.textColor = Design.primary
        } else {
            costLabel.stringValue = "—"
            costLabel.textColor = Design.secondary
        }

        setAccessibilityLabel(L10n.t("usage_log.conv.row_a11y", [
            "code": code,
            "count": InterfaceText.formatInteger(reqCount)
        ]))
    }
}
