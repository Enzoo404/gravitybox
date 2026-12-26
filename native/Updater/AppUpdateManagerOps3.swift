import Cocoa
import CFNetwork
import CryptoKit

extension AppUpdateManager {

    static func buildDetachedUpdaterScript(
        myPid: Int32,
        stagedAppPath _: String = "",
        targetAppPath _: String = "",
        workDirPath: String,
        dmgFilePath _: String = "",
        i18nDirPath: String? = nil,
        appLanguage: String? = nil,
        expectedTeamID: String? = UpdateInstaller.configuredExpectedTeamID()
    ) -> String {
        let helper = URL(fileURLWithPath: workDirPath).appendingPathComponent("installer").path
        let receipt = URL(fileURLWithPath: workDirPath).appendingPathComponent(UpdateInstaller.receiptName).path
        let resolvedI18n = (i18nDirPath?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? URL(fileURLWithPath: workDirPath).appendingPathComponent("i18n").path
        var envAssignments = ["GRAVITYBOX_I18N_DIR=" + shellQuote(resolvedI18n)]
        if let lang = appLanguage?.trimmingCharacters(in: .whitespacesAndNewlines), !lang.isEmpty {
            envAssignments.append("GRAVITYBOX_LANGUAGE=" + shellQuote(lang))
        }
        if let teamID = expectedTeamID?.trimmingCharacters(in: .whitespacesAndNewlines), !teamID.isEmpty {
            envAssignments.append("GRAVITYBOX_EXPECTED_TEAM_ID=" + shellQuote(teamID))
        }
        let body = """
        trap "" HUP TERM INT QUIT PIPE
        i=0
        while kill -0 \(myPid) 2>/dev/null && [ $i -lt 50 ]; do
          sleep 0.2
          i=$((i + 1))
        done
        if kill -0 \(myPid) 2>/dev/null; then
          kill -9 \(myPid) 2>/dev/null || true
          sleep 0.2
        fi
        export \(envAssignments.joined(separator: " "))
        exec \(shellQuote(helper)) --install-update \(shellQuote(receipt))
        """
        return "nohup /bin/sh -c " + shellQuote(body) + " >/dev/null 2>&1 &"
    }

    static func findBundledI18nDirectory(fileManager: FileManager = .default) -> URL? {
        var candidates: [URL] = []
        if let envI18n = ProcessInfo.processInfo.environment["GRAVITYBOX_I18N_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envI18n.isEmpty {
            candidates.append(URL(fileURLWithPath: envI18n, isDirectory: true))
        }
        if let res = Bundle.main.resourceURL {
            candidates.append(res.appendingPathComponent("i18n", isDirectory: true))
        }
        if let exeDir = Bundle.main.executableURL?.deletingLastPathComponent() {
            candidates.append(exeDir.appendingPathComponent("i18n", isDirectory: true))
        }
        candidates.append(
            URL(fileURLWithPath: fileManager.currentDirectoryPath, isDirectory: true)
                .appendingPathComponent("assets/i18n", isDirectory: true)
        )
        return candidates.first { dir in
            fileManager.fileExists(atPath: dir.appendingPathComponent("en.json").path)
        }
    }

    static func cleanupPreparedInstallArtifactsIfUnexchanged(workDir: URL, fileManager: FileManager = .default) {
        let receiptURL = workDir.appendingPathComponent(UpdateInstaller.receiptName)
        if !fileManager.fileExists(atPath: receiptURL.path) {
            try? fileManager.removeItem(at: workDir)
            return
        }
        guard let rData = try? Data(contentsOf: receiptURL),
              let receipt = try? JSONDecoder().decode(UpdateInstallReceipt.self, from: rData),
              receipt.phase == "prepared" else {
            return
        }
        let backupURL = URL(fileURLWithPath: receipt.backupPath)
        let targetURL = URL(fileURLWithPath: receipt.targetPath)
        let backupIsSymlink = (try? backupURL.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
        let currentBundlePath = Bundle.main.bundleURL.standardizedFileURL.resolvingSymlinksInPath().path
        let backupResolved = backupURL.standardizedFileURL.resolvingSymlinksInPath().path
        if !backupIsSymlink,
           backupURL != targetURL,
           backupResolved != currentBundlePath,
           backupURL.deletingLastPathComponent() == targetURL.deletingLastPathComponent(),
           backupURL.lastPathComponent.hasPrefix(".GravityBox-backup-") {
            try? fileManager.removeItem(at: backupURL)
        }
        try? fileManager.removeItem(at: workDir)
    }

    func executeInstall(release: AppReleaseInfo, dmgFile: URL, expectedHash: String?) {
        let configuredLang = app.effectiveConfiguredLanguage()
        let stateDir = app.state
        let resolvedExpectedHash: String? = {
            if let dmgURL = release.dmgURL, let shaURL = release.sha256URL {
                guard let record = verifiedCacheRecord,
                      record.version == release.version,
                      record.tagName == release.tagName,
                      record.dmgURL == dmgURL.absoluteString,
                      record.sha256URL == shaURL.absoluteString,
                      record.filePath == dmgFile.path else {
                    return nil
                }
                if let explicit = expectedHash?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                   !explicit.isEmpty,
                   explicit != record.expectedHash.lowercased() {
                    return nil
                }
                return record.expectedHash.lowercased()
            }
            if release.dmgURL != nil || release.sha256URL != nil {
                return nil
            }
            let explicit = expectedHash?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if let explicit, explicit.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil {
                return explicit
            }
            return Self.readVerifiedMetadataHash(
                for: dmgFile,
                expectedVersion: release.version,
                expectedTagName: release.tagName
            )
        }()
        guard let confirmedHash = resolvedExpectedHash else {
            installationInFlight = false
            transition(.failed(L10n.t("update.error.sha_read_failed", fallback: "未能绑定已确认的安装包远端摘要，已中止挂载，请重新下载更新。")))
            return
        }
        transition(.installing(release))
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            let fm = FileManager.default
            let workDir = stateDir.appendingPathComponent("updates/transactions/install-\(UUID().uuidString)")
            let mountDir = workDir.appendingPathComponent("mount")
            let stagedApp = workDir.appendingPathComponent("GravityBox.app")
            do {
                let sidecarURL = dmgFile.appendingPathExtension("sha256")
                if fm.fileExists(atPath: sidecarURL.path) {
                    let sidecarText = try String(contentsOf: sidecarURL, encoding: .utf8)
                    let sidecarHash = try UpdatePackageIntegrity.expectedHash(sidecarText, fileName: dmgFile.lastPathComponent)
                    guard sidecarHash.lowercased() == confirmedHash else {
                        throw UpdatePackageIntegrity.failure(L10n.t("update.error.sha_mismatch", fallback: "安装包本地校验文件与远端已确认摘要不一致，已停止安装。"))
                    }
                }
                let stagedDMG = try Self.stageAndVerifyDMGForMount(
                    sourceDMG: dmgFile,
                    workDir: workDir,
                    expectedHash: confirmedHash,
                    fileManager: fm
                )
                try fm.createDirectory(at: mountDir, withIntermediateDirectories: true)
                let attach = Process()
                attach.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
                attach.arguments = ["attach", "-nobrowse", "-readonly", "-noautoopen", "-noautofsck", "-owners", "off", "-quiet", "-mountpoint", mountDir.path, stagedDMG.path]
                Self.configureSilentProcess(attach)
                try attach.run()
                attach.waitUntilExit()
                guard attach.terminationStatus == 0 else {
                    throw NSError(domain: "GravityBoxUpdate", code: 4, userInfo: [NSLocalizedDescriptionKey: L10n.t("update.error.mount_failed", fallback: "无法挂载更新镜像，安装包已保留，请重试或重新下载。")])
                }
                var mounted = true
                let detachIfMounted = {
                    guard mounted else { return }
                    mounted = false
                    let detach = Process()
                    detach.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
                    detach.arguments = ["detach", mountDir.path, "-force", "-quiet"]
                    Self.configureSilentProcess(detach)
                    if (try? detach.run()) != nil {
                        detach.waitUntilExit()
                    }
                }
                defer {
                    detachIfMounted()
                }

                let mountedApp = mountDir.appendingPathComponent("GravityBox.app")
                var mountedAppStat = Darwin.stat()
                guard lstat(mountedApp.path, &mountedAppStat) == 0,
                      (mountedAppStat.st_mode & S_IFMT) == S_IFDIR,
                      fm.fileExists(atPath: mountedApp.appendingPathComponent("Contents/MacOS/GravityBox").path) else {
                    throw NSError(domain: "GravityBoxUpdate", code: 5, userInfo: [NSLocalizedDescriptionKey: L10n.t("update.error.app_not_found", fallback: "更新镜像内未找到有效的 GravityBox.app。")])
                }
                try fm.copyItem(at: mountedApp, to: stagedApp)
                // 拷贝完成后立刻同步卸载挂载点并删除临时 package.dmg，避免与 quitForUpdate() 竞态导致挂载点/DMG 永久残留。
                detachIfMounted()
                try? fm.removeItem(at: stagedDMG)

                let xattrProc = Process()
                xattrProc.executableURL = URL(fileURLWithPath: "/usr/bin/xattr")
                xattrProc.arguments = ["-dr", "com.apple.quarantine", stagedApp.path]
                Self.configureSilentProcess(xattrProc)
                if (try? xattrProc.run()) != nil {
                    xattrProc.waitUntilExit()
                }

                try UpdateInstaller.verifyCodeSignature(
                    stagedApp,
                    failureMessage: L10n.t("update.error.codesign_failed", fallback: "新版本应用包代码签名校验未通过。")
                )

                let targetAppPath = Self.resolveInstallTargetAppPath()
                let receipt = try UpdateInstaller.prepare(stagedApp: stagedApp, target: URL(fileURLWithPath: targetAppPath),
                    work: workDir, version: release.version, dmg: dmgFile)
                let helper = workDir.appendingPathComponent("installer")
                guard let executableURL = Bundle.main.executableURL else {
                    throw UpdatePackageIntegrity.failure(L10n.t("update.error.helper_missing", fallback: "未能定位当前应用可执行文件。"))
                }
                try fm.copyItem(at: executableURL, to: helper)
                try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
                let stagedI18n = workDir.appendingPathComponent("i18n", isDirectory: true)
                if let srcI18n = Self.findBundledI18nDirectory(fileManager: fm) {
                    if fm.fileExists(atPath: stagedI18n.path) {
                        try? fm.removeItem(at: stagedI18n)
                    }
                    try? fm.copyItem(at: srcI18n, to: stagedI18n)
                }
                // The signed helper is the currently running binary, independent of the app being exchanged.
                guard fm.fileExists(atPath: receipt.path) else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.receipt_save_failed", fallback: "更新恢复记录未能保存。")) }
                DispatchQueue.main.async {
                    self.app.suppressLifecycleAutoQuit(seconds: 60)
                }
                let myPid = getpid()
                let script = Self.buildDetachedUpdaterScript(
                    myPid: myPid,
                    stagedAppPath: stagedApp.path,
                    targetAppPath: targetAppPath,
                    workDirPath: workDir.path,
                    dmgFilePath: dmgFile.path,
                    i18nDirPath: stagedI18n.path,
                    appLanguage: configuredLang
                )
                let updater = Process()
                updater.executableURL = URL(fileURLWithPath: "/bin/sh")
                updater.arguments = ["-c", script]
                Self.configureSilentProcess(updater)
                do {
                    try updater.run()
                    updater.waitUntilExit()
                    guard updater.terminationStatus == 0 else {
                        Self.cleanupPreparedInstallArtifactsIfUnexchanged(workDir: workDir, fileManager: fm)
                        let exitCode = updater.terminationStatus
                        DispatchQueue.main.async {
                            self.installationInFlight = false
                            self.transition(.failed(L10n.t(
                                "update.error.helper_launch_failed",
                                ["error": "exit \(exitCode)"],
                                fallback: "无法启动安装辅助脚本，旧版本和恢复材料已保留（退出码 \(exitCode)）"
                            )))
                        }
                        return
                    }
                    DispatchQueue.main.async {
                        self.app.quitForUpdate()
                    }
                } catch {
                    Self.cleanupPreparedInstallArtifactsIfUnexchanged(workDir: workDir, fileManager: fm)
                    let errMsg = error.localizedDescription
                    DispatchQueue.main.async {
                        self.installationInFlight = false
                        self.transition(.failed(L10n.t("update.error.helper_launch_failed", ["error": errMsg], fallback: "无法启动安装辅助脚本，旧版本和恢复材料已保留：\(errMsg)")))
                    }
                }
            } catch {
                Self.cleanupPreparedInstallArtifactsIfUnexchanged(workDir: workDir, fileManager: fm)
                DispatchQueue.main.async {
                    self.installationInFlight = false
                    if !fm.fileExists(atPath: dmgFile.path) {
                        self.downloadedDMGURL = nil
                    }
                    self.transition(.failed(error.localizedDescription))
                }
            }
        }
    }
}
