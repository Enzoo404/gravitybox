import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script, runInNewContext } from 'node:vm';

/**
 * 由 runtime/ 合并生成到 dist/ 的产物（无 src/*.ts 对应）。
 * tools/clean-dist.mjs 必须保留这些文件，不能当作孤儿删除。
 */
export const GENERATED_DIST_FILES = ['engine.js', 'hud-runtime.js'];

const ENGINE_MODULE_FILES = [
  'engine-protection-rules.js',
  'engine-protection-evaluator.js',
  'engine-template-rules-core.js',
  'engine-template-rules-legacy.js',
  'engine-template-rules-recent.js',
  'engine-template-rules.js',
  'engine-translation-core.js',
  'engine-inline-groups.js',
  'engine-ui-helpers.js',
  'engine-audit-collect.js',
  'engine-scheduler.js',
];

const HUD_RUNTIME_FILES = [
  'hud-i18n.js',
  'hud-dom-selectors.js',
  'hud-color-theme.js',
  'hud-format.js',
  'hud-clock.js',
  'hud-templates.js',
  'hud-bootstrap.js',
  'hud-styles-bar.js',
  'hud-styles-popover.js',
  'hud-styles.js',
  'hud-popover.js',
  'hud-instance-state.js',
  'hud-instance-render.js',
  'hud-instance-events.js',
  'hud-instance.js',
  'hud-dom-probe.js',
  'hud-dom-activity-probe.js',
  'hud-manager-observers.js',
  'hud-manager.js',
];

/**
 * 将支持 Node.js ESM import 的 runtime/hud-*.js 转换为可在 CDP Isolated World 经典脚本上下文直接执行的 IIFE
 */
function stripEsmForClassicRuntime(code) {
  return code
    .replace(/^\s*import\s+[^;]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s+(?=(?:async\s+function|const|let|var|function|class)\s+)/gm, '')
    .replace(/^\s*export\s*\{[^}]*\}(?:\s*from\s*['"][^'"]+['"])?;?\s*$/gm, '');
}

async function loadAndSyncHudI18n(rawHudI18nSource) {
  const normalizedSource = rawHudI18nSource.replace(/\r\n/g, '\n');
  const [zhJsonRaw, enJsonRaw] = await Promise.all([
    readFile(new URL('../assets/i18n/zh-Hans.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/i18n/en.json', import.meta.url), 'utf8'),
  ]);
  const jsonHud = {
    'zh-Hans': JSON.parse(zhJsonRaw)?.hud ?? {},
    en: JSON.parse(enJsonRaw)?.hud ?? {},
  };
  const sandbox = {};
  const evalCode = stripEsmForClassicRuntime(normalizedSource).replace(
    /\bconst\s+(HUD_FALLBACK_LOCALE|HUD_I18N)\b/g,
    'var $1'
  );
  runInNewContext(evalCode, sandbox, { filename: 'hud-i18n-sync-check.js' });
  const runtimeHud = sandbox.HUD_I18N ?? {};
  for (const locale of ['zh-Hans', 'en']) {
    const expected = jsonHud[locale];
    const actual = runtimeHud[locale] ?? {};
    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(actual).sort();
    if (
      expectedKeys.length === 0 ||
      expectedKeys.length !== actualKeys.length ||
      expectedKeys.some((key, index) => key !== actualKeys[index] || expected[key] !== actual[key])
    ) {
      throw new Error(
        `runtime/hud-i18n.js (${locale}) 与 assets/i18n/${locale}.json#hud 不一致，请先同步双源 HUD 词条`
      );
    }
  }
  const hudLiteral = JSON.stringify(jsonHud, null, 2);
  const replaced = normalizedSource.replace(
    /export\s+const\s+HUD_I18N\s*=\s*\{[\s\S]*?\n\};/,
    `export const HUD_I18N = ${hudLiteral};`
  );
  if (!replaced.includes(hudLiteral)) {
    throw new Error('未能在 runtime/hud-i18n.js 中定位 HUD_I18N 注入点');
  }
  return replaced;
}

export async function copyRuntime(distUrl = new URL('../dist/', import.meta.url)) {
  const [engineModuleSources, engineMainSource, deepScanSource] = await Promise.all([
    Promise.all(
      ENGINE_MODULE_FILES.map(async (name) =>
        stripEsmForClassicRuntime(await readFile(new URL('../runtime/' + name, import.meta.url), 'utf8'))
      )
    ),
    readFile(new URL('../runtime/engine.js', import.meta.url), 'utf8'),
    readFile(new URL('../runtime/deep-scan.js', import.meta.url), 'utf8'),
  ]);
  const hudSources = await Promise.all(
    HUD_RUNTIME_FILES.map(async (name) => {
      const raw = await readFile(new URL('../runtime/' + name, import.meta.url), 'utf8');
      const synced = name === 'hud-i18n.js' ? await loadAndSyncHudI18n(raw) : raw;
      return stripEsmForClassicRuntime(synced);
    })
  );
  const [regexSafetySource, formatSource] = await Promise.all([
    readFile(new URL('regex-safety.js', distUrl), 'utf8').then(stripEsmForClassicRuntime),
    readFile(new URL('metric-format.js', distUrl), 'utf8').then(stripEsmForClassicRuntime),
  ]);
  const engineBundle = `(function bootstrapGravityBoxEngineBundle() {\n'use strict';\n${regexSafetySource}\n${engineModuleSources.join('\n')}\n${engineMainSource}\n})();\n${deepScanSource}`;
  const hudBundle = `(function bootstrapGravityBoxHud() {\n'use strict';\n${formatSource}\n${hudSources.join('\n')}\n})();`;
  new Script(engineBundle, { filename: 'GravityBox-engine.js' });
  new Script(hudBundle, { filename: 'GravityBox-hud-runtime.js' });
  await Promise.all([
    writeFile(new URL('engine.js', distUrl), engineBundle),
    writeFile(new URL('hud-runtime.js', distUrl), hudBundle),
  ]);
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  if (process.platform === 'win32') {
    return resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
  }
  return import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isDirectEntry()) await copyRuntime();
