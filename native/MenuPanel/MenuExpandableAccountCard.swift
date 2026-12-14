import Cocoa
final class MenuExpandableAccountCardView: NSBox {
    let accountId: String
    private var fullEmail: String = ""
    private(set) var isCurrentAccount = false
    private(set) var canSwitchAccount = false
    private(set) var isAccountReachable = true
    private(set) var isSwitchInFlight = false
    let stateButton = MenuCircularFocusButton(frame: .zero)
    let headerButton = MenuPlainClickButton(frame: .zero)
    let stateIcon = symbol("circle", size: 12, color: Design.secondary)
    let nameLabel = text("", size: 12.5, weight: .semibold, color: .labelColor)
    let tierBadge = TierBadge("", scale: .compact)
    let statusBadge = pillBadge("", color: Design.blue)
    let sshPresenceBadge = SshHostTagBadge(scale: .compact)
    let chevronIcon = symbol("chevron.down", size: 10, color: Design.secondary)
    let emailLabel = text("", size: 10.5, color: .secondaryLabelColor)

    let detailContainer = NSStackView()
    let quotaRowsStack = NSStackView()
    private(set) var quotaRowViews: [MenuMeterRow] = []
    let warningLabel = text("", size: 10.5, color: accessibleWarningColor(), wrap: true)
    let timestampLabel = text("", size: 10.5, color: Design.secondary)
    let switchButton = button(L10n.t("menu_panel.account_card.switch_btn", fallback: "切换账号…"), target: nil, action: #selector(switchPressed))
    let singleRefreshButton = QuotaRefreshButton(target: nil, action: #selector(refreshSinglePressed))

    var onToggleExpand: ((String) -> Void)?
    var onSwitchAccount: ((String) -> Void)?
    var onRefreshSingle: ((String) -> Void)?
    private var hoverTrackingArea: NSTrackingArea?
    private let hoverMotion = DesignMotion()
    private var hoverProgress: CGFloat = 0
    private var wasExpanded: Bool? = nil

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = hoverTrackingArea { removeTrackingArea(area) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        hoverTrackingArea = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) {
        hoverMotion.animate(in: self, from: hoverProgress, to: 1.0, curve: .hover) { [weak self] val in
            self?.hoverProgress = val
            self?.needsDisplay = true
        }
    }

    override func mouseExited(with event: NSEvent) {
        hoverMotion.animate(in: self, from: hoverProgress, to: 0.0, curve: .hover) { [weak self] val in
            self?.hoverProgress = val
            self?.needsDisplay = true
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if hoverProgress > 0.005 {
            let hoverPath = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: cornerRadius, yRadius: cornerRadius)
            (isDark ? NSColor.white.withAlphaComponent(0.032 * hoverProgress) : NSColor.black.withAlphaComponent(0.018 * hoverProgress)).setFill()
            hoverPath.fill()
        }
        Design.drawSpecularBevel(in: bounds, cornerRadius: cornerRadius, isDark: isDark)
    }

    private static let todayFormatter: DateFormatter = InterfaceText.shortTimeFormatter
    private static let dateFormatter: DateFormatter = InterfaceText.shortDateTimeFormatter

    init(accountId: String) {
        self.accountId = accountId
        super.init(frame: .zero)
        boxType = .custom
        cornerRadius = Design.Radius.popover
        borderWidth = 1
        borderColor = Design.popoverCardBorder
        fillColor = Design.popoverCardBackground
        contentViewMargins = .zero

        nameLabel.lineBreakMode = .byTruncatingTail
        nameLabel.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        nameLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let nameMinW = nameLabel.widthAnchor.constraint(greaterThanOrEqualToConstant: 76)
        nameMinW.priority = NSLayoutConstraint.Priority(240)
        nameMinW.isActive = true
        tierBadge.setContentHuggingPriority(.required, for: .horizontal)
        tierBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        statusBadge.label.font = .systemFont(ofSize: 9.5, weight: .semibold)
        statusBadge.setContentHuggingPriority(.required, for: .horizontal)
        statusBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        sshPresenceBadge.setContentHuggingPriority(.required, for: .horizontal)
        sshPresenceBadge.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(260), for: .horizontal)
        let sshMaxW = sshPresenceBadge.widthAnchor.constraint(lessThanOrEqualToConstant: 84)
        sshMaxW.priority = NSLayoutConstraint.Priority(999)
        sshMaxW.isActive = true
        sshPresenceBadge.isHidden = true
        emailLabel.font = .systemFont(ofSize: 11.5, weight: .regular)
        emailLabel.lineBreakMode = .byTruncatingTail
        emailLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        timestampLabel.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        timestampLabel.lineBreakMode = .byTruncatingTail
        timestampLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        stateButton.target = self
        stateButton.action = #selector(stateIconClicked)
        stateButton.addSubview(stateIcon)
        stateIcon.translatesAutoresizingMaskIntoConstraints = false
        stateButton.translatesAutoresizingMaskIntoConstraints = false
        stateButton.setContentHuggingPriority(.required, for: .horizontal)
        stateButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        NSLayoutConstraint.activate([
            stateButton.widthAnchor.constraint(equalToConstant: 18),
            stateButton.heightAnchor.constraint(equalToConstant: 18),
            stateIcon.centerXAnchor.constraint(equalTo: stateButton.centerXAnchor),
            stateIcon.centerYAnchor.constraint(equalTo: stateButton.centerYAnchor)
        ])

        let titleSpacer = flexibleSpace()
        titleSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let topTitleRow = horizontal([nameLabel, tierBadge, statusBadge, sshPresenceBadge, titleSpacer, chevronIcon], spacing: 5)
        topTitleRow.alignment = .centerY
        topTitleRow.detachesHiddenViews = true

        let headerLines = vertical([topTitleRow, emailLabel], spacing: 2)
        headerLines.alignment = .leading
        for v in headerLines.arrangedSubviews { fillWidth(v, in: headerLines) }

        headerButton.title = ""
        headerButton.bezelStyle = .inline
        headerButton.isBordered = false
        headerButton.focusRingType = .exterior
        headerButton.setButtonType(.momentaryChange)
        headerButton.target = self
        headerButton.action = #selector(headerClicked)
        headerButton.addSubview(headerLines)
        pin(headerLines, to: headerButton)
        headerButton.setContentHuggingPriority(.defaultLow, for: .horizontal)
        headerButton.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let copyMenu = NSMenu()
        let copyItem = NSMenuItem(title: L10n.t("common.copy_full_email", fallback: "复制完整邮箱"), action: #selector(copyEmail), keyEquivalent: "")
        copyItem.target = self
        copyMenu.addItem(copyItem)
        headerButton.menu = copyMenu

        switchButton.controlSize = .small
        switchButton.target = self
        singleRefreshButton.controlSize = .small
        singleRefreshButton.identifier = NSUserInterfaceItemIdentifier(accountId)
        singleRefreshButton.target = self

        let actionRow = horizontal([timestampLabel, flexibleSpace(), switchButton, singleRefreshButton], spacing: 8)
        actionRow.alignment = .centerY
        actionRow.detachesHiddenViews = true

        quotaRowsStack.orientation = .vertical
        quotaRowsStack.alignment = .leading
        quotaRowsStack.spacing = 6
        quotaRowsStack.detachesHiddenViews = true

        let detailViews: [NSView] = [
            divider(),
            quotaRowsStack,
            warningLabel,
            actionRow
        ]
        detailContainer.orientation = .vertical
        detailContainer.alignment = .leading
        detailContainer.spacing = 6
        detailContainer.detachesHiddenViews = true
        for v in detailViews {
            detailContainer.addArrangedSubview(v)
            fillWidth(v, in: detailContainer)
        }

        let headerRow = horizontal([stateButton, headerButton], spacing: 7)
        headerRow.alignment = .top
        headerRow.detachesHiddenViews = true
        headerButton.translatesAutoresizingMaskIntoConstraints = false
        headerButton.widthAnchor.constraint(equalTo: headerRow.widthAnchor, constant: -25).isActive = true

        let root = vertical([headerRow, detailContainer], spacing: 8)
        root.detachesHiddenViews = true
        fillWidth(headerRow, in: root)
        fillWidth(detailContainer, in: root)
        addSubview(root)
        pin(root, to: self, inset: 10)
    }
    required init?(coder: NSCoder) { fatalError() }

    func apply(account: [String: Any], isCurrent: Bool, isLiveVerified: Bool, isRecommended: Bool, isExpanded: Bool, reachable: Bool, switchInFlight: Bool, globalBusy: Bool, singleBusy: Bool, singleError: String?, singleNotice: String? = nil, matchingSshHosts: [CanonicalHostEnvironment] = [], hasSshHosts: Bool = false, staleThresholdSeconds: TimeInterval = 300, masked: Bool = AccountIdentity.isPrivacyMaskEnabled) {
        let rawEmail = (account["email"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        fullEmail = rawEmail
        let unnamedFallback = L10n.t("menu_panel.account_card.unnamed", fallback: "未命名账号")
        let rawName = account["name"] as? String
        let display: String
        let resolvedEmail: String
        if rawEmail.isEmpty {
            let nameCandidate = AccountIdentity.displayName(name: rawName, email: "", masked: masked)
            display = nameCandidate.isEmpty ? unnamedFallback : nameCandidate
            resolvedEmail = unnamedFallback
        } else {
            display = AccountIdentity.displayName(name: rawName, email: rawEmail, masked: masked)
            let shownEmail = AccountIdentity.displayEmail(rawEmail, masked: masked)
            resolvedEmail = shownEmail.isEmpty ? rawEmail : shownEmail
        }
        let tier = AccountIdentity.normalizeTier(account["subscription_tier"] as? String)
        let summary = QuotaPresentation.menuAccountSummary(account).replacingOccurrences(of: "\n", with: " · ")

        self.isCurrentAccount = isCurrent
        self.isAccountReachable = reachable
        self.isSwitchInFlight = switchInFlight

        let roleCurrentTitle = L10n.t("menu_panel.quota.current_account", fallback: "当前账号")
        let switchToTitle = L10n.t("menu_panel.account_card.switch_to", fallback: "切换至该账号")
        stateIcon.image = NSImage(systemSymbolName: isCurrent ? "checkmark.circle.fill" : "circle", accessibilityDescription: isCurrent ? roleCurrentTitle : switchToTitle)
        stateIcon.contentTintColor = isCurrent ? Design.blue : Design.dynamicAlpha(Design.secondary, 0.45)
        stateButton.toolTip = nil
        stateButton.setAccessibilityLabel(isCurrent ? roleCurrentTitle : switchToTitle)
        stateButton.setAccessibilityRole(.button)
        nameLabel.stringValue = display
        emailLabel.stringValue = resolvedEmail
        emailLabel.toolTip = nil

        tierBadge.title = tier
        tierBadge.isHidden = tier.isEmpty

        if isCurrent {
            if hasSshHosts {
                statusBadge.title = L10n.t("ssh.presence.current_local", fallback: "本机当前")
                statusBadge.tint = Design.blue
                statusBadge.isHidden = false
            } else {
                statusBadge.title = ""
                statusBadge.isHidden = true
            }
        } else if isRecommended {
            statusBadge.title = L10n.t("menu_panel.account_card.recommended", fallback: "推荐备用")
            statusBadge.tint = .systemGreen
            statusBadge.isHidden = false
        } else {
            statusBadge.title = ""
            statusBadge.isHidden = true
        }

        let activeSshHosts = matchingSshHosts.filter { $0.state != .historicalOnly }
        sshPresenceBadge.toolTip = nil
        if let primary = activeSshHosts.first {
            let effectiveState: SshHostState = activeSshHosts.contains(where: { $0.state == .authExpired })
                ? .authExpired
                : (activeSshHosts.contains(where: { $0.state == .online }) ? .online : primary.state)
            sshPresenceBadge.update(
                hostLabel: primary.hostLabel,
                state: effectiveState,
                windowCount: primary.windowCount,
                extraCount: max(0, activeSshHosts.count - 1)
            )
            sshPresenceBadge.isHidden = false
        } else {
            sshPresenceBadge.isHidden = true
        }

        borderColor = isCurrent ? Design.dynamicAlpha(Design.blue, 0.38, 0.44) : Design.popoverCardBorder
        borderWidth = isCurrent ? 1.0 : 0.75
        fillColor = Design.popoverCardBackground
        chevronIcon.image = NSImage(systemSymbolName: isExpanded ? "chevron.up" : "chevron.down", accessibilityDescription: nil)
        let animatedToggle = (wasExpanded != nil && wasExpanded != isExpanded && Design.shouldAnimate(in: self))
        wasExpanded = isExpanded
        detailContainer.isHidden = !isExpanded
        if animatedToggle && isExpanded {
            detailContainer.wantsLayer = true
            detailContainer.alphaValue = 0.0
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                detailContainer.animator().alphaValue = 1.0
            }
        } else {
            detailContainer.alphaValue = 1.0
        }
        let roleText = isCurrent ? roleCurrentTitle : L10n.t("menu_panel.account_card.backup_account", fallback: "备用账号")
        headerButton.setAccessibilityLabel(L10n.t("menu_panel.account_card.a11y", ["name": display, "email": resolvedEmail, "role": roleText, "summary": summary], fallback: "\(display)，\(resolvedEmail)，\(roleText)，\(summary)"))

        let now = Date()
        let sourceEnvId = (account["quotaSourceEnvironmentId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let sourceHost = !sourceEnvId.isEmpty ? matchingSshHosts.first(where: { $0.environmentId == sourceEnvId }) : nil
        let hasOnlineSshHost = matchingSshHosts.contains(where: { $0.state == .online })
        let isRemoteActive = sourceHost != nil || hasOnlineSshHost
        let rawStandbyMode = ((account["standbyRefreshStatus"] as? [String: Any])?["mode"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let standbyMode = isRemoteActive ? nil : rawStandbyMode
        let contractInput: [String: Any]
        if isRemoteActive, account["standbyRefreshStatus"] != nil {
            var sanitized = account
            sanitized.removeValue(forKey: "standbyRefreshStatus")
            contractInput = sanitized
        } else {
            contractInput = account
        }
        let contract = QuotaPresentation.contract(contractInput)
        let quota = account["quota"] as? [String: Any]
        let rawStamp = QuotaPresentation.number(quota?["last_updated"]) ?? QuotaPresentation.number(account["quota_last_updated"]) ?? 0
        let stamp = rawStamp > 10_000_000_000 ? rawStamp / 1000.0 : rawStamp
        let freshness = SshEnvironmentResolver.resolveQuotaFreshness(
            forAccount: account,
            staleThresholdSeconds: staleThresholdSeconds,
            now: now
        )
        let explicitAccountFreshness = QuotaFreshness(rawValueOrNil: (account["quotaFreshness"] as? String) ?? (quota?["quotaFreshness"] as? String))
        let forceAllStale = (freshness == .offlineSnapshot || freshness == .errorFallback || freshness == .authExpired || explicitAccountFreshness == .stale || (stamp > 0 && now.timeIntervalSince1970 - stamp > staleThresholdSeconds))
        struct DynamicMeterSpec {
            let title: String
            let groupName: String
            let percentage: Int?
            let placeholder: String
            let reset: String
            let stale: Bool
        }
        var specs: [DynamicMeterSpec] = []
        for group in contract.displayGroups {
            if group.windows.isEmpty {
                let fallbackLabel = L10n.t("quota.model_quota", fallback: "模型配额")
                let ph = group.availability == "disabled" ? L10n.t("common.unavailable", fallback: "不可用") : L10n.t("common.unknown", fallback: "未知")
                specs.append(DynamicMeterSpec(
                    title: "\(group.displayName) · \(fallbackLabel)",
                    groupName: group.displayName,
                    percentage: nil,
                    placeholder: ph,
                    reset: "",
                    stale: false
                ))
            } else {
                for win in group.windows {
                    specs.append(DynamicMeterSpec(
                        title: group.barTitle(for: win),
                        groupName: group.displayName,
                        percentage: win.percentage,
                        placeholder: win.placeholder(availability: group.availability),
                        reset: win.percentage == nil ? "" : win.effectiveResetText(at: now, standbyMode: standbyMode, compact: true),
                        stale: win.effectiveStale(at: now) || forceAllStale
                    ))
                }
            }
        }
        if quotaRowViews.count != specs.count {
            quotaRowsStack.arrangedSubviews.forEach {
                quotaRowsStack.removeArrangedSubview($0)
                $0.removeFromSuperview()
            }
            quotaRowViews = specs.map { spec in
                let row = MenuMeterRow(title: spec.title)
                quotaRowsStack.addArrangedSubview(row)
                fillWidth(row, in: quotaRowsStack)
                return row
            }
        }
        for (idx, spec) in specs.enumerated() where idx < quotaRowViews.count {
            let row = quotaRowViews[idx]
            row.titleLabel.stringValue = spec.title
            row.accessibilityGroupName = spec.groupName
            row.apply(percentage: spec.percentage, placeholder: spec.placeholder, reset: spec.reset, stale: spec.stale)
        }

        var warnings: [String] = []
        if let readiness = account["credentialReadiness"] as? [String: Any], readiness["state"] as? String == "needs_authorization" {
            warnings.append(L10n.t("menu_panel.quota.reauth_needed", fallback: "登录授权已失效，请前往主界面重新授权"))
        }
        if let singleError, !singleError.isEmpty {
            warnings.append(InterfaceText.quotaMessage(singleError))
        } else if let refreshErr = account["quota_refresh_error"] as? String, !refreshErr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !InterfaceText.isInternalDualWindowError(refreshErr) {
            warnings.append(InterfaceText.quotaMessage(refreshErr))
        }
        if let quota = account["quota"] as? [String: Any], let staleGroups = quota["stale_groups"] as? [[String: Any]], !staleGroups.isEmpty {
            let names = staleGroups.compactMap { $0["name"] as? String }.filter { !$0.isEmpty }
            let sep = L10n.shared.isEnglish ? ", " : "、"
            let namesStr = names.isEmpty ? L10n.t("menu_panel.quota.partial_groups", fallback: "部分分组") : names.joined(separator: sep)
            warnings.append(L10n.t("menu_panel.quota.stale_groups", ["names": namesStr], fallback: "部分分组沿用上次记录：\(namesStr)"))
        }
        let contractWarn = QuotaPresentation.warningSummary(contract, excluding: warnings)
        if !contractWarn.isEmpty {
            warnings.append(contractWarn)
        }
        if !warnings.isEmpty {
            warningLabel.stringValue = warnings.joined(separator: L10n.shared.isEnglish ? "; " : "；")
            warningLabel.textColor = accessibleWarningColor()
            warningLabel.isHidden = false
        } else if let singleNotice = singleNotice?.trimmingCharacters(in: .whitespacesAndNewlines), !singleNotice.isEmpty {
            warningLabel.stringValue = AccountIdentity.maskEmailsInText(singleNotice, knownEmails: rawEmail.isEmpty ? [] : [rawEmail], masked: masked)
            warningLabel.textColor = .secondaryLabelColor
            warningLabel.isHidden = false
        } else {
            warningLabel.stringValue = ""
            warningLabel.isHidden = true
        }

        if let standbyMode, standbyMode == "snapshot_cooldown_elapsed" {
            timestampLabel.stringValue = L10n.t("accounts.standby.reset_passed", fallback: "已到重置时间 · 切换后更新")
            timestampLabel.textColor = Design.blue
            timestampLabel.setAccessibilityHelp(L10n.t("accounts.standby.multi_device_hint"))
            timestampLabel.isHidden = false
        } else if let standbyMode, standbyMode == "snapshot_cooling", stamp > 0 {
            let date = Date(timeIntervalSince1970: stamp)
            let fmt = Calendar.current.isDateInToday(date) ? Self.todayFormatter : Self.dateFormatter
            timestampLabel.stringValue = L10n.t("accounts.standby.recorded_at", ["time": fmt.string(from: date)], fallback: "记录于 \(fmt.string(from: date)) · 切换后更新")
            timestampLabel.textColor = .secondaryLabelColor
            timestampLabel.setAccessibilityHelp(L10n.t("accounts.standby.multi_device_hint"))
            timestampLabel.isHidden = false
        } else if stamp > 0 {
            let date = Date(timeIntervalSince1970: stamp)
            let fmt = Calendar.current.isDateInToday(date) ? Self.todayFormatter : Self.dateFormatter
            let isStale = freshness.isStaleOrDegraded
            let timeStr = fmt.string(from: date)
            let displayRemoteHost = sourceHost ?? (!isCurrent && sourceEnvId != "local" ? matchingSshHosts.first(where: { $0.state == .online }) : nil)
            if let displayRemoteHost {
                let syncNote = L10n.t("accounts.ssh.quota_from_remote", ["host": displayRemoteHost.cleanHostLabel], fallback: "同步自 \(displayRemoteHost.cleanHostLabel)")
                timestampLabel.stringValue = "\(syncNote) · \(timeStr)"
            } else {
                timestampLabel.stringValue = L10n.t("common.updated_at", ["time": timeStr], fallback: "更新于 \(timeStr)")
            }
            timestampLabel.textColor = isStale ? accessibleWarningColor() : Design.secondary
            timestampLabel.setAccessibilityHelp(nil)
            timestampLabel.isHidden = false
        } else {
            timestampLabel.stringValue = ""
            timestampLabel.textColor = Design.secondary
            timestampLabel.setAccessibilityHelp(nil)
            timestampLabel.isHidden = true
        }
        let tsText = timestampLabel.stringValue
        let tsFont = timestampLabel.font ?? .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        let tsWidth = tsText.isEmpty ? 0 : ceil((tsText as NSString).size(withAttributes: [.font: tsFont]).width)
        timestampLabel.toolTip = tsWidth > 180 ? tsText : nil

        let canSwitch = !isCurrent && account["disabled"] as? Bool != true && account["validation_blocked"] as? Bool != true
        self.canSwitchAccount = canSwitch
        stateButton.isEnabled = canSwitch && reachable && !switchInFlight
        switchButton.isHidden = isCurrent
        switchButton.isEnabled = canSwitch && reachable && !switchInFlight
        singleRefreshButton.setRefreshState(busy: globalBusy || singleBusy, available: reachable && !globalBusy, error: singleError)
    }

    @objc private func stateIconClicked() {
        guard canSwitchAccount && !isCurrentAccount && isAccountReachable && !isSwitchInFlight else { return }
        onSwitchAccount?(accountId)
    }

    @objc private func headerClicked() {
        onToggleExpand?(accountId)
    }

    @objc private func switchPressed() {
        onSwitchAccount?(accountId)
    }

    @objc private func refreshSinglePressed() {
        onRefreshSingle?(accountId)
    }

    @objc private func copyEmail() {
        guard !fullEmail.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(fullEmail, forType: .string)
    }

    deinit { hoverMotion.cancel() }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            hoverMotion.cancel()
            if hoverProgress != 0 {
                hoverProgress = 0
                needsDisplay = true
            }
        }
    }
}

/// 顶栏 brand 与 EnvironmentContextPill 之间的 1pt × 14pt 极淡竖线分割符。
