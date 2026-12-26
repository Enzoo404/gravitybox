import Cocoa
import CryptoKit
import Darwin

enum UpdatePackageIntegrity {
    static func failure(_ message: String) -> NSError {
        NSError(domain: "GravityBoxUpdate", code: 20, userInfo: [NSLocalizedDescriptionKey: message])
    }

    static func expectedHash(_ text: String, fileName: String) throws -> String {
        let lines = text.components(separatedBy: .newlines).filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        let pattern = #"^([0-9a-fA-F]{64})[ \t]+\*?(.+?)$"#
        guard lines.count == 1,
              let match = lines[0].range(of: pattern, options: .regularExpression) else {
            throw failure(L10n.t("update.error.sha_format_invalid", fallback: "SHA-256 校验文件格式无效，已停止更新；当前版本仍可继续使用。"))
        }
        let line = String(lines[0][match]), hash = String(line.prefix(64)).lowercased()
        var name = String(line.dropFirst(64)).trimmingCharacters(in: .whitespaces)
        if name.hasPrefix("*") { name.removeFirst() }
        guard name == fileName else { throw failure(L10n.t("update.error.sha_name_mismatch", fallback: "SHA-256 校验文件与安装包名称不匹配，已停止更新。")) }
        return hash
    }

    static func fileHash(_ url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hash = SHA256()
        while let data = try handle.read(upToCount: 1_048_576), !data.isEmpty { hash.update(data: data) }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func appHash(_ app: URL) throws -> String {
        var hash = SHA256()
        for path in ["Contents/MacOS/GravityBox", "Contents/Info.plist", "Contents/_CodeSignature/CodeResources"] {
            hash.update(data: Data(try fileHash(app.appendingPathComponent(path)).utf8))
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func verify(_ file: URL, expected: String) throws {
        guard try fileHash(file) == expected else { throw failure(L10n.t("update.error.sha_mismatch", fallback: "安装包 SHA-256 校验不一致，已停止更新；当前版本仍可继续使用。")) }
    }
}

/// Kept in the private updates directory until installation is confirmed or recovered.
struct UpdateInstallReceipt: Codable {
    var schema = 1
    var phase = "prepared"
    var token: String
    var targetPath: String
    var backupPath: String
    var expectedVersion: String
    var newAppHash: String
    var oldAppHash: String?
    var dmgPath: String

    func save(to url: URL) throws {
        let data = try JSONEncoder().encode(self)
        try data.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }
}

/// The same implementation is exercised with synthetic app bundles and injected launch/failure hooks.
enum UpdateInstaller {
    static let receiptName = "install-receipt.json"
    static let backupPrefix = ".GravityBox-backup-"
    /// Use a non-.app suffix so macOS Spotlight / LaunchServices never indexes the rollback backup as a duplicate app.
    static let backupExtension = "gbbackup"

    static func executable(_ app: URL) -> URL { app.appendingPathComponent("Contents/MacOS/GravityBox") }

    static func version(_ app: URL) throws -> String {
        let data = try Data(contentsOf: app.appendingPathComponent("Contents/Info.plist"))
        guard let info = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
              let version = info["CFBundleShortVersionString"] as? String else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.app_version_invalid", fallback: "应用版本信息无效。")) }
        return version
    }

    static func swap(_ first: URL, _ second: URL) throws {
        guard renameatx_np(AT_FDCWD, first.path, AT_FDCWD, second.path, UInt32(RENAME_SWAP)) == 0 else {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.atomic_swap_failed", ["errno": errno], fallback: "无法原子替换应用，旧版本已保留（错误 \(errno)）。"))
        }
    }

    static func configuredExpectedTeamID() -> String? {
        // 1) 主 .app 包内置 Info.plist 优先且不可被环境变量覆写/降级
        if let plistTeam = (Bundle.main.object(forInfoDictionaryKey: "GravityBoxExpectedTeamID") as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !plistTeam.isEmpty,
           plistTeam.lowercased() != "not set" {
            return plistTeam
        }
        // 2) 仅对无 .app 包的独立更新助手（workDir/installer）或 UI 测试夹具允许从受控环境读取有效 TeamID（严禁接受 "not set"）
        let isStandaloneHelper = !Bundle.main.bundlePath.hasSuffix(".app")
        #if NATIVE_UI_TEST
        let allowEnvTeam = true
        #else
        let allowEnvTeam = isStandaloneHelper
        #endif
        if allowEnvTeam,
           let envTeam = ProcessInfo.processInfo.environment["GRAVITYBOX_EXPECTED_TEAM_ID"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envTeam.isEmpty,
           envTeam.lowercased() != "not set" {
            return envTeam
        }
        return nil
    }

    static func verifyCodeSignature(_ app: URL, expectedTeamID: String? = configuredExpectedTeamID(), failureMessage: String? = nil) throws {
        let msg = failureMessage ?? L10n.t("update.error.installer_codesign_failed", fallback: "新版本应用签名完整性校验失败。")
        let check = Process()
        check.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        check.arguments = ["--verify", "--deep", "--strict", app.path]
        check.standardInput = FileHandle.nullDevice
        check.standardOutput = FileHandle.nullDevice
        check.standardError = FileHandle.nullDevice
        try check.run(); check.waitUntilExit()
        guard check.terminationStatus == 0 else {
            throw UpdatePackageIntegrity.failure(msg)
        }
        if let expected = expectedTeamID?.trimmingCharacters(in: .whitespacesAndNewlines), !expected.isEmpty {
            let inspect = Process()
            let errPipe = Pipe()
            inspect.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
            inspect.arguments = ["-dv", "--verbose=2", app.path]
            inspect.standardInput = FileHandle.nullDevice
            inspect.standardOutput = FileHandle.nullDevice
            inspect.standardError = errPipe
            try inspect.run()
            defer { try? errPipe.fileHandleForReading.close() }
            let errData = (try? errPipe.fileHandleForReading.readToEnd()) ?? Data()
            inspect.waitUntilExit()
            let details = String(data: errData, encoding: .utf8) ?? ""
            let actualTeam = details
                .components(separatedBy: .newlines)
                .first(where: { $0.hasPrefix("TeamIdentifier=") })
                .map { String($0.dropFirst("TeamIdentifier=".count)).trimmingCharacters(in: .whitespacesAndNewlines) }
            guard inspect.terminationStatus == 0, actualTeam == expected else {
                throw UpdatePackageIntegrity.failure(msg)
            }
        }
    }

    static func normalizeSemver(_ raw: String) -> String {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.lowercased().hasPrefix("v") {
            cleaned = String(cleaned.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let dash = cleaned.firstIndex(of: "-") {
            cleaned = String(cleaned[..<dash])
        }
        return cleaned
    }

    static func isNewerVersion(_ candidateRaw: String, than currentRaw: String) -> Bool {
        let candidateParts = normalizeSemver(candidateRaw).split(separator: ".").map { Int($0) ?? 0 }
        let currentParts = normalizeSemver(currentRaw).split(separator: ".").map { Int($0) ?? 0 }
        let count = max(candidateParts.count, currentParts.count, 3)
        for i in 0..<count {
            let r = i < candidateParts.count ? candidateParts[i] : 0
            let c = i < currentParts.count ? currentParts[i] : 0
            if r != c { return r > c }
        }
        return false
    }

    static func matchesCurrentArchitecture(_ binary: URL) -> Bool {
        guard let handle = try? FileHandle(forReadingFrom: binary) else { return false }
        defer { try? handle.close() }
        guard let header = try? handle.read(upToCount: 4096), header.count >= 8 else { return false }
        let magic = header.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }
        #if arch(x86_64)
        let expectedCpu: UInt32 = 0x01000007 // CPU_TYPE_X86_64
        #else
        let expectedCpu: UInt32 = 0x0100000C // CPU_TYPE_ARM64
        #endif
        if magic == 0xFEEDFACF { // MH_MAGIC_64 (little-endian)
            return header.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 4, as: UInt32.self) } == expectedCpu
        }
        if magic == 0xBEBAFECA || magic == 0xBFBAFECA { // FAT_CIGAM (20B/entry) & FAT_CIGAM_64 (32B/entry)
            let entrySize = magic == 0xBFBAFECA ? 32 : 20
            let nfat = UInt32(bigEndian: header.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 4, as: UInt32.self) })
            let count = min(Int(nfat), (header.count - 8) / entrySize)
            for i in 0..<count {
                let cpu = UInt32(bigEndian: header.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 8 + i * entrySize, as: UInt32.self) })
                if cpu == expectedCpu { return true }
            }
        }
        return false
    }

    static func validateApp(_ app: URL, version: String, appHash: String) throws {
        let info = try Data(contentsOf: app.appendingPathComponent("Contents/Info.plist"))
        guard let plist = try PropertyListSerialization.propertyList(from: info, format: nil) as? [String: Any],
              plist["CFBundleIdentifier"] as? String == "local.gravitybox.app",
              plist["CFBundleShortVersionString"] as? String == version,
              try UpdatePackageIntegrity.appHash(app) == appHash else {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.app_mismatch", fallback: "新版本应用身份、版本或内容不匹配，旧版本未被替换。"))
        }
        guard matchesCurrentArchitecture(executable(app)),
              matchesCurrentArchitecture(app.appendingPathComponent("Contents/Resources/runtime/node")) else {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.app_mismatch", fallback: "新版本应用架构不匹配，旧版本未被替换。"))
        }
        try verifyCodeSignature(app)
    }

    /// 回滚专用轻校验：在字节级 oldAppHash 已核验通过后，仅校验 Bundle ID 与主可执行文件存在，
    /// 避免未来签名策略/Team ID 变化导致旧版本无法自动回滚。
    static func validateRollbackBundle(_ app: URL, appHash: String) throws {
        let info = try Data(contentsOf: app.appendingPathComponent("Contents/Info.plist"))
        guard let plist = try PropertyListSerialization.propertyList(from: info, format: nil) as? [String: Any],
              plist["CFBundleIdentifier"] as? String == "local.gravitybox.app",
              FileManager.default.fileExists(atPath: executable(app).path),
              try UpdatePackageIntegrity.appHash(app) == appHash else {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.backup_changed", fallback: "旧版本恢复副本已变化。"))
        }
    }

    /// Copy onto the target volume before quitting; the existing app is untouched on any error.
    static func prepare(stagedApp: URL, target: URL, work: URL, version: String, dmg: URL, validate: (URL, String, String) throws -> Void = validateApp) throws -> URL {
        let fm = FileManager.default
        let backup = target.deletingLastPathComponent().appendingPathComponent("\(backupPrefix)\(UUID().uuidString).\(backupExtension)")
        let hash = try UpdatePackageIntegrity.appHash(stagedApp)
        try validate(stagedApp, version, hash)
        if fm.fileExists(atPath: target.path), let currentVer = try? Self.version(target),
           !Self.isNewerVersion(version, than: currentVer) {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.app_mismatch", fallback: "拒绝降级至旧版本或相同版本，当前应用未被替换。"))
        }
        let oldHash = fm.fileExists(atPath: target.path) ? try UpdatePackageIntegrity.appHash(target) : nil
        do {
            try fm.copyItem(at: stagedApp, to: backup)
            try validate(backup, version, hash)
            let receipt = UpdateInstallReceipt(token: UUID().uuidString, targetPath: target.path, backupPath: backup.path,
                expectedVersion: version, newAppHash: hash, oldAppHash: oldHash, dmgPath: dmg.path)
            let file = work.appendingPathComponent(receiptName)
            try receipt.save(to: file)
            return file
        } catch {
            // Only this attempt's uninstalled copy; never the user's target app.
            try? fm.removeItem(at: backup)
            throw error
        }
    }

    static func launch(_ target: URL, receipt: URL?, token: String) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        var args = ["-n", target.path, "--args", "--restarted-after-update"]
        if let receipt { args += ["--update-receipt", receipt.path, "--update-token", token] }
        process.arguments = args
        process.standardOutput = FileHandle.nullDevice; process.standardError = FileHandle.nullDevice
        try process.run(); process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.launch_failed", fallback: "新版本未能启动。")) }
    }

    static func waitForReady(_ receipt: URL, token: String, timeout: TimeInterval = 40) -> Bool {
        let end = Date().addingTimeInterval(timeout), ready = receipt.deletingLastPathComponent().appendingPathComponent("ready")
        while Date() < end {
            if (try? String(contentsOf: ready, encoding: .utf8)) == token { return true }
            Thread.sleep(forTimeInterval: 0.1)
        }
        return false
    }

    static func stopNewApp(_ target: URL) throws {
        let selfPid = getpid()
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: "local.gravitybox.app")
            .filter {
                $0.processIdentifier != selfPid &&
                $0.bundleURL?.resolvingSymlinksInPath().path == target.resolvingSymlinksInPath().path
            }
        for app in running { _ = app.terminate() }
        let end = Date().addingTimeInterval(3)
        while running.contains(where: { !$0.isTerminated }) && Date() < end { Thread.sleep(forTimeInterval: 0.1) }
        for app in running where !app.isTerminated { _ = app.forceTerminate() }
        let forcedEnd = Date().addingTimeInterval(2)
        while running.contains(where: { !$0.isTerminated }) && Date() < forcedEnd { Thread.sleep(forTimeInterval: 0.1) }
        guard running.allSatisfy({ $0.isTerminated }) else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.still_running", fallback: "新版本仍在运行，恢复副本已保留。")) }
    }

    static func run(receiptURL: URL,
                    exchange: (URL, URL) throws -> Void = swap,
                    validate: (URL, String, String) throws -> Void = validateApp,
                    validateRollback: ((URL, String) throws -> Void)? = nil,
                    openApp: (URL, URL?, String) throws -> Void = launch,
                    awaitReady: (URL, String) -> Bool = { waitForReady($0, token: $1) },
                    stopApp: (URL) throws -> Void = stopNewApp) throws {
        let fm = FileManager.default
        let requestedReceipt = receiptURL.standardizedFileURL
        if (try? requestedReceipt.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true ||
           (try? requestedReceipt.deletingLastPathComponent().resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true {
            throw UpdatePackageIntegrity.failure(L10n.t("update.error.backup_path_invalid", fallback: "更新恢复路径无效。"))
        }
        var receipt = try JSONDecoder().decode(UpdateInstallReceipt.self, from: Data(contentsOf: requestedReceipt))
        guard receipt.schema == 1 else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.receipt_unsupported", fallback: "更新恢复记录版本不受支持。")) }
        let target = URL(fileURLWithPath: receipt.targetPath), backup = URL(fileURLWithPath: receipt.backupPath)
        let targetIsSymlink = (try? target.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
        let backupIsSymlink = (try? backup.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
        guard !targetIsSymlink, !backupIsSymlink,
              target != backup, target.deletingLastPathComponent() == backup.deletingLastPathComponent(),
              backup.lastPathComponent.hasPrefix(Self.backupPrefix) else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.backup_path_invalid", fallback: "更新恢复路径无效。")) }
        func currentHash(_ app: URL) -> String? { try? UpdatePackageIntegrity.appHash(app) }
        if receipt.phase == "confirmed" || receipt.phase == "rolled-back" { return }
        if receipt.oldAppHash != nil, currentHash(target) == receipt.oldAppHash,
           currentHash(backup) == receipt.newAppHash, ["installed", "recovery-required"].contains(receipt.phase) {
            // A previous helper restored the old app but stopped before persisting its result.
            receipt.phase = "rolled-back"; try receipt.save(to: requestedReceipt); return
        }
        var exchanged = currentHash(target) == receipt.newAppHash &&
            (receipt.oldAppHash == nil || currentHash(backup) == receipt.oldAppHash)
        do {
            if !exchanged {
                if fm.fileExists(atPath: target.path), let currentVer = try? Self.version(target),
                   !Self.isNewerVersion(receipt.expectedVersion, than: currentVer) {
                    throw UpdatePackageIntegrity.failure(L10n.t("update.error.app_mismatch", fallback: "拒绝降级至旧版本或相同版本，当前应用未被替换。"))
                }
                guard currentHash(target) == receipt.oldAppHash else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.target_changed_before_install", fallback: "目标应用已由其他程序改变，已保留恢复材料。")) }
                try validate(backup, receipt.expectedVersion, receipt.newAppHash)
                if receipt.oldAppHash != nil { try exchange(backup, target) }
                else { try fm.moveItem(at: backup, to: target) }
                exchanged = true
            }
            let readyFile = receiptURL.deletingLastPathComponent().appendingPathComponent("ready")
            try? fm.removeItem(at: readyFile)
            let attemptToken = UUID().uuidString
            receipt.token = attemptToken
            receipt.phase = "installed"; try receipt.save(to: receiptURL)
            try validate(target, receipt.expectedVersion, receipt.newAppHash)
            try openApp(target, receiptURL, attemptToken)
            guard awaitReady(receiptURL, attemptToken) else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.backend_not_ready", fallback: "新版本后台未能就绪。")) }
            receipt.phase = "confirmed"; try receipt.save(to: receiptURL)
            // Keep the old app and receipt as a recovery point. Startup cleanup must not remove them.
        } catch {
            if exchanged {
                do {
                    guard currentHash(target) == receipt.newAppHash else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.target_changed_abort", fallback: "目标应用已变化，停止覆盖。")) }
                    try stopApp(target)
                    guard currentHash(target) == receipt.newAppHash else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.target_changed_abort", fallback: "目标应用已变化，停止覆盖。")) }
                    if let oldHash = receipt.oldAppHash {
                        guard currentHash(backup) == oldHash else { throw UpdatePackageIntegrity.failure(L10n.t("update.error.backup_changed", fallback: "旧版本恢复副本已变化。")) }
                        try (validateRollback ?? validateRollbackBundle)(backup, oldHash)
                        try exchange(backup, target)
                    } else { try fm.moveItem(at: target, to: backup) }
                    receipt.phase = "rolled-back"; try receipt.save(to: receiptURL)
                    if receipt.oldAppHash != nil { try? openApp(target, nil, "") }
                } catch {
                    receipt.phase = "recovery-required"; try? receipt.save(to: receiptURL)
                    throw UpdatePackageIntegrity.failure(L10n.t("update.error.rollback_blocked", ["dir": receiptURL.deletingLastPathComponent().path], fallback: "更新未完成，自动恢复受阻；旧版本及恢复记录已保留在 \(receiptURL.deletingLastPathComponent().path)。"))
                }
            } else if let oldHash = receipt.oldAppHash, currentHash(target) == oldHash {
                // 8-02 / Mac-P1-1: 交换前校验失败或原子交换本身失败，且磁盘旧版仍完好时，
                // 先安全移除未交换的新版本临时备份副本，再重新拉起旧版应用，避免孤立备份残留。
                let backupIsSymlink = (try? backup.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
                if !backupIsSymlink,
                   backup.resolvingSymlinksInPath().standardizedFileURL.path != target.resolvingSymlinksInPath().standardizedFileURL.path,
                   fm.fileExists(atPath: backup.path) {
                    try? fm.removeItem(at: backup)
                }
                try? openApp(target, nil, "")
            }
            throw error
        }
    }

    private static func launchReceipt(arguments: [String], state: URL, bundle: URL) -> (URL, UpdateInstallReceipt)? {
        guard let i = arguments.firstIndex(of: "--update-receipt"), i + 1 < arguments.count,
              let t = arguments.firstIndex(of: "--update-token"), t + 1 < arguments.count else { return nil }
        let requested = URL(fileURLWithPath: arguments[i + 1]).standardizedFileURL
        let file = requested.resolvingSymlinksInPath()
        let work = file.deletingLastPathComponent(), updates = state.resolvingSymlinksInPath().appendingPathComponent("updates/transactions").standardizedFileURL
        guard file.lastPathComponent == receiptName, work.lastPathComponent.hasPrefix("install-"),
              work.deletingLastPathComponent().path == updates.path,
              (try? requested.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false,
              (try? requested.deletingLastPathComponent().resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false,
              let data = try? Data(contentsOf: file),
              let receipt = try? JSONDecoder().decode(UpdateInstallReceipt.self, from: data),
              receipt.schema == 1, receipt.token == arguments[t + 1],
              URL(fileURLWithPath: receipt.targetPath).resolvingSymlinksInPath().path == bundle.resolvingSymlinksInPath().path,
              let info = try? Data(contentsOf: bundle.appendingPathComponent("Contents/Info.plist")),
              let plist = (try? PropertyListSerialization.propertyList(from: info, format: nil)) as? [String: Any],
              plist["CFBundleIdentifier"] as? String == "local.gravitybox.app",
              plist["CFBundleShortVersionString"] as? String == receipt.expectedVersion,
              (try? UpdatePackageIntegrity.appHash(bundle)) == receipt.newAppHash else { return nil }
        return (file, receipt)
    }

    static func isConfirmed(arguments: [String], state: URL, bundle: URL) -> Bool {
        guard let (file, receipt) = launchReceipt(arguments: arguments, state: state, bundle: bundle),
              receipt.phase == "confirmed" else { return false }
        return (try? String(contentsOf: file.deletingLastPathComponent().appendingPathComponent("ready"), encoding: .utf8)) == receipt.token
    }

    /// A ready acknowledgement alone is not permission to clean packages; the helper must confirm first.
    @discardableResult
    static func acknowledge(arguments: [String], state: URL, bundle: URL) -> Bool {
        guard let (file, receipt) = launchReceipt(arguments: arguments, state: state, bundle: bundle) else { return false }
        do {
            try Data(receipt.token.utf8).write(to: file.deletingLastPathComponent().appendingPathComponent("ready"), options: .atomic)
            return true
        } catch { return false }
    }
}
