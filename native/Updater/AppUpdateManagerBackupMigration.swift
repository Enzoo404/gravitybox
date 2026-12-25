import Foundation

extension AppUpdateManager {
    static func hasPendingOrUnresolvedUpdateTransactions(
        stateDir: URL,
        currentAppBundle: URL? = nil,
        fileManager: FileManager = .default
    ) -> Bool {
        let txRoot = stateDir.appendingPathComponent("updates/transactions", isDirectory: true)
        if let txEntries = try? fileManager.contentsOfDirectory(
            at: txRoot,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        ) {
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
                    if isLegacyAppBackupPath(receipt.backupPath)
                        && isGravityBoxBundle(URL(fileURLWithPath: receipt.backupPath), fileManager: fileManager) {
                        return true
                    }
                    for stagedName in ["GravityBox.app", "installer", "mount", "i18n", "package.dmg"] {
                        if fileManager.fileExists(atPath: txURL.appendingPathComponent(stagedName).path) {
                            return true
                        }
                    }
                }
            }
        }
        if let bundle = currentAppBundle,
           hasLegacyAppBackupsInAppDirectory(for: bundle, fileManager: fileManager) {
            return true
        }
        return false
    }

    static func isLegacyAppBackupPath(_ path: String) -> Bool {
        let name = URL(fileURLWithPath: path).lastPathComponent
        return name.hasPrefix(UpdateInstaller.backupPrefix) && name.hasSuffix(".app")
    }

    static func isGravityBoxBundle(_ url: URL, fileManager: FileManager = .default) -> Bool {
        let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        guard values?.isSymbolicLink != true, values?.isDirectory == true else {
            return false
        }
        let infoURL = url.appendingPathComponent("Contents/Info.plist")
        guard fileManager.fileExists(atPath: infoURL.path),
              let data = try? Data(contentsOf: infoURL),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
              plist["CFBundleIdentifier"] as? String == "local.gravitybox.app" else {
            return false
        }
        return true
    }

    static func hasLegacyAppBackupsInAppDirectory(
        for bundleURL: URL,
        fileManager: FileManager = .default
    ) -> Bool {
        guard bundleURL.pathExtension == "app" else { return false }
        let parentDir = bundleURL.deletingLastPathComponent()
        let currentResolved = bundleURL.resolvingSymlinksInPath().standardizedFileURL.path
        guard let entries = try? fileManager.contentsOfDirectory(
            at: parentDir,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: []
        ) else {
            return false
        }
        for entryURL in entries {
            let name = entryURL.lastPathComponent
            guard name.hasPrefix(UpdateInstaller.backupPrefix), name.hasSuffix(".app") else { continue }
            let resolved = entryURL.resolvingSymlinksInPath().standardizedFileURL.path
            guard resolved != currentResolved else { continue }
            if isGravityBoxBundle(entryURL, fileManager: fileManager) {
                return true
            }
        }
        return false
    }

    /// 将保留的最近一次 confirmed 遗留 `.GravityBox-backup-*.app` 迁移为 `.gbbackup`，
    /// 保留回滚恢复点的同时避免 macOS Spotlight / LaunchServices 将其索引为同名/乱码应用。
    static func migrateLegacyConfirmedBackupIfNeeded(
        txURL: URL,
        receipt: UpdateInstallReceipt,
        currentBundlePath: String,
        fileManager: FileManager = .default
    ) -> (backupPath: String, migrated: Bool) {
        guard isLegacyAppBackupPath(receipt.backupPath) else {
            return (receipt.backupPath, false)
        }
        let backupURL = URL(fileURLWithPath: receipt.backupPath)
        let targetURL = URL(fileURLWithPath: receipt.targetPath)
        let backupResolved = backupURL.resolvingSymlinksInPath().standardizedFileURL.path
        guard backupURL != targetURL,
              backupResolved != currentBundlePath,
              backupURL.deletingLastPathComponent() == targetURL.deletingLastPathComponent(),
              isGravityBoxBundle(backupURL, fileManager: fileManager) else {
            return (receipt.backupPath, false)
        }
        var migratedURL = backupURL.deletingPathExtension().appendingPathExtension(UpdateInstaller.backupExtension)
        if fileManager.fileExists(atPath: migratedURL.path) {
            migratedURL = backupURL.deletingLastPathComponent()
                .appendingPathComponent("\(UpdateInstaller.backupPrefix)\(UUID().uuidString).\(UpdateInstaller.backupExtension)")
        }
        do {
            try fileManager.moveItem(at: backupURL, to: migratedURL)
            var updatedReceipt = receipt
            updatedReceipt.backupPath = migratedURL.path
            let receiptURL = txURL.appendingPathComponent(UpdateInstaller.receiptName)
            do {
                try updatedReceipt.save(to: receiptURL)
                return (migratedURL.path, true)
            } catch {
                try? fileManager.moveItem(at: migratedURL, to: backupURL)
                return (receipt.backupPath, false)
            }
        } catch {
            return (receipt.backupPath, false)
        }
    }

    /// 启动自愈：清理应用同级目录中未被任何事务引用的孤立 `.GravityBox-backup-*.app` 遗留目录。
    static func cleanupOrphanLegacyAppBackups(
        currentBundleURL: URL,
        protectedPaths: Set<String>,
        fileManager: FileManager = .default
    ) -> Int {
        guard currentBundleURL.pathExtension == "app" else { return 0 }
        let parentDir = currentBundleURL.deletingLastPathComponent()
        let currentResolved = currentBundleURL.resolvingSymlinksInPath().standardizedFileURL.path
        guard let entries = try? fileManager.contentsOfDirectory(
            at: parentDir,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: []
        ) else {
            return 0
        }
        var cleaned = 0
        for entryURL in entries {
            let name = entryURL.lastPathComponent
            guard name.hasPrefix(UpdateInstaller.backupPrefix), name.hasSuffix(".app") else { continue }
            let resolved = entryURL.resolvingSymlinksInPath().standardizedFileURL.path
            guard resolved != currentResolved, !protectedPaths.contains(resolved) else { continue }
            guard isGravityBoxBundle(entryURL, fileManager: fileManager) else { continue }
            if (try? fileManager.removeItem(at: entryURL)) != nil {
                cleaned += 1
            }
        }
        return cleaned
    }
}
