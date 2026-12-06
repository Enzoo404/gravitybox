import Cocoa
import WebKit
import PDFKit
import UniformTypeIdentifiers

/// 离线将后端生成的纯矢量 SVG 海报精准渲染为 2x 高清 PNG 或矢量 PDF（支持多页画册合成），
/// 严格禁用网络加载 (`baseURL: nil`) 且拒绝写入内部状态目录。
final class PosterExportRenderer: NSObject, WKNavigationDelegate {
    enum ExportError: LocalizedError {
        case invalidSvg
        case snapshotFailed(String)
        case pdfFailed(String)
        case blockedDestination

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
            }
        }
    }

    private var activeWebView: WKWebView?
    private var completion: ((Result<Data, Error>) -> Void)?
    private var renderMode: RenderMode = .png(width: 1080, height: 1350, scale: 2)
    private static var retainedRenderers: [ObjectIdentifier: PosterExportRenderer] = [:]

    private enum RenderMode {
        case png(width: CGFloat, height: CGFloat, scale: CGFloat)
        case pdf(width: CGFloat, height: CGFloat)
    }

    static func renderSvgToPngData(
        svg: String,
        width: CGFloat,
        height: CGFloat,
        scale: CGFloat = 2.0,
        completion: @escaping (Result<Data, Error>) -> Void
    ) {
        let renderer = PosterExportRenderer()
        renderer.start(svg: svg, mode: .png(width: width, height: height, scale: scale), completion: completion)
    }

    static func renderSvgToPdfData(
        svg: String,
        width: CGFloat,
        height: CGFloat,
        completion: @escaping (Result<Data, Error>) -> Void
    ) {
        let renderer = PosterExportRenderer()
        renderer.start(svg: svg, mode: .pdf(width: width, height: height), completion: completion)
    }

    static func renderPagesToMultiPagePdfData(
        pages: [String],
        width: CGFloat,
        height: CGFloat,
        completion: @escaping (Result<Data, Error>) -> Void
    ) {
        guard !pages.isEmpty else {
            completion(.failure(ExportError.invalidSvg))
            return
        }
        let combined = PDFDocument()
        func renderNext(_ index: Int) {
            if index >= pages.count {
                if let data = combined.dataRepresentation() {
                    completion(.success(data))
                } else {
                    completion(.failure(ExportError.pdfFailed("Failed to serialize combined PDF")))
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
        completion: @escaping (URL?) -> Void
    ) {
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        panel.nameFieldStringValue = suggestedFilename
        panel.allowedContentTypes = [contentType]
        let handleResponse: (NSApplication.ModalResponse) -> Void = { response in
            guard response == .OK, let url = panel.url else {
                completion(nil)
                return
            }
            if isForbiddenDestination(url, stateDir: stateDir) {
                completion(nil)
                return
            }
            completion(url)
        }
        if let window {
            panel.beginSheetModal(for: window, completionHandler: handleResponse)
        } else {
            handleResponse(panel.runModal())
        }
    }

    private func start(
        svg: String,
        mode: RenderMode,
        completion: @escaping (Result<Data, Error>) -> Void
    ) {
        guard !svg.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            completion(.failure(ExportError.invalidSvg))
            return
        }
        let targetW: CGFloat
        let targetH: CGFloat
        switch mode {
        case .png(let w, let h, _): targetW = w; targetH = h
        case .pdf(let w, let h): targetW = w; targetH = h
        }
        self.renderMode = mode
        self.completion = completion
        Self.retainedRenderers[ObjectIdentifier(self)] = self

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.suppressesIncrementalRendering = true
        let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: targetW, height: targetH), configuration: cfg)
        wv.navigationDelegate = self
        self.activeWebView = wv

        let html = """
        <!doctype html><html><head><meta charset="utf-8"><style>
        html,body{margin:0;padding:0;width:\(Int(targetW))px;height:\(Int(targetH))px;overflow:hidden;background:transparent;}
        svg{display:block;width:\(Int(targetW))px;height:\(Int(targetH))px;}
        </style></head><body>\(svg)</body></html>
        """
        wv.loadHTMLString(html, baseURL: nil)
    }

    private func finish(_ result: Result<Data, Error>) {
        let cb = completion
        completion = nil
        activeWebView?.navigationDelegate = nil
        activeWebView = nil
        Self.retainedRenderers.removeValue(forKey: ObjectIdentifier(self))
        DispatchQueue.main.async {
            cb?(result)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish(.failure(error))
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finish(.failure(error))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        switch renderMode {
        case .png(let w, let h, let scale):
            let snap = WKSnapshotConfiguration()
            snap.rect = CGRect(x: 0, y: 0, width: w, height: h)
            snap.snapshotWidth = NSNumber(value: Double(w * scale))
            webView.takeSnapshot(with: snap) { [weak self] image, error in
                guard let self else { return }
                if let error {
                    self.finish(.failure(ExportError.snapshotFailed(error.localizedDescription)))
                    return
                }
                guard let image,
                      let tiff = image.tiffRepresentation,
                      let rep = NSBitmapImageRep(data: tiff),
                      let png = rep.representation(using: .png, properties: [:]) else {
                    self.finish(.failure(ExportError.snapshotFailed("Failed to encode PNG image")))
                    return
                }
                self.finish(.success(png))
            }
        case .pdf(let w, let h):
            let cfg = WKPDFConfiguration()
            cfg.rect = CGRect(x: 0, y: 0, width: w, height: h)
            webView.createPDF(configuration: cfg) { [weak self] result in
                guard let self else { return }
                switch result {
                case .success(let data):
                    self.finish(.success(data))
                case .failure(let err):
                    self.finish(.failure(ExportError.pdfFailed(err.localizedDescription)))
                }
            }
        }
    }
}
