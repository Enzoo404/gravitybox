import test from 'node:test';
import { nativeBuildArgs } from '../tools/native-build.mjs';
import { compileAgainstSwiftCore } from '../tools/swift-incremental.mjs';
import { NATIVE_TEST_TIMEOUT_MS, nativeTargetTriple } from '../tools/native-target.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));

test('原生更新：严格哈希、原子替换、启动失败回退、断点恢复和用户数据保留', { timeout: NATIVE_TEST_TIMEOUT_MS }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'gb-native-update-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, 'probe');
  await run('/usr/bin/swiftc', ['-parse-as-library', '-target', nativeTargetTriple(), '-framework', 'Cocoa', '-framework', 'CryptoKit', 'native/L10n.swift', 'native/UpdateInstaller.swift', 'test/native-update.swift', '-o', binary], { maxBuffer: 2e6 });
  const result = await run(binary, [join(root, 'fixtures')], { maxBuffer: 2e6 });
  assert.match(result.stdout, /atomic swap, rollback, interrupted recovery, health acknowledgement and data preservation passed/);
});

test('B05-03: macOS AppUpdateManager.stageAndVerifyDMGForMount 将 DMG 复制到 0700 私有目录并用已确认摘要验证同一副本', { timeout: NATIVE_TEST_TIMEOUT_MS }, async t => {
  const hasMainGuard = (await readFile(join(repoRoot, 'native/Assistant.swift'), 'utf8')).includes('#if !NATIVE_UI_TEST');
  assert.equal(hasMainGuard, true, 'native/Assistant.swift 需要保留 #if !NATIVE_UI_TEST');

  const swiftSrc = `import Foundation
@testable import GravityBoxCore

@main
struct Batch5UpdateRunner {
  static func main() throws {
    let args = CommandLine.arguments
    guard args.count >= 2 else { fatalError("missing work dir") }
    let root = URL(fileURLWithPath: args[1])
    let fm = FileManager.default
    let cacheDir = root.appendingPathComponent("cache")
    try fm.createDirectory(at: cacheDir, withIntermediateDirectories: true)

    let dmg = cacheDir.appendingPathComponent("GravityBox-1.5.0-arm64.dmg")
    let payload = Data("valid-dmg-bytes-v150".utf8)
    try payload.write(to: dmg)
    let expectedHash = try UpdatePackageIntegrity.fileHash(dmg)
    try (expectedHash + "  GravityBox-1.5.0-arm64.dmg\\n").write(
      to: dmg.appendingPathExtension("sha256"),
      atomically: true,
      encoding: .utf8
    )

    try AppUpdateManager.writeVerifiedMetadata(
      for: dmg,
      version: "1.5.0",
      tagName: "v1.5.0",
      sha256: expectedHash,
      dmgURL: URL(string: "https://github.com/Enzoo404/gravitybox/releases/download/v1.5.0/GravityBox-1.5.0-arm64.dmg"),
      sha256URL: URL(string: "https://github.com/Enzoo404/gravitybox/releases/download/v1.5.0/GravityBox-1.5.0-arm64.dmg.sha256")
    )
    let recordedHash = AppUpdateManager.readVerifiedMetadataHash(
      for: dmg,
      expectedVersion: "1.5.0",
      expectedTagName: "v1.5.0"
    )
    assert(recordedHash == expectedHash, "metadata hash mismatch")

    let workDir = root.appendingPathComponent("tx-private")
    let staged = try AppUpdateManager.stageAndVerifyDMGForMount(
      sourceDMG: dmg,
      workDir: workDir,
      expectedHash: expectedHash
    )
    assert(staged.path != dmg.path, "must mount isolated copy, not raw cache dmg")
    let attrs = try fm.attributesOfItem(atPath: workDir.path)
    let posix = (attrs[.posixPermissions] as? NSNumber)?.intValue ?? 0
    assert((posix & 0o777) == 0o700, "workDir must be 0700")

    // 校验之后即使源缓存被篡改，已暂存并校验通过的副本依然保持原摘要与内容
    try Data("tampered-after-stage".utf8).write(to: dmg)
    let stagedHash = try UpdatePackageIntegrity.fileHash(staged)
    assert(stagedHash == expectedHash, "staged copy mutated")

    // 错误摘要或源缓存已篡改时，必须拒绝暂存挂载
    var threwMismatch = false
    do {
      _ = try AppUpdateManager.stageAndVerifyDMGForMount(
        sourceDMG: dmg,
        workDir: root.appendingPathComponent("tx-bad"),
        expectedHash: expectedHash
      )
    } catch {
      threwMismatch = true
    }
    assert(threwMismatch, "tampered source must throw during stageAndVerifyDMGForMount")

    // 拒绝符号链接源
    let sym = root.appendingPathComponent("link.dmg")
    try fm.createSymbolicLink(at: sym, withDestinationURL: staged)
    var threwSymlink = false
    do {
      _ = try AppUpdateManager.stageAndVerifyDMGForMount(
        sourceDMG: sym,
        workDir: root.appendingPathComponent("tx-sym"),
        expectedHash: expectedHash
      )
    } catch {
      threwSymlink = true
    }
    assert(threwSymlink, "symlink source must be rejected")

    print("OK_B05_03_SWIFT")
  }
}
`;

  const dir = await mkdtemp(join(tmpdir(), 'gb-b0503-swift-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runnerFile = join(dir, 'Batch5UpdateRunner.swift');
  const outBin = join(dir, 'b0503-runner');
  await writeFile(runnerFile, swiftSrc, 'utf8');
  const baseArgs = await nativeBuildArgs(repoRoot, outBin, { optimize: false });
  assert.ok(baseArgs.includes(nativeTargetTriple()));
  await compileAgainstSwiftCore(repoRoot, {
    sources: [runnerFile],
    output: outBin,
    uiTest: true,
    optimize: false,
    timeout: NATIVE_TEST_TIMEOUT_MS,
  });
  const { stdout } = await run(outBin, [dir], { timeout: 10000, maxBuffer: 2e6 });
  assert.match(stdout, /OK_B05_03_SWIFT/);
});

test('Spotlight 备份防护：新备份使用 .gbbackup，启动自愈迁移旧 confirmed .app 备份并安全清理孤立遗留', { timeout: NATIVE_TEST_TIMEOUT_MS }, async t => {
  const swiftSrc = `import Foundation
@testable import GravityBoxCore

@main
struct BackupSpotlightMigrationRunner {
  static func makeBundle(_ url: URL, bundleId: String, version: String) throws {
    let fm = FileManager.default
    try fm.createDirectory(at: url.appendingPathComponent("Contents/MacOS"), withIntermediateDirectories: true)
    try fm.createDirectory(at: url.appendingPathComponent("Contents/_CodeSignature"), withIntermediateDirectories: true)
    try Data("bin-\\(version)".utf8).write(to: url.appendingPathComponent("Contents/MacOS/GravityBox"))
    try Data("res-\\(version)".utf8).write(to: url.appendingPathComponent("Contents/_CodeSignature/CodeResources"))
    let plist: [String: Any] = [
      "CFBundleIdentifier": bundleId,
      "CFBundleShortVersionString": version,
    ]
    let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
    try data.write(to: url.appendingPathComponent("Contents/Info.plist"))
  }

  static func main() throws {
    let args = CommandLine.arguments
    guard args.count >= 2 else { fatalError("missing work dir") }
    let root = URL(fileURLWithPath: args[1], isDirectory: true)
    let fm = FileManager.default
    let appsDir = root.appendingPathComponent("Applications", isDirectory: true)
    let stateDir = root.appendingPathComponent("state", isDirectory: true)
    let txRoot = stateDir.appendingPathComponent("updates/transactions", isDirectory: true)
    try fm.createDirectory(at: appsDir, withIntermediateDirectories: true)
    try fm.createDirectory(at: txRoot, withIntermediateDirectories: true)

    let currentApp = appsDir.appendingPathComponent("GravityBox.app")
    let legacyConfirmedBackup = appsDir.appendingPathComponent(".GravityBox-backup-CONFIRMED-UUID.app")
    let orphanBackup = appsDir.appendingPathComponent(".GravityBox-backup-ORPHAN-UUID.app")
    let foreignBackup = appsDir.appendingPathComponent(".GravityBox-backup-FOREIGN-UUID.app")
    let activeRecoveryBackup = appsDir.appendingPathComponent(".GravityBox-backup-ACTIVE-UUID.app")
    let symlinkBackup = appsDir.appendingPathComponent(".GravityBox-backup-SYMLINK-UUID.app")
    let symlinkTarget = root.appendingPathComponent("RealOutside.app")

    try makeBundle(currentApp, bundleId: "local.gravitybox.app", version: "1.4.5")
    try makeBundle(legacyConfirmedBackup, bundleId: "local.gravitybox.app", version: "1.4.4")
    try makeBundle(orphanBackup, bundleId: "local.gravitybox.app", version: "1.4.3")
    try makeBundle(foreignBackup, bundleId: "com.other.app", version: "1.0.0")
    try makeBundle(activeRecoveryBackup, bundleId: "local.gravitybox.app", version: "1.4.4")
    try makeBundle(symlinkTarget, bundleId: "local.gravitybox.app", version: "1.4.2")
    try fm.createSymbolicLink(at: symlinkBackup, withDestinationURL: symlinkTarget)

    let confirmedTx = txRoot.appendingPathComponent("install-confirmed-legacy", isDirectory: true)
    let activeTx = txRoot.appendingPathComponent("install-recovery-active", isDirectory: true)
    try fm.createDirectory(at: confirmedTx, withIntermediateDirectories: true)
    try fm.createDirectory(at: activeTx, withIntermediateDirectories: true)
    let confirmedReceiptURL = confirmedTx.appendingPathComponent(UpdateInstaller.receiptName)
    let activeReceiptURL = activeTx.appendingPathComponent(UpdateInstaller.receiptName)

    try UpdateInstallReceipt(
      schema: 1,
      phase: "confirmed",
      token: "tok-c",
      targetPath: currentApp.path,
      backupPath: legacyConfirmedBackup.path,
      expectedVersion: "1.4.5",
      newAppHash: try UpdatePackageIntegrity.appHash(currentApp),
      oldAppHash: try UpdatePackageIntegrity.appHash(legacyConfirmedBackup),
      dmgPath: ""
    ).save(to: confirmedReceiptURL)

    try UpdateInstallReceipt(
      schema: 1,
      phase: "recovery-required",
      token: "tok-r",
      targetPath: currentApp.path,
      backupPath: activeRecoveryBackup.path,
      expectedVersion: "1.4.5",
      newAppHash: try UpdatePackageIntegrity.appHash(currentApp),
      oldAppHash: try UpdatePackageIntegrity.appHash(activeRecoveryBackup),
      dmgPath: ""
    ).save(to: activeReceiptURL)

    assert(
      AppUpdateManager.hasPendingOrUnresolvedUpdateTransactions(stateDir: stateDir, currentAppBundle: currentApp),
      "fast-path must detect legacy .app backup and not skip self-healing"
    )

    let assistant = Assistant(state: stateDir)
    assistant.configuration = try ConfigurationStore(state: stateDir)
    assistant.configuration.value.lastCleanedVersion = "1.4.5"
    assistant.bridge = BackendBridge(resources: root, state: stateDir)

    let cleaned = assistant.updateManager.cleanupObsoleteUpdateArtifacts(
      successfulLaunchConfirmed: true,
      currentVersionOverride: "1.4.5",
      detachMountedVolumes: false,
      currentAppBundleOverride: currentApp
    )
    assert(cleaned >= 2, "must migrate legacy confirmed backup and remove orphan backup")

    let expectedMigrated = appsDir.appendingPathComponent(".GravityBox-backup-CONFIRMED-UUID.gbbackup")
    assert(!fm.fileExists(atPath: legacyConfirmedBackup.path), "legacy confirmed .app path must be renamed")
    assert(fm.fileExists(atPath: expectedMigrated.path), "migrated .gbbackup must exist")
    let updatedReceipt = try JSONDecoder().decode(UpdateInstallReceipt.self, from: Data(contentsOf: confirmedReceiptURL))
    assert(updatedReceipt.backupPath == expectedMigrated.path, "confirmed receipt must point to migrated .gbbackup")

    assert(!fm.fileExists(atPath: orphanBackup.path), "orphan legacy GravityBox .app backup must be removed")
    assert(fm.fileExists(atPath: foreignBackup.path), "non-GravityBox bundle must never be touched")
    assert(fm.fileExists(atPath: activeRecoveryBackup.path), "active recovery-required backup must remain protected")
    assert(fm.fileExists(atPath: symlinkBackup.path) && fm.fileExists(atPath: symlinkTarget.path), "symlink backup and its target must never be deleted")
    assert(fm.fileExists(atPath: currentApp.path), "current app bundle must remain intact")

    // Remove the recovery-required backup so no legacy .app GravityBox bundles remain; fast-path should now allow skip.
    try fm.removeItem(at: activeRecoveryBackup)
    try fm.removeItem(at: activeTx)
    assert(
      !AppUpdateManager.hasPendingOrUnresolvedUpdateTransactions(stateDir: stateDir, currentAppBundle: currentApp),
      "after migration and orphan cleanup, launch fast-path must settle"
    )

    print("OK_BACKUP_SPOTLIGHT_MIGRATION")
  }
}
`;

  const dir = await mkdtemp(join(tmpdir(), 'gb-backup-spotlight-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runnerFile = join(dir, 'BackupSpotlightMigrationRunner.swift');
  const outBin = join(dir, 'backup-spotlight-runner');
  await writeFile(runnerFile, swiftSrc, 'utf8');
  await compileAgainstSwiftCore(repoRoot, {
    sources: [runnerFile],
    output: outBin,
    uiTest: true,
    optimize: false,
    timeout: NATIVE_TEST_TIMEOUT_MS,
  });
  const { stdout } = await run(outBin, [dir], { timeout: 10000, maxBuffer: 2e6 });
  assert.match(stdout, /OK_BACKUP_SPOTLIGHT_MIGRATION/);
});
