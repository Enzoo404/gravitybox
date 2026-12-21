import Cocoa

final class UsageConversationCard: NSView {
    private let titleLabel = text("", size: 12.5, weight: .semibold)
    private let workspaceBadge = pillBadge("", color: Design.secondary)
    private let sshTag = SshHostTagBadge(scale: .compact, showStatusDot: false)
    private let costLabel = text("", size: 12.5, weight: .semibold)
    private let chevron = symbol("chevron.right", size: 11, color: Design.secondary)

    private let metaLabel = text("", size: 10.5, color: Design.secondary)
    private let tokensLabel = text("", size: 11, weight: .medium)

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
    var onSelect: ((String, String, String?) -> Void)?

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
        titleLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        titleLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(420), for: .horizontal)

        workspaceBadge.isHidden = true
        workspaceBadge.label.font = .systemFont(ofSize: 10, weight: .medium)
        workspaceBadge.label.lineBreakMode = .byTruncatingMiddle
        let wsMaxWidth = workspaceBadge.widthAnchor.constraint(lessThanOrEqualToConstant: 132)
        wsMaxWidth.priority = NSLayoutConstraint.Priority(740)
        wsMaxWidth.isActive = true

        sshTag.isHidden = true
        let sshMaxWidth = sshTag.widthAnchor.constraint(lessThanOrEqualToConstant: 114)
        sshMaxWidth.priority = NSLayoutConstraint.Priority(740)
        sshMaxWidth.isActive = true

        costLabel.font = .monospacedDigitSystemFont(ofSize: 12.5, weight: .semibold)
        costLabel.alignment = .right
        costLabel.setContentHuggingPriority(.required, for: .horizontal)
        costLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        chevron.setContentHuggingPriority(.required, for: .horizontal)
        chevron.setContentCompressionResistancePriority(.required, for: .horizontal)

        metaLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        metaLabel.maximumNumberOfLines = 1
        metaLabel.lineBreakMode = .byTruncatingTail
        metaLabel.cell?.wraps = false
        metaLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        metaLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(460), for: .horizontal)

        tokensLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        tokensLabel.alignment = .right
        tokensLabel.setContentHuggingPriority(.required, for: .horizontal)
        tokensLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        let topRow = horizontal([titleLabel, workspaceBadge, sshTag, flexibleSpace(), costLabel, chevron], spacing: 6)
        topRow.alignment = .centerY
        topRow.detachesHiddenViews = true

        let bottomRow = horizontal([metaLabel, flexibleSpace(), tokensLabel], spacing: 12)
        bottomRow.alignment = .centerY
        bottomRow.detachesHiddenViews = true

        let body = vertical([topRow, bottomRow], spacing: 7)
        fillWidth(topRow, in: body)
        fillWidth(bottomRow, in: body)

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
            onSelect?(conversationId, shortCode, rawTitleForDrilldown)
        }
    }

    override func accessibilityPerformPress() -> Bool {
        guard !conversationId.isEmpty else { return false }
        onSelect?(conversationId, shortCode, rawTitleForDrilldown)
        return true
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        setHovered(false, animated: false)
        setPressed(false, animated: false)
        onSelect = nil
        conversationId = ""
        shortCode = ""
        rawTitleForDrilldown = nil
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

    func configure(_ row: [String: Any], onSelect: @escaping (String, String, String?) -> Void) {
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

        if masked {
            titleLabel.stringValue = L10n.t("usage_log.conv.masked_title", ["code": code])
            workspaceBadge.isHidden = true
        } else {
            if !rawTitle.isEmpty {
                titleLabel.stringValue = rawTitle
            } else if sourceKind == "cli" {
                titleLabel.stringValue = L10n.t("usage_log.conv.cli_title", ["code": code])
            } else {
                titleLabel.stringValue = L10n.t("usage_log.conv.untitled", ["code": code])
            }
            if !rawWorkspace.isEmpty {
                workspaceBadge.title = rawWorkspace
                workspaceBadge.isHidden = false
                workspaceBadge.invalidateIntrinsicContentSize()
            } else {
                workspaceBadge.isHidden = true
            }
        }
        titleLabel.textColor = Design.primary

        let rawEnvKind = ((row["environment_kind"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawEnvId = ((row["environment_id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawEnvLabel = ((row["environment_label"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if rawEnvKind == "ssh" || rawEnvId.hasPrefix("ssh:") {
            let resolvedHost = SshEnvironmentResolver.displayHostLabel(
                rawEnvLabel.isEmpty ? rawEnvId : rawEnvLabel,
                environmentId: rawEnvId.isEmpty ? nil : rawEnvId,
                masked: masked
            )
            sshTag.update(hostLabel: resolvedHost, environmentId: rawEnvId.isEmpty ? nil : rawEnvId, state: .online, windowCount: 1, extraCount: 0, showStatusDot: false)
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
