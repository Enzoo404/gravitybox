import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lintReleaseNotes,
  parsePrepareCliOptions,
  parseTag,
  renderReleaseNotes,
} from '../tools/release-prepare.mjs';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);

test('parseTag 只接受不含前导零的 vX.Y.Z', () => {
  assert.equal(parseTag('v1.4.1'), '1.4.1');
  assert.equal(parseTag('v0.1.0'), '0.1.0');
  assert.throws(() => parseTag('1.4.1'));
  assert.throws(() => parseTag('v1.4'));
  assert.throws(() => parseTag('v1.4.1-rc1'));
  assert.throws(() => parseTag('v01.4.1'));
  assert.throws(() => parseTag('v1.04.1'));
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

test('parsePrepareCliOptions 校验缺失选项值、非法 --prev 与已移除/未知选项', () => {
  assert.deepEqual(parsePrepareCliOptions(['--dir', 'out', '--prev', 'v1.4.0']), {
    dir: 'out',
    prev: 'v1.4.0',
  });
  assert.throws(() => parsePrepareCliOptions(['--dir']), /缺少参数值/);
  assert.throws(() => parsePrepareCliOptions(['--prev', '--dir']), /缺少参数值/);
  assert.throws(() => parsePrepareCliOptions(['--prev', 'v01.4.0']), /标签格式/);
  assert.throws(() => parsePrepareCliOptions(['--win-run-id', '123']), /未知选项/);
  assert.throws(() => parsePrepareCliOptions(['--dry-run']), /未知选项/);
  assert.throws(() => parsePrepareCliOptions(['--bogus']), /未知选项/);
});
