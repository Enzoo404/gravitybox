import Foundation

extension AppUpdateManager {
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

    func validateCachedDMGState() {
        if let url = downloadedDMGURL, !FileManager.default.fileExists(atPath: url.path) {
            downloadedDMGURL = nil
            if case .readyToInstall(let release, _) = state {
                state = .updateAvailable(release)
            }
        }
    }
}
