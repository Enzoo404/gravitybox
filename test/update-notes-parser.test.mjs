import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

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

  const checkerSrc = await readFile(new URL('../src/release-update-checker.ts', import.meta.url), 'utf8');
  assert.match(checkerSrc, /rawChangelog\.slice\(0,\s*32_768\)/);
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
