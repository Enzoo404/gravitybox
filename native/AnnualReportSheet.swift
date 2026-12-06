import Cocoa
import UniformTypeIdentifiers

private final class AnnualReportWindow: NSWindow {
    var onKeyNavigate: ((Int) -> Void)?
    var onEscape: (() -> Void)?

    override func keyDown(with event: NSEvent) {
        switch event.keyCode {
        case 123: onKeyNavigate?(-1) // Left arrow
        case 124: onKeyNavigate?(1)  // Right arrow
        case 53: onEscape?()         // Esc
        default: super.keyDown(with: event)
        }
    }
}

/// 7 屏翻页式年度开发档案模态 Sheet（不含官方额度，支持导出单图 PNG / 完整长图 PNG / 多页矢量 PDF）。
final class AnnualReportSheetController: NSObject, NSWindowDelegate {
    unowned let app: Assistant
    let sheet: NSWindow
    let accountId: String
    let environmentId: String
    var onDismiss: (() -> Void)?

    private let yearPopup = DesignPopUpButton(frame: .zero, pullsDown: false)
    private let progressContainer = NSStackView()
    private var progressBars: [NSView] = []
    private let eyebrowLabel = text("", size: 11.5, weight: .semibold, color: Design.blue)
    private let slideTitleLabel = text("", size: 22, weight: .bold)
    private let headlineLabel = text("—", size: 42, weight: .bold)
    private let unitLabel = text("", size: 15, weight: .semibold, color: Design.GlassIconTone.emerald.color)
    private let captionLabel = text("", size: 13, color: Design.secondary, wrap: true)
    private let bulletsStack = vertical([], spacing: 6)
    private let slideVisual = InsightDetailChartCanvasView()

    private var prevBtn: NSButton!
    private var nextBtn: NSButton!
    private let pageIndicator = text("01 / 07", size: 11.5, weight: .semibold, color: Design.secondary)

    private let themeSegment: DesignSegmentedControl
    private let qrToggle = NSButton(checkboxWithTitle: L10n.t("insights.ui.export.qr_toggle", fallback: "附带二维码"), target: nil, action: nil)
    private let nicknameField = NSTextField()
    private var exportSummaryPngBtn: NSButton!
    private var exportLongPngBtn: NSButton!
    private var exportPdfBtn: NSButton!
    private let exportStatusLabel = text("", size: 11, color: Design.secondary)

    private var report: [String: Any]?
    private var slides: [[String: Any]] = []
    private var currentSlideIndex = 0
    private var selectedYearToken: String
    private var availableYears: [Int]
    private var exporting = false
    private weak var hostWindow: NSWindow?

    init(
        app: Assistant,
        availableYears: [Int],
        accountId: String,
        environmentId: String
    ) {
        self.app = app
        self.availableYears = availableYears
        self.accountId = accountId
        self.environmentId = environmentId

        let cal = Calendar.current
        let now = Date()
        let curYear = cal.component(.year, from: now)
        let defaultYear = availableYears.first ?? curYear
        self.selectedYearToken = "\(defaultYear)"

        let win = AnnualReportWindow(
            contentRect: NSRect(x: 0, y: 0, width: 760, height: 610),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        win.isReleasedWhenClosed = false
        win.title = L10n.t("annual_report.ui.window_title", fallback: "Antigravity 年度报告")
        self.sheet = win

        self.themeSegment = DesignSegmentedControl(
            labels: [
                L10n.t("insights.ui.export.theme_dark", fallback: "深色"),
                L10n.t("insights.ui.export.theme_light", fallback: "浅色")
            ],
            trackingMode: .selectOne,
            target: nil,
            action: nil,
            compact: true,
            equalWidthSegments: false,
            segmentHorizontalPadding: 10,
            minSegmentWidth: 46
        )

        super.init()
        win.delegate = self
        win.onKeyNavigate = { [weak self] delta in self?.stepSlide(delta) }
        win.onEscape = { [weak self] in self?.dismissSheet() }

        let isDarkApp = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        themeSegment.selectedSegment = isDarkApp ? 0 : 1
        qrToggle.state = .on
        qrToggle.font = .systemFont(ofSize: 11.5)

        nicknameField.placeholderString = L10n.t("insights.ui.export.nickname_placeholder", fallback: "可选署名（默认匿名）")
        nicknameField.font = .systemFont(ofSize: 11.5)
        nicknameField.translatesAutoresizingMaskIntoConstraints = false
        nicknameField.widthAnchor.constraint(equalToConstant: 132).isActive = true

        yearPopup.target = self
        yearPopup.action = #selector(yearChanged)
        rebuildYearPopup()

        let closeBtn = button(L10n.t("common.ok", fallback: "完成"), target: self, action: #selector(dismissSheet))
        let topBar = horizontal([yearPopup, flexibleSpace(), pageIndicator, closeBtn], spacing: 10)
        topBar.alignment = .centerY

        // 7-segment story progress bar
        progressContainer.orientation = .horizontal
        progressContainer.distribution = .fillEqually
        progressContainer.spacing = 6
        progressContainer.translatesAutoresizingMaskIntoConstraints = false
        progressContainer.heightAnchor.constraint(equalToConstant: 4).isActive = true
        for _ in 0..<7 {
            let seg = NSView()
            seg.wantsLayer = true
            seg.layer?.cornerRadius = 2
            progressContainer.addArrangedSubview(seg)
            progressBars.append(seg)
        }

        headlineLabel.font = .monospacedDigitSystemFont(ofSize: 40, weight: .bold)
        headlineLabel.lineBreakMode = .byTruncatingTail
        let headlineRow = horizontal([headlineLabel, unitLabel, flexibleSpace()], spacing: 10)
        headlineRow.alignment = .bottom

        slideVisual.translatesAutoresizingMaskIntoConstraints = false
        slideVisual.heightAnchor.constraint(equalToConstant: 174).isActive = true

        let storyCard = group(
            [eyebrowLabel, slideTitleLabel, headlineRow, captionLabel, slideVisual, bulletsStack],
            inset: 16,
            spacing: 8
        )
        if let st = groupStack(storyCard) {
            for v in st.arrangedSubviews { fillWidth(v, in: st) }
        }

        prevBtn = button(L10n.t("annual_report.ui.prev", fallback: "← 上一页"), target: self, action: #selector(prevSlide))
        nextBtn = button(L10n.t("annual_report.ui.next", fallback: "下一页 →"), target: self, action: #selector(nextSlide))
        nextBtn.bezelColor = Design.blue
        let navRow = horizontal([prevBtn, flexibleSpace(), nextBtn], spacing: 10)

        exportSummaryPngBtn = button(L10n.t("annual_report.ui.export_summary", fallback: "单图 PNG"), target: self, action: #selector(exportSummaryPng))
        exportSummaryPngBtn.bezelColor = Design.blue
        exportLongPngBtn = button(L10n.t("annual_report.ui.export_long", fallback: "长图 PNG"), target: self, action: #selector(exportLongPng))
        exportPdfBtn = button(L10n.t("annual_report.ui.export_pdf", fallback: "PDF 画册"), target: self, action: #selector(exportPdf))

        let exportBar = horizontal([themeSegment, qrToggle, nicknameField, flexibleSpace(), exportPdfBtn, exportLongPngBtn, exportSummaryPngBtn], spacing: 7)
        exportBar.alignment = .centerY

        let root = vertical([topBar, progressContainer, storyCard, navRow, exportBar, exportStatusLabel], spacing: 11)
        root.translatesAutoresizingMaskIntoConstraints = false
        for child in root.arrangedSubviews { fillWidth(child, in: root) }

        let container = NSView(frame: sheet.contentRect(forFrameRect: sheet.frame))
        container.addSubview(root)
        NSLayoutConstraint.activate([
            root.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 18),
            root.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -18),
            root.topAnchor.constraint(equalTo: container.topAnchor, constant: 14),
            root.bottomAnchor.constraint(lessThanOrEqualTo: container.bottomAnchor, constant: -14)
        ])
        sheet.contentView = container
        Design.applyControls(container)
        fetchAnnualReport()
    }

    func present(on window: NSWindow) {
        hostWindow = window
        app.presentRetainedSheet(controller: self, sheet: sheet, in: window) { [weak self] _ in
            self?.onDismiss?()
        }
    }

    @objc func dismissSheet() {
        if let hostWindow {
            hostWindow.endSheet(sheet)
        } else {
            sheet.close()
        }
    }

    private func rebuildYearPopup() {
        yearPopup.removeAllItems()
        let curYear = Calendar.current.component(.year, from: Date())
        var years = availableYears
        if !years.contains(curYear) { years.insert(curYear, at: 0) }
        for y in years {
            let item = NSMenuItem(title: "\(y)", action: nil, keyEquivalent: "")
            item.representedObject = "\(y)"
            yearPopup.menu?.addItem(item)
        }
        let rolling = NSMenuItem(title: L10n.t("annual_report.ui.rolling_365", fallback: "近 365 天"), action: nil, keyEquivalent: "")
        rolling.representedObject = "rolling_365"
        yearPopup.menu?.addItem(rolling)

        if let idx = yearPopup.itemArray.firstIndex(where: { ($0.representedObject as? String) == selectedYearToken }) {
            yearPopup.selectItem(at: idx)
        } else {
            yearPopup.selectItem(at: 0)
        }
    }

    @objc private func yearChanged() {
        selectedYearToken = (yearPopup.selectedItem?.representedObject as? String) ?? "rolling_365"
        currentSlideIndex = 0
        fetchAnnualReport()
    }

    @objc private func prevSlide() { stepSlide(-1) }
    @objc private func nextSlide() { stepSlide(1) }

    private func stepSlide(_ delta: Int) {
        guard !slides.isEmpty else { return }
        let next = max(0, min(slides.count - 1, currentSlideIndex + delta))
        if next != currentSlideIndex {
            currentSlideIndex = next
            renderCurrentSlide()
        }
    }

    private func yearPayloadValue() -> Any {
        if selectedYearToken == "rolling_365" { return "rolling_365" }
        return Int(selectedYearToken) ?? Calendar.current.component(.year, from: Date())
    }

    private func fetchAnnualReport() {
        exportStatusLabel.textColor = Design.secondary
        exportStatusLabel.stringValue = L10n.t("insights.ui.loading", fallback: "正在基于本地账本核算洞察…")
        let payload: [String: Any] = [
            "command": "annual_report",
            "year": yearPayloadValue(),
            "accountId": accountId,
            "environmentId": environmentId
        ]
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                switch result {
                case .failure(let err):
                    self.exportStatusLabel.textColor = accessibleWarningColor()
                    self.exportStatusLabel.stringValue = err.localizedDescription
                case .success(let value):
                    guard let rep = value["report"] as? [String: Any] else { return }
                    self.report = rep
                    self.slides = rep["slides"] as? [[String: Any]] ?? []
                    if let yrs = (rep["available_years"] as? [NSNumber])?.map(\.intValue), !yrs.isEmpty {
                        self.availableYears = yrs
                        self.rebuildYearPopup()
                    }
                    self.currentSlideIndex = 0
                    self.exportStatusLabel.stringValue = ""
                    self.renderCurrentSlide()
                }
            }
        }
    }

    private func renderCurrentSlide() {
        guard slides.indices.contains(currentSlideIndex) else { return }
        let slide = slides[currentSlideIndex]
        eyebrowLabel.stringValue = slide["eyebrow"] as? String ?? ""
        slideTitleLabel.stringValue = slide["title"] as? String ?? ""
        headlineLabel.stringValue = slide["headline_value"] as? String ?? "—"
        let unit = slide["headline_unit"] as? String ?? ""
        unitLabel.stringValue = unit
        unitLabel.isHidden = unit.isEmpty
        captionLabel.stringValue = slide["caption"] as? String ?? ""

        for v in bulletsStack.arrangedSubviews { bulletsStack.removeArrangedSubview(v); v.removeFromSuperview() }
        for b in (slide["bullets"] as? [String] ?? []).prefix(3) {
            let lbl = text("•  \(b)", size: 12.5, color: .labelColor, wrap: true)
            bulletsStack.addArrangedSubview(lbl)
            fillWidth(lbl, in: bulletsStack)
        }

        pageIndicator.stringValue = String(format: "%02d / %02d", currentSlideIndex + 1, slides.count)
        prevBtn.isEnabled = currentSlideIndex > 0
        nextBtn.isEnabled = currentSlideIndex < slides.count - 1

        for (idx, bar) in progressBars.enumerated() {
            bar.layer?.backgroundColor = (idx <= currentSlideIndex ? Design.blue : Design.track).cgColor
        }

        let slideId = slide["id"] as? String ?? ""
        let data = slide["data"] as? [String: Any] ?? [:]
        switch slideId {
        case "compute_value":
            let monthly = data["monthly"] as? [[String: Any]] ?? []
            let items = monthly.map { m -> (String, Double, Double, String) in
                let mon = m["month"] as? String ?? ""
                let usd = doubleVal(m, "usd")
                return (String(mon.suffix(2)), usd, 0, "\(mon) · $\(String(format: "%.2f", usd))")
            }
            slideVisual.mode = items.isEmpty ? .empty(message: "") : .bars(items: items, primaryTint: Design.blue, secondaryTint: Design.GlassIconTone.emerald.color)

        case "model_mix":
            let top = data["top_models"] as? [[String: Any]] ?? []
            let colors: [NSColor] = [Design.blue, Design.GlassIconTone.emerald.color, .systemIndigo, .systemOrange, .systemTeal]
            let items = top.prefix(4).enumerated().map { idx, m -> (String, Double, String, NSColor) in
                let name = m["display_name"] as? String ?? ""
                let share = doubleVal(m, "share_pct")
                return (name, share, String(format: "%.1f%%", share), colors[idx % colors.count])
            }
            slideVisual.mode = items.isEmpty ? .empty(message: "") : .horizontalBars(items: items)

        case "coding_rhythm":
            let hourly = (data["hourly_requests"] as? [NSNumber])?.map(\.doubleValue) ?? []
            let items = hourly.enumerated().map { hr, val -> (String, Double, Double, String) in
                (String(format: "%02d", hr), val, 0, "\(String(format: "%02d:00", hr)) · \(Int(val))")
            }
            slideVisual.mode = items.isEmpty ? .empty(message: "") : .bars(items: items, primaryTint: Design.blue, secondaryTint: Design.GlassIconTone.emerald.color)

        case "dev_profile":
            let rawHl = data["highlights"] as? [[String: Any]] ?? []
            let highlights = rawHl.map { ($0["label"] as? String ?? "", $0["value"] as? String ?? "—", $0["detail"] as? String ?? "") }
            let traits = data["traits"] as? [String] ?? []
            slideVisual.mode = .highlights(items: highlights, traits: traits)

        default:
            let hasData = (report?["has_data"] as? Bool) == true
            slideVisual.mode = .empty(message: hasData ? "" : L10n.t("insights.ui.empty_chart", fallback: "暂无图表数据"))
        }
    }

    @objc private func exportSummaryPng() { runAnnualExport(kind: "annual_summary", isPdf: false) }
    @objc private func exportLongPng() { runAnnualExport(kind: "annual_long", isPdf: false) }
    @objc private func exportPdf() { runAnnualExport(kind: "annual_pdf_pages", isPdf: true) }

    private func runAnnualExport(kind: String, isPdf: Bool) {
        guard !exporting else { return }
        exporting = true
        setExportButtonsEnabled(false)
        exportStatusLabel.textColor = Design.secondary
        exportStatusLabel.stringValue = L10n.t("insights.ui.export.generating", fallback: "正在生成高清矢量海报…")

        let theme = themeSegment.selectedSegment == 1 ? "light" : "dark"
        let payload: [String: Any] = [
            "command": "insights_poster_svg",
            "kind": kind,
            "year": yearPayloadValue(),
            "accountId": accountId,
            "environmentId": environmentId,
            "theme": theme,
            "showQrCode": qrToggle.state == .on,
            "nickname": nicknameField.stringValue
        ]
        app.bridge.send(payload) { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                switch result {
                case .failure(let err):
                    self.finishExport(error: err.localizedDescription)
                case .success(let value):
                    let w = CGFloat((value["width"] as? NSNumber)?.doubleValue ?? 1080)
                    let h = CGFloat((value["height"] as? NSNumber)?.doubleValue ?? 1440)
                    let fileName = (value["suggestedFilename"] as? String) ?? (isPdf ? "gravitybox-annual.pdf" : "gravitybox-annual.png")
                    let handleRendered: (Result<Data, Error>) -> Void = { r in
                        switch r {
                        case .failure(let err):
                            self.finishExport(error: err.localizedDescription)
                        case .success(let data):
                            PosterExportRenderer.presentSavePanel(
                                window: self.sheet,
                                suggestedFilename: fileName,
                                contentType: isPdf ? .pdf : .png,
                                stateDir: self.app.state
                            ) { url in
                                guard let url else { self.finishExport(message: ""); return }
                                do {
                                    try data.write(to: url, options: .atomic)
                                    self.finishExport(message: L10n.t("insights.ui.export.saved", ["file": url.lastPathComponent], fallback: "已导出：\(url.lastPathComponent)"))
                                } catch {
                                    self.finishExport(error: error.localizedDescription)
                                }
                            }
                        }
                    }
                    if isPdf {
                        let pages = value["pages"] as? [String] ?? []
                        PosterExportRenderer.renderPagesToMultiPagePdfData(pages: pages, width: w, height: h, completion: handleRendered)
                    } else {
                        let svg = value["svg"] as? String ?? ""
                        PosterExportRenderer.renderSvgToPngData(svg: svg, width: w, height: h, scale: 2.0, completion: handleRendered)
                    }
                }
            }
        }
    }

    private func setExportButtonsEnabled(_ enabled: Bool) {
        exportSummaryPngBtn.isEnabled = enabled
        exportLongPngBtn.isEnabled = enabled
        exportPdfBtn.isEnabled = enabled
    }

    private func finishExport(message: String? = nil, error: String? = nil) {
        exporting = false
        setExportButtonsEnabled(true)
        if let error {
            exportStatusLabel.textColor = accessibleWarningColor()
            exportStatusLabel.stringValue = error
        } else {
            exportStatusLabel.textColor = Design.GlassIconTone.emerald.color
            exportStatusLabel.stringValue = message ?? ""
        }
    }
}
