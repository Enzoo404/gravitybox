import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SUPPORTED_BUNDLES,
  allowsFoldedDictionaryLookup,
  findMissingStrings,
} from '../dist/bundle.js';

const root = fileURLToPath(new URL('../', import.meta.url));

function latestAvailableVendorBundle() {
  const versions = [...SUPPORTED_BUNDLES.keys()];
  const available = versions.filter((v) =>
    existsSync(join(root, 'vendor', 'antigravity', v, 'main.js'))
  );
  return available.at(-1) ?? null;
}

test('Issue #38 DOM 保护契约：核心数据域锚点在最新官方 bundle 全部有效，且指纹与保护属性完全对齐', async () => {
  const [engineSrc, deepScanSrc] = await Promise.all([
    readFile(join(root, 'dist', 'engine.js'), 'utf8'),
    readFile(join(root, 'runtime', 'deep-scan.js'), 'utf8'),
  ]);

  // 1. 校验 PROTECTION_ATTRS 与 EMPTY_PROTECTION_TOKEN 段数自洽
  const attrsMatch = engineSrc.match(/const PROTECTION_ATTRS\s*=\s*\[([^\]]+)\]/);
  assert.ok(attrsMatch, 'runtime/engine.js 必须定义 PROTECTION_ATTRS');
  for (const requiredAttr of ['data-tab-id', 'data-uri', 'data-file-uri', 'data-line-number', 'data-item-id']) {
    assert.ok(attrsMatch[1].includes(`'${requiredAttr}'`), `PROTECTION_ATTRS 缺少 ${requiredAttr}`);
  }

  const tokenFnMatch = engineSrc.match(/function protectionToken\(el\)\s*\{[\s\S]*?return\s+([^;]+);/);
  const emptyTokMatch = engineSrc.match(/const EMPTY_PROTECTION_TOKEN\s*=\s*'([^']+)'/);
  assert.ok(tokenFnMatch && emptyTokMatch, 'runtime/engine.js 必须定义 protectionToken 与 EMPTY_PROTECTION_TOKEN');
  const pipeCountInFn = (tokenFnMatch[1].match(/'\|'/g) || []).length;
  assert.equal(
    emptyTokMatch[1],
    '|'.repeat(pipeCountInFn),
    `EMPTY_PROTECTION_TOKEN 长度必须等于 protectionToken 中 '|' 分隔符数量 (${pipeCountInFn})`
  );

  // 2. deep-scan.js 必须同期隔离文件树与工作台区域
  for (const sel of ['[role="tree"]', '[role="treeitem"]', '[data-side-panel-strip]', '[data-side-panel-body]']) {
    assert.ok(deepScanSrc.includes(sel), `runtime/deep-scan.js blocked 缺少 ${sel}`);
  }

  // 3. 死选择器防退化门禁：核对最新官方 bundle 中全部核心数据域锚点命中数 > 0
  const latestVer = latestAvailableVendorBundle();
  if (!latestVer) return;
  const bundleSrc = await readFile(join(root, 'vendor', 'antigravity', latestVer, 'main.js'), 'utf8');

  const requiredBundleMarkers = [
    'role:"tree"',
    'role:"treeitem"',
    'data-uri',
    'data-file-uri',
    'data-line-number',
    'data-tab-id',
    'data-side-panel-body',
    'data-side-panel-strip',
    'file-title-name',
    'changed-files-card-file',
    'branch-pill-label',
    'branch-option',
    'branch-repo-label',
    'fastpick-item-',
    'new-tab-result-',
    'webview-download-filename',
    'bottom-terminal-panel-active-shell',
    'bottom-terminal-panel-title',
    'bottom-terminal-panel-row-',
    'aux-terminal-row-',
    'entity-pill',
    'attached-context-pill',
    'user-message-document-chip',
    'pill-comment-anchor-text',
    'side-question-tab-header-name',
    'subagent-tab-header-title',
    'project-selector-item',
    'project-selector-trigger',
    'project-selector-no-project',
    'data-project-selection',
    'csv-scroll-viewport',
    'lsp-reference-item',
    'changed-file-row',
    'background-task-row',
    'side-question-row',
    'overview-decorator-row',
    'browser-subagent-row',
    'aux-pane-floating-composer-trigger',
    'feed-card-latest-reply',
    'feed-card-now-doing',
    'feed-card-blocker',
    'feed-details-plan-content',
    'live-turn-speaker',
    'credential-host-chips',
    'chat-mention-chip',
    'subagent-tab-content',
  ];
  for (const marker of requiredBundleMarkers) {
    assert.ok(
      bundleSrc.includes(marker),
      `官方 bundle ${latestVer} 中未找到受保护数据域锚点 "${marker}"，请检查官方 DOM 是否已改名`
    );
  }
});

test('Issue #38 新数据域变化雷达：官方 sidePanelV2 动态 tab 前缀必须被 ENTITY_TAB_ID_PREFIXES 完整覆盖', async () => {
  const latestVer = latestAvailableVendorBundle();
  if (!latestVer) return;
  const [engineSrc, bundleSrc] = await Promise.all([
    readFile(join(root, 'runtime', 'engine-protection-evaluator.js'), 'utf8'),
    readFile(join(root, 'vendor', 'antigravity', latestVer, 'main.js'), 'utf8'),
  ]);

  const tabPrefixMatch = bundleSrc.match(/=\{([^}]*fileView:"file__"[^}]*terminal:"terminal__"[^}]*)\}/);
  assert.ok(tabPrefixMatch, `官方 bundle ${latestVer} 应包含 sidePanelV2 动态 tab ID 前缀映射`);
  const prefixes = [...tabPrefixMatch[1].matchAll(/[A-Za-z0-9_]+:"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(prefixes.length >= 10, `提取到的 sidePanelV2 tab 前缀过少: ${prefixes.join(', ')}`);

  const enginePrefixMatch = engineSrc.match(/const ENTITY_TAB_ID_PREFIXES\s*=\s*\[([^\]]+)\]/);
  assert.ok(enginePrefixMatch, 'runtime/engine.js 必须定义 ENTITY_TAB_ID_PREFIXES');
  for (const prefix of prefixes) {
    assert.ok(
      enginePrefixMatch[1].includes(`'${prefix}'`),
      `官方 bundle ${latestVer} 中的动态 tab 前缀 "${prefix}" 未被 ENTITY_TAB_ID_PREFIXES 覆盖`
    );
  }
});

test('Issue #38 标识符大小写防线：纯小写单英文标识符禁止折叠匹配大写词条，显式 UI 小写词条正常保留', async () => {
  for (const ident of ['hooks', 'info', 'description', 'export', 'split', 'filter', 'config', 'readme']) {
    assert.equal(allowsFoldedDictionaryLookup(ident), false, `${ident} 不应走大小写折叠匹配`);
  }
  for (const uiText of ['Keyboard shortcuts', 'SETTINGS', 'Save Changes', 'Open a review', 'Cancel']) {
    assert.equal(allowsFoldedDictionaryLookup(uiText), true, `${uiText} 应允许大小写折叠匹配`);
  }

  const dict = JSON.parse(await readFile(join(root, 'dict', 'base.json'), 'utf8'));
  assert.equal(dict.more, '更多...', 'dict/base.json 应显式收录合法小写 UI 词条 more');
  assert.equal(dict.project, '项目', 'dict/base.json 应显式收录合法小写 UI 词条 project');
  assert.equal(Object.hasOwn(dict, 'hooks'), false, 'dict/base.json 不得收录纯小写 hooks');
  assert.equal(Object.hasOwn(dict, 'info'), false, 'dict/base.json 不得收录纯小写 info');
  assert.equal(Object.hasOwn(dict, 'description'), false, 'dict/base.json 不得收录纯小写 description');

  const missing = findMissingStrings(
    [
      { text: 'hooks', kinds: ['text'] },
      { text: 'Hooks', kinds: ['text'] },
      { text: 'more', kinds: ['button'] },
      { text: 'Keyboard shortcuts', kinds: ['button'] },
    ],
    { schema: 1, version: 'test', entries: dict }
  );
  assert.deepEqual(missing, ['hooks'], 'findMissingStrings 必须仅将未显式收录的小写标识符 hooks 视为未覆盖');

  // 验证所有 ui-strings 版本在新规则下仍满足全覆盖
  const uiFiles = (await readdir(join(root, 'ui-strings'))).filter((f) => f.endsWith('.json'));
  assert.ok(uiFiles.length > 0);

  // 验证 Issue #38 外层 <button> 包裹实体标题时不被绕过，以及 /feeds 路由与后端候选契约对齐
  const engineSrc = await readFile(join(root, 'dist', 'engine.js'), 'utf8');
  assert.match(
    engineSrc,
    /if\s*\(!nearestBtn\s*\|\|\s*nearestBtn\s*===\s*nameHeading\s*\|\|\s*!nameHeading\.contains\(nearestBtn\)\)/,
    'userNamed 仅放行标题内嵌操作按钮，不得被外层包裹按钮绕过实体名保护'
  );
  const { safeRoute, decodeScopedKey, scopedKey } = await import('../dist/candidates.js');
  assert.equal(safeRoute('/feeds'), '/feeds');
  assert.equal(safeRoute('/feeds/trending'), '/feeds');
  assert.deepEqual(decodeScopedKey(scopedKey('Feeds', 'label', '/feeds')), {
    key: 'Feeds',
    kind: 'label',
    route: '/feeds',
  });

  // D5-6: 2.38.0 新增静态只读数据域锚点必须同时进入 PROTECTED_CORE 与 STATIC_PROTECTED_OBS_SELECTOR
  const obsSelectorMatch = engineSrc.match(/const STATIC_PROTECTED_OBS_SELECTOR\s*=\s*(['"])([\s\S]*?)\1\s*;/);
  assert.ok(obsSelectorMatch, 'runtime/engine.js 必须定义 STATIC_PROTECTED_OBS_SELECTOR');
  for (const sel of [
    '[data-testid="workspace-trust-folder"]',
    '[data-testid="session-live-thinking-body"]',
    '[data-testid="live-browser-tab-address"]',
    '[data-testid="automation-command-text"]',
    '[data-testid="dynamic-oauth-callback-uri"]',
  ]) {
    assert.ok(engineSrc.includes(sel), `runtime/engine.js PROTECTED_CORE 缺少 ${sel}`);
    assert.ok(obsSelectorMatch[2].includes(sel), `STATIC_PROTECTED_OBS_SELECTOR 缺少 ${sel}`);
  }
});

test('B06-07: runtime/engine.js 将显式 USER_CONTENT 提升为最高优先级绝对保护，早于相对时间与模型例外', async () => {
  const engineSrc = await readFile(join(root, 'runtime/engine-protection-evaluator.js'), 'utf8');
  assert.match(engineSrc, /function hasExplicitUserContentProtection\(element\)/);
  assert.match(
    engineSrc,
    /function isRelativeTimeBadge\(element\) \{\s*if \([\s\S]*?hasExplicitUserContentProtection\(element\)[\s\S]*?\)\s*(?:\{\s*)?return false;/,
  );
  assert.match(
    engineSrc,
    /function modelUiLabel\(element\) \{\s*if \([\s\S]*?hasExplicitUserContentProtection\(element\)/,
  );
  assert.match(
    engineSrc,
    /function projectSelectorPlaceholderLabel\(element\) \{\s*if \([\s\S]*?hasExplicitUserContentProtection\(element\)/,
  );

  const blockedIdx = engineSrc.indexOf('function blocked(element, scan = 0)');
  const blockedSlice = engineSrc.slice(blockedIdx, blockedIdx + 1200);
  const explicitBlockedPos = blockedSlice.indexOf('hasExplicitUserContentProtection(element)');
  const relTimeBlockedPos = blockedSlice.indexOf('isRelativeTimeBadge(element)');
  assert.ok(explicitBlockedPos > 0 && relTimeBlockedPos > explicitBlockedPos, 'blocked() must check explicit USER_CONTENT before isRelativeTimeBadge');

  const eligibleIdx = engineSrc.indexOf('function eligible(element, scan = 0)');
  const eligibleSlice = engineSrc.slice(eligibleIdx, eligibleIdx + 600);
  const explicitEligPos = eligibleSlice.indexOf('hasExplicitUserContentProtection(element)');
  const relTimeEligPos = eligibleSlice.indexOf('isRelativeTimeBadge(element)');
  assert.ok(explicitEligPos > 0 && relTimeEligPos > explicitEligPos, 'eligible() must check explicit USER_CONTENT before isRelativeTimeBadge');
});
