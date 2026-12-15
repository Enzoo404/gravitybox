import test from 'node:test';
import { nativeBuildArgs } from '../tools/native-build.mjs';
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
  const filtered = baseArgs.filter(a => a !== '-O' && a !== '-whole-module-optimization' && a !== '-DNATIVE_UI_TEST');
  await run('/usr/bin/swiftc', ['-DNATIVE_UI_TEST', ...filtered, runnerFile], {
    cwd: repoRoot,
    timeout: NATIVE_TEST_TIMEOUT_MS,
    maxBuffer: 4e6,
  });
  const { stdout } = await run(outBin, [dir], { timeout: 10000, maxBuffer: 2e6 });
  assert.match(stdout, /OK_B05_03_SWIFT/);
});
