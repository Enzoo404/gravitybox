import Cocoa
import UniformTypeIdentifiers


func canonicalPath(_ url: URL) -> URL {
    // Do NOT call `.standardizedFileURL` here: on macOS it strips `/private` only for existing paths,
    // which breaks prefix comparison between an existing protected directory and a non-existent target file.
    URL(fileURLWithPath: PosterExportRenderer.canonicalPath(url))
}


func validateUsageExportDestination(_ target: URL, outside directories: [URL]) throws -> URL {
    let canonical = canonicalPath(target)
    let targetComponents = canonical.pathComponents.map { $0.lowercased() }
    for dir in directories {
        let protected = canonicalPath(dir).pathComponents.map { $0.lowercased() }
        if targetComponents.starts(with: protected) {
            throw NSError(domain: "GravityBoxExport", code: 3, userInfo: [
                NSLocalizedDescriptionKey: L10n.t("usage_log.export.protected_path")
            ])
        }
    }
    return canonical
}


func usageExportProtectedDirectories(state: URL) -> [URL] {
    [state, FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/GravityBox")]
}


final class UsageStreamingExportWriter {
    let targetURL: URL
    let tempURL: URL
    let format: UsageExportFormat
    private var handle: FileHandle?
    private var headerWritten = false
    private var rowsWritten = 0
    private enum State { case open, committing, finished, cancelled }
    private let cancelLock = NSLock()
    private var state = State.open
    private let protectedDirectories: [URL]
    private let requestedTargetURL: URL
    private let isoFormatter = ISO8601DateFormatter()

    func requestCancel() {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        if state == .open { state = .cancelled }
    }

    private var isOpen: Bool {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        return state == .open
    }

    private static func closedError() -> NSError {
        NSError(domain: "GravityBoxExport", code: 2, userInfo: [NSLocalizedDescriptionKey: L10n.t("usage_log.export.snapshot_changed")])
    }

    init(targetURL: URL, format: UsageExportFormat, protectedDirectories: [URL]) throws {
        self.requestedTargetURL = targetURL
        self.targetURL = try validateUsageExportDestination(targetURL, outside: protectedDirectories)
        self.protectedDirectories = protectedDirectories
        self.format = format
        let parent = self.targetURL.deletingLastPathComponent()
        let baseName = self.targetURL.lastPathComponent
        self.tempURL = parent.appendingPathComponent(".\(baseName).tmp.\(ProcessInfo.processInfo.processIdentifier).\(UUID().uuidString)")
        FileManager.default.createFile(atPath: tempURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        do {
            self.handle = try FileHandle(forWritingTo: tempURL)
        } catch {
            try? FileManager.default.removeItem(at: tempURL)
            throw error
        }
    }

    private func writeUTF8(_ text: String) throws {
        try writeData(Data(text.utf8))
    }

    private func writeData(_ data: Data) throws {
        guard isOpen, let handle else { throw Self.closedError() }
        try handle.write(contentsOf: data)
    }

    private static func jsonString(_ value: String) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: [value], options: [])
        guard let arr = String(data: data, encoding: .utf8), arr.count >= 2 else {
            return "\"\""
        }
        return String(arr.dropFirst().dropLast())
    }

    static func formatExactPeriodCell(period: String, startSec: Int?, endExclusiveSec: Int?, cycleWindow: String? = nil) -> String {
        guard period == "custom", let sSec = startSec, let eSec = endExclusiveSec, eSec > sSec else {
            return period
        }
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime]
        let startUtc = iso.string(from: Date(timeIntervalSince1970: TimeInterval(sSec)))
        let endUtc = iso.string(from: Date(timeIntervalSince1970: TimeInterval(eSec)))
        let inferredWindow = cycleWindow ?? Self.inferCycleWindow(startSec: sSec, endExclusiveSec: eSec)
        if let w = inferredWindow, !w.isEmpty {
            return "custom:\(startUtc)..\(endUtc)|\(w)"
        }
        return "custom:\(startUtc)..\(endUtc)"
    }

    static func inferCycleWindow(startSec: Int?, endExclusiveSec: Int?) -> String? {
        guard let s = startSec, let e = endExclusiveSec, e > s else { return nil }
        let span = e - s
        if abs(span - 5 * 3600) <= 60 { return "5h" }
        if abs(span - 7 * 86400) <= 3600 { return "weekly" }
        return nil
    }

    func writeHeaderIfNeeded(
        period: String,
        startDate: String?,
        endDate: String?,
        query: String,
        environmentId: String,
        accountId: String,
        scope: String,
        generatedAt: Int,
        snapshotId: String,
        total: Int,
        privacy: UsageExportPrivacy? = nil,
        startSec: Int? = nil,
        endExclusiveSec: Int? = nil,
        cycleWindow: String? = nil
    ) throws {
        guard !headerWritten else { return }
        headerWritten = true
        switch format {
        case .csv:
            try writeUTF8("\u{FEFF}\(UsageCsvExporter.usageEventsCsvHeader)\r\n")
        case .json:
            let effectiveEnv = privacy?.environmentId(environmentId) ?? environmentId
            let effectiveScope = privacy?.scrubScopeOrPathText(scope) ?? scope
            var parts: [String] = [
                "\"accountId\":\(try Self.jsonString(privacy?.account(accountId) ?? accountId))",
                "\"environmentId\":\(try Self.jsonString(effectiveEnv))",
                "\"generatedAt\":\(generatedAt)",
                "\"period\":\(try Self.jsonString(period))",
                "\"query\":\(try Self.jsonString(privacy == nil || query.isEmpty ? query : "•••"))",
                "\"scope\":\(try Self.jsonString(effectiveScope))",
                "\"snapshotId\":\(try Self.jsonString(snapshotId))",
                "\"total\":\(total)"
            ]
            if let s = startDate, !s.isEmpty, let e = endDate, !e.isEmpty {
                parts.append("\"startDate\":\(try Self.jsonString(s))")
                parts.append("\"endDate\":\(try Self.jsonString(e))")
            }
            if period == "custom", let sSec = startSec, let eSec = endExclusiveSec, eSec > sSec {
                let startUtc = isoFormatter.string(from: Date(timeIntervalSince1970: TimeInterval(sSec)))
                let endUtc = isoFormatter.string(from: Date(timeIntervalSince1970: TimeInterval(eSec)))
                parts.append("\"startSec\":\(sSec)")
                parts.append("\"endExclusiveSec\":\(eSec)")
                parts.append("\"startUtc\":\(try Self.jsonString(startUtc))")
                parts.append("\"endExclusiveUtc\":\(try Self.jsonString(endUtc))")
                if let w = cycleWindow ?? Self.inferCycleWindow(startSec: sSec, endExclusiveSec: eSec), !w.isEmpty {
                    parts.append("\"cycleWindow\":\(try Self.jsonString(w))")
                }
            }
            try writeUTF8("{\n  \(parts.joined(separator: ",\n  ")),\n  \"rows\": [\n")
        }
    }

    func appendRows(
        _ batch: [[String: Any]],
        period: String,
        environmentId: String,
        accountId: String,
        maskPrivacy: Bool,
        privacy: UsageExportPrivacy? = nil,
        startSec: Int? = nil,
        endExclusiveSec: Int? = nil,
        cycleWindow: String? = nil
    ) throws {
        guard !batch.isEmpty else { return }
        let redactor = privacy ?? (maskPrivacy ? UsageExportPrivacy(accounts: [], accountId: accountId) : nil)
        switch format {
        case .csv:
            let effectivePeriod = Self.formatExactPeriodCell(period: period, startSec: startSec, endExclusiveSec: endExclusiveSec, cycleWindow: cycleWindow)
            var chunk = ""
            chunk.reserveCapacity(batch.count * 160)
            for row in batch {
                chunk += UsageCsvExporter.formatUsageEventCsvRow(
                    row,
                    period: effectivePeriod,
                    environmentId: environmentId,
                    accountId: accountId,
                    maskPrivacy: maskPrivacy,
                    isoFormatter: isoFormatter,
                    privacy: redactor
                )
                chunk += "\r\n"
            }
            try writeUTF8(chunk)
            rowsWritten += batch.count
        case .json:
            var chunk = Data()
            for row in batch {
                if rowsWritten > 0 {
                    chunk.append(contentsOf: ",\n".utf8)
                }
                chunk.append(contentsOf: "    ".utf8)
                let exportRow = redactor?.record(row) ?? row
                let rowData = try JSONSerialization.data(withJSONObject: exportRow, options: [.sortedKeys])
                chunk.append(rowData)
                rowsWritten += 1
            }
            try writeData(chunk)
        }
    }

    fileprivate static func save(_ data: Data, to url: URL, format: UsageExportFormat, protectedDirectories: [URL]) throws {
        let writer = try UsageStreamingExportWriter(targetURL: url, format: format, protectedDirectories: protectedDirectories)
        do {
            try writer.writeData(data)
            try writer.commit()
        } catch {
            writer.abort()
            throw error
        }
    }

    func commit(beforePublish: (() -> Void)? = nil) throws {
        do {
            guard isOpen else { throw Self.closedError() }
            if format == .json && headerWritten {
                try writeUTF8(rowsWritten > 0 ? "\n  ]\n}\n" : "  ]\n}\n")
            }
            try handle?.synchronize()
            try handle?.close()
            handle = nil
            beforePublish?()
            try publish()
        } catch {
            abort()
            throw error
        }
    }

    private func publish() throws {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        guard state == .open else { throw Self.closedError() }
        let resolved = try validateUsageExportDestination(requestedTargetURL, outside: protectedDirectories)
        guard resolved == targetURL else { throw Self.closedError() }
        state = .committing
        do {
            _ = try FileManager.default.replaceItemAt(
                targetURL, withItemAt: tempURL, backupItemName: nil, options: [.usingNewMetadataOnly]
            )
            state = .finished
        } catch {
            state = .cancelled
            throw error
        }
    }

    func abort() {
        requestCancel()
        cancelLock.lock()
        let shouldClean = state == .cancelled
        cancelLock.unlock()
        guard shouldClean else { return }
        try? handle?.close()
        handle = nil
        try? FileManager.default.removeItem(at: tempURL)
    }

}


func saveUsageCSV(_ csv: String, to url: URL, protectedDirectories: [URL]) throws {
    try UsageStreamingExportWriter.save(Data(csv.utf8), to: url, format: .csv, protectedDirectories: protectedDirectories)
}


func saveUsageJSON(_ report: [String: Any], to url: URL, protectedDirectories: [URL]) throws {
    let data = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
    try UsageStreamingExportWriter.save(data, to: url, format: .json, protectedDirectories: protectedDirectories)
}


func saveUsageCSV(_ csv: String, name: String, window: NSWindow, app: Assistant, onCompletion: ((Bool) -> Void)? = nil) {
    #if NATIVE_UI_TEST
    if let hook = saveUsageCSVTestHook {
        let ok = hook(csv, name)
        onCompletion?(ok)
        return
    }
    #endif
    let panel = NSSavePanel()
    panel.allowedContentTypes = [.commaSeparatedText]
    panel.nameFieldStringValue = name
    panel.beginSheetModal(for: window) { response in
        guard response == .OK, let url = panel.url else {
            onCompletion?(false)
            return
        }
        let protectedDirectories = usageExportProtectedDirectories(state: app.state)
        DispatchQueue.global(qos: .userInitiated).async {
            let state = PerformanceSignpost.begin("UsageExportCsvWrite")
            let result = Result {
                try saveUsageCSV(csv, to: url, protectedDirectories: protectedDirectories)
            }
            PerformanceSignpost.end("UsageExportCsvWrite", state)
            DispatchQueue.main.async {
                switch result {
                case .success:
                    app.showMessage(L10n.t("usage_log.export.done"))
                    onCompletion?(true)
                case .failure(let error):
                    app.showMessage(L10n.t("usage_log.export.failed", ["error": error.localizedDescription]), error: true)
                    onCompletion?(false)
                }
            }
        }
    }
}


func saveUsageJSON(_ report: [String: Any], name: String, window: NSWindow, app: Assistant, onCompletion: ((Bool) -> Void)? = nil) {
    #if NATIVE_UI_TEST
    if let hook = saveUsageJSONTestHook {
        let ok = hook(report, name)
        onCompletion?(ok)
        return
    }
    #endif
    let panel = NSSavePanel(); panel.allowedContentTypes = [.json]; panel.nameFieldStringValue = name
    panel.beginSheetModal(for: window) { response in
        guard response == .OK, let url = panel.url else {
            onCompletion?(false)
            return
        }
        let protectedDirectories = usageExportProtectedDirectories(state: app.state)
        DispatchQueue.global(qos: .userInitiated).async {
            let state = PerformanceSignpost.begin("UsageExportWrite")
            let result = Result {
                try saveUsageJSON(report, to: url, protectedDirectories: protectedDirectories)
            }
            PerformanceSignpost.end("UsageExportWrite", state)
            DispatchQueue.main.async {
                switch result {
                case .success:
                    app.showMessage(L10n.t("usage_log.export.done"))
                    onCompletion?(true)
                case .failure(let error):
                    app.showMessage(L10n.t("usage_log.export.failed", ["error": error.localizedDescription]), error: true)
                    onCompletion?(false)
                }
            }
        }
    }
}


typealias PageNumberField = PolicyNumberField


final class BorderlessSearchFieldCell: NSSearchFieldCell {
    override func searchButtonRect(forBounds rect: NSRect) -> NSRect {
        let size: CGFloat = 14
        let y = rect.minY + floor((rect.height - size) / 2)
        return NSRect(x: rect.minX + 3, y: y, width: size, height: size)
    }

    override func cancelButtonRect(forBounds rect: NSRect) -> NSRect {
        let size: CGFloat = 14
        let y = rect.minY + floor((rect.height - size) / 2)
        return NSRect(x: max(rect.minX + 24, rect.maxX - size - 3), y: y, width: size, height: size)
    }

    override func searchTextRect(forBounds rect: NSRect) -> NSRect {
        let btnRect = searchButtonRect(forBounds: rect)
        let cancelRect = cancelButtonRect(forBounds: rect)
        let textMinX = btnRect.maxX + 6
        let textMaxX = max(textMinX + 8, cancelRect.minX - 4)
        let textHeight: CGFloat
        if let f = font {
            textHeight = min(rect.height, ceil(f.ascender - f.descender + f.leading) + 2)
        } else {
            textHeight = min(rect.height, 17)
        }
        let textY = rect.minY + floor((rect.height - textHeight) / 2)
        return NSRect(x: textMinX, y: textY, width: textMaxX - textMinX, height: textHeight)
    }

    override func edit(withFrame rect: NSRect, in controlView: NSView, editor textObj: NSText, delegate: Any?, event: NSEvent?) {
        if let tv = textObj as? NSTextView {
            tv.drawsBackground = false
        }
        super.edit(withFrame: searchTextRect(forBounds: rect), in: controlView, editor: textObj, delegate: delegate, event: event)
    }

    override func select(withFrame rect: NSRect, in controlView: NSView, editor textObj: NSText, delegate: Any?, start selStart: Int, length selLength: Int) {
        if let tv = textObj as? NSTextView {
            tv.drawsBackground = false
        }
        super.select(withFrame: searchTextRect(forBounds: rect), in: controlView, editor: textObj, delegate: delegate, start: selStart, length: selLength)
    }
}


final class BorderlessSearchField: NSSearchField {
    override class var cellClass: AnyClass? {
        get { BorderlessSearchFieldCell.self }
        set {}
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        if !(cell is BorderlessSearchFieldCell) {
            let customCell = BorderlessSearchFieldCell(textCell: "")
            customCell.isEditable = true
            customCell.isSelectable = true
            customCell.isScrollable = true
            customCell.usesSingleLineMode = true
            customCell.wraps = false
            customCell.sendsWholeSearchString = false
            customCell.sendsSearchStringImmediately = false
            cell = customCell
        }
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
    }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { superview?.needsDisplay = true }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { superview?.needsDisplay = true }
        return ok
    }
}
