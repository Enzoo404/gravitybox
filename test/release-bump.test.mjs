import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bumpProjectVersion,
  parseStrictSemver,
  updateCargoLockOwnCrateVersion,
  updateCargoTomlPackageVersion,
} from '../tools/release-bump.mjs';

test('release-bump: 拒绝非法 SemVer 与超过 99 的 minor/patch', () => {
  assert.throws(() => parseStrictSemver('1.4'), /X\.Y\.Z/);
  assert.throws(() => parseStrictSemver('v1.4.0'), /X\.Y\.Z/);
  assert.throws(() => parseStrictSemver('1.100.0'), /<= 99/);
  assert.deepEqual(parseStrictSemver('1.5.2'), { major: 1, minor: 5, patch: 2, text: '1.5.2' });
});

test('release-bump: Cargo.toml 与 Cargo.lock 仅更新自有 crate，绝不改动同版本第三方依赖', () => {
  const toml = `[package]\nname = "gravitybox-desktop"\nversion = "1.4.0"\n\n[dependencies]\nserde = { version = "1.4.0" }\n`;
  const nextToml = updateCargoTomlPackageVersion(toml, '1.5.0');
  assert.match(nextToml, /name = "gravitybox-desktop"\nversion = "1\.5\.0"/);
  assert.match(nextToml, /serde = \{ version = "1\.4\.0" \}/);

  const lock = [
    '[[package]]',
    'name = "gravitybox-desktop"',
    'version = "1.4.0"',
    'dependencies = ["serde"]',
    '',
    '[[package]]',
    'name = "zcheapstr"',
    'version = "1.4.0"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    '',
  ].join('\n');
  const nextLock = updateCargoLockOwnCrateVersion(lock, 'gravitybox-desktop', '1.5.0');
  assert.match(nextLock, /name = "gravitybox-desktop"\nversion = "1\.5\.0"/);
  assert.match(nextLock, /name = "zcheapstr"\nversion = "1\.4\.0"/);
});

test('release-bump: 沙盒全量同步双端清单与封版 CHANGELOG，dry-run 零落盘', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-bump-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'native'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src-tauri'), { recursive: true });
  await mkdir(join(dir, 'windows/win-helper'), { recursive: true });
  await mkdir(join(dir, 'assets/screenshots'), { recursive: true });
  await mkdir(join(dir, '.github/ISSUE_TEMPLATE'), { recursive: true });

  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'gravitybox', version: '1.4.0' }, null, 2) + '\n');
  await writeFile(join(dir, 'package-lock.json'), JSON.stringify({ name: 'gravitybox', version: '1.4.0', packages: { '': { version: '1.4.0' } } }, null, 2) + '\n');
  await writeFile(join(dir, 'windows/app/package.json'), JSON.stringify({ name: 'win', version: '1.4.0' }, null, 2) + '\n');
  await writeFile(join(dir, 'windows/app/package-lock.json'), JSON.stringify({ name: 'win', version: '1.4.0', packages: { '': { version: '1.4.0' } } }, null, 2) + '\n');
  await writeFile(join(dir, 'windows/app/src-tauri/tauri.conf.json'), JSON.stringify({ version: '1.4.0' }, null, 2) + '\n');
  await writeFile(join(dir, 'windows/app/src-tauri/Cargo.toml'), '[package]\nname = "gravitybox-desktop"\nversion = "1.4.0"\n');
  await writeFile(join(dir, 'windows/win-helper/Cargo.toml'), '[package]\nname = "gravitybox-win-helper"\nversion = "1.4.0"\n');
  await writeFile(join(dir, 'windows/app/src-tauri/Cargo.lock'), '[[package]]\nname = "gravitybox-desktop"\nversion = "1.4.0"\n\n[[package]]\nname = "zcheapstr"\nversion = "1.4.0"\n');
  await writeFile(join(dir, 'windows/win-helper/Cargo.lock'), '[[package]]\nname = "gravitybox-win-helper"\nversion = "1.4.0"\n');
  await writeFile(join(dir, 'native/AppUpdateManager.swift'), 'return "1.4.0"\nreturn buildStr.isEmpty ? "10400" : buildStr\n');
  await writeFile(join(dir, 'PROJECT.md'), 'GravityBox (`1.4.0`)\n');
  await writeFile(join(dir, 'SECURITY.md'), '| Version | Supported |\n| :--- | :--- |\n| `1.4.x` | :white_check_mark: Supported |\n');
  await writeFile(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n### Added\n- Demo\n\n## [1.4.0] - 2026-12-12\n\n[Unreleased]: https://github.com/Enzoo404/gravitybox/compare/v1.4.0...HEAD\n');

  const dry = await bumpProjectVersion({ root: dir, nextVersion: '1.5.0', dryRun: true, sealChangelog: true, dateIso: '2026-12-20' });
  assert.ok(dry.changedFiles.length >= 10);
  assert.equal(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).version, '1.4.0');

  const applied = await bumpProjectVersion({ root: dir, nextVersion: '1.5.0', dryRun: false, sealChangelog: true, dateIso: '2026-12-20' });
  assert.equal(applied.nextVersion, '1.5.0');
  assert.equal(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).version, '1.5.0');
  assert.equal(JSON.parse(await readFile(join(dir, 'windows/app/src-tauri/tauri.conf.json'), 'utf8')).version, '1.5.0');
  const lockAfter = await readFile(join(dir, 'windows/app/src-tauri/Cargo.lock'), 'utf8');
  assert.match(lockAfter, /name = "gravitybox-desktop"\nversion = "1\.5\.0"/);
  assert.match(lockAfter, /name = "zcheapstr"\nversion = "1\.4\.0"/);
  const changelogAfter = await readFile(join(dir, 'CHANGELOG.md'), 'utf8');
  assert.match(changelogAfter, /## \[1\.5\.0\] - 2026-12-20/);
  assert.match(changelogAfter, /\[Unreleased\]: https:\/\/github\.com\/Enzoo404\/gravitybox\/compare\/v1\.5\.0\.\.\.HEAD/);
  assert.match(changelogAfter, /\[1\.5\.0\]: https:\/\/github\.com\/Enzoo404\/gravitybox\/compare\/v1\.4\.0\.\.\.v1\.5\.0/);
  const secAfter = await readFile(join(dir, 'SECURITY.md'), 'utf8');
  assert.match(secAfter, /\| `1\.5\.x` \| :white_check_mark: Supported/);
  const swiftAfter = await readFile(join(dir, 'native/AppUpdateManager.swift'), 'utf8');
  assert.match(swiftAfter, /return "1\.5\.0"/);
  assert.match(swiftAfter, /return buildStr\.isEmpty \? "10500" : buildStr/);
});

test('release-bump: 关键文件版本锚点失配时立即报错而非静默跳过', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-bump-miss-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'native'), { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'gravitybox', version: '1.4.0' }, null, 2) + '\n');
  await writeFile(join(dir, 'native/AppUpdateManager.swift'), 'return "9.9.9"\n');
  await assert.rejects(
    bumpProjectVersion({ root: dir, nextVersion: '1.5.0', dryRun: true }),
    /AppUpdateManager\.swift/,
  );
});
