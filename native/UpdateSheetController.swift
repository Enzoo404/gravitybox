import Cocoa

final class UpdateLinkButton: NSButton {
    private var hoverTracking: NSTrackingArea?
    private var hovered = false {
        didSet {
            if oldValue != hovered { updateAppearance() }
        }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    init(title: String, target: AnyObject?, action: Selector) {
        super.init(frame: .zero)
        self.target = target
        self.action = action
        isBordered = false
        bezelStyle = .inline
        focusRingType = .none
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        setAccessibilityElement(true)
        setAccessibilityRole(.link)
        self.title = title
        setAccessibilityLabel(title)
        updateAppearance()
    }

    required init?(coder: NSCoder) { fatalError() }

    override var title: String {
        didSet {
            setAccessibilityLabel(title)
            updateAppearance()
        }
    }

    private func updateAppearance() {
        let color = hovered ? Design.dynamicAlpha(Design.blue, 0.78, 0.78) : Design.blue
        var attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 12, weight: .medium),
            .foregroundColor: color,
        ]
        if hovered {
            attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
        }
        attributedTitle = NSAttributedString(string: title, attributes: attrs)
        invalidateIntrinsicContentSize()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateAppearance()
        needsDisplay = true
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverTracking { removeTrackingArea(hoverTracking) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        hoverTracking = area
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }
}

private final class UpdateProgressBar: NSView {
    var progress: CGFloat = 0 {
        didSet {
            let clamped = max(0, min(1, progress))
            if clamped != progress {
                progress = clamped
                return
            }
            if abs(oldValue - clamped) > 0.001 { needsDisplay = true }
        }
    }
    var indeterminate: Bool = false {
        didSet {
            if oldValue != indeterminate { needsDisplay = true }
        }
    }

    override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: 7) }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let rect = bounds
        guard rect.width > 2, rect.height > 1 else { return }
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let radius = rect.height / 2
        let trackPath = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
        let trackColor = isDark
            ? NSColor.white.withAlphaComponent(0.12)
            : NSColor.black.withAlphaComponent(0.09)
        trackColor.setFill()
        trackPath.fill()

        let ratio: CGFloat = indeterminate ? 0.24 : progress
        let fillW = ratio > 0 ? max(rect.height, rect.width * ratio) : 0
        if fillW > 0 {
            let fillRect = NSRect(x: rect.minX, y: rect.minY, width: min(rect.width, fillW), height: rect.height)
            let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: radius, yRadius: radius)
            Design.blue.setFill()
            fillPath.fill()
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

private final class UpdateNotesDocumentView: NSView {
    override var isFlipped: Bool { true }
}

private final class UpdateBulletDotView: NSView {
    override var isOpaque: Bool { false }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        Design.blue.setFill()
        NSBezierPath(ovalIn: bounds).fill()
    }
}

final class UpdateSheetController: NSObject, NSWindowDelegate {
    static let sheetWidth: CGFloat = 452
    static let notesSheetHeight: CGFloat = 312
    static let progressSheetHeight: CGFloat = 178

    static let starWarmTint = NSColor.systemOrange
    static let starWarmForeground = Design.color(0xC96A00, 0xFFB340)

    enum DisplayMode: Equatable {
        case notesAvailable
        case notesPreDownloadedReady
        case progressDownloading
        case progressReady
        case progressInstalling
    }

    private weak var app: Assistant?
    let sheet = SheetWindow(
        contentRect: NSRect(x: 0, y: 0, width: UpdateSheetController.sheetWidth, height: UpdateSheetController.notesSheetHeight),
        styleMask: [.titled, .closable],
        backing: .buffered,
        defer: false
    )

    private(set) var displayMode: DisplayMode = .notesAvailable
    private var enteredProgressFlow = false
    private var currentRelease: AppReleaseInfo?
    private var starRecordedForCurrentPresentation = false
    private var isClosed = false

    // Containers
    private let notesContainer = NSView()
    private let progressContainer = NSView()

    // Notes mode controls
    let notesTitleLabel = text("", size: 16, weight: .bold, color: .labelColor)
    let notesVersionPill = pillBadge("", color: Design.blue)
    let fullNotesLinkBtn = UpdateLinkButton(title: L10n.t("update.sheet.full_notes", fallback: "完整日志 ↗"), target: nil, action: #selector(openFullReleaseNotes))
    private let notesScrollView = SheetFeatheredScrollView(topFadeHeight: 12.0, bottomFadeHeight: 14.0, rampDistance: 12.0)
    private let notesBulletsStack = NSStackView()
    let notesErrorLabel = text("", size: 11.5, weight: .medium, color: accessibleWarningColor(), wrap: true)
    let notesStarBtn = DesignButton(title: L10n.t("update.sheet.star_cta", fallback: "点亮 Star 支持开源"), target: nil, action: #selector(openStarFromSheet))
    let notesLaterBtn = button(L10n.t("update.sheet.later", fallback: "稍后再说"), target: nil, action: #selector(closeSheet))
    let notesPrimaryBtn = button(L10n.t("about.install_now", fallback: "立即更新"), target: nil, action: #selector(handleNotesPrimaryAction))

    // Progress mode controls
    let progressTitleLabel = text("", size: 15, weight: .bold, color: .labelColor)
    let progressPercentLabel = text("", size: 12, weight: .semibold, color: Design.blue)
    let progressReadyPill = pillBadge(L10n.t("update.sheet.ready_badge", fallback: "已就绪"), color: Design.blue)
    let progressSubtitleLabel = text("", size: 11.5, weight: .regular, color: Design.secondary)
    private let progressBar = UpdateProgressBar()
    var progressBarView: NSView { progressBar }
    let progressStarBtn = DesignButton(title: L10n.t("update.sheet.star_cta", fallback: "点亮 Star 支持开源"), target: nil, action: #selector(openStarFromSheet))
    let progressActionBtn = button(L10n.t("about.cancel_download", fallback: "取消下载"), target: nil, action: #selector(handleProgressAction))

    var isShown: Bool { sheet.sheetParent != nil }

    init(app: Assistant) {
        self.app = app
        super.init()
        sheet.delegate = self
        sheet.title = ""
        sheet.isReleasedWhenClosed = false
        sheet.isOpaque = false
        sheet.backgroundColor = .clear
        sheet.onCancelOperation = { [weak self] in self?.closeSheet() }

        fullNotesLinkBtn.target = self
        notesLaterBtn.target = self
        notesPrimaryBtn.target = self
        notesPrimaryBtn.bezelColor = Design.blue
        progressActionBtn.target = self

        configureStarButton(notesStarBtn)
        configureStarButton(progressStarBtn)

        let surface = SheetVisualEffectView()
        buildNotesContainer()
        buildProgressContainer()

        notesContainer.translatesAutoresizingMaskIntoConstraints = false
        progressContainer.translatesAutoresizingMaskIntoConstraints = false
        surface.addSubview(notesContainer)
        surface.addSubview(progressContainer)
        NSLayoutConstraint.activate([
            notesContainer.leadingAnchor.constraint(equalTo: surface.leadingAnchor),
            notesContainer.trailingAnchor.constraint(equalTo: surface.trailingAnchor),
            notesContainer.topAnchor.constraint(equalTo: surface.topAnchor),
            notesContainer.bottomAnchor.constraint(equalTo: surface.bottomAnchor),
            progressContainer.leadingAnchor.constraint(equalTo: surface.leadingAnchor),
            progressContainer.trailingAnchor.constraint(equalTo: surface.trailingAnchor),
            progressContainer.topAnchor.constraint(equalTo: surface.topAnchor),
            progressContainer.bottomAnchor.constraint(equalTo: surface.bottomAnchor),
        ])

        sheet.contentView = surface
        Design.applyControls(surface)
    }

    private func makeAppIconBox() -> NSView {
        let iconBox = tintedIconBox(
            size: 36,
            cornerRadius: 9.5,
            tint: Design.GlassIconTone.blue.color,
            darkFillAlpha: 0.16,
            lightFillAlpha: 0.10,
            darkBorderAlpha: 0.28,
            lightBorderAlpha: 0.18
        )
        iconBox.setAccessibilityElement(false)
        if let mark = Design.brandMarkImage() ?? Design.appIconImage() {
            let imgView = NSImageView(image: mark)
            imgView.imageScaling = .scaleProportionallyUpOrDown
            imgView.translatesAutoresizingMaskIntoConstraints = false
            iconBox.addSubview(imgView)
            NSLayoutConstraint.activate([
                imgView.widthAnchor.constraint(equalToConstant: 21),
                imgView.heightAnchor.constraint(equalToConstant: 21),
                imgView.centerXAnchor.constraint(equalTo: iconBox.centerXAnchor),
                imgView.centerYAnchor.constraint(equalTo: iconBox.centerYAnchor),
            ])
        }
        return iconBox
    }

    private func configureStarButton(_ btn: DesignButton) {
        btn.target = self
        btn.action = #selector(openStarFromSheet)
        btn.bezelStyle = .rounded
        btn.isBordered = false
        btn.font = .systemFont(ofSize: 12, weight: .medium)
        btn.imagePosition = .imageLeading
        let starImg = NSImage(systemSymbolName: "star.fill", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
        starImg?.isTemplate = true
        btn.image = starImg
        btn.softAccentTint = Self.starWarmTint
        btn.softAccentForeground = Self.starWarmForeground
        btn.setContentHuggingPriority(.required, for: .horizontal)
        btn.setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    private func buildNotesContainer() {
        let iconBox = makeAppIconBox()
        notesTitleLabel.setContentHuggingPriority(.required, for: .horizontal)
        notesVersionPill.setContentHuggingPriority(.required, for: .horizontal)
        notesVersionPill.setContentCompressionResistancePriority(.required, for: .horizontal)
        fullNotesLinkBtn.setContentHuggingPriority(.required, for: .horizontal)
        fullNotesLinkBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

        let titleGroup = horizontal([iconBox, notesTitleLabel, notesVersionPill], spacing: 10)
        titleGroup.alignment = .centerY
        let headerRow = horizontal([titleGroup, flexibleSpace(), fullNotesLinkBtn], spacing: 8)
        headerRow.alignment = .centerY

        notesBulletsStack.orientation = .vertical
        notesBulletsStack.alignment = .leading
        notesBulletsStack.spacing = 7
        notesBulletsStack.translatesAutoresizingMaskIntoConstraints = false

        let docView = UpdateNotesDocumentView()
        docView.translatesAutoresizingMaskIntoConstraints = false
        docView.addSubview(notesBulletsStack)
        NSLayoutConstraint.activate([
            notesBulletsStack.leadingAnchor.constraint(equalTo: docView.leadingAnchor, constant: 14),
            notesBulletsStack.trailingAnchor.constraint(equalTo: docView.trailingAnchor, constant: -14),
            notesBulletsStack.topAnchor.constraint(equalTo: docView.topAnchor, constant: 12),
            notesBulletsStack.bottomAnchor.constraint(equalTo: docView.bottomAnchor, constant: -12),
        ])

        notesScrollView.documentView = docView
        notesScrollView.drawsBackground = false
        notesScrollView.hasVerticalScroller = true
        notesScrollView.autohidesScrollers = true
        notesScrollView.borderType = .noBorder
        notesScrollView.translatesAutoresizingMaskIntoConstraints = false
        docView.widthAnchor.constraint(equalTo: notesScrollView.contentView.widthAnchor).isActive = true

        let notesCard = DesignCardBox()
        notesCard.boxType = .custom
        notesCard.cornerRadius = Design.Radius.card
        notesCard.fillColor = Design.card
        notesCard.borderWidth = 0.5
        notesCard.borderColor = Design.border
        notesCard.shadow = Design.cardShadow()
        notesCard.enablesHoverHighlight = false
        notesCard.contentViewMargins = .zero
        notesCard.translatesAutoresizingMaskIntoConstraints = false
        notesCard.addSubview(notesScrollView)
        pin(notesScrollView, to: notesCard)

        notesErrorLabel.isHidden = true

        let notesBodyStack = vertical([notesCard, notesErrorLabel], spacing: 8)
        notesBodyStack.detachesHiddenViews = true
        fillWidth(notesCard, in: notesBodyStack)
        fillWidth(notesErrorLabel, in: notesBodyStack)

        notesLaterBtn.setContentHuggingPriority(.required, for: .horizontal)
        notesPrimaryBtn.setContentHuggingPriority(.required, for: .horizontal)
        let rightActions = horizontal([notesLaterBtn, notesPrimaryBtn], spacing: 8)
        rightActions.alignment = .centerY

        let footerRow = horizontal([notesStarBtn, flexibleSpace(), rightActions], spacing: 10)
        footerRow.alignment = .centerY
        footerRow.detachesHiddenViews = false

        headerRow.translatesAutoresizingMaskIntoConstraints = false
        notesBodyStack.translatesAutoresizingMaskIntoConstraints = false
        footerRow.translatesAutoresizingMaskIntoConstraints = false

        notesContainer.addSubview(headerRow)
        notesContainer.addSubview(notesBodyStack)
        notesContainer.addSubview(footerRow)

        NSLayoutConstraint.activate([
            headerRow.leadingAnchor.constraint(equalTo: notesContainer.leadingAnchor, constant: 20),
            headerRow.trailingAnchor.constraint(equalTo: notesContainer.trailingAnchor, constant: -20),
            headerRow.topAnchor.constraint(equalTo: notesContainer.topAnchor, constant: 18),

            notesBodyStack.leadingAnchor.constraint(equalTo: notesContainer.leadingAnchor, constant: 20),
            notesBodyStack.trailingAnchor.constraint(equalTo: notesContainer.trailingAnchor, constant: -20),
            notesBodyStack.topAnchor.constraint(equalTo: headerRow.bottomAnchor, constant: 14),
            notesBodyStack.bottomAnchor.constraint(equalTo: footerRow.topAnchor, constant: -16),

            footerRow.leadingAnchor.constraint(equalTo: notesContainer.leadingAnchor, constant: 20),
            footerRow.trailingAnchor.constraint(equalTo: notesContainer.trailingAnchor, constant: -20),
            footerRow.bottomAnchor.constraint(equalTo: notesContainer.bottomAnchor, constant: -16),
        ])
    }

    private func buildProgressContainer() {
        let iconBox = makeAppIconBox()
        iconBox.setContentHuggingPriority(.required, for: .horizontal)
        iconBox.setContentCompressionResistancePriority(.required, for: .horizontal)
        progressTitleLabel.lineBreakMode = .byTruncatingTail
        progressTitleLabel.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        progressTitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        progressPercentLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        progressPercentLabel.setContentHuggingPriority(.required, for: .horizontal)
        progressPercentLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        progressReadyPill.setContentHuggingPriority(.required, for: .horizontal)
        progressReadyPill.setContentCompressionResistancePriority(.required, for: .horizontal)
        progressReadyPill.isHidden = true
        progressSubtitleLabel.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
        progressSubtitleLabel.lineBreakMode = .byTruncatingTail
        progressSubtitleLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        progressSubtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let titleSpacer = flexibleSpace()
        titleSpacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        titleSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let titleRow = horizontal([progressTitleLabel, titleSpacer, progressPercentLabel, progressReadyPill], spacing: 8)
        titleRow.alignment = .centerY
        titleRow.distribution = .fill
        titleRow.edgeInsets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 2)
        titleRow.detachesHiddenViews = true

        let titleCol = vertical([titleRow, progressSubtitleLabel], spacing: 3)
        titleCol.alignment = .leading
        titleCol.setContentHuggingPriority(.defaultLow, for: .horizontal)
        titleCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        fillWidth(titleRow, in: titleCol)
        fillWidth(progressSubtitleLabel, in: titleCol)

        let headerRow = horizontal([iconBox, titleCol], spacing: 12)
        headerRow.alignment = .centerY
        headerRow.distribution = .fill

        progressBar.translatesAutoresizingMaskIntoConstraints = false
        let sep = divider()
        sep.translatesAutoresizingMaskIntoConstraints = false

        progressActionBtn.setContentHuggingPriority(.required, for: .horizontal)
        progressActionBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
        let footerSpacer = flexibleSpace()
        footerSpacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        footerSpacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let footerRow = horizontal([progressStarBtn, footerSpacer, progressActionBtn], spacing: 10)
        footerRow.alignment = .centerY
        footerRow.distribution = .fill
        footerRow.detachesHiddenViews = false

        headerRow.translatesAutoresizingMaskIntoConstraints = false
        footerRow.translatesAutoresizingMaskIntoConstraints = false

        progressContainer.addSubview(headerRow)
        progressContainer.addSubview(progressBar)
        progressContainer.addSubview(sep)
        progressContainer.addSubview(footerRow)

        NSLayoutConstraint.activate([
            headerRow.leadingAnchor.constraint(equalTo: progressContainer.leadingAnchor, constant: 20),
            headerRow.trailingAnchor.constraint(equalTo: progressContainer.trailingAnchor, constant: -20),
            headerRow.topAnchor.constraint(equalTo: progressContainer.topAnchor, constant: 18),

            progressBar.leadingAnchor.constraint(equalTo: progressContainer.leadingAnchor, constant: 20),
            progressBar.trailingAnchor.constraint(equalTo: progressContainer.trailingAnchor, constant: -20),
            progressBar.topAnchor.constraint(equalTo: headerRow.bottomAnchor, constant: 16),
            progressBar.heightAnchor.constraint(equalToConstant: 7),

            sep.leadingAnchor.constraint(equalTo: progressContainer.leadingAnchor, constant: 20),
            sep.trailingAnchor.constraint(equalTo: progressContainer.trailingAnchor, constant: -20),
            sep.topAnchor.constraint(greaterThanOrEqualTo: progressBar.bottomAnchor, constant: 16),
            sep.bottomAnchor.constraint(equalTo: footerRow.topAnchor, constant: -14),

            footerRow.leadingAnchor.constraint(equalTo: progressContainer.leadingAnchor, constant: 20),
            footerRow.trailingAnchor.constraint(equalTo: progressContainer.trailingAnchor, constant: -20),
            footerRow.bottomAnchor.constraint(equalTo: progressContainer.bottomAnchor, constant: -16),
        ])
    }

    private func populateBullets(for release: AppReleaseInfo) {
        for sub in notesBulletsStack.arrangedSubviews {
            notesBulletsStack.removeArrangedSubview(sub)
            sub.removeFromSuperview()
        }
        let cleaned = AppUpdateManager.formatReleaseNotes(release.changelog)
        let lines = cleaned
            .components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let displayLines = lines.isEmpty
            ? [L10n.t("update.default_changelog", fallback: "• 包含稳定性提升与细节体验优化。")]
            : Array(lines.prefix(12))

        for rawLine in displayLines {
            let isBullet = rawLine.hasPrefix("• ")
            let bodyText = isBullet ? String(rawLine.dropFirst(2)) : rawLine
            if isBullet {
                let dot = UpdateBulletDotView()
                dot.translatesAutoresizingMaskIntoConstraints = false
                NSLayoutConstraint.activate([
                    dot.widthAnchor.constraint(equalToConstant: 5.5),
                    dot.heightAnchor.constraint(equalToConstant: 5.5),
                ])
                let dotWrap = NSView()
                dotWrap.translatesAutoresizingMaskIntoConstraints = false
                dotWrap.addSubview(dot)
                NSLayoutConstraint.activate([
                    dotWrap.widthAnchor.constraint(equalToConstant: 8),
                    dotWrap.heightAnchor.constraint(equalToConstant: 16),
                    dot.centerXAnchor.constraint(equalTo: dotWrap.centerXAnchor),
                    dot.topAnchor.constraint(equalTo: dotWrap.topAnchor, constant: 6),
                ])
                let lbl = text(bodyText, size: 12.5, weight: .regular, color: .labelColor, wrap: true)
                let row = horizontal([dotWrap, lbl], spacing: 6)
                row.alignment = .top
                notesBulletsStack.addArrangedSubview(row)
                fillWidth(row, in: notesBulletsStack)
            } else {
                let heading = text(bodyText, size: 12, weight: .semibold, color: Design.secondary, wrap: true)
                notesBulletsStack.addArrangedSubview(heading)
                fillWidth(heading, in: notesBulletsStack)
            }
        }
    }

    private func recordStarShownIfNeeded(for version: String) {
        guard !isClosed, !starRecordedForCurrentPresentation, let app else { return }
        if app.configuration.value.recordUpdateSheetStarShown(forVersion: version) {
            do {
                try app.configuration.save()
            } catch {
                // Storage cannot be persisted: hide the star CTA conservatively to avoid repeating across restarts.
                app.configuration.value.starPromptStateUnavailable = true
                notesStarBtn.isHidden = true
                progressStarBtn.isHidden = true
            }
        }
        starRecordedForCurrentPresentation = true
    }

    private static func formatByteProgress(completed: Int64, total: Int64) -> String {
        guard total > 0 else {
            return L10n.t("update.sheet.subtitle_downloading", fallback: "正在获取安装包…")
        }
        let mb = 1024.0 * 1024.0
        let doneMB = Double(max(0, completed)) / mb
        let totalMB = Double(total) / mb
        return String(format: "%.1f MB / %.1f MB", doneMB, totalMB)
    }

    func show(in parent: NSWindow) {
        guard let app else { return }
        guard let release = app.updateManager.availableRelease else { return }
        isClosed = false
        if sheet.sheetParent != nil {
            refreshState()
            return
        }
        currentRelease = release
        starRecordedForCurrentPresentation = false
        switch app.updateManager.state {
        case .downloading, .installing:
            enteredProgressFlow = true
        default:
            enteredProgressFlow = false
        }
        populateBullets(for: release)
        refreshState(animatedResize: false, willBeVisible: true)
        app.presentRetainedSheet(controller: self, sheet: sheet, in: parent) { [weak self] _ in
            guard let self else { return }
            self.isClosed = true
            self.enteredProgressFlow = false
            self.starRecordedForCurrentPresentation = false
        }
    }

    func refreshState(animatedResize: Bool = true, willBeVisible: Bool = false) {
        guard !isClosed, let app else {
            if isShown { closeSheet() }
            return
        }
        guard let release = app.updateManager.availableRelease ?? currentRelease else {
            if isShown { closeSheet() }
            return
        }
        if currentRelease?.version != release.version {
            currentRelease = release
            populateBullets(for: release)
        }

        let visible = isShown || willBeVisible
        let allowStar = app.configuration.value.shouldShowUpdateSheetStar(forVersion: release.version)
        notesErrorLabel.isHidden = true
        notesErrorLabel.stringValue = ""

        let targetHeight: CGFloat
        switch app.updateManager.state {
        case .updateAvailable(let rel):
            enteredProgressFlow = false
            displayMode = .notesAvailable
            notesContainer.isHidden = false
            progressContainer.isHidden = true
            notesTitleLabel.stringValue = L10n.t("update.sheet.title_available", fallback: "发现新版本")
            notesVersionPill.title = rel.tagName
            fullNotesLinkBtn.title = L10n.t("update.sheet.full_notes", fallback: "完整日志 ↗")
            notesStarBtn.isHidden = true
            notesLaterBtn.title = L10n.t("update.sheet.later", fallback: "稍后再说")
            notesPrimaryBtn.title = L10n.t("about.install_now", fallback: "立即更新")
            notesPrimaryBtn.isEnabled = true
            targetHeight = Self.notesSheetHeight

        case .readyToInstall(let rel, _):
            if enteredProgressFlow {
                displayMode = .progressReady
                notesContainer.isHidden = true
                progressContainer.isHidden = false
                progressTitleLabel.stringValue = L10n.t("about.status.ready", ["tag": rel.tagName], fallback: "\(rel.tagName) 更新包已就绪")
                progressPercentLabel.isHidden = true
                progressReadyPill.title = L10n.t("update.sheet.ready_badge", fallback: "已就绪")
                progressReadyPill.isHidden = false
                progressSubtitleLabel.stringValue = L10n.t("update.sheet.subtitle_ready", fallback: "点击重启后将自动完成安装")
                progressBar.indeterminate = false
                progressBar.progress = 1.0
                progressStarBtn.title = L10n.t("update.sheet.star_cta", fallback: "点亮 Star 支持开源")
                progressStarBtn.isHidden = !allowStar
                if allowStar && visible { recordStarShownIfNeeded(for: rel.version) }
                progressActionBtn.title = L10n.t("update.sheet.restart_install", fallback: "重启并安装")
                progressActionBtn.bezelColor = Design.blue
                progressActionBtn.isEnabled = true
                targetHeight = Self.progressSheetHeight
            } else {
                displayMode = .notesPreDownloadedReady
                notesContainer.isHidden = false
                progressContainer.isHidden = true
                notesTitleLabel.stringValue = L10n.t("update.sheet.title_ready", fallback: "更新已就绪")
                notesVersionPill.title = rel.tagName
                fullNotesLinkBtn.title = L10n.t("update.sheet.full_notes", fallback: "完整日志 ↗")
                notesStarBtn.title = L10n.t("update.sheet.star_cta", fallback: "点亮 Star 支持开源")
                notesStarBtn.isHidden = !allowStar
                if allowStar && visible { recordStarShownIfNeeded(for: rel.version) }
                notesLaterBtn.title = L10n.t("update.sheet.later", fallback: "稍后再说")
                notesPrimaryBtn.title = L10n.t("update.sheet.restart_install", fallback: "重启并安装")
                notesPrimaryBtn.isEnabled = true
                targetHeight = Self.notesSheetHeight
            }

        case .downloading(let rel):
            enteredProgressFlow = true
            displayMode = .progressDownloading
            notesContainer.isHidden = true
            progressContainer.isHidden = false
            progressTitleLabel.stringValue = L10n.t("update.sheet.title_downloading", ["tag": rel.tagName], fallback: "正在下载 \(rel.tagName)…")
            progressReadyPill.isHidden = true
            if let pct = app.updateManager.downloadProgressPercent, pct > 0 {
                progressPercentLabel.stringValue = "\(pct)%"
                progressPercentLabel.isHidden = false
                progressBar.indeterminate = false
                progressBar.progress = CGFloat(pct) / 100.0
            } else {
                progressPercentLabel.stringValue = ""
                progressPercentLabel.isHidden = true
                progressBar.indeterminate = true
                progressBar.progress = 0.2
            }
            progressSubtitleLabel.stringValue = Self.formatByteProgress(
                completed: app.updateManager.downloadCompletedBytes,
                total: app.updateManager.downloadTotalBytes
            )
            progressStarBtn.title = L10n.t("update.sheet.star_cta", fallback: "点亮 Star 支持开源")
            progressStarBtn.isHidden = !allowStar
            if allowStar && visible { recordStarShownIfNeeded(for: rel.version) }
            progressActionBtn.title = L10n.t("about.cancel_download", fallback: "取消下载")
            progressActionBtn.bezelColor = nil
            progressActionBtn.isEnabled = true
            targetHeight = Self.progressSheetHeight

        case .installing(let rel):
            enteredProgressFlow = true
            displayMode = .progressInstalling
            notesContainer.isHidden = true
            progressContainer.isHidden = false
            progressTitleLabel.stringValue = L10n.t("update.sheet.title_installing", ["tag": rel.tagName], fallback: "正在安装 \(rel.tagName)…")
            progressPercentLabel.isHidden = true
            progressReadyPill.isHidden = true
            progressSubtitleLabel.stringValue = L10n.t("update.sheet.subtitle_installing", fallback: "正在替换应用并准备重启…")
            progressBar.indeterminate = false
            progressBar.progress = 1.0
            progressStarBtn.isHidden = true
            progressActionBtn.title = L10n.t("about.installing_btn", fallback: "正在安装…")
            progressActionBtn.bezelColor = Design.blue
            progressActionBtn.isEnabled = false
            targetHeight = Self.progressSheetHeight

        case .failed(let message):
            enteredProgressFlow = false
            displayMode = .notesAvailable
            notesContainer.isHidden = false
            progressContainer.isHidden = true
            notesTitleLabel.stringValue = L10n.t("update.sheet.title_available", fallback: "发现新版本")
            notesVersionPill.title = release.tagName
            fullNotesLinkBtn.title = L10n.t("update.sheet.full_notes", fallback: "完整日志 ↗")
            notesStarBtn.isHidden = true
            notesErrorLabel.stringValue = message
            notesErrorLabel.isHidden = message.isEmpty
            notesLaterBtn.title = L10n.t("update.sheet.later", fallback: "稍后再说")
            notesPrimaryBtn.title = L10n.t("about.install_now", fallback: "立即更新")
            notesPrimaryBtn.isEnabled = true
            let errorExtraHeight: CGFloat
            if message.isEmpty {
                errorExtraHeight = 0
            } else {
                let errorWidth = max(120, Self.sheetWidth - 40)
                let measuredHeight = notesErrorLabel.cell?.cellSize(
                    forBounds: NSRect(x: 0, y: 0, width: errorWidth, height: .greatestFiniteMagnitude)
                ).height ?? 16
                errorExtraHeight = ceil(measuredHeight) + 8
            }
            targetHeight = Self.notesSheetHeight + errorExtraHeight

        case .idle, .checking, .upToDate:
            if isShown { closeSheet() }
            return
        }

        let desiredSize = NSSize(width: Self.sheetWidth, height: targetHeight)
        if abs(sheet.contentRect(forFrameRect: sheet.frame).height - targetHeight) > 1 {
            let newFrame = sheet.frameRect(forContentRect: NSRect(origin: .zero, size: desiredSize))
            let topY = sheet.frame.maxY
            let centeredX = sheet.frame.minX
            let adjusted = NSRect(x: centeredX, y: topY - newFrame.height, width: newFrame.width, height: newFrame.height)
            sheet.setFrame(adjusted, display: true, animate: animatedResize && isShown && Design.shouldAnimate(in: sheet.contentView))
        }
    }

    @objc func handleNotesPrimaryAction() {
        guard !isClosed, let app else {
            closeSheet()
            return
        }
        guard let release = app.updateManager.availableRelease ?? currentRelease else {
            closeSheet()
            return
        }
        switch app.updateManager.state {
        case .readyToInstall:
            app.updateManager.installRelease(release)
        default:
            enteredProgressFlow = true
            app.updateManager.downloadRelease(release)
            refreshState()
        }
    }

    @objc func handleProgressAction() {
        guard !isClosed, let app else {
            closeSheet()
            return
        }
        guard let release = app.updateManager.availableRelease ?? currentRelease else {
            closeSheet()
            return
        }
        switch app.updateManager.state {
        case .downloading:
            progressActionBtn.isEnabled = false
            app.updateManager.cancelDownload()
            enteredProgressFlow = false
            refreshState()
        case .readyToInstall:
            app.updateManager.installRelease(release)
        default:
            break
        }
    }

    @objc func openFullReleaseNotes() {
        if let release = app?.updateManager.availableRelease ?? currentRelease {
            NSWorkspace.shared.open(release.htmlURL)
        } else {
            NSWorkspace.shared.open(AppUpdateManager.releasesPageURL)
        }
    }

    @objc func openStarFromSheet() {
        guard !isClosed else { return }
        app?.recordStarPromptClicked()
        NSWorkspace.shared.open(AboutPage.repositoryPageURL)
        refreshState(animatedResize: false)
    }

    @objc func closeSheet() {
        if let app, case .installing = app.updateManager.state {
            #if !NATIVE_UI_TEST
            NSSound.beep()
            #endif
            return
        }
        isClosed = true
        sheet.sheetParent?.endSheet(sheet)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        closeSheet()
        return false
    }
}
