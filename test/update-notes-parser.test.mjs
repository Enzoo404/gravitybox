import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { MAX_RELEASE_CHANGELOG_CHARS, truncateReleaseChangelog } from '../dist/release-update-checker.js';

async function loadFormatReleaseNoteLines() {
  const src = await readFile(new URL('../windows/app/src/lib/starPrompt.ts', import.meta.url), 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const modUrl = `data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`;
  const mod = await import(modUrl);
  return mod.formatReleaseNoteLines;
}

test('v1.3.2 Windows formatReleaseNoteLines: 优先按语言读取隐藏注释块，无块时剥离 HTML 与子级安装段落', async () => {
  const formatReleaseNoteLines = await loadFormatReleaseNoteLines();

  const bilingualBody = [
    '> **100% local** · [Homepage](https://example.invalid)',
    '',
    '<table>',
    '  <tr><td><picture><img src="https://example.invalid/hero.png" /></picture></td></tr>',
    '</table>',
    '',
    '## Highlights',
    '- Generic English fallback bullet with [Link](https://example.invalid)',
    '',
    '## Installation & Checksums',
    '### macOS (Primary)',
    '- Should never leak into popup',
    '### Windows x64 (Preview)',
    '- Scoop install line should never leak',
    '',
    '<details>',
    '<summary>简体中文版本说明</summary>',
    '',
    '### 核心新特性',
    '- 折叠区中文回退要点',
    '',
    '### 安装与校验',
    '- 不应出现的安装命令',
    '</details>',
    '',
    '<!-- app-update-en',
    '- Refined frosted glass UI',
    '- Event-driven millisecond HUD updates',
    '-->',
    '<!-- app-update-zh',
    '- 优化双端磨砂玻璃界面',
    '- 升级 HUD 为事件驱动毫秒级刷新',
    '-->',
  ].join('\n');

  const enItems = formatReleaseNoteLines(bilingualBody, '• fallback', 'en');
  assert.deepEqual(enItems, [
    { bullet: true, text: 'Refined frosted glass UI' },
    { bullet: true, text: 'Event-driven millisecond HUD updates' },
  ]);

  const zhItems = formatReleaseNoteLines(bilingualBody, '• fallback', 'zh-Hans');
  assert.deepEqual(zhItems, [
    { bullet: true, text: '优化双端磨砂玻璃界面' },
    { bullet: true, text: '升级 HUD 为事件驱动毫秒级刷新' },
  ]);

  const withoutComments = bilingualBody.split('<!-- app-update-en')[0];
  const enGeneric = formatReleaseNoteLines(withoutComments, '• fallback', 'en');
  assert.deepEqual(enGeneric, [
    { bullet: true, text: 'Generic English fallback bullet with Link' },
  ]);

  const zhGeneric = formatReleaseNoteLines(withoutComments, '• fallback', 'zh-Hans');
  assert.deepEqual(zhGeneric, [
    { bullet: true, text: '折叠区中文回退要点' },
  ]);

  // 英文界面在只有中文注释块时绝不泄露中文
  const zhCommentOnly = '## Highlights\n- Pure English item\n<!-- app-update-zh\n- 仅中文要点\n-->';
  const enNoLeak = formatReleaseNoteLines(zhCommentOnly, '• fallback', 'en');
  assert.deepEqual(enNoLeak, [{ bullet: true, text: 'Pure English item' }]);

  // 校验截断上限与 12 条上限
  const manyLines = '<!-- app-update-en\n' + Array.from({ length: 16 }, (_, i) => `- Item ${i + 1}`).join('\n') + '\n-->';
  const capped = formatReleaseNoteLines(manyLines, '• fallback', 'en');
  assert.equal(capped.length, 12);
  assert.equal(capped[0].text, 'Item 1');
  assert.equal(capped[11].text, 'Item 12');

  const { truncateReleaseChangelog, MAX_RELEASE_CHANGELOG_CHARS } = await import(
    new URL('../dist/release-update-checker.js', import.meta.url).href
  );
  assert.equal(MAX_RELEASE_CHANGELOG_CHARS, 32_768);

  // 超长正文截断时，必须完整保留文末双语注释块且总长不超限
  const hugePrefix = '## Notes\n' + 'Long release explanation paragraph.\n'.repeat(1100);
  const oversizedBody = `${hugePrefix}\n${bilingualBody}`;
  assert.ok(oversizedBody.length > MAX_RELEASE_CHANGELOG_CHARS);
  const truncated = truncateReleaseChangelog(oversizedBody, MAX_RELEASE_CHANGELOG_CHARS);
  assert.ok(truncated.length <= MAX_RELEASE_CHANGELOG_CHARS);
  assert.deepEqual(formatReleaseNoteLines(truncated, '• fallback', 'en'), [
    { bullet: true, text: 'Refined frosted glass UI' },
    { bullet: true, text: 'Event-driven millisecond HUD updates' },
  ]);
  assert.deepEqual(formatReleaseNoteLines(truncated, '• fallback', 'zh-Hans'), [
    { bullet: true, text: '优化双端磨砂玻璃界面' },
    { bullet: true, text: '升级 HUD 为事件驱动毫秒级刷新' },
  ]);

  // 仅有中文注释块的超长正文，英文界面依然绝不回退或泄露中文
  const oversizedZhOnly = `${hugePrefix}\n## Highlights\n- Safe English bullet\n<!-- app-update-zh\n- 仅中文要点\n-->`;
  const truncatedZhOnly = truncateReleaseChangelog(oversizedZhOnly, MAX_RELEASE_CHANGELOG_CHARS);
  assert.ok(truncatedZhOnly.length <= MAX_RELEASE_CHANGELOG_CHARS);
  assert.ok(truncatedZhOnly.includes('app-update-zh'));
  const enOversizedFallback = formatReleaseNoteLines(truncatedZhOnly, '• fallback', 'en');
  assert.ok(enOversizedFallback.length > 0);
  assert.ok(enOversizedFallback.every((item) => !/[\u4e00-\u9fff]/.test(item.text)));

  // P2 Unicode 代理对边界：🚀 落在截断边界前、中、后三个位置均不得产出孤立代理项
  const blocks = '<!-- app-update-en\n- Safe rocket\n-->\n<!-- app-update-zh\n- 安全发布\n-->';
  const budget = 128;
  const headBudget = budget - (`\n${blocks}`).length;
  for (const offset of [-1, 0, 1]) {
    const padLen = Math.max(0, headBudget - 1 + offset);
    const bodyWithEmoji = `${'a'.repeat(padLen)}🚀${'b'.repeat(40)}\n${blocks}`;
    const sliced = truncateReleaseChangelog(bodyWithEmoji, budget);
    assert.ok(sliced.length <= budget);
    assert.equal(sliced.isWellFormed(), true, `offset=${offset}: 截断结果不得含孤立 UTF-16 代理项`);
    assert.equal(JSON.parse(JSON.stringify(sliced)), sliced);
    assert.equal(Buffer.from(sliced, 'utf8').toString('utf8'), sliced);
    assert.deepEqual(formatReleaseNoteLines(sliced, '• fallback', 'en'), [{ bullet: true, text: 'Safe rocket' }]);
    assert.deepEqual(formatReleaseNoteLines(sliced, '• fallback', 'zh-Hans'), [{ bullet: true, text: '安全发布' }]);
  }
  // 无注释块直接截断时同样不得切开代理对
  const plainEmoji = `${'x'.repeat(15)}🚀${'y'.repeat(20)}`;
  const slicedPlain = truncateReleaseChangelog(plainEmoji, 16);
  assert.equal(slicedPlain.isWellFormed(), true);
  assert.equal(slicedPlain, 'x'.repeat(15));
});

test('Windows 更新弹窗契约：手动检查直达弹窗、静默检查不弹窗且弹窗内无 Star CTA', async () => {
  const ctxSrc = (
    await Promise.all([
      readFile(new URL('../windows/app/src/context/AppContext.tsx', import.meta.url), 'utf8'),
      readFile(new URL('../windows/app/src/context/useReleaseUpdater.ts', import.meta.url), 'utf8'),
    ])
  ).join('\n');
  assert.match(ctxSrc, /if\s*\(!opts\?\.silent\s*&&\s*hasApplicableWindowsUpdate\)\s*\{\s*setUpdateModalOpen\(true\);/);

  const mainWinSrc = await readFile(new URL('../windows/app/src/windows/MainWindow.tsx', import.meta.url), 'utf8');
  assert.equal(mainWinSrc.includes('update.sheet.star_cta'), false, 'Windows 更新弹窗内不应保留 Star CTA');
  assert.equal(mainWinSrc.includes('showModalStar'), false, 'Windows 更新弹窗内不应保留 showModalStar 状态');
});

test('BD-06: truncateReleaseChangelog preserves trailing-space tags and picks final bilingual blocks', () => {
  const filler = 'A'.repeat(MAX_RELEASE_CHANGELOG_CHARS + 500);
  const trailingSpaceBody = `${filler}\n<!-- app-update-en \t\n- Real EN note\n-->\n<!-- app-update-zh  \n- 真实中文更新说明\n-->`;
  const truncatedSpace = truncateReleaseChangelog(trailingSpaceBody);
  assert.ok(truncatedSpace.includes('Real EN note'));
  assert.ok(truncatedSpace.includes('真实中文更新说明'));

  const duplicatedBody = `Example: <!-- app-update-en\n- Example only\n-->\n${filler}\n<!-- app-update-en\n- Real EN release note\n-->\n<!-- app-update-zh\n- 真实中文要点\n-->`;
  const truncatedDup = truncateReleaseChangelog(duplicatedBody);
  assert.ok(truncatedDup.includes('Real EN release note'));
  assert.ok(truncatedDup.includes('真实中文要点'));
});
