import Cocoa

final class AboutPage: NSObject {
    unowned let app: Assistant
    var view: NSView!

    let versionPill: PillBadge
    let checkUpdateBtn: InlineRefreshButton
    let installNowBtn = button(L10n.t("about.view_update", fallback: "查看更新"), target: nil, action: #selector(openUpdateSheet))
    let cancelDownloadBtn = button(L10n.t("about.cancel_download", fallback: "取消下载"), target: nil, action: #selector(cancelActiveDownload))
    let releaseNotesBtn = button(L10n.t("about.release_notes", fallback: "更新日志 ↗"), target: nil, action: #selector(openReleasesPage))
    let updateStatusIcon = symbol("checkmark.seal.fill", size: 12, color: Design.secondary)
    let updateStatusLabel = text("", size: 11.5, weight: .medium, color: Design.secondary)
    let updateMetaLabel = text("", size: 11, color: Design.secondary)
    private(set) var statusLine: NSStackView!
    let autoUpdateSwitch = DesignSwitch()
    let versionSpecLabel = text("", size: 12.5, weight: .medium, color: .labelColor)
    private var dataPathLabel: NSTextField?
    let revealDataBtn = button(L10n.t("about.reveal_data", fallback: "在访达中显示"), target: nil, action: #selector(revealDataFolder))
    let websiteBtn = button(L10n.t("about.website.open", fallback: "首页"), target: nil, action: #selector(openWebsitePage))
    let sponsorBtn = DesignButton(title: L10n.t("about.website.sponsor", fallback: "赞赏"), target: nil, action: #selector(openSponsorPage))
    let githubIssuesBtn = button("Issues", target: nil, action: #selector(openIssuesPage))
    let githubStarBtn = DesignButton(title: "Star", target: nil, action: #selector(openRepositoryPage))
    private let heroActions = horizontal([], spacing: 8)
    private var rateLimitRefreshTimer: Timer?

    deinit {
        rateLimitRefreshTimer?.invalidate()
    }

    init(app: Assistant) {
        self.app = app
        let ver = app.updateManager.currentVersion
        self.versionPill = pillBadge("v\(ver)", color: Design.blue)
        self.checkUpdateBtn = InlineRefreshButton(L10n.t("about.check_update", fallback: "检查更新"), width: 124, target: nil, action: #selector(checkForUpdates))
        super.init()

        checkUpdateBtn.target = self
        installNowBtn.target = self
        installNowBtn.bezelColor = Design.blue
        cancelDownloadBtn.target = self
        releaseNotesBtn.target = self
        revealDataBtn.target = self
        revealDataBtn.controlSize = .small
        websiteBtn.target = self
        websiteBtn.controlSize = .small
        websiteBtn.setAccessibilityLabel(L10n.t("about.website.open_a11y", fallback: "打开 GravityBox 官方网站"))
        sponsorBtn.target = self
        sponsorBtn.bezelStyle = .rounded
        sponsorBtn.isBordered = false
        sponsorBtn.font = .systemFont(ofSize: 12, weight: .medium)
        sponsorBtn.controlSize = .small
        sponsorBtn.imagePosition = .imageLeading
        refreshSponsorButtonAppearance()
        githubIssuesBtn.target = self
        githubIssuesBtn.controlSize = .small
        githubStarBtn.target = self
        githubStarBtn.bezelStyle = .rounded
        githubStarBtn.isBordered = false
        githubStarBtn.font = .systemFont(ofSize: 12, weight: .medium)
        githubStarBtn.controlSize = .small
        githubStarBtn.imagePosition = .imageLeading
        refreshStarButtonAppearance()

        // 1. Hero & Update Card
        let iconBox = NSBox()
        iconBox.boxType = .custom
        iconBox.cornerRadius = Design.Radius.medium
        iconBox.fillColor = Design.inactivePillFill
        iconBox.borderWidth = 0.75
        iconBox.borderColor = Design.inactivePillBorder
        iconBox.contentViewMargins = .zero
        iconBox.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            iconBox.widthAnchor.constraint(equalToConstant: 48),
            iconBox.heightAnchor.constraint(equalToConstant: 48)
        ])
        iconBox.setAccessibilityElement(false)
        if let mark = Design.brandMarkImage() ?? Design.appIconImage() {
            let imgView = NSImageView(image: mark)
            imgView.imageScaling = .scaleProportionallyUpOrDown
            imgView.translatesAutoresizingMaskIntoConstraints = false
            iconBox.addSubview(imgView)
            NSLayoutConstraint.activate([
                imgView.widthAnchor.constraint(equalToConstant: 30),
                imgView.heightAnchor.constraint(equalToConstant: 30),
                imgView.centerXAnchor.constraint(equalTo: iconBox.centerXAnchor),
                imgView.centerYAnchor.constraint(equalTo: iconBox.centerYAnchor)
            ])
        }

        let appName = text("GravityBox", size: 18, weight: .bold, color: .labelColor)
        let titleLine = horizontal([appName, versionPill], spacing: 7)
        titleLine.alignment = .centerY
        versionPill.setContentCompressionResistancePriority(.required, for: .horizontal)

        updateStatusIcon.translatesAutoresizingMaskIntoConstraints = false
        updateStatusIcon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
        for c in updateStatusIcon.constraints where c.firstAttribute == .width || c.firstAttribute == .height {
            c.constant = 14
        }
        updateStatusLabel.lineBreakMode = .byTruncatingTail
        updateStatusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        updateMetaLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        updateMetaLabel.setContentHuggingPriority(.required, for: .horizontal)
        updateMetaLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        updateMetaLabel.isHidden = true

        statusLine = horizontal([updateStatusIcon, updateStatusLabel, updateMetaLabel], spacing: 5)
        statusLine.alignment = .centerY
        statusLine.detachesHiddenViews = true
        statusLine.isHidden = true

        let brandCol = vertical([titleLine, statusLine], spacing: 4)
        brandCol.alignment = .leading
        brandCol.detachesHiddenViews = true
        brandCol.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        heroActions.alignment = .centerY
        heroActions.detachesHiddenViews = true
        heroActions.addArrangedSubview(releaseNotesBtn)
        heroActions.addArrangedSubview(checkUpdateBtn)
        heroActions.addArrangedSubview(installNowBtn)
        heroActions.addArrangedSubview(cancelDownloadBtn)

        let heroTop = horizontal([iconBox, brandCol, flexibleSpace(), heroActions], spacing: 12)
        heroTop.alignment = .centerY

        autoUpdateSwitch.controlSize = .small
        autoUpdateSwitch.state = app.configuration.value.autoUpdateEnabled ? .on : .off
        autoUpdateSwitch.target = self
        autoUpdateSwitch.action = #selector(toggleAutoUpdate)
        autoUpdateSwitch.setAccessibilityLabel(L10n.t("about.auto_update", fallback: "自动检查更新"))
        let autoTitle = text(L10n.t("about.auto_update", fallback: "自动检查更新"), size: 13, weight: .semibold, color: .labelColor)
        let autoRow = horizontal([autoTitle, flexibleSpace(), autoUpdateSwitch], spacing: 12)
        autoRow.alignment = .centerY

        let heroInner = vertical([heroTop, divider(), autoRow], spacing: 11)
        for child in heroInner.arrangedSubviews { fillWidth(child, in: heroInner) }
        let heroCard = group([heroInner], inset: 14)
        heroCard.cornerRadius = Design.Radius.card

        // 2. Environment & Data Card
        versionSpecLabel.font = .monospacedDigitSystemFont(ofSize: 12.5, weight: .medium)
        versionSpecLabel.lineBreakMode = .byTruncatingMiddle
        versionSpecLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        #if NATIVE_UI_TEST
        let displayStatePath = "~/Library/Application Support/GravityBox"
        #else
        let displayStatePath = app.state.path.replacingOccurrences(
            of: FileManager.default.homeDirectoryForCurrentUser.path,
            with: "~"
        )
        #endif
        let dataPathLabel = text(displayStatePath, size: 12, weight: .regular, color: Design.secondary)
        dataPathLabel.lineBreakMode = .byTruncatingMiddle
        dataPathLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        self.dataPathLabel = dataPathLabel
        refreshDataPathCopyValue()

        func specRow(icon: String, tint: NSColor, key: String, right: NSView) -> NSView {
            let iconBox = tintedIconBox(
                size: 28,
                cornerRadius: 7.5,
                tint: tint,
                lightNeutralAlpha: 0.04
            )
            let iconView = symbol(icon, size: 13.5, color: tint)
            iconView.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 13.5, weight: .medium)
            iconBox.addSubview(iconView)
            NSLayoutConstraint.activate([
                iconView.centerXAnchor.constraint(equalTo: iconBox.centerXAnchor),
                iconView.centerYAnchor.constraint(equalTo: iconBox.centerYAnchor)
            ])
            let keyLbl = text(key, size: 13, weight: .semibold, color: .labelColor)
            keyLbl.setContentHuggingPriority(.required, for: .horizontal)
            keyLbl.setContentCompressionResistancePriority(.required, for: .horizontal)
            let row = horizontal([iconBox, keyLbl, flexibleSpace(), right], spacing: 11)
            row.alignment = .centerY
            return row
        }

        let dataRight = horizontal([dataPathLabel, revealDataBtn], spacing: 8)
        dataRight.alignment = .centerY
        dataRight.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let specsInner = vertical([
            specRow(icon: "macwindow", tint: Design.GlassIconTone.indigo.color, key: L10n.t("about.target_app", fallback: "目标应用"), right: versionSpecLabel),
            divider(),
            specRow(icon: "folder", tint: Design.GlassIconTone.teal.color, key: L10n.t("about.data_dir", fallback: "GravityBox 数据目录"), right: dataRight)
        ], spacing: 11)
        for child in specsInner.arrangedSubviews { fillWidth(child, in: specsInner) }
        let specsCard = group([specsInner], inset: 14)
        specsCard.cornerRadius = Design.Radius.card

        // 3. Open Source & Support Card (GitHub + Official Website, aligned 2x2 action columns)
        let projectButtons = horizontal([githubIssuesBtn, githubStarBtn], spacing: 6)
        projectButtons.alignment = .centerY
        projectButtons.setContentHuggingPriority(.required, for: .horizontal)
        projectButtons.setContentCompressionResistancePriority(.required, for: .horizontal)

        let projectRow = settingRow(
            icon: "star.fill",
            tint: Design.GlassIconTone.amber.color,
            title: L10n.t("about.project.title", fallback: "GitHub"),
            subtitle: L10n.t("about.project.subtitle", fallback: "MIT 开源免费 · 欢迎反馈问题，觉得好用可点亮 Star"),
            control: projectButtons
        )

        let websiteButtons = horizontal([websiteBtn, sponsorBtn], spacing: 6)
        websiteButtons.alignment = .centerY
        websiteButtons.detachesHiddenViews = true
        websiteButtons.setContentHuggingPriority(.required, for: .horizontal)
        websiteButtons.setContentCompressionResistancePriority(.required, for: .horizontal)

        let websiteRow = settingRow(
            icon: "safari",
            tint: Design.GlassIconTone.blue.color,
            title: L10n.t("about.website.title", fallback: "官方网站"),
            subtitle: L10n.t("about.website.subtitle", fallback: "产品介绍与常见问题 · 若喜欢，也可自愿赞赏支持维护"),
            control: websiteButtons
        )

        let supportInner = vertical([projectRow, divider(), websiteRow], spacing: 11)
        for child in supportInner.arrangedSubviews { fillWidth(child, in: supportInner) }
        if L10n.shared.isEnglish {
            NSLayoutConstraint.activate([
                websiteBtn.widthAnchor.constraint(equalTo: githubStarBtn.widthAnchor)
            ])
        } else {
            NSLayoutConstraint.activate([
                websiteBtn.widthAnchor.constraint(equalTo: githubIssuesBtn.widthAnchor),
                sponsorBtn.widthAnchor.constraint(equalTo: githubStarBtn.widthAnchor)
            ])
        }
        let projectCard = group([supportInner], inset: 14)
        projectCard.cornerRadius = Design.Radius.card

        func sectionGroup(_ title: String, card: NSView) -> NSStackView {
            let hdr = text(title, size: 11.5, weight: .semibold, color: Design.secondary)
            let grp = vertical([hdr, card], spacing: 6)
            fillWidth(hdr, in: grp)
            fillWidth(card, in: grp)
            return grp
        }

        let root = pageStack(title: L10n.t("about.title", fallback: "关于"))
        root.spacing = 12
        root.addArrangedSubview(heroCard)
        root.addArrangedSubview(sectionGroup(L10n.t("about.section.runtime", fallback: "运行信息"), card: specsCard))
        root.addArrangedSubview(sectionGroup(L10n.t("about.section.open_source", fallback: "开源与支持"), card: projectCard))
        fillWidth(heroCard, in: root)

        view = scrollPage(root)
        Design.applyControls(view)
        refreshSpecs()
        refreshUpdateState()
    }

    private var cachedBuildSummary: String?
    private static let antigravityVersionCacheTTL: TimeInterval = 10.0
    private var cachedAntigravityBundleVersion: String?
    private var cachedAntigravityBundleVersionAt: Date = .distantPast
    private var cachedAntigravityLiveVersion: String = ""

    private func resolvedBuildSummary() -> String {
        if let cachedBuildSummary { return cachedBuildSummary }
        var buildStr = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if buildStr.lowercased().hasPrefix("build ") {
            buildStr = String(buildStr.dropFirst(6)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let infoURLs = [
            app.resources.appendingPathComponent("build-info.json"),
            Bundle.main.resourceURL?.appendingPathComponent("build-info.json")
        ].compactMap { $0 }
        for url in infoURLs {
            if let data = try? Data(contentsOf: url),
               let info = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let rev = (info["revision"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rev.isEmpty {
                let resolved = buildStr.isEmpty || buildStr == rev ? rev : "\(buildStr) · \(rev)"
                cachedBuildSummary = resolved
                return resolved
            }
        }
        let fallback = buildStr.isEmpty ? app.updateManager.currentBuildDisplay : buildStr
        cachedBuildSummary = fallback
        return fallback
    }

    private func resolvedAntigravityDisplay() -> String {
        let liveVer = app.statusValue.appVersion.trimmingCharacters(in: .whitespacesAndNewlines)
        #if NATIVE_UI_TEST
        if Assistant.headlessOffscreenUI, !liveVer.isEmpty, liveVer != "fixture" {
            return "Antigravity \(liveVer)"
        }
        #endif
        let now = Date()
        let bundleVer: String
        if let cached = cachedAntigravityBundleVersion,
           cachedAntigravityLiveVersion == liveVer,
           now.timeIntervalSince(cachedAntigravityBundleVersionAt) < Self.antigravityVersionCacheTTL {
            bundleVer = cached
        } else {
            let readVer = (Bundle(path: DesktopApplicationTarget().path)?
                .object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            cachedAntigravityBundleVersion = readVer
            cachedAntigravityBundleVersionAt = now
            cachedAntigravityLiveVersion = liveVer
            bundleVer = readVer
        }
        if !bundleVer.isEmpty {
            return "Antigravity \(bundleVer)"
        }
        if !liveVer.isEmpty && liveVer != "fixture" {
            return "Antigravity \(liveVer)"
        }
        return L10n.t("about.antigravity_stable", fallback: "Antigravity 正式版")
    }

    /// 编译架构标签：Intel 构建显示 x86_64，Apple Silicon 构建显示 arm64。
    static var buildArchLabel: String {
        #if arch(x86_64)
        return "x86_64"
        #else
        return "arm64"
        #endif
    }

    private func refreshSpecs() {
        let ver = app.updateManager.currentVersion
        let buildDisplay = resolvedBuildSummary()
        let buildPart = buildDisplay.isEmpty ? "v\(ver)" : "Build \(buildDisplay)"
        let antigravityPart = resolvedAntigravityDisplay()
        versionSpecLabel.stringValue = antigravityPart

        let osVer = ProcessInfo.processInfo.operatingSystemVersion
        let osStr = osVer.patchVersion > 0
            ? "macOS \(osVer.majorVersion).\(osVer.minorVersion).\(osVer.patchVersion)"
            : "macOS \(osVer.majorVersion).\(osVer.minorVersion)"
        let copyText = "GravityBox v\(ver) (\(buildPart)) · \(antigravityPart) · \(osStr) \(Self.buildArchLabel)"
        enableTextCopy(versionSpecLabel, value: copyText, title: L10n.t("about.copy_version_info", fallback: "复制版本与环境信息"))
    }

    func syncAutoUpdateSwitch() {
        autoUpdateSwitch.state = app.configuration.value.autoUpdateEnabled ? .on : .off
    }

    private func setUpdateStatus(_ message: String, color: NSColor, isError: Bool = false) {
        let safe = AccountIdentity.maskEmailsInText(message, knownEmails: [], masked: AccountIdentity.isPrivacyMaskEnabled)
        updateStatusLabel.textColor = color
        updateStatusLabel.stringValue = safe
        let needsOverflowAssist = !safe.isEmpty && (isError || safe.count > 36)
        updateStatusLabel.toolTip = needsOverflowAssist ? safe : nil
        updateStatusLabel.setAccessibilityLabel(safe)
        if needsOverflowAssist {
            enableTextCopy(updateStatusLabel, value: safe)
        } else {
            updateStatusLabel.menu = nil
        }
    }

    func refreshUpdateState() {
        syncAutoUpdateSwitch()
        rateLimitRefreshTimer?.invalidate()
        rateLimitRefreshTimer = nil
        releaseNotesBtn.title = L10n.t("about.release_notes", fallback: "更新日志 ↗")
        let ver = app.updateManager.currentVersion
        versionPill.title = "v\(ver)"
        switch app.updateManager.state {
        case .idle:
            statusLine.isHidden = true
            setUpdateStatus("", color: Design.secondary)
            updateMetaLabel.stringValue = ""
            updateMetaLabel.isHidden = true
            checkUpdateBtn.isHidden = false
            checkUpdateBtn.setBusy(false, available: true)
            installNowBtn.isHidden = true
            cancelDownloadBtn.isHidden = true
            releaseNotesBtn.isHidden = true
        case .checking:
            statusLine.isHidden = false
            updateStatusIcon.image = NSImage(systemSymbolName: "arrow.triangle.2.circlepath", accessibilityDescription: nil)
            updateStatusIcon.contentTintColor = Design.blue
            setUpdateStatus(L10n.t("about.status.checking", fallback: "正在检查最新版本…"), color: Design.secondary)
            updateMetaLabel.stringValue = ""
            updateMetaLabel.isHidden = true
            checkUpdateBtn.isHidden = false
            checkUpdateBtn.setBusy(true, available: true)
            installNowBtn.isHidden = true
            cancelDownloadBtn.isHidden = true
            releaseNotesBtn.isHidden = true
        case .upToDate:
            statusLine.isHidden = false
            updateStatusIcon.image = NSImage(systemSymbolName: "checkmark.seal.fill", accessibilityDescription: nil)
            updateStatusIcon.contentTintColor = .systemGreen
            setUpdateStatus(L10n.t("about.status.up_to_date", fallback: "已是最新版本"), color: Design.secondary)
            updateMetaLabel.stringValue = ""
            updateMetaLabel.isHidden = true
            checkUpdateBtn.isHidden = false
            checkUpdateBtn.setBusy(false, available: true)
            installNowBtn.isHidden = true
            cancelDownloadBtn.isHidden = true
            releaseNotesBtn.isHidden = true
        case .updateAvailable(let release):
            statusLine.isHidden = false
            updateStatusIcon.image = NSImage(systemSymbolName: "arrow.up.circle.fill", accessibilityDescription: nil)
            updateStatusIcon.contentTintColor = Design.blue
            setUpdateStatus(L10n.t("about.status.available", ["tag": release.tagName], fallback: "发现新版本 \(release.tagName)"), color: .labelColor)
            updateMetaLabel.stringValue = ""
            updateMetaLabel.isHidden = true
            checkUpdateBtn.isHidden = true
            installNowBtn.title = L10n.t("about.view_update", fallback: "查看更新")
            installNowBtn.isEnabled = true
            installNowBtn.isHidden = false
            cancelDownloadBtn.isHidden = true
            releaseNotesBtn.isHidden = true
        case .downloading(let release):
            statusLine.isHidden = false
            if app.updateManager.downloadVerifying {
                updateStatusIcon.image = NSImage(systemSymbolName: "arrow.triangle.2.circlepath", accessibilityDescription: nil)
                updateStatusIcon.contentTintColor = Design.blue
                setUpdateStatus(L10n.t("about.status.verifying", ["tag": release.tagName], fallback: "正在校验 \(release.tagName) 安装包完整性…"), color: .labelColor)
                updateMetaLabel.stringValue = ""
                updateMetaLabel.isHidden = true
            } else {
                updateStatusIcon.image = NSImage(systemSymbolName: "arrow.down.circle.fill", accessibilityDescription: nil)
                updateStatusIcon.contentTintColor = Design.blue
                setUpdateStatus(L10n.t("about.status.downloading", ["tag": release.tagName], fallback: "正在下载 \(release.tagName) 更新包…"), color: .labelColor)
                if let pct = app.updateManager.downloadProgressPercent, pct > 0 {
                    updateMetaLabel.stringValue = L10n.t("about.status.downloading_progress", ["pct": pct], fallback: "下载中 \(pct)%")
                } else {
                    updateMetaLabel.stringValue = L10n.t("about.status.downloading_meta", fallback: "下载中")
                }
                updateMetaLabel.isHidden = false
            }
            checkUpdateBtn.isHidden = true
            installNowBtn.title = app.updateManager.downloadIsSilent
                ? L10n.t("about.view_update", fallback: "查看更新")
                : L10n.t("about.view_progress", fallback: "查看进度")
            installNowBtn.isEnabled = true
            installNowBtn.isHidden = false
            cancelDownloadBtn.isEnabled = false
            cancelDownloadBtn.isHidden = true
            releaseNotesBtn.isHidden = true
        case .readyToInstall(let release, _):
            statusLine.isHidden = false
            updateStatusIcon.image = NSImage(systemSymbolName: "arrow.up.circle.fill", accessibilityDescription: nil)
            updateStatusIcon.contentTintColor = Design.blue
            setUpdateStatus(L10n.t("about.status.ready", ["tag": release.tagName], fallback: "\(release.tagName) 更新包已就绪"), color: .labelColor)
            updateMetaLabel.stringValue = ""
            updateMetaLabel.isHidden = true
            checkUpdateBtn.isHidden = true
            installNowBtn.title = L10n.t("about.view_update", fallback: "查看更新")
            installNowBtn.isEnabled = true
            installNowBtn.isHidden = false
            cancelDownloadBtn.isHidden = true
            releaseNotesBtn.isHidden = true
        case .installing(let release):
            statusLine.isHidden = false
            updateStatusIcon.image = NSImage(systemSymbolName: "wrench.and.screwdriver.fill", accessibilityDescription: nil)
            updateStatusIcon.contentTintColor = Design.blue
            setUpdateStatus(L10n.t("about.status.installing", ["tag": release.tagName], fallback: "正在准备安装 \(release.tagName)…"), color: .labelColor)
            updateMetaLabel.stringValue = L10n.t("about.status.installing_meta", fallback: "安装中")
            updateMetaLabel.isHidden = false
            checkUpdateBtn.isHidden = true
            installNowBtn.title = L10n.t("about.installing_btn", fallback: "正在安装…")
            installNowBtn.isEnabled = false
            installNowBtn.isHidden = false
            cancelDownloadBtn.isHidden = true
            releaseNotesBtn.isHidden = true
        case .failed(let message):
            let manager = app.updateManager
            let failureKind = manager.checkFailureKind
            let hasReleaseFailure = manager.availableRelease != nil && failureKind == nil
            let rateLimitActive = manager.isCheckRateLimitActive
            statusLine.isHidden = false
            updateStatusIcon.image = NSImage(systemSymbolName: "exclamationmark.triangle.fill", accessibilityDescription: nil)
            updateStatusIcon.contentTintColor = accessibleWarningColor()
            if hasReleaseFailure || failureKind != nil {
                // 已发现新版本后的下载/校验/安装失败，或限流/拒绝访问文案自成一句，不误套「检查更新未完成：」前缀；限流过期后回退为可重试提示。
                let displayMessage = (!hasReleaseFailure && failureKind == .rateLimited && !rateLimitActive)
                    ? L10n.t("about.status.rate_limited_later", fallback: "GitHub 访问受限，请稍后重试")
                    : message
                setUpdateStatus(displayMessage, color: .labelColor, isError: true)
            } else {
                setUpdateStatus(L10n.t("about.status.failed", ["message": message], fallback: "检查更新未完成：\(message)"), color: .labelColor, isError: true)
            }
            updateMetaLabel.stringValue = L10n.t("about.status.retry_meta", fallback: "可重试")
            updateMetaLabel.isHidden = !hasReleaseFailure && rateLimitActive
            if hasReleaseFailure {
                checkUpdateBtn.isHidden = true
                checkUpdateBtn.setBusy(false, available: true)
                installNowBtn.title = L10n.t("update.sheet.retry", fallback: "重试更新")
                installNowBtn.isEnabled = true
                installNowBtn.isHidden = false
                cancelDownloadBtn.isHidden = true
                releaseNotesBtn.isHidden = true
            } else {
                // Hero 右侧始终仅 1 个按钮：限流解除前以「前往下载页」替代「检查更新」，到点自动恢复。
                checkUpdateBtn.isHidden = rateLimitActive
                checkUpdateBtn.setBusy(false, available: true)
                installNowBtn.isHidden = true
                cancelDownloadBtn.isHidden = true
                releaseNotesBtn.title = L10n.t("about.open_download_page", fallback: "前往下载页")
                releaseNotesBtn.isHidden = !rateLimitActive
                if rateLimitActive, let until = manager.rateLimitedUntil {
                    let timer = Timer(timeInterval: max(1, until.timeIntervalSinceNow + 0.5), repeats: false) { [weak self] _ in
                        self?.refreshUpdateState()
                    }
                    RunLoop.main.add(timer, forMode: .common)
                    rateLimitRefreshTimer = timer
                }
            }
        }
    }

    private static let sponsorHeartColor = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0.984, green: 0.443, blue: 0.522, alpha: 1.0)
            : NSColor(srgbRed: 0.882, green: 0.114, blue: 0.282, alpha: 1.0)
    }

    func refreshSponsorButtonAppearance() {
        let showSponsor = !L10n.shared.isEnglish
        sponsorBtn.isHidden = !showSponsor
        sponsorBtn.softAccentTint = nil
        sponsorBtn.softAccentForeground = nil
        let heartConfig = NSImage.SymbolConfiguration(pointSize: 10.5, weight: .semibold)
            .applying(NSImage.SymbolConfiguration(paletteColors: [Self.sponsorHeartColor]))
        sponsorBtn.image = NSImage(systemSymbolName: "heart.fill", accessibilityDescription: nil)?
            .withSymbolConfiguration(heartConfig)
        sponsorBtn.setAccessibilityLabel(L10n.t("about.website.sponsor_a11y", fallback: "前往官网赞赏支持 GravityBox"))
        sponsorBtn.invalidateIntrinsicContentSize()
        sponsorBtn.needsDisplay = true
    }

    func refreshStarButtonAppearance() {
        githubStarBtn.softAccentTint = nil
        githubStarBtn.softAccentForeground = nil
        let starConfig = NSImage.SymbolConfiguration(pointSize: 10.5, weight: .semibold)
            .applying(NSImage.SymbolConfiguration(paletteColors: [UpdateSheetController.starWarmForeground]))
        let starImg = NSImage(systemSymbolName: "star.fill", accessibilityDescription: nil)?
            .withSymbolConfiguration(starConfig)
        githubStarBtn.image = starImg
        githubStarBtn.setAccessibilityLabel(L10n.t("about.project.star_a11y"))
        githubStarBtn.invalidateIntrinsicContentSize()
        githubStarBtn.needsDisplay = true
    }

    private func refreshDataPathCopyValue() {
        guard let dataPathLabel else { return }
        let copyValue = AccountIdentity.isPrivacyMaskEnabled
            ? AccountIdentity.maskUserPathsInText(app.state.path)
            : app.state.path
        enableTextCopy(dataPathLabel, value: copyValue, title: L10n.t("about.copy_data_path", fallback: "复制目录路径"))
    }

    func update() {
        refreshSpecs()
        refreshDataPathCopyValue()
        refreshUpdateState()
        refreshSponsorButtonAppearance()
        refreshStarButtonAppearance()
    }

    @objc func checkForUpdates() {
        app.updateManager.checkForUpdates(silent: false)
    }

    @objc func openUpdateSheet() {
        guard app.updateManager.availableRelease != nil else {
            checkForUpdates()
            return
        }
        app.presentUpdateSheet()
    }

    @objc func cancelActiveDownload() {
        cancelDownloadBtn.isEnabled = false
        app.updateManager.cancelDownload()
    }

    @objc func toggleAutoUpdate() {
        let previous = app.configuration.value.autoUpdateEnabled
        let enabled = autoUpdateSwitch.state == .on
        app.configuration.value.autoUpdateEnabled = enabled
        do {
            try app.configuration.save()
            app.configureAutoUpdateTimer()
        } catch {
            app.configuration.value.autoUpdateEnabled = previous
            autoUpdateSwitch.state = previous ? .on : .off
            app.showMessage(error.localizedDescription, error: true)
        }
    }

    @objc func revealDataFolder() {
        NSWorkspace.shared.activateFileViewerSelecting([app.state])
    }

    static let websiteZhURL = URL(string: "https://gravitybox.zanenx.com/?lang=zh-CN")!
    static let websiteEnURL = URL(string: "https://gravitybox.zanenx.com/?lang=en")!
    static let sponsorPageURL = URL(string: "https://gravitybox.zanenx.com/?lang=zh-CN#support")!
    static let repositoryPageURL = URL(string: "https://github.com/Enzoo404/gravitybox")!
    static let issuesPageURL = URL(string: "https://github.com/Enzoo404/gravitybox/issues")!

    @objc func openWebsitePage() {
        NSWorkspace.shared.open(L10n.shared.isEnglish ? Self.websiteEnURL : Self.websiteZhURL)
    }

    @objc func openSponsorPage() {
        NSWorkspace.shared.open(Self.sponsorPageURL)
    }

    @objc func openReleasesPage() {
        if let release = app.updateManager.availableRelease {
            NSWorkspace.shared.open(release.htmlURL)
        } else {
            NSWorkspace.shared.open(AppUpdateManager.latestReleaseWebURL)
        }
    }

    @objc func openIssuesPage() {
        NSWorkspace.shared.open(Self.issuesPageURL)
    }

    @objc func openRepositoryPage() {
        app.recordStarPromptClicked()
        NSWorkspace.shared.open(Self.repositoryPageURL)
    }
}
