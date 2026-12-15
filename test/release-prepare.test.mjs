import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  lintReleaseNotes,
  parsePrepareCliOptions,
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
const COMMIT = '1'.repeat(40);

test('parseTag 只接受不含前导零的 vX.Y.Z', () => {
  assert.equal(parseTag('v1.4.1'), '1.4.1');
  assert.equal(parseTag('v0.1.0'), '0.1.0');
  assert.throws(() => parseTag('1.4.1'));
  assert.throws(() => parseTag('v1.4'));
  assert.throws(() => parseTag('v1.4.1-rc1'));
  assert.throws(() => parseTag('v01.4.1'));
  assert.throws(() => parseTag('v1.04.1'));
});

test('parseSha256Sidecar 严格校验单行、格式与纯文件名', () => {
  assert.equal(parseSha256Sidecar(`${A.toUpperCase()}  x.zip\n`, 'x.zip'), A);
  assert.equal(parseSha256Sidecar(`${A}  *x.zip`, 'x.zip'), A);
  assert.throws(() => parseSha256Sidecar(`${A}  other.zip`, 'x.zip'), /不符/);
  assert.throws(() => parseSha256Sidecar(`${A}  sub/x.zip`, 'x.zip'), /不符|路径/);
  assert.throws(() => parseSha256Sidecar(`${A}  x.zip\n${B}  y.zip\n`, 'x.zip'), /只有一行/);
  assert.throws(() => parseSha256Sidecar(`${A}\n`, 'x.zip'), /格式无效/);
  assert.throws(() => parseSha256Sidecar('not-a-hash x.zip', 'x.zip'), /格式无效/);
});

test('verifyWindowsAssets 检出缺失、哈希不一致与 release-manifest-win 异常', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-rel-'));
  try {
    const v = '9.9.9';
    const [zip, zipSum, exe, exeSum, manifest] = windowsAssetNames(v);
    const zipSha = sha('zip-bytes');
    const exeSha = sha('exe-bytes');
    const validManifest = {
      schema: 1,
      version: v,
      arch: 'x64',
      commit: COMMIT,
      sourceDigest: A,
      windowsDigest: B,
      assets: {
        zip: { name: zip, sha256: zipSha },
        installer: { name: exe, sha256: exeSha },
      },
      smokeTest: {
        executed: true,
        zipSmokePassed: true,
        installerSmokePassed: true,
        peArchVerified: true,
        zipSha256: zipSha,
        installerSha256: exeSha,
      },
    };
    assert.throws(() => verifyWindowsAssets(dir, v), /缺少产物/);
    writeFileSync(join(dir, zip), 'zip-bytes');
    writeFileSync(join(dir, exe), 'exe-bytes');
    writeFileSync(join(dir, manifest), JSON.stringify(validManifest));
    writeFileSync(join(dir, zipSum), `${zipSha}  ${zip}\n`);
    writeFileSync(join(dir, exeSum), `${exeSha}  ${exe}\n`);
    assert.deepEqual(verifyWindowsAssets(dir, v, { expectedCommit: COMMIT }), { zip: zipSha, exe: exeSha });
    assert.throws(() => verifyWindowsAssets(dir, v, { expectedCommit: '2'.repeat(40) }), /构建提交/);
    writeFileSync(join(dir, manifest), JSON.stringify({ ...validManifest, arch: 'arm64' }));
    assert.throws(() => verifyWindowsAssets(dir, v), /架构必须为 x64/);
    writeFileSync(join(dir, manifest), JSON.stringify({ ...validManifest, sourceDigest: 'bad' }));
    assert.throws(() => verifyWindowsAssets(dir, v), /sourceDigest/);
    writeFileSync(join(dir, manifest), JSON.stringify({ ...validManifest, windowsDigest: 'bad' }));
    assert.throws(() => verifyWindowsAssets(dir, v), /windowsDigest/);
    writeFileSync(join(dir, manifest), JSON.stringify({ ...validManifest, smokeTest: { ...validManifest.smokeTest, peArchVerified: false } }));
    assert.throws(() => verifyWindowsAssets(dir, v), /PE 架构校验/);
    writeFileSync(join(dir, manifest), JSON.stringify({ ...validManifest, smokeTest: { ...validManifest.smokeTest, zipSha256: C } }));
    assert.throws(() => verifyWindowsAssets(dir, v), /smokeTest\.zipSha256/);
    writeFileSync(join(dir, manifest), JSON.stringify({ ...validManifest, smokeTest: { ...validManifest.smokeTest, installerSha256: C } }));
    assert.throws(() => verifyWindowsAssets(dir, v), /smokeTest\.installerSha256/);
    writeFileSync(join(dir, manifest), JSON.stringify({ ...validManifest, smokeTest: { ...validManifest.smokeTest, installerSmokePassed: false } }));
    assert.throws(() => verifyWindowsAssets(dir, v), /冒烟通过证据/);
    writeFileSync(join(dir, manifest), JSON.stringify(validManifest));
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
  assert.ok(notes.includes('GravityBox-1.4.1-win-x64.zip'));
  assert.ok(notes.includes('GravityBox-1.4.1-win-x64-setup.exe'));
  assert.ok(notes.includes('compare/v1.4.0...v1.4.1'));
  assert.ok(notes.includes('TODO(release-notes)'));
});

test('lintReleaseNotes：未填占位符报错，填好后（含 CRLF）通过', () => {
  const ctx = { version: '1.4.1', shas: { dmg: A, zip: B, exe: C } };
  const skeleton = renderReleaseNotes({ version: '1.4.1', repo: 'Enzoo404/gravitybox', prevTag: 'v1.4.0', dmgSha: A, zipSha: B, exeSha: C });
  assert.ok(lintReleaseNotes(skeleton, ctx).some((p) => p.includes('TODO(release-notes)')));

  const filled = skeleton
    .replace(/<!-- TODO\(release-notes\): English[^>]*-->/, '- Added a thing')
    .replace(/<!-- TODO\(release-notes\): 中文[^>]*-->/, '- 新增某功能')
    .replace(/- <!-- TODO\(release-notes\): short English bullet -->/, '- Added a thing')
    .replace(/- <!-- TODO\(release-notes\): 简短中文要点 -->/, '- 新增某功能');
  assert.deepEqual(lintReleaseNotes(filled, ctx), []);
  // R-09: Windows CRLF line endings must pass cleanly
  assert.deepEqual(lintReleaseNotes(filled.replace(/\n/g, '\r\n'), ctx), []);
});

test('lintReleaseNotes：英文部分与英文折叠块提及禁用词、或英文更新块含 CJK 均报错，中文折叠区不受限', () => {
  const ctx = { version: '1.4.1', shas: { dmg: A, zip: B, exe: C } };
  const base = renderReleaseNotes({ version: '1.4.1', repo: 'Enzoo404/gravitybox', prevTag: 'v1.4.0', dmgSha: A, zipSha: B, exeSha: C })
    .replace(/<!-- TODO\(release-notes\): English[^>]*-->/, '- Added a thing')
    .replace(/<!-- TODO\(release-notes\): 中文[^>]*-->/, '- 新增词典热同步优化')
    .replace(/- <!-- TODO\(release-notes\): short English bullet -->/, '- Added a thing')
    .replace(/- <!-- TODO\(release-notes\): 简短中文要点 -->/, '- 新增某功能');
  assert.deepEqual(lintReleaseNotes(base, ctx), []);
  const leaked = base.replace('- Added a thing', '- Improved dictionary hot sync');
  assert.ok(lintReleaseNotes(leaked, ctx).some((p) => p.includes('英文部分')));

  // R-09: English <details> before Chinese <details> must not bypass English isolation or leak Chinese block
  const withEnDetailsOk = base.replace('## What\'s New\n', '## What\'s New\n\n<details><summary>More English Details</summary>\n\n- Extra safe note\n\n</details>\n');
  assert.deepEqual(lintReleaseNotes(withEnDetailsOk, ctx), []);
  const withEnDetailsLeak = withEnDetailsOk.replace('- Extra safe note', '- Improved localization dictionary');
  assert.ok(lintReleaseNotes(withEnDetailsLeak, ctx).some((p) => p.includes('英文部分')));

  // R-09: CJK inside <!-- app-update-en --> must fail
  const enBlockCjk = base.replace('<!-- app-update-en\n- Added a thing', '<!-- app-update-en\n- Added 某功能');
  assert.ok(lintReleaseNotes(enBlockCjk, ctx).some((p) => p.includes('CJK')));

  // T3-09: Nested <details> inside Chinese block must not truncate outer block and cause false-positive English leak
  const nestedZh = base.replace(
    '- 新增词典热同步优化',
    '- 新增词典热同步优化\n\n<details><summary>更多细节</summary>\n\n- 汉化词典明细\n\n</details>',
  );
  assert.deepEqual(lintReleaseNotes(nestedZh, ctx), []);

  // T3-09: Exceeding 12 bullets in update blocks must fail
  const thirteen = Array.from({ length: 13 }, (_, i) => `- Item ${i + 1}`).join('\n');
  const tooManyEn = base.replace('<!-- app-update-en\n- Added a thing', `<!-- app-update-en\n${thirteen}`);
  assert.ok(lintReleaseNotes(tooManyEn, ctx).some((p) => p.includes('上限')));

  // Exceeding 32,768 chars total must fail to prevent silent release-notes truncation
  const oversized = `${'Extra detail line.\n'.repeat(1800)}\n${base}`;
  assert.ok(oversized.length > 32_768);
  assert.ok(lintReleaseNotes(oversized, ctx).some((p) => p.includes('总长度超过上限')));
});

test('lintReleaseNotes：缺少 SHA、Windows 文件名或更新弹窗块时报错', () => {
  const ctx = { version: '1.4.1', shas: { dmg: A, zip: B, exe: C } };
  const problems = lintReleaseNotes('GravityBox-1.4.1-arm64.dmg only', ctx);
  assert.ok(problems.some((p) => p.includes('dmg')));
  assert.ok(problems.some((p) => p.includes('Windows ZIP')));
  assert.ok(problems.some((p) => p.includes('Windows 安装器')));
  assert.ok(problems.some((p) => p.includes('app-update-en')));
  assert.ok(problems.some((p) => p.includes('app-update-zh')));
});

test('parsePrepareCliOptions 校验缺失选项值、非法 --prev 与未知选项', () => {
  assert.deepEqual(parsePrepareCliOptions(['--dir', 'out', '--prev', 'v1.4.0', '--win-run-id', '123', '--dry-run']), {
    dir: 'out',
    prev: 'v1.4.0',
    winRunId: '123',
    dryRun: true,
  });
  assert.throws(() => parsePrepareCliOptions(['--dir']), /缺少参数值/);
  assert.throws(() => parsePrepareCliOptions(['--prev', '--dry-run']), /缺少参数值/);
  assert.throws(() => parsePrepareCliOptions(['--prev', 'v01.4.0']), /标签格式/);
  assert.throws(() => parsePrepareCliOptions(['--bogus']), /未知选项/);
});
