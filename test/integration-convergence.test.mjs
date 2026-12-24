import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('1.3.0 集成收口: usage-types.ts 与 model-normalization.ts 思考档位正则统一从 model-identity.ts 单一事实源导入（零重复）', async () => {
  const [usageTypes, modelNorm] = await Promise.all([
    readFile(join(root, 'src/usage-types.ts'), 'utf8'),
    readFile(join(root, 'src/usage/model-normalization.ts'), 'utf8'),
  ]);
  for (const [label, src] of [['usage-types.ts', usageTypes], ['model-normalization.ts', modelNorm]]) {
    assert.doesNotMatch(src, /const\s+THINKING_EFFORT_SUFFIX_TOKENS\s*=/, `${label} 不得再本地定义 THINKING_EFFORT_SUFFIX_TOKENS`);
    assert.doesNotMatch(src, /xhigh\|xlow/, `${label} 不得残留思考档位 token 字面量`);
    assert.doesNotMatch(src, /extra\[\\s-\]\*high/, `${label} 不得残留展示档位正则字面量`);
  }
  for (const name of ['THINKING_EFFORT_SUFFIX_RE', 'TIERED_OR_THINKING_EFFORT_SUFFIX_RE', 'stripDisplayEffortSuffix']) {
    assert.match(modelNorm, new RegExp(`\\b${name}\\b[\\s\\S]*from '\\.\\./model-identity\\.js'`), `${name} 必须从 model-identity.js 导入`);
  }
});

test('1.3.0 集成收口: model-identity 单一事实源覆盖长后缀优先与 tiered 组合', async () => {
  const mi = await import('../dist/model-identity.js');
  const strip = id => id.replace(mi.TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '');
  assert.equal(strip('gemini-3-pro-tiered-xhigh'), 'gemini-3-pro');
  assert.equal(strip('claude-opus-4-5-extra-high'), 'claude-opus-4-5');
  assert.equal(strip('gemini-2-5-flash-thinking-low'), 'gemini-2-5-flash');
  assert.equal('gemini-3-pro-max'.replace(mi.THINKING_EFFORT_SUFFIX_RE, ''), 'gemini-3-pro');
  const paren = new RegExp(`\\s*[（(]\\s*(?:${mi.THINKING_EFFORT_DISPLAY_TOKENS})\\s*[）)]\\s*$`, 'i');
  for (const label of ['Gemini 3 Pro (XHigh)', 'Gemini 3 Pro (extra high)', 'Gemini 3 Pro（Extra_Low）', 'Gemini 3 Pro (xhigh)']) {
    assert.equal(label.replace(paren, ''), 'Gemini 3 Pro', label);
  }
});

test('1.3.0 集成收口: macOS / Windows / 后端字面量 i18n Key 引用 100% 可在双语包中解析（零缺失引用）', async () => {
  const { readdir } = await import('node:fs/promises');
  const [en, zh] = await Promise.all([
    readFile(join(root, 'assets/i18n/en.json'), 'utf8').then(JSON.parse),
    readFile(join(root, 'assets/i18n/zh-Hans.json'), 'utf8').then(JSON.parse),
  ]);
  async function walk(dir, exts) {
    const out = [];
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (['node_modules', 'dist', 'target', '.vite'].includes(entry.name)) continue;
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) out.push(...await walk(rel, exts));
      else if (exts.some(ext => entry.name.endsWith(ext))) out.push(rel);
    }
    return out;
  }
  const has = (pack, key, sections) => sections.some(sec => Object.hasOwn(pack[sec] || {}, key));
  const targets = [
    { dir: 'native', exts: ['.swift'], re: /L10n\.t\("([A-Za-z0-9_]+\.[A-Za-z0-9_.]+)"/g, sections: ['app', 'backend'] },
    { dir: 'windows/app/src', exts: ['.ts', '.tsx'], re: /\bt\(\s*['"]([A-Za-z0-9_]+\.[A-Za-z0-9_.]+)['"]/g, sections: ['app', 'backend'] },
    { dir: 'src', exts: ['.ts'], re: /\bbt\(\s*['"]([A-Za-z0-9_]+\.[A-Za-z0-9_.]+)['"]/g, sections: ['backend', 'app'] },
  ];
  const missing = [];
  let checked = 0;
  for (const { dir, exts, re, sections } of targets) {
    for (const file of await walk(dir, exts)) {
      const text = await readFile(join(root, file), 'utf8');
      for (const match of text.matchAll(re)) {
        checked += 1;
        const key = match[1];
        if (!has(en, key, sections) || !has(zh, key, sections)) missing.push(`${file}: ${key}`);
      }
    }
  }
  assert.ok(checked > 2000, `应扫描到足量字面量 Key 引用（实际 ${checked}）`);
  assert.deepEqual([...new Set(missing)], [], '存在未在 en/zh-Hans 双语包中定义的字面量 i18n Key');
});
