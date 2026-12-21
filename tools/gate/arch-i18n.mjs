import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function extractPlaceholders(text) {
  if (typeof text !== 'string') return [];
  const found = [];
  for (const m of text.matchAll(
    /\{\{[A-Za-z0-9_.-]+\}\}|\{[A-Za-z0-9_.-]+\}|%(?:\d+\$)?(?:[+-]?0?\d*(?:\.\d+)?)?(?:ll|l)?[@dfsu]/g,
  )) {
    found.push(m[0]);
  }
  return found.sort();
}

function flattenI18nLeaves(node, prefix, out, violations, fileRel) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      flattenI18nLeaves(value, path, out, violations, fileRel);
    } else if (typeof value === 'string') {
      out.set(path, value);
    } else {
      violations.push({
        file: fileRel,
        line: 1,
        message: `i18n 叶子值必须为字符串（${path}）：实际类型 ${Array.isArray(value) ? 'array' : typeof value}`,
      });
    }
  }
}

/**
 * 校验 `assets/i18n/en.json` 与 `assets/i18n/zh-Hans.json` 的递归键集对称性与插值占位符一致性。
 * 排除 `meta` 语种元信息节（语言名称、回退链等按语种不同）。
 */
export function checkI18nParity(rootDir) {
  const enPath = join(rootDir, 'assets', 'i18n', 'en.json');
  const zhPath = join(rootDir, 'assets', 'i18n', 'zh-Hans.json');
  if (!existsSync(enPath) || !existsSync(zhPath)) {
    return { checked: false, violations: [] };
  }
  const violations = [];
  let enObj;
  let zhObj;
  try {
    enObj = JSON.parse(readFileSync(enPath, 'utf8'));
  } catch (e) {
    return {
      checked: true,
      violations: [{ file: 'assets/i18n/en.json', line: 1, message: `en.json 解析失败：${e.message}` }],
    };
  }
  try {
    zhObj = JSON.parse(readFileSync(zhPath, 'utf8'));
  } catch (e) {
    return {
      checked: true,
      violations: [{ file: 'assets/i18n/zh-Hans.json', line: 1, message: `zh-Hans.json 解析失败：${e.message}` }],
    };
  }

  const stripMeta = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'meta') continue;
      out[k] = v;
    }
    return out;
  };

  const enLeaves = new Map();
  const zhLeaves = new Map();
  flattenI18nLeaves(stripMeta(enObj), '', enLeaves, violations, 'assets/i18n/en.json');
  flattenI18nLeaves(stripMeta(zhObj), '', zhLeaves, violations, 'assets/i18n/zh-Hans.json');

  const enKeys = new Set(enLeaves.keys());
  const zhKeys = new Set(zhLeaves.keys());
  for (const k of [...enKeys].sort()) {
    if (!zhKeys.has(k)) {
      violations.push({ file: 'assets/i18n/zh-Hans.json', line: 1, message: `i18n 缺键（zh-Hans.json 缺失）：${k}` });
    }
  }
  for (const k of [...zhKeys].sort()) {
    if (!enKeys.has(k)) {
      violations.push({ file: 'assets/i18n/en.json', line: 1, message: `i18n 缺键（en.json 缺失）：${k}` });
    }
  }
  for (const k of [...enKeys].sort()) {
    if (!zhKeys.has(k)) continue;
    const enPh = extractPlaceholders(enLeaves.get(k));
    const zhPh = extractPlaceholders(zhLeaves.get(k));
    if (enPh.join('|') !== zhPh.join('|')) {
      violations.push({
        file: 'assets/i18n/zh-Hans.json',
        line: 1,
        message: `i18n 占位符不一致（${k}）：en=[${enPh.join(', ')}] ≠ zh-Hans=[${zhPh.join(', ')}]`,
      });
    }
  }
  return { checked: true, keyCount: enKeys.size, enKeys: [...enKeys].sort(), violations };
}

/**
 * 提取源码中的精确字符串字面量与对象属性名，避免裸子串匹配导致短键被同名长键前缀误判为“已引用”。
 */
function extractI18nTokens(sourceCorpus) {
  const literals = new Set();
  const propIdentifiers = new Set();
  for (const m of sourceCorpus.matchAll(/['"`]([A-Za-z0-9_.-]+)['"`]/g)) {
    literals.add(m[1]);
  }
  for (const m of sourceCorpus.matchAll(/(?:\.|[?]\.|[\s,{(\[])([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    propIdentifiers.add(m[1]);
  }
  return { literals, propIdentifiers };
}

/**
 * 校验 `assets/i18n/en.json` 中的叶子键是否被源码引用或命中显式动态前缀 / 平台后缀白名单。
 */
export function checkI18nUnusedKeys(enKeys, sourceCorpus, options = {}) {
  const dynamicPrefixes = options.dynamicPrefixes ?? [];
  const platformSuffixes = options.platformSuffixes ?? ['.win'];
  const allowedKeys = new Set(options.allowedKeys ?? []);
  const { literals, propIdentifiers } = extractI18nTokens(sourceCorpus ?? '');
  const violations = [];

  const isKeyReferenced = (ns, key) => {
    if (literals.has(key)) return true;
    if (ns === 'hud' && propIdentifiers.has(key)) return true;
    return false;
  };

  for (const fullPath of enKeys ?? []) {
    const dotIdx = fullPath.indexOf('.');
    const ns = dotIdx >= 0 ? fullPath.slice(0, dotIdx) : '';
    const key = dotIdx >= 0 ? fullPath.slice(dotIdx + 1) : fullPath;
    if (allowedKeys.has(key) || allowedKeys.has(fullPath)) continue;
    if (dynamicPrefixes.some((prefix) => key.startsWith(prefix) || fullPath.startsWith(prefix))) continue;
    if (isKeyReferenced(ns, key)) continue;
    const matchedSuffix = platformSuffixes.some(
      (suffix) => suffix && key.endsWith(suffix) && isKeyReferenced(ns, key.slice(0, -suffix.length)),
    );
    if (matchedSuffix) continue;
    violations.push({
      file: 'assets/i18n/en.json',
      line: 1,
      key: fullPath,
      message: `i18n 未使用死键：${fullPath}（未在源码中引用，也未命中 i18nDynamicPrefixes/i18nAllowedKeys 白名单）`,
    });
  }
  return violations;
}
