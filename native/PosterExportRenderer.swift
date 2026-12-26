import Cocoa
import WebKit
import ImageIO
import UniformTypeIdentifiers

/// 离线将后端生成的纯矢量 SVG 海报精准渲染为标准 2x 高清 PNG（支持批量多页导出），
/// 严格禁用网络加载 (`baseURL: nil`) 且拒绝写入内部状态目录。
/// 采用非激活离屏面板 + 复用 `WKWebView` 与后台 `CGImageDestination` 编码，
/// 仅在执行导出渲染期间短暂上屏、空闲与预热后自动离屏，避免被台前调度（Stage Manager）捕获，
/// 同时避免每次导出冷启动 WebContent 进程或被 WebKit 后台节流。
final class PosterExportRenderer: NSObject, WKNavigationDelegate {
    private final class OffscreenRenderPanel: NSPanel {
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
    }
    enum ExportError: LocalizedError {
        case invalidSvg
        case snapshotFailed(String)
        case blockedDestination
        case timedOut

        var errorDescription: String? {
            switch self {
            case .invalidSvg:
                return L10n.t("insights.ui.export.err_invalid", fallback: "海报内容为空或格式无效")
            case .snapshotFailed(let detail):
                return detail
            case .blockedDestination:
                return L10n.t("insights.ui.export.err_blocked_dir", fallback: "不能保存到 GravityBox 内部状态目录")
            case .timedOut:
                return L10n.t("insights.ui.export.err_timeout", fallback: "渲染超时，请重试")
            }
        }
    }

    static let maxLongImagePixelHeight: CGFloat = 10000.0

    private enum RenderMode {
        case png(width: CGFloat, height: CGFloat, scale: CGFloat)

        var webViewSize: NSSize {
            switch self {
            case .png(let w, let h, _):
                return NSSize(width: w, height: h)
            }
        }
    }

    private struct RenderJob {
        let svg: String
        let mode: RenderMode
        let completion: (Result<Data, Error>) -> Void
    }

    private static let shared = PosterExportRenderer()

    private var offscreenWindow: NSPanel?
    private var webView: WKWebView?
    private var pendingJobs: [RenderJob] = []
    private var currentJob: RenderJob?
    private var activeNavigation: WKNavigation?
    private var timeoutWorkItem: DispatchWorkItem?
    private var idleReleaseWorkItem: DispatchWorkItem?
    private var jobToken: UInt64 = 0
    static var idleReleaseDelaySeconds: TimeInterval = 30.0
    static var hasWarmWebViewForTest: Bool { shared.webView != nil }

    /// 打开详情弹窗或年度报告时静默预热离屏 WebView，避免首次点击导出时冷启动 WebContent 进程卡顿。
    /// 预热不将离屏面板上屏，避免在台前调度或窗口管理器中产生孤立图标。
    static func warmUp() {
        #if !NATIVE_UI_TEST
        DispatchQueue.main.async {
            guard shared.currentJob == nil, shared.pendingJobs.isEmpty else { return }
            shared.cancelIdleRelease()
            let existed = shared.webView != nil
            let wv = shared.ensureWebView(size: NSSize(width: 1200, height: 760), orderOnScreen: false)
            if !existed {
                wv.loadHTMLString("<!doctype html><html><body></body></html>", baseURL: nil)
            }
            shared.scheduleIdleRelease()
        }
        #endif
    }

    /// 主窗口关闭或界面收起时确保空闲的离屏宿主面板处于离屏状态，并在短延迟后释放 WKWebView/WebKit XPC 进程。
    static func hideOffscreenHostIfIdle() {
        DispatchQueue.main.async {
            shared.hideHostIfIdle()
        }
    }

    /// 立即在空闲时释放离屏 WKWebView 与宿主面板（供主窗口闲置卸载与测试调用）。
    static func releaseOffscreenWebViewIfIdleNow() {
        let releaseBlock = {
            shared.cancelIdleRelease()
            guard shared.currentJob == nil, shared.pendingJobs.isEmpty else { return }
            shared.resetWebView()
        }
        if Thread.isMainThread {
            releaseBlock()
        } else {
            DispatchQueue.main.async(execute: releaseBlock)
        }
    }

    static func makeOffscreenHostWindow(size: NSSize) -> NSPanel {
        let win = OffscreenRenderPanel(
            contentRect: NSRect(x: -24000, y: -24000, width: size.width, height: size.height),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        win.isFloatingPanel = false
        win.becomesKeyOnlyIfNeeded = true
        win.hidesOnDeactivate = false
        win.worksWhenModal = true
        win.level = .floating
        win.isOpaque = false
        win.backgroundColor = .clear
        win.alphaValue = 0.001
        win.ignoresMouseEvents = true
        win.isExcludedFromWindowsMenu = true
        win.hasShadow = false
        win.isReleasedWhenClosed = false
        win.animationBehavior = .none
        win.collectionBehavior = [.transient, .ignoresCycle, .stationary, .canJoinAllSpaces, .fullScreenAuxiliary]
        return win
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

    /// 统一解析目标或目录的真实物理路径：逐层通过 `lstat` + `readlink` 展开任意中间或叶子符号链接（含悬空链接），
    /// 配合 `visited` 与最大 16 跳上限防双跳/多跳环栈溢出，并经 POSIX `realpath` 消除 `/tmp`↔`/private/tmp` 差异。
    static func canonicalPath(_ url: URL) -> String {
        var current = url.standardized
        var visited = Set<String>()
        var hops = 0
        while hops < 16 {
            let path = current.path
            if !visited.insert(path).inserted { break }
            // 从左到右逐前缀检查每一层路径段是否为符号链接（含悬空父目录或悬空叶子）
            let components = current.pathComponents
            var rebuilt = ""
            var expandedLink = false
            for idx in components.indices {
                let comp = components[idx]
                if comp == "/" {
                    rebuilt = "/"
                } else {
                    rebuilt = rebuilt == "/" ? "/\(comp)" : (rebuilt.isEmpty ? comp : "\(rebuilt)/\(comp)")
                }
                var st = Darwin.stat()
                if lstat(rebuilt, &st) == 0 && (st.st_mode & S_IFMT) == S_IFLNK {
                    var linkBuf = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
                    let len = readlink(rebuilt, &linkBuf, Int(PATH_MAX))
                    if len > 0 {
                        let rawTarget = String(cString: linkBuf)
                        let baseDir = URL(fileURLWithPath: rebuilt).deletingLastPathComponent()
                        var nextURL = rawTarget.hasPrefix("/")
                            ? URL(fileURLWithPath: rawTarget)
                            : baseDir.appendingPathComponent(rawTarget)
                        for restIdx in (idx + 1)..<components.count {
                            nextURL.appendPathComponent(components[restIdx])
                        }
                        current = nextURL.standardized
                        hops += 1
                        expandedLink = true
                        break
                    }
                }
            }
            if !expandedLink { break }
        }
        let fm = FileManager.default
        var anchor = current
        var tail: [String] = []
        while !fm.fileExists(atPath: anchor.path) {
            let parent = anchor.deletingLastPathComponent()
            if parent.path == anchor.path { break }
            tail.append(anchor.lastPathComponent)
            anchor = parent
        }
        var resolvedBase = anchor.path
        if let cResolved = realpath(anchor.path, nil) {
            resolvedBase = String(cString: cResolved)
            free(cResolved)
        }
        if tail.isEmpty { return resolvedBase }
        let base = resolvedBase == "/" ? "" : resolvedBase
        return base + "/" + tail.reversed().joined(separator: "/")
    }

    static func isForbiddenDestination(_ url: URL, stateDir: URL?) -> Bool {
        guard let stateDir else { return false }
        let targetPath = canonicalPath(url).lowercased()
        let forbiddenPath = canonicalPath(stateDir).lowercased()
        if forbiddenPath == "/" { return true }
        return targetPath == forbiddenPath || targetPath.hasPrefix(forbiddenPath + "/")
    }

    private static func isSafeSingleSegmentFilename(_ name: String, requiredExtension: String? = nil) -> Bool {
        guard !name.isEmpty, name.count <= 128, name != ".", name != ".." else { return false }
        if name.contains("/") || name.contains("\\") || name.contains("\0") { return false }
        if name.hasPrefix(".") { return false }
        if let ext = requiredExtension {
            return name.lowercased().hasSuffix(".\(ext.lowercased())") && name.count > ext.count + 1
        }
        return true
    }

    /// 原子批量导出 PNG 到用户选定目录下的独立不冲突子目录（如 `GravityBox-Replay-2026` / `-2`）。
    /// 先写入同目录隐藏 staging 目录，全部校验并写完后再经 `moveItem`（无覆盖语义）一次交付；
    /// 任一文件校验或写入失败自动清理 staging，确保既不静默覆盖既有文件也不残留半成品。
    static func writePngBatchToUniqueDirectory(
        parentDir: URL,
        baseFolderName: String,
        files: [(fileName: String, data: Data)],
        stateDir: URL?,
        beforeFileWrite: ((Int, URL) throws -> Void)? = nil
    ) throws -> URL {
        guard !files.isEmpty else { throw ExportError.invalidSvg }
        let cleanBase = baseFolderName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isSafeSingleSegmentFilename(cleanBase) else { throw ExportError.invalidSvg }
        let fm = FileManager.default
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: parentDir.path, isDirectory: &isDir), isDir.boolValue else {
            throw ExportError.snapshotFailed(L10n.shared.isEnglish ? "Invalid export folder" : "保存目录无效")
        }
        if isForbiddenDestination(parentDir, stateDir: stateDir) {
            throw ExportError.blockedDestination
        }

        var seenNames = Set<String>()
        for item in files {
            guard isSafeSingleSegmentFilename(item.fileName, requiredExtension: "png"), !item.data.isEmpty else {
                throw ExportError.invalidSvg
            }
            let key = item.fileName.lowercased()
            guard !seenNames.contains(key) else { throw ExportError.invalidSvg }
            seenNames.insert(key)
        }

        let stagingUrl = parentDir.appendingPathComponent(".gravitybox-export-staging-\(UUID().uuidString)", isDirectory: true)
        if isForbiddenDestination(stagingUrl, stateDir: stateDir) {
            throw ExportError.blockedDestination
        }
        try fm.createDirectory(at: stagingUrl, withIntermediateDirectories: false, attributes: nil)
        var committed = false
        defer {
            if !committed {
                try? fm.removeItem(at: stagingUrl)
            }
        }

        for (idx, item) in files.enumerated() {
            let fileUrl = stagingUrl.appendingPathComponent(item.fileName)
            if isForbiddenDestination(fileUrl, stateDir: stateDir) {
                throw ExportError.blockedDestination
            }
            if let hook = beforeFileWrite {
                try hook(idx, fileUrl)
            }
            try item.data.write(to: fileUrl, options: .withoutOverwriting)
        }

        if isForbiddenDestination(parentDir, stateDir: stateDir) {
            throw ExportError.blockedDestination
        }

        for suffix in 1...999 {
            let folderName = suffix == 1 ? cleanBase : "\(cleanBase)-\(suffix)"
            let candidate = parentDir.appendingPathComponent(folderName, isDirectory: true)
            if isForbiddenDestination(candidate, stateDir: stateDir) {
                throw ExportError.blockedDestination
            }
            // 内核级排他重命名（RENAME_EXCL）：即使目标为已存在空目录也原子返回 EEXIST，彻底消除 TOCTOU 覆盖
            let rc = renamex_np(stagingUrl.path, candidate.path, UInt32(RENAME_EXCL))
            if rc == 0 {
                committed = true
                return candidate
            }
            let errCode = errno
            if errCode == EEXIST || errCode == ENOTEMPTY {
                continue
            }
            throw NSError(
                domain: NSPOSIXErrorDomain,
                code: Int(errCode),
                userInfo: [NSLocalizedDescriptionKey: String(cString: strerror(errCode))]
            )
        }
        throw ExportError.snapshotFailed(
            L10n.shared.isEnglish ? "Unable to create a unique export folder" : "无法创建不冲突的导出目录"
        )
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

    static func presentFolderPanel(
        window: NSWindow?,
        prompt: String,
        stateDir: URL?,
        completion: @escaping (Result<URL?, Error>) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.prompt = L10n.t("annual_report.ui.save_hd_png", fallback: "保存")
        panel.message = prompt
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

    static func renderPagesToPngDataList(
        pages: [String],
        width: CGFloat,
        height: CGFloat,
        scale: CGFloat = 2.0,
        onProgress: ((Int, Int) -> Void)? = nil,
        completion: @escaping (Result<[Data], Error>) -> Void
    ) {
        guard !pages.isEmpty else {
            completion(.failure(ExportError.invalidSvg))
            return
        }
        var results: [Data] = []
        results.reserveCapacity(pages.count)
        func renderNext(_ index: Int) {
            if index >= pages.count {
                completion(.success(results))
                return
            }
            renderSvgToPngData(svg: pages[index], width: width, height: height, scale: scale) { res in
                switch res {
                case .success(let data):
                    results.append(data)
                    onProgress?(index + 1, pages.count)
                    renderNext(index + 1)
                case .failure(let err):
                    completion(.failure(err))
                }
            }
        }
        renderNext(0)
    }

    private func enqueue(_ job: RenderJob) {
        guard !job.svg.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            job.completion(.failure(ExportError.invalidSvg))
            return
        }
        cancelIdleRelease()
        pendingJobs.append(job)
        pumpNextIfIdle()
    }

    private func cancelIdleRelease() {
        idleReleaseWorkItem?.cancel()
        idleReleaseWorkItem = nil
    }

    private func scheduleIdleRelease() {
        cancelIdleRelease()
        guard currentJob == nil, pendingJobs.isEmpty, (webView != nil || offscreenWindow != nil) else { return }
        let delay = max(0.05, Self.idleReleaseDelaySeconds)
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.idleReleaseWorkItem = nil
            guard self.currentJob == nil, self.pendingJobs.isEmpty else { return }
            self.resetWebView()
        }
        idleReleaseWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func resetWebView() {
        cancelIdleRelease()
        webView?.navigationDelegate = nil
        webView?.removeFromSuperview()
        webView = nil
        offscreenWindow?.orderOut(nil)
        offscreenWindow = nil
    }

    private func hideHostIfIdle() {
        guard currentJob == nil, pendingJobs.isEmpty else { return }
        offscreenWindow?.orderOut(nil)
        scheduleIdleRelease()
    }

    @discardableResult
    private func ensureWebView(size: NSSize, orderOnScreen: Bool) -> WKWebView {
        if let existing = webView, let win = offscreenWindow {
            let rect = NSRect(origin: .zero, size: size)
            if existing.frame.size != size {
                win.setContentSize(size)
                existing.frame = rect
            }
            if orderOnScreen {
                win.setFrameOrigin(NSPoint(x: -24000, y: -24000))
                if !win.isVisible {
                    win.orderBack(nil)
                }
            }
            return existing
        }
        let win = Self.makeOffscreenHostWindow(size: size)

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = false
        cfg.suppressesIncrementalRendering = false
        let wv = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: cfg)
        wv.navigationDelegate = self
        wv.setValue(false, forKey: "drawsBackground")
        win.contentView = wv
        if orderOnScreen {
            win.orderBack(nil)
        }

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
        let wv = ensureWebView(size: targetSize, orderOnScreen: true)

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
        <!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'none';"><style>
        html,body{margin:0;padding:0;width:\(wPx)px;height:\(hPx)px;overflow:hidden;background:transparent;}
        svg{display:block;width:\(wPx)px;height:\(hPx)px;}
        </style></head><body>\(job.svg)</body></html>
        """
        activeNavigation = wv.loadHTMLString(html, baseURL: nil)
    }

    private func finishCurrent(_ result: Result<Data, Error>) {
        timeoutWorkItem?.cancel()
        timeoutWorkItem = nil
        activeNavigation = nil
        let finished = currentJob
        currentJob = nil
        DispatchQueue.main.async { [weak self] in
            finished?.completion(result)
            self?.pumpNextIfIdle()
            self?.hideHostIfIdle()
        }
    }

    private static func encodePngFast(cgImage: CGImage) -> Data? {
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
        guard currentJob != nil, activeNavigation == nil || navigation === activeNavigation else { return }
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
        finishCurrent(.failure(error))
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard currentJob != nil, activeNavigation == nil || navigation === activeNavigation else { return }
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
        finishCurrent(.failure(error))
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let url = navigationAction.request.url
        let isInitialLocalLoad = navigationAction.navigationType == .other
            && (url == nil || url?.absoluteString == "about:blank")
        decisionHandler(isInitialLocalLoad ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let job = currentJob, activeNavigation == nil || navigation === activeNavigation else { return }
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
                var proposed = NSRect(origin: .zero, size: image.size)
                guard let cgImage = image.cgImage(forProposedRect: &proposed, context: nil, hints: nil) else {
                    self.finishCurrent(.failure(ExportError.snapshotFailed(
                        L10n.t("insights.ui.export.err_png", fallback: "PNG 图片编码失败")
                    )))
                    return
                }
                DispatchQueue.global(qos: .userInitiated).async {
                    if let png = Self.encodePngFast(cgImage: cgImage) {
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
        }
    }
}
