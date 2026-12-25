/**
 * 受支持官方正式版 Antigravity 应用版本单一真源。
 *
 * 历史来源：原 `src/bundle.ts`（`81e532e~1`）收录的 `2.23.0`–`2.43.0` 加上 `81e532e` 同步适配的 `2.43.1`。
 * 供 `tools/release-scope.mjs`、`tools/package-mac.mjs`、`tools/package-win.mjs`、`tools/check-docs.mjs` 共用。
 */

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

export const SUPPORTED_APP_VERSIONS = Object.freeze([
  '2.23.0',
  '2.23.1',
  '2.24.0',
  '2.26.0',
  '2.27.0',
  '2.28.0',
  '2.29.0',
  '2.29.1',
  '2.30.0',
  '2.31.0',
  '2.31.2',
  '2.32.1',
  '2.32.2',
  '2.33.0',
  '2.34.0',
  '2.35.2',
  '2.36.0',
  '2.38.0',
  '2.40.0',
  '2.41.1',
  '2.41.2',
  '2.42.0',
  '2.43.0',
  '2.43.1',
]);

export const MIN_SUPPORTED_APP_VERSION = SUPPORTED_APP_VERSIONS[0];
export const LATEST_SUPPORTED_APP_VERSION = SUPPORTED_APP_VERSIONS[SUPPORTED_APP_VERSIONS.length - 1];

/** 兼容旧调用方按 `SUPPORTED_BUNDLES` 读取受支持版本列表的导出别名。 */
export const SUPPORTED_BUNDLES = SUPPORTED_APP_VERSIONS;

function compareSemver(left, right) {
  const a = String(left).split('.').map(Number);
  const b = String(right).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return String(left).localeCompare(String(right));
}

/**
 * 纯静态解析 `tools/lib/supported-versions.mjs` 中的 `SUPPORTED_APP_VERSIONS` 列表。
 * 供 `tools/check-docs.mjs` 在任意 `--root` 目录下 fail-closed 校验版本真源，避免动态导入缓存污染。
 */
export function parseSupportedAppVersionsSource(sourceText) {
  if (typeof sourceText !== 'string' || !sourceText.trim()) return null;
  const blockMatch =
    /export\s+const\s+SUPPORTED_APP_VERSIONS\s*=\s*(?:Object\.freeze\s*\(\s*)?\[([\s\S]*?)\]\s*\)?\s*;?/.exec(
      sourceText,
    );
  if (!blockMatch) return null;
  const rawItems = [...blockMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1].trim());
  if (rawItems.length === 0) return null;
  for (const item of rawItems) {
    if (!SEMVER_RE.test(item)) return null;
  }
  const unique = [...new Set(rawItems)].sort(compareSemver);
  if (unique.length !== rawItems.length) return null;
  return {
    versions: unique,
    minVersion: unique[0],
    latestVersion: unique[unique.length - 1],
  };
}
