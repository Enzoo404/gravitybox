import Cocoa

extension EnvironmentContextPill {

    func cleanCollapsedTitle(for item: Item?, scope: EnvironmentScope) -> String {
        let kind = item?.kind ?? {
            switch scope {
            case .all: return .all
            case .local: return .local
            case .remote: return .ssh
            }
        }()
        switch kind {
        case .all:
            let raw = item?.hostLabel.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return raw.isEmpty ? L10n.t("ssh.scope.all", fallback: "全部") : raw
        case .local:
            let raw = item?.hostLabel.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return raw.isEmpty ? L10n.t("ssh.scope.local", fallback: "本机") : raw
        case .ssh:
            let rawHost = item?.hostLabel ?? scope.remoteEnvironmentId ?? ""
            let cleaned = SshEnvironmentResolver.displayHostLabel(rawHost, masked: AccountIdentity.isPrivacyMaskEnabled)
            return cleaned.isEmpty ? L10n.t("ssh.remote_fallback", fallback: "远端") : cleaned
        }
    }

    func applyTriggerPresentation(for item: Item?, scope: EnvironmentScope, isActive: Bool) {
        let resolvedKind: Item.Kind = item?.kind ?? {
            switch scope {
            case .all: return .all
            case .local: return .local
            case .remote: return .ssh
            }
        }()
        triggerButton.visualStyle = style
        triggerButton.compact = compact
        triggerButton.isActiveState = isActive
        triggerButton.itemKind = resolvedKind
        triggerButton.hostState = item?.state ?? .online
        triggerButton.displayTitle = cleanCollapsedTitle(for: item, scope: scope)
        triggerButton.needsDisplay = true
    }

    func fittedWidth() -> CGFloat {
        let leftPad: CGFloat = compact ? 9.0 : 10.0
        let trailingZone: CGFloat = compact ? 19.0 : 21.0
        let dotPart: CGFloat = (triggerButton.itemKind == .ssh) ? (5.5 + 4.5) : 0.0
        let iconSize: CGFloat = compact ? 11.5 : 12.5
        let iconPart: CGFloat = iconSize + 4.5
        let fontSize: CGFloat = compact ? 11.5 : 12.0
        let drawFont = NSFont.systemFont(ofSize: fontSize, weight: .medium)
        let titleW = ceil((triggerButton.displayTitle as NSString).size(withAttributes: [.font: drawFont]).width)
        let raw = leftPad + dotPart + iconPart + titleW + trailingZone
        return min(maxWidth, max(minWidth, ceil(raw)))
    }

    func syncLayoutWidth() {
        let clamped = fittedWidth()
        widthConstraint.constant = clamped
        maxWidthConstraint.constant = maxWidth
        triggerButton.invalidateIntrinsicContentSize()
        invalidateIntrinsicContentSize()
    }

    func flushPendingUpdateIfNeeded() {
        guard !isMenuTrackingOpen, let pending = pendingUpdate else { return }
        pendingUpdate = nil
        applyUpdate(items: pending.items, selectedScope: pending.selectedScope, isActive: pending.isActive)
    }

    func menuWillOpen(_ menu: NSMenu) {
        isMenuTrackingOpen = true
    }

    func menuDidClose(_ menu: NSMenu) {
        if !isMenuTrackingOpen {
            flushPendingUpdateIfNeeded()
        }
    }

    @objc func triggerButtonPressed(_ sender: TriggerButton) {
        presentMenu()
    }

    @objc func menuItemSelected(_ sender: NSMenuItem) {
        guard let nextId = sender.representedObject as? String else { return }
        applySelection(id: nextId, notify: true)
    }

    func applySelection(id nextId: String, notify: Bool) {
        let nextScope = EnvironmentScope(rawEnvironmentId: nextId)
        selectedScope = nextScope
        if let matched = items.first(where: { $0.id == nextId }) {
            let nextActive = !nextScope.isAll
            isActive = nextActive
            applyTriggerPresentation(for: matched, scope: nextScope, isActive: nextActive)
            syncLayoutWidth()
            renderedFingerprint?.selectedId = nextId
            renderedFingerprint?.isActive = nextActive
        } else {
            renderedFingerprint = nil
        }
        if notify {
            onSelectScope?(nextScope)
            #if NATIVE_UI_TEST
            onSelectId?(nextId)
            #endif
        }
    }
}
