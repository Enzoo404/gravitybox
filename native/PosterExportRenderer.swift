import Cocoa
import WebKit
import PDFKit
import ImageIO
import UniformTypeIdentifiers

/// 离线将后端生成的纯矢量 SVG 海报精准渲染为标准 2x 高清 PNG 或 0.5x 逻辑页矢量 PDF（支持多页画册合成），
/// 严格禁用网络加载 (`baseURL: nil`) 且拒绝写入内部状态目录。
/// 采用常驻离屏隐藏宿主窗口 + 复用 `WKWebView` 与后台 `CGImageDestination` 编码，
/// 避免每次导出冷启动 WebContent 进程或被 WebKit 后台节流。
final class PosterExportRenderer: NSObject, WKNavigationDelegate {
    enum ExportError: LocalizedError {
        case invalidSvg
        case snapshotFailed(String)
        case pdfFailed(String)
        case blockedDestination
        case timedOut

        var errorDescription: String? {
            switch self {
            case .invalidSvg:
                return L10n.t("insights.ui.export.err_invalid", fallback: "海报内容为空或格式无效")
            case .snapshotFailed(let detail):
                return detail
            case .pdfFailed(let detail):
                return detail
            case .blockedDestination:
                return L10n.t("insights.ui.export.err_blocked_dir", fallback: "不能保存到 GravityBox 内部状态目录")
            case .timedOut:
                return L10n.t("insights.ui.export.err_timeout", fallback: "渲染超时，请重试")
            }
        }
    }

    static let maxLongImagePixelHeight: CGFloat = 10000.0
    static let pdfLogicalScale: CGFloat = 0.5

    private enum RenderMode {
        case png(width: CGFloat, height: CGFloat, scale: CGFloat)
        case pdf(width: CGFloat, height: CGFloat)

        var webViewSize: NSSize {
            switch self {
            case .png(let w, let h, _):
                return NSSize(width: w, height: h)
            case .pdf(let w, let h):
                return NSSize(width: max(1, w * PosterExportRenderer.pdfLogicalScale),
                              height: max(1, h * PosterExportRenderer.pdfLogicalScale))
            }
        }
    }

    private struct RenderJob {
        let svg: String
        let mode: RenderMode
        let completion: (Result<Data, Error>) -> Void
    }

    private static let shared = PosterExportRenderer()

    private var offscreenWindow: NSWindow?
    private var webView: WKWebView?
    private var pendingJobs: [RenderJob] = []
    private var currentJob: RenderJob?
    private var timeoutWorkItem: DispatchWorkItem?
    private var jobToken: UInt64 = 0

    /// 打开详情弹窗或年度报告时静默预热离屏 WebView，避免首次点击导出时冷启动 WebContent 进程卡顿。
    static func warmUp() {
        #if !NATIVE_UI_TEST
        DispatchQueue.main.async {
            shared.ensureWebView(size: NSSize(width: 1200, height: 760))
        }
        #endif
    }

    static func effectivePngScale(height: CGFloat, requestedScale: CGFloat) -> CGFloat {
        let safeScale = max(1.0, requestedScale)
        guard height > 0 else { return safeScale }
        if height * safeScale > maxLongImagePixelHeight {
            return max(1.0, maxLongImagePixelHeight / height)
        }
        return safeScale
    }

    static func copyPngDataToPasteboard(_ data: Data) -> Bool {
        guard !data.isEmpty else { return false }
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        return pasteboard.setData(data, forType: .png)
    }

    static func renderSvgToPngData(
        svg: String,
        width: CGFloat,
        height: CGFloat,
        scale: CGFloat = 2.0,
        completion: @escaping (Result<Data, Error>) -> Void
    ) {
        let clampedScale = effectivePngScale(height: height, requestedScale: scale)
        DispatchQueue.main.async {
            shared.enqueue(RenderJob(svg: svg, mode: .png(width: width, height: height, scale: clampedScale), completion: completion))
        }
    }

    static func renderSvgToPdfData(
        svg: String,
        width: CGFloat,
        height: CGFloat,
        completion: @escaping (Result<Data, Error>) -> Void
    ) {
        DispatchQueue.main.async {
            shared.enqueue(RenderJob(svg: svg, mode: .pdf(width: width, height: height), completion: completion))
        }
    }

    static func renderPagesToMultiPagePdfData(
        pages: [String],
        width: CGFloat,
        height: CGFloat,
        completion: @escaping (Result<Data, Error>) -> Void
    ) {
        guard !pages.isEmpty else {
            completion(.failure(ExportError.pdfFailed(
                L10n.t("insights.ui.export.err_pdf_empty", fallback: "无可导出的 PDF 页面")
            )))
            return
        }
        let combined = PDFDocument()
        func renderNext(_ index: Int) {
            if index >= pages.count {
                if let data = combined.dataRepresentation() {
                    completion(.success(data))
                } else {
                    completion(.failure(ExportError.pdfFailed(
                        L10n.t("insights.ui.export.err_pdf_serialize", fallback: "合并 PDF 文件失败")
                    )))
                }
                return
            }
            renderSvgToPdfData(svg: pages[index], width: width, height: height) { result in
                switch result {
                case .success(let pageData):
                    if let doc = PDFDocument(data: pageData) {
                        for i in 0..<doc.pageCount {
                            if let page = doc.page(at: i) {
                                combined.insert(page, at: combined.pageCount)
                            }
                        }
                    }
                    renderNext(index + 1)
                case .failure(let err):
                    completion(.failure(err))
                }
            }
        }
        renderNext(0)
    }

    static func isForbiddenDestination(_ url: URL, stateDir: URL?) -> Bool {
        guard let stateDir else { return false }
        let targetPath = url.standardizedFileURL.resolvingSymlinksInPath().path
        let forbiddenPath = stateDir.standardizedFileURL.resolvingSymlinksInPath().path
        return targetPath == forbiddenPath || targetPath.hasPrefix(forbiddenPath + "/")
    }

    static func presentSavePanel(
        window: NSWindow?,
        suggestedFilename: String,
        contentType: UTType,
        stateDir: URL?,
        completion: @escaping (Result<URL?, Error>) -> Void
    ) {
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        panel.nameFieldStringValue = suggestedFilename
        panel.allowedContentTypes = [contentType]
        let handleResponse: (NSApplication.ModalResponse) -> Void = { response in
            guard response == .OK, let url = panel.url else {
                completion(.success(nil))
                return
            }
            if isForbiddenDestination(url, stateDir: stateDir) {
                completion(.failure(ExportError.blockedDestination))
                return
            }
            completion(.success(url))
        }
        if let window {
            panel.beginSheetModal(for: window, completionHandler: handleResponse)
        } else {
            handleResponse(panel.runModal())
        }
    }

    private func enqueue(_ job: RenderJob) {
        guard !job.svg.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            job.completion(.failure(ExportError.invalidSvg))
            return
        }
        pendingJobs.append(job)
        pumpNextIfIdle()
    }

    private func resetWebView() {
        webView?.navigationDelegate = nil
        webView?.removeFromSuperview()
        webView = nil
        offscreenWindow?.orderOut(nil)
        offscreenWindow = nil
    }

    @discardableResult
    private func ensureWebView(size: NSSize) -> WKWebView {
        if let existing = webView, let win = offscreenWindow {
            let rect = NSRect(origin: .zero, size: size)
            if existing.frame.size != size {
                win.setContentSize(size)
                existing.frame = rect
            }
            return existing
        }
        let win = NSWindow(
            contentRect: NSRect(x: -24000, y: -24000, width: size.width, height: size.height),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        win.isOpaque = false
        win.backgroundColor = .clear
        win.alphaValue = 0.001
        win.ignoresMouseEvents = true
        win.isExcludedFromWindowsMenu = true
        win.hasShadow = false
        win.isReleasedWhenClosed = false
        win.collectionBehavior = [.transient, .ignoresCycle]

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.suppressesIncrementalRendering = false
        let wv = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: cfg)
        wv.navigationDelegate = self
        wv.setValue(false, forKey: "drawsBackground")
        win.contentView = wv
        win.orderBack(nil)

        self.offscreenWindow = win
        self.webView = wv
        return wv
    }

    private func pumpNextIfIdle() {
        guard currentJob == nil, !pendingJobs.isEmpty else { return }
        let job = pendingJobs.removeFirst()
        currentJob = job
        jobToken &+= 1
        let activeToken = jobToken

        let targetSize = job.mode.webViewSize
        let wv = ensureWebView(size: targetSize)

        timeoutWorkItem?.cancel()
        let timeout = DispatchWorkItem { [weak self] in
            guard let self, self.jobToken == activeToken, self.currentJob != nil else { return }
            self.resetWebView()
            self.finishCurrent(.failure(ExportError.timedOut))
        }
        timeoutWorkItem = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 15.0, execute: timeout)

        let wPx = Int(round(targetSize.width))
        let hPx = Int(round(targetSize.height))
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><style>
        html,body{margin:0;padding:0;width:\(wPx)px;height:\(hPx)px;overflow:hidden;background:transparent;}
        svg{display:block;width:\(wPx)px;height:\(hPx)px;}
        </style></head><body>\(job.svg)</body></html>
        """
        wv.loadHTMLString(html, baseURL: nil)
    }

    private func finishCurrent(_ result: Result<Data, Error>) {
        timeoutWorkItem?.cancel()
        timeoutWorkItem = nil
        let finished = currentJob
        currentJob = nil
        DispatchQueue.main.async { [weak self] in
            finished?.completion(result)
            self?.pumpNextIfIdle()
        }
    }

    private static func encodePngFast(image: NSImage) -> Data? {
        var proposed = NSRect(origin: .zero, size: image.size)
        guard let cgImage = image.cgImage(forProposedRect: &proposed, context: nil, hints: nil) else {
            return nil
        }
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, UTType.png.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(dest, cgImage, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        resetWebView()
        if currentJob != nil {
            finishCurrent(.failure(ExportError.snapshotFailed(
                L10n.t("insights.ui.export.err_renderer_terminated", fallback: "海报渲染进程异常中断，请重试")
            )))
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if currentJob != nil {
            finishCurrent(.failure(error))
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if currentJob != nil {
            finishCurrent(.failure(error))
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let job = currentJob else { return }
        let activeToken = jobToken
        switch job.mode {
        case .png(let w, let h, let scale):
            let effectiveScale = Self.effectivePngScale(height: h, requestedScale: scale)
            let backingScale = max(1.0, offscreenWindow?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0)
            let snap = WKSnapshotConfiguration()
            snap.rect = CGRect(x: 0, y: 0, width: w, height: h)
            snap.snapshotWidth = NSNumber(value: Double(w * effectiveScale / backingScale))
            webView.takeSnapshot(with: snap) { [weak self] image, error in
                guard let self, self.jobToken == activeToken else { return }
                if let error {
                    self.finishCurrent(.failure(ExportError.snapshotFailed(error.localizedDescription)))
                    return
                }
                guard let image else {
                    self.finishCurrent(.failure(ExportError.snapshotFailed(
                        L10n.t("insights.ui.export.err_render", fallback: "海报 SVG 渲染失败")
                    )))
                    return
                }
                DispatchQueue.global(qos: .userInitiated).async {
                    if let png = Self.encodePngFast(image: image) {
                        DispatchQueue.main.async {
                            guard self.jobToken == activeToken else { return }
                            self.finishCurrent(.success(png))
                        }
                    } else {
                        DispatchQueue.main.async {
                            guard self.jobToken == activeToken else { return }
                            self.finishCurrent(.failure(ExportError.snapshotFailed(
                                L10n.t("insights.ui.export.err_png", fallback: "PNG 图片编码失败")
                            )))
                        }
                    }
                }
            }
        case .pdf:
            let logicalSize = job.mode.webViewSize
            let cfg = WKPDFConfiguration()
            cfg.rect = CGRect(origin: .zero, size: logicalSize)
            webView.createPDF(configuration: cfg) { [weak self] result in
                guard let self, self.jobToken == activeToken else { return }
                switch result {
                case .success(let data):
                    self.finishCurrent(.success(data))
                case .failure(let err):
                    self.finishCurrent(.failure(ExportError.pdfFailed(err.localizedDescription)))
                }
            }
        }
    }
}
