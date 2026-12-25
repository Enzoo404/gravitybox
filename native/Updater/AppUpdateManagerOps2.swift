import Cocoa
import CFNetwork
import CryptoKit

private final class CancellableVerifyProcessBox: @unchecked Sendable {
    private let lock = NSLock()
    private var process: Process?
    private var cancelled = false

    var isCancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancelled
    }

    func attachRunning(_ process: Process) -> Bool {
        lock.lock()
        if cancelled {
            lock.unlock()
            if process.isRunning {
                process.terminate()
            }
            return false
        }
        self.process = process
        lock.unlock()
        return true
    }

    func detach() {
        lock.lock()
        self.process = nil
        lock.unlock()
    }

    func cancel() {
        lock.lock()
        cancelled = true
        let proc = process
        lock.unlock()
        if let proc, proc.isRunning {
            proc.terminate()
        }
    }
}

extension AppUpdateManager {

    func preDownloadRelease(_ release: AppReleaseInfo, silent: Bool, completion: ((Result<URL, Error>) -> Void)? = nil) {
        guard !downloadInFlight else { return }
        downloadInFlight = true
        downloadIsSilent = silent
        downloadVerifying = false
        downloadCancelling = false
        downloadedDMGURL = nil
        downloadProgressPercent = nil
        downloadCompletedBytes = 0
        downloadTotalBytes = 0
        transition(.downloading(release))
        let targetFile = cachedDMGPath(for: release.version)
        let proxyResolution = app.currentProxyResolution()
        downloadTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let reportProgress: @Sendable (Int, Int64, Int64) -> Void = { [weak self] pct, completed, total in
                Task { @MainActor [weak self] in
                    guard let self, self.downloadInFlight else { return }
                    if case .downloading = self.state {
                        self.downloadVerifying = false
                        self.downloadProgressPercent = pct
                        self.downloadCompletedBytes = max(0, completed)
                        self.downloadTotalBytes = max(0, total)
                        self.app.syncUpdatePromptControls()
                        self.onStateChanged?()
                    }
                }
            }
            let reportVerifying: @Sendable () -> Void = { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.downloadInFlight else { return }
                    if case .downloading = self.state {
                        self.downloadVerifying = true
                        self.app.syncUpdatePromptControls()
                        self.onStateChanged?()
                    }
                }
            }
            let verifyProcessBox = CancellableVerifyProcessBox()
            let preparation = Task.detached(priority: .utility) { () -> Result<(URL, String?), Error> in
            let result: Result<(URL, String?), Error>
            do {
            let outcome = try await { () async throws -> (URL, String?) in
                guard release.version.range(of: #"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$"#, options: .regularExpression) != nil else {
                    throw UpdatePackageIntegrity.failure(L10n.t("update.error.invalid_version", fallback: "更新版本号无效，已停止更新。"))
                }
                let fm = FileManager.default
                let expectedDMGName = targetFile.lastPathComponent
                let expectedSHAName = expectedDMGName + ".sha256"
                // P1-12: If remote asset URLs are attached, validate their provenance before ever reusing cache.
                if release.dmgURL != nil || release.sha256URL != nil {
                    guard let dmgURL = release.dmgURL,
                          let shaURL = release.sha256URL,
                          Self.isAllowedInitialReleaseAssetURL(dmgURL, expectedTag: release.tagName, expectedAssetName: expectedDMGName),
                          Self.isAllowedInitialReleaseAssetURL(shaURL, expectedTag: release.tagName, expectedAssetName: expectedSHAName) else {
                        throw UpdatePackageIntegrity.failure(L10n.t("update.error.missing_assets", fallback: "该版本缺少安装包或 SHA-256 校验文件，已停止更新；当前版本仍可继续使用。"))
                    }
                    let session = Self.makeUpdateSession(
                        resolution: proxyResolution,
                        requestTimeout: 30,
                        resourceTimeout: 300,
                        allowedHosts: Self.allowedReleaseDownloadHosts
                    )
                    defer { session.invalidateAndCancel() }
                    let shaText: String
                    do {
                        let (data, response) = try await session.data(from: shaURL)
                        guard let httpResp = response as? HTTPURLResponse,
                              httpResp.statusCode == 200,
                              let finalURL = httpResp.url,
                              Self.isAllowedUpdateDownloadURL(finalURL),
                              data.count < 65536,
                              let decoded = String(data: data, encoding: .utf8) else {
                            throw URLError(.badServerResponse)
                        }
                        shaText = decoded
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch let urlErr as URLError where urlErr.code == .cancelled {
                        throw urlErr
                    } catch {
                        throw UpdatePackageIntegrity.failure(L10n.t("update.error.sha_read_failed", fallback: "无法读取 SHA-256 校验文件，已停止更新，请稍后重试。"))
                    }
                    let expected = try UpdatePackageIntegrity.expectedHash(shaText, fileName: expectedDMGName)
                    if fm.fileExists(atPath: targetFile.path),
                       (try? Self.verifyCachedDownload(targetFile)) != nil,
                       (try? UpdatePackageIntegrity.fileHash(targetFile)) == expected {
                        try Self.writeVerifiedMetadata(
                            for: targetFile,
                            version: release.version,
                            tagName: release.tagName,
                            sha256: expected,
                            dmgURL: dmgURL,
                            sha256URL: shaURL
                        )
                        return (targetFile, expected)
                    }
                    let dir = targetFile.deletingLastPathComponent()
                    try fm.createDirectory(at: dir, withIntermediateDirectories: true)
                    let tempDMG = dir.appendingPathComponent("download-\(UUID().uuidString).dmg.part")
                    defer { try? fm.removeItem(at: tempDMG) }
                    try await Self.downloadFileWithProgress(session: session, url: dmgURL, destination: tempDMG, onProgress: reportProgress)
                    try Task.checkCancellation()
                    reportVerifying()
                    try UpdatePackageIntegrity.verify(tempDMG, expected: expected)
                    try Task.checkCancellation()
                    let verify = Process()
                    verify.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
                    verify.arguments = ["verify", "-quiet", tempDMG.path]
                    Self.configureSilentProcess(verify)
                    guard !verifyProcessBox.isCancelled else { throw CancellationError() }
                    try verify.run()
                    guard verifyProcessBox.attachRunning(verify) else {
                        verify.waitUntilExit()
                        throw CancellationError()
                    }
                    defer { verifyProcessBox.detach() }
                    verify.waitUntilExit()
                    try Task.checkCancellation()
                    guard verify.terminationStatus == 0 else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.dmg_verify_failed", fallback: "DMG 磁盘映像完整性校验未通过。")) }
                    guard rename(tempDMG.path, targetFile.path) == 0 else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.save_failed", fallback: "无法保存已校验安装包，请稍后重试。")) }
                    // A crash between these writes leaves an unusable cache, never an unchecked ready state.
                    try Data("\(expected)  \(expectedDMGName)\n".utf8).write(to: targetFile.appendingPathExtension("sha256"), options: .atomic)
                    try Self.verifyCachedDownload(targetFile)
                    try Self.writeVerifiedMetadata(
                        for: targetFile,
                        version: release.version,
                        tagName: release.tagName,
                        sha256: expected,
                        dmgURL: dmgURL,
                        sha256URL: shaURL
                    )
                    return (targetFile, expected)
                }
                // Offline/local cached release without remote URLs: require verified metadata or valid sidecar alongside DMG.
                if fm.fileExists(atPath: targetFile.path), (try? Self.verifyCachedDownload(targetFile)) != nil {
                    let metaHash = Self.readVerifiedMetadataHash(
                        for: targetFile,
                        expectedVersion: release.version,
                        expectedTagName: release.tagName
                    )
                    let sidecarText = try? String(contentsOf: targetFile.appendingPathExtension("sha256"), encoding: .utf8)
                    let sidecarHash = sidecarText.flatMap { try? UpdatePackageIntegrity.expectedHash($0, fileName: expectedDMGName) }
                    if let resolvedOffline = metaHash ?? sidecarHash {
                        if let m = metaHash, let s = sidecarHash, m != s {
                            throw UpdatePackageIntegrity.failure(L10n.t("update.error.sha_read_failed", fallback: "本地安装包校验记录不一致，请重新下载更新。"))
                        }
                        return (targetFile, resolvedOffline)
                    }
                }
                throw UpdatePackageIntegrity.failure(L10n.t("update.error.missing_assets", fallback: "该版本缺少安装包或 SHA-256 校验文件，已停止更新；当前版本仍可继续使用。"))
            }()
            result = .success(outcome)
            } catch { result = .failure(error) }
            return result
            }
            let result = await withTaskCancellationHandler { await preparation.value } onCancel: {
                verifyProcessBox.cancel()
                preparation.cancel()
            }
                let wasSilent = self.downloadIsSilent
                self.downloadInFlight = false
                self.downloadIsSilent = false
                self.downloadVerifying = false
                self.downloadCancelling = false
                self.downloadProgressPercent = nil
                self.downloadCompletedBytes = 0
                self.downloadTotalBytes = 0
                let shouldAutoInstall = self.pendingInstallAfterDownload
                self.pendingInstallAfterDownload = false
                switch result {
                case .success(let (file, expectedHash)):
                    if let expectedHash, let dmgURL = release.dmgURL, let shaURL = release.sha256URL {
                        self.verifiedCacheRecord = VerifiedCacheRecord(
                            version: release.version,
                            tagName: release.tagName,
                            dmgURL: dmgURL.absoluteString,
                            sha256URL: shaURL.absoluteString,
                            expectedHash: expectedHash,
                            filePath: file.path
                        )
                    } else {
                        self.verifiedCacheRecord = nil
                    }
                    self.downloadedDMGURL = file
                    self.transition(.readyToInstall(release, file))
                    if shouldAutoInstall && !self.installationInFlight {
                        self.installationInFlight = true
                        self.executeInstall(release: release, dmgFile: file, expectedHash: expectedHash)
                    }
                    completion?(.success(file))
                case .failure(let error):
                    if error is CancellationError || (error as? URLError)?.code == .cancelled { self.transition(.updateAvailable(release)) }
                    else { self.transition((wasSilent && !shouldAutoInstall) ? .updateAvailable(release) : .failed(error.localizedDescription)) }
                    completion?(.failure(error))
                }
        }
    }

    func matchesVerifiedCacheMetadata(for release: AppReleaseInfo, file: URL) -> Bool {
        guard let dmgURL = release.dmgURL, let shaURL = release.sha256URL else {
            return release.dmgURL == nil && release.sha256URL == nil
        }
        guard let record = verifiedCacheRecord,
              record.version == release.version,
              record.tagName == release.tagName,
              record.dmgURL == dmgURL.absoluteString,
              record.sha256URL == shaURL.absoluteString,
              record.filePath == file.path else {
            return false
        }
        return true
    }

    func matchesVerifiedCacheRecord(for release: AppReleaseInfo, file: URL) -> Bool {
        guard let dmgURL = release.dmgURL, let shaURL = release.sha256URL else {
            return release.dmgURL == nil && release.sha256URL == nil
        }
        guard let record = verifiedCacheRecord,
              record.version == release.version,
              record.tagName == release.tagName,
              record.dmgURL == dmgURL.absoluteString,
              record.sha256URL == shaURL.absoluteString,
              record.filePath == file.path else {
            return false
        }
        return (try? UpdatePackageIntegrity.fileHash(file)) == record.expectedHash
    }

    /// 将整包 DMG SHA-256 校验移出主线程，避免主线程同步读取大文件造成 UI 卡顿。
    func matchesVerifiedCacheRecordAsync(
        for release: AppReleaseInfo,
        file: URL,
        completion: @escaping (Bool) -> Void
    ) {
        guard let dmgURL = release.dmgURL, let shaURL = release.sha256URL else {
            completion(release.dmgURL == nil && release.sha256URL == nil)
            return
        }
        guard let record = verifiedCacheRecord,
              record.version == release.version,
              record.tagName == release.tagName,
              record.dmgURL == dmgURL.absoluteString,
              record.sha256URL == shaURL.absoluteString,
              record.filePath == file.path else {
            completion(false)
            return
        }
        let expectedHash = record.expectedHash
        DispatchQueue.global(qos: .utility).async {
            let matched = (try? UpdatePackageIntegrity.fileHash(file)) == expectedHash
            DispatchQueue.main.async {
                completion(matched)
            }
        }
    }

    func cancelDownload() {
        pendingInstallAfterDownload = false
        downloadIsSilent = false
        if downloadInFlight {
            downloadCancelling = true
        } else {
            downloadVerifying = false
            downloadProgressPercent = nil
            downloadCompletedBytes = 0
            downloadTotalBytes = 0
        }
        downloadTask?.cancel()
        app.syncUpdatePromptControls()
        onStateChanged?()
    }

    func demoteDownloadToBackground() {
        guard downloadInFlight else { return }
        downloadIsSilent = true
        app.syncUpdatePromptControls()
        onStateChanged?()
    }

    /// 显式下载并校验更新包，完成后停留在 .readyToInstall 由用户确认「重启并安装」。
    /// 命中本地缓存时亦交由 preDownloadRelease 后台实用队列完成 SHA-256 校验，避免阻塞主线程。
    func downloadRelease(_ release: AppReleaseInfo) {
        guard !installationInFlight else { return }
        if downloadInFlight {
            downloadIsSilent = false
            transition(.downloading(release))
            return
        }
        pendingInstallAfterDownload = false
        preDownloadRelease(release, silent: false)
    }

    func installRelease(_ release: AppReleaseInfo) {
        guard !installationInFlight else { return }
        if downloadInFlight {
            downloadIsSilent = false
            pendingInstallAfterDownload = true
            transition(.downloading(release))
            return
        }
        let startDownloadAndInstall: () -> Void = { [weak self] in
            guard let self else { return }
            // The cached path must pass the same validation as a newly downloaded package.
            // 下载期间保持 installationInFlight = false（仅标记 pendingInstallAfterDownload），避免阻塞交互与状态失同步。
            self.pendingInstallAfterDownload = true
            self.preDownloadRelease(release, silent: false) { [weak self] result in
                switch result {
                case .success(let file):
                    guard let self else { return }
                    guard self.pendingInstallAfterDownload, !self.installationInFlight else { return }
                    self.pendingInstallAfterDownload = false
                    self.installationInFlight = true
                    let confirmedHash = self.verifiedCacheRecord?.expectedHash ?? Self.readVerifiedMetadataHash(
                        for: file,
                        expectedVersion: release.version,
                        expectedTagName: release.tagName
                    )
                    self.executeInstall(release: release, dmgFile: file, expectedHash: confirmedHash)
                case .failure:
                    self?.pendingInstallAfterDownload = false
                    self?.installationInFlight = false
                }
            }
        }
        let cached = cachedDMGPath(for: release.version)
        if FileManager.default.fileExists(atPath: cached.path),
           FileManager.default.fileExists(atPath: cached.appendingPathExtension("sha256").path),
           matchesVerifiedCacheMetadata(for: release, file: cached) {
            installationInFlight = true
            let cachedExpectedHash = verifiedCacheRecord?.expectedHash
            matchesVerifiedCacheRecordAsync(for: release, file: cached) { [weak self] matched in
                guard let self else { return }
                if matched {
                    let confirmedHash = cachedExpectedHash ?? Self.readVerifiedMetadataHash(
                        for: cached,
                        expectedVersion: release.version,
                        expectedTagName: release.tagName
                    )
                    self.executeInstall(release: release, dmgFile: cached, expectedHash: confirmedHash)
                } else {
                    self.installationInFlight = false
                    startDownloadAndInstall()
                }
            }
            return
        }
        startDownloadAndInstall()
    }

    static func resolveInstallTargetAppPath(bundleURL: URL = Bundle.main.bundleURL) -> String {
        let bundlePath = bundleURL.standardizedFileURL.path
        if bundlePath.hasSuffix(".app"),
           !bundlePath.hasPrefix("/Volumes/"),
           !bundlePath.contains("/AppTranslocation/"),
           !bundlePath.contains("/build/dmg-stage/"),
           FileManager.default.isWritableFile(atPath: (bundlePath as NSString).deletingLastPathComponent) {
            return bundlePath
        }
        return "/Applications/GravityBox.app"
    }

    static let dmgFilenameRegex = try! NSRegularExpression(
        pattern: #"^GravityBox[-_ ]v?(\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?)(?:-(?:arm64|universal|x86_64|mac))?\.dmg(?:\.sha256)?$"#,
        options: [.caseInsensitive]
    )

    /// 当前编译架构对应的发行包后缀（arm64 / x86_64）。
    static var releaseArchSuffix: String {
        #if arch(x86_64)
        return "x86_64"
        #else
        return "arm64"
        #endif
    }

    static func releaseDMGName(forVersion version: String) -> String {
        "GravityBox-\(version)-\(releaseArchSuffix).dmg"
    }

    static func selectReleaseAssetNames(version: String, assetNames: [String]) -> (dmg: String, sha256: String)? {
        let dmg = releaseDMGName(forVersion: version)
        let sha256 = dmg + ".sha256"
        guard assetNames.contains(dmg), assetNames.contains(sha256) else { return nil }
        return (dmg, sha256)
    }

    static func extractGravityBoxDMGVersion(from fileName: String) -> String? {
        let ns = fileName as NSString
        let range = NSRange(location: 0, length: ns.length)
        guard let match = dmgFilenameRegex.firstMatch(in: fileName, options: [], range: range),
              match.numberOfRanges >= 2 else {
            return nil
        }
        let rawVer = ns.substring(with: match.range(at: 1))
        let normalized = normalizeVersion(rawVer)
        return normalized.isEmpty ? nil : normalized
    }

    func validateCachedDMGState() {
        if let url = downloadedDMGURL, !FileManager.default.fileExists(atPath: url.path) {
            downloadedDMGURL = nil
            if case .readyToInstall(let release, _) = state {
                state = .updateAvailable(release)
            }
        }
    }

    struct CleanupRuntimeSnapshot {
        let stateDir: URL
        let currentVer: String
        let isInstalling: Bool
        let isDownloading: Bool
        let lastCleanedVersion: String
    }

    func captureCleanupSnapshot(currentVersionOverride: String?) -> CleanupRuntimeSnapshot {
        let build = { () -> CleanupRuntimeSnapshot in
            let ver = Self.normalizeVersion(currentVersionOverride ?? self.currentVersion)
            let installing: Bool
            if case .installing = self.state { installing = true } else { installing = false }
            return CleanupRuntimeSnapshot(
                stateDir: self.app.state,
                currentVer: ver,
                isInstalling: installing,
                isDownloading: self.downloadInFlight,
                lastCleanedVersion: self.app.configuration?.value.lastCleanedVersion ?? ""
            )
        }
        if Thread.isMainThread {
            return build()
        }
        return DispatchQueue.main.sync(execute: build)
    }

    static func hasPendingOrUnresolvedUpdateTransactions(stateDir: URL, fileManager: FileManager = .default) -> Bool {
        let txRoot = stateDir.appendingPathComponent("updates/transactions", isDirectory: true)
        guard let txEntries = try? fileManager.contentsOfDirectory(
            at: txRoot,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        ) else {
            return false
        }
        var confirmedCount = 0
        for txURL in txEntries {
            let txValues = try? txURL.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
            guard txValues?.isSymbolicLink != true,
                  txValues?.isDirectory == true,
                  txURL.lastPathComponent.hasPrefix("install-") else {
                continue
            }
            let receiptURL = txURL.appendingPathComponent(UpdateInstaller.receiptName)
            guard fileManager.fileExists(atPath: receiptURL.path) else {
                return true
            }
            guard let rData = try? Data(contentsOf: receiptURL),
                  let receipt = try? JSONDecoder().decode(UpdateInstallReceipt.self, from: rData) else {
                continue
            }
            if receipt.phase == "prepared" || receipt.phase == "rolled-back" {
                return true
            }
            if receipt.phase == "confirmed" {
                confirmedCount += 1
                if confirmedCount > 1 { return true }
                for stagedName in ["GravityBox.app", "installer", "mount", "i18n", "package.dmg"] {
                    if fileManager.fileExists(atPath: txURL.appendingPathComponent(stagedName).path) {
                        return true
                    }
                }
            }
        }
        return false
    }

    /// Invoked only after a successful backend status reply, never merely because the app started.
    func cleanupAfterSuccessfulLaunch() {
        #if !NATIVE_UI_TEST
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in self?.cleanupAfterSuccessfulLaunch() }
            return
        }
        guard !cleanupInFlight, !launchCleanupCompleted, !installationInFlight else { return }
        let arguments = CommandLine.arguments, version = currentVersion, bundle = Bundle.main.bundleURL, stateDir = app.state
        let hasReceipt = arguments.contains("--update-receipt")
        if !hasReceipt
            && app.configuration.value.lastCleanedVersion == version
            && !Self.hasPendingOrUnresolvedUpdateTransactions(stateDir: stateDir) {
            launchCleanupCompleted = true
            return
        }
        let needAck = hasReceipt && !launchAcknowledgeAttempted
        launchAcknowledgeAttempted = true
        cleanupInFlight = true
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self else { return }
            if needAck {
                _ = UpdateInstaller.acknowledge(arguments: arguments, state: stateDir, bundle: bundle)
            }
            var confirmed = false
            if hasReceipt {
                // Ready is only the new app's acknowledgement; wait briefly for the helper's committed confirmation.
                for _ in 0..<15 {
                    if UpdateInstaller.isConfirmed(arguments: arguments, state: stateDir, bundle: bundle) {
                        confirmed = true
                        break
                    }
                    Thread.sleep(forTimeInterval: 0.1)
                }
            } else {
                // Manual drag-and-drop upgrades have no helper receipt: validate the running app after backend readiness.
                confirmed = (try? UpdateInstaller.validateApp(bundle, version: version, appHash: UpdatePackageIntegrity.appHash(bundle))) != nil
            }
            if confirmed {
                _ = self.cleanupObsoleteUpdateArtifacts(successfulLaunchConfirmed: true,
                    restartedAfterUpdate: arguments.contains("--restarted-after-update"), detachMountedVolumes: true)
            }
            DispatchQueue.main.async {
                self.cleanupInFlight = false
                self.launchCleanupCompleted = confirmed || !hasReceipt
            }
        }
        #endif
    }

    @discardableResult
    func cleanupObsoleteUpdateArtifacts(
        successfulLaunchConfirmed: Bool = false,
        restartedAfterUpdate: Bool = false,
        currentVersionOverride: String? = nil,
        downloadsDirectory: URL? = nil,
        detachMountedVolumes: Bool = false,
        currentAppBundleOverride: URL? = nil
    ) -> Int {
        guard successfulLaunchConfirmed else { return 0 }
        let snapshot = captureCleanupSnapshot(currentVersionOverride: currentVersionOverride)
        let fm = FileManager.default
        let currentVer = snapshot.currentVer
        var cleanedCount = 0

        let updatesDir = snapshot.stateDir.appendingPathComponent("updates", isDirectory: true)
        if let entries = try? fm.contentsOfDirectory(at: updatesDir, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey], options: [.skipsHiddenFiles]) {
            for entryURL in entries {
                let name = entryURL.lastPathComponent
                let values = try? entryURL.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
                if values?.isSymbolicLink == true { continue }
                let isDir = values?.isDirectory == true

                if isDir && name.hasPrefix("install-") {
                    if snapshot.isInstalling { continue }
                    if fm.fileExists(atPath: entryURL.appendingPathComponent(UpdateInstaller.receiptName).path) { continue }
                    if (try? fm.removeItem(at: entryURL)) != nil {
                        cleanedCount += 1
                    }
                    continue
                }

                if isDir && name == "transactions" {
                    if snapshot.isInstalling { continue }
                    if let txEntries = try? fm.contentsOfDirectory(at: entryURL, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey, .contentModificationDateKey], options: [.skipsHiddenFiles]) {
                        let currentBundleURL = currentAppBundleOverride ?? Bundle.main.bundleURL
                        let currentBundlePath = currentBundleURL.resolvingSymlinksInPath().standardizedFileURL.path
                        var confirmedTransactions: [(txURL: URL, receipt: UpdateInstallReceipt, modifiedAt: Date)] = []
                        for txURL in txEntries {
                            let txValues = try? txURL.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey, .contentModificationDateKey])
                            guard txValues?.isSymbolicLink != true, txValues?.isDirectory == true, txURL.lastPathComponent.hasPrefix("install-") else { continue }
                            let receiptURL = txURL.appendingPathComponent(UpdateInstaller.receiptName)
                            if !fm.fileExists(atPath: receiptURL.path) {
                                if (try? fm.removeItem(at: txURL)) != nil { cleanedCount += 1 }
                                continue
                            }
                            if let rData = try? Data(contentsOf: receiptURL),
                               let receipt = try? JSONDecoder().decode(UpdateInstallReceipt.self, from: rData) {
                                if receipt.phase == "confirmed" {
                                    for stagedName in ["GravityBox.app", "installer", "mount", "i18n", "package.dmg"] {
                                        let stagedItem = txURL.appendingPathComponent(stagedName)
                                        if fm.fileExists(atPath: stagedItem.path), (try? fm.removeItem(at: stagedItem)) != nil {
                                            cleanedCount += 1
                                        }
                                    }
                                    let receiptMtime = (try? receiptURL.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
                                        ?? txValues?.contentModificationDate
                                        ?? .distantPast
                                    confirmedTransactions.append((txURL: txURL, receipt: receipt, modifiedAt: receiptMtime))
                                } else if receipt.phase == "rolled-back" {
                                    // Rolled-back transactions leave the broken new bundle at `backupPath` and keep no valid recovery point.
                                    let backupURL = URL(fileURLWithPath: receipt.backupPath)
                                    let targetURL = URL(fileURLWithPath: receipt.targetPath)
                                    let backupResolved = backupURL.resolvingSymlinksInPath().standardizedFileURL.path
                                    let backupIsSymlink = (try? backupURL.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
                                    var backupRemovalFailed = false
                                    if !backupIsSymlink,
                                       backupURL != targetURL,
                                       backupResolved != currentBundlePath,
                                       backupURL.deletingLastPathComponent() == targetURL.deletingLastPathComponent(),
                                       backupURL.lastPathComponent.hasPrefix(".GravityBox-backup-"),
                                       fm.fileExists(atPath: backupURL.path) {
                                        if (try? fm.removeItem(at: backupURL)) != nil {
                                            cleanedCount += 1
                                        } else {
                                            backupRemovalFailed = true
                                        }
                                    }
                                    if !backupRemovalFailed, (try? fm.removeItem(at: txURL)) != nil {
                                        cleanedCount += 1
                                    }
                                } else if receipt.phase == "prepared" {
                                    // Pre-swap failed / aborted install: only evict when both running app & target still match oldAppHash.
                                    let backupURL = URL(fileURLWithPath: receipt.backupPath)
                                    let targetURL = URL(fileURLWithPath: receipt.targetPath)
                                    let backupResolved = backupURL.resolvingSymlinksInPath().standardizedFileURL.path
                                    let backupIsSymlink = (try? backupURL.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
                                    let matchesOldApp: Bool = {
                                        guard let oldHash = receipt.oldAppHash, !oldHash.isEmpty else { return false }
                                        let runningHash = try? UpdatePackageIntegrity.appHash(currentBundleURL)
                                        let targetHash = try? UpdatePackageIntegrity.appHash(targetURL)
                                        return runningHash == oldHash && targetHash == oldHash
                                    }()
                                    guard matchesOldApp else { continue }
                                    var backupRemovalFailed = false
                                    if !backupIsSymlink,
                                       backupURL != targetURL,
                                       backupResolved != currentBundlePath,
                                       backupURL.deletingLastPathComponent() == targetURL.deletingLastPathComponent(),
                                       backupURL.lastPathComponent.hasPrefix(".GravityBox-backup-"),
                                       fm.fileExists(atPath: backupURL.path) {
                                        if (try? fm.removeItem(at: backupURL)) != nil {
                                            cleanedCount += 1
                                        } else {
                                            backupRemovalFailed = true
                                        }
                                    }
                                    if !backupRemovalFailed, (try? fm.removeItem(at: txURL)) != nil {
                                        cleanedCount += 1
                                    }
                                }
                            }
                        }
                        if confirmedTransactions.count > 1 {
                            let sortedConfirmed = confirmedTransactions.sorted { lhs, rhs in
                                if lhs.modifiedAt != rhs.modifiedAt { return lhs.modifiedAt > rhs.modifiedAt }
                                return lhs.txURL.lastPathComponent > rhs.txURL.lastPathComponent
                            }
                            for obsolete in sortedConfirmed.dropFirst(1) {
                                let backupURL = URL(fileURLWithPath: obsolete.receipt.backupPath)
                                let targetURL = URL(fileURLWithPath: obsolete.receipt.targetPath)
                                let backupResolved = backupURL.resolvingSymlinksInPath().standardizedFileURL.path
                                let backupIsSymlink = (try? backupURL.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
                                if !backupIsSymlink,
                                   backupURL != targetURL,
                                   backupResolved != currentBundlePath,
                                   backupURL.deletingLastPathComponent() == targetURL.deletingLastPathComponent(),
                                   backupURL.lastPathComponent.hasPrefix(".GravityBox-backup-"),
                                   fm.fileExists(atPath: backupURL.path),
                                   (try? fm.removeItem(at: backupURL)) != nil {
                                    cleanedCount += 1
                                }
                                if (try? fm.removeItem(at: obsolete.txURL)) != nil {
                                    cleanedCount += 1
                                }
                            }
                        }
                    }
                    continue
                }

                if isDir && name.lowercased().hasPrefix("v") {
                    let folderVer = Self.normalizeVersion(name)
                    if !folderVer.isEmpty && !Self.isNewerVersion(folderVer, than: currentVer) {
                        if (try? fm.removeItem(at: entryURL)) != nil {
                            cleanedCount += 1
                        }
                    } else if !snapshot.isDownloading,
                              let children = try? fm.contentsOfDirectory(at: entryURL, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
                        for child in children where child.lastPathComponent.hasSuffix(".dmg.part") {
                            if (try? fm.removeItem(at: child)) != nil {
                                cleanedCount += 1
                            }
                        }
                    }
                    continue
                }

                if !isDir {
                    if !snapshot.isDownloading && name.hasSuffix(".dmg.part") {
                        if (try? fm.removeItem(at: entryURL)) != nil {
                            cleanedCount += 1
                        }
                    } else if let pkgVer = Self.extractGravityBoxDMGVersion(from: name),
                              !Self.isNewerVersion(pkgVer, than: currentVer) {
                        if (try? fm.removeItem(at: entryURL)) != nil {
                            cleanedCount += 1
                        }
                    }
                }
            }
        }

        let lastCleaned = snapshot.lastCleanedVersion
        let isVersionUpgrade = !currentVer.isEmpty && lastCleaned != currentVer

        if detachMountedVolumes && (restartedAfterUpdate || isVersionUpgrade) {
            let bundlePath = Bundle.main.bundleURL.standardizedFileURL.path
            if !bundlePath.hasPrefix("/Volumes/") {
                let volumesDir = URL(fileURLWithPath: "/Volumes", isDirectory: true)
                if let mounts = try? fm.contentsOfDirectory(at: volumesDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
                    for mountURL in mounts {
                        let mountName = mountURL.lastPathComponent
                        guard mountName.lowercased().hasPrefix("gravitybox"),
                              fm.fileExists(atPath: mountURL.appendingPathComponent("GravityBox.app/Contents/Info.plist").path) else {
                            continue
                        }
                        let detach = Process()
                        detach.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
                        detach.arguments = ["detach", mountURL.path, "-force", "-quiet"]
                        Self.configureSilentProcess(detach)
                        if (try? detach.run()) != nil {
                            detach.waitUntilExit()
                        }
                    }
                }
            }
        }

        // 仅在显式传入指定目录（如单元测试隔离环境）时清理，严禁默认扫描用户 ~/Downloads，杜绝 TCC 权限弹窗与隐私越界
        if let downloadsURL = downloadsDirectory,
           let files = try? fm.contentsOfDirectory(at: downloadsURL, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey], options: [.skipsHiddenFiles]) {
            for fileURL in files {
                let values = try? fileURL.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                guard values?.isSymbolicLink != true, values?.isRegularFile == true else { continue }
                let fileName = fileURL.lastPathComponent
                guard let pkgVer = Self.extractGravityBoxDMGVersion(from: fileName),
                      !Self.isNewerVersion(pkgVer, than: currentVer) else {
                    continue
                }
                if (try? fm.trashItem(at: fileURL, resultingItemURL: nil)) != nil {
                    cleanedCount += 1
                } else if (try? fm.removeItem(at: fileURL)) != nil {
                    cleanedCount += 1
                }
            }
        }

        let syncMemoryState = { [weak self] in
            guard let self else { return }
            if let dmg = self.downloadedDMGURL, !fm.fileExists(atPath: dmg.path) {
                self.downloadedDMGURL = nil
            }
            if let rel = self.availableRelease, !Self.isNewerVersion(rel.version, than: currentVer) {
                self.availableRelease = nil
                self.downloadedDMGURL = nil
                self.state = .upToDate
                self.app.syncUpdatePromptControls()
                self.onStateChanged?()
            } else {
                self.validateCachedDMGState()
                self.app.syncUpdatePromptControls()
            }
            if self.app.configuration != nil && self.app.configuration.value.lastCleanedVersion != currentVer {
                self.app.configuration.value.lastCleanedVersion = currentVer
                try? self.app.configuration.save()
            }
        }
        if Thread.isMainThread {
            syncMemoryState()
        } else {
            DispatchQueue.main.async(execute: syncMemoryState)
        }

        return cleanedCount
    }

    static func shellQuote(_ value: String) -> String { "'" + value.replacingOccurrences(of: "'", with: "'\"'\"'") + "'" }
}
