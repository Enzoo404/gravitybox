import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  lintReleaseNotes,
  parseSha256Sidecar,
  parseTag,
  renderReleaseNotes,
  verifyWindowsAssets,
  windowsAssetNames,
} from '../tools/release-prepare.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);

test('parseTag 只接受 vX.Y.Z', () => {
  assert.equal(parseTag('v1.4.1'), '1.4.1');
  assert.throws(() => parseTag('1.4.1'));
  assert.throws(() => parseTag('v1.4'));
  assert.throws(() => parseTag('v1.4.1-rc1'));
});

test('parseSha256Sidecar 校验格式与文件名', () => {
  assert.equal(parseSha256Sidecar(`${A.toUpperCase()}  x.zip\n`, 'x.zip'), A);
  assert.equal(parseSha256Sidecar(`${A}  *x.zip`, 'x.zip'), A);
  assert.throws(() => parseSha256Sidecar(`${A}  other.zip`, 'x.zip'), /不匹配/);
  assert.throws(() => parseSha256Sidecar('not-a-hash x.zip', 'x.zip'), /无效/);
});

test('verifyWindowsAssets 检出缺失与哈希不一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-rel-'));
  try {
    const v = '9.9.9';
    const [zip, zipSum, exe, exeSum, manifest] = windowsAssetNames(v);
    assert.throws(() => verifyWindowsAssets(dir, v), /缺少产物/);
    writeFileSync(join(dir, zip), 'zip-bytes');
    writeFileSync(join(dir, exe), 'exe-bytes');
    writeFileSync(join(dir, manifest), '{}');
    writeFileSync(join(dir, zipSum), `${sha('zip-bytes')}  ${zip}\n`);
    writeFileSync(join(dir, exeSum), `${sha('exe-bytes')}  ${exe}\n`);
    assert.deepEqual(verifyWindowsAssets(dir, v), { zip: sha('zip-bytes'), exe: sha('exe-bytes') });
    writeFileSync(join(dir, exeSum), `${A}  ${exe}\n`);
    assert.throws(() => verifyWindowsAssets(dir, v), /SHA-256 不一致/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderReleaseNotes 填入真实 SHA 与版本，并保留占位符', () => {
  const notes = renderReleaseNotes({ version: '1.4.1', repo: 'Enzoo404/gravitybox', prevTag: 'v1.4.0', dmgSha: A, zipSha: B, exeSha: C });
  for (const s of [A, B, C]) assert.ok(notes.includes(s));
  assert.ok(notes.includes('GravityBox-1.4.1-arm64.dmg'));
  assert.ok(notes.includes('compare/v1.4.0...v1.4.1'));
  assert.ok(notes.includes('TODO(release-notes)'));
});

test('lintReleaseNotes：未填占位符报错，填好后通过', () => {
  const ctx = { version: '1.4.1', shas: { dmg: A, zip: B, exe: C } };
  const skeleton = renderReleaseNotes({ version: '1.4.1', repo: 'Enzoo404/gravitybox', prevTag: 'v1.4.0', dmgSha: A, zipSha: B, exeSha: C });
  assert.ok(lintReleaseNotes(skeleton, ctx).some((p) => p.includes('TODO(release-notes)')));

  const filled = skeleton
    .replace(/<!-- TODO\(release-notes\): English[^>]*-->/, '- Added a thing')
    .replace(/<!-- TODO\(release-notes\): 中文[^>]*-->/, '- 新增某功能')
    .replace(/- <!-- TODO\(release-notes\): short English bullet -->/, '- Added a thing')
    .replace(/- <!-- TODO\(release-notes\): 简短中文要点 -->/, '- 新增某功能');
  assert.deepEqual(lintReleaseNotes(filled, ctx), []);
});

test('lintReleaseNotes：英文部分提及词典/汉化会报错，中文折叠区不受限', () => {
  const ctx = { version: '1.4.1', shas: { dmg: A, zip: B, exe: C } };
  const base = renderReleaseNotes({ version: '1.4.1', repo: 'Enzoo404/gravitybox', prevTag: 'v1.4.0', dmgSha: A, zipSha: B, exeSha: C })
    .replace(/<!-- TODO\(release-notes\): English[^>]*-->/, '- Added a thing')
    .replace(/<!-- TODO\(release-notes\): 中文[^>]*-->/, '- 新增词典热同步优化')
    .replace(/- <!-- TODO\(release-notes\): short English bullet -->/, '- Added a thing')
    .replace(/- <!-- TODO\(release-notes\): 简短中文要点 -->/, '- 新增某功能');
  assert.deepEqual(lintReleaseNotes(base, ctx), []);
  const leaked = base.replace('- Added a thing', '- Improved dictionary hot sync');
  assert.ok(lintReleaseNotes(leaked, ctx).some((p) => p.includes('英文部分')));
});

test('lintReleaseNotes：缺少 SHA 或更新弹窗块时报错', () => {
  const ctx = { version: '1.4.1', shas: { dmg: A, zip: B, exe: C } };
  const problems = lintReleaseNotes('GravityBox-1.4.1-arm64.dmg only', ctx);
  assert.ok(problems.some((p) => p.includes('dmg')));
  assert.ok(problems.some((p) => p.includes('app-update-en')));
  assert.ok(problems.some((p) => p.includes('app-update-zh')));
});
