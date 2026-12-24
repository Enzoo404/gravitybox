import { withProcessLease } from './process-lock.js';
import { readFile, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicJson } from './files.js';
import { SUPPORTED_BUNDLES, normalizeText as normalize } from './bundle.js';
import { bt } from './i18n.js';
import { parseAppVersionRank } from './semver.js';
import { atomicRenameWithRetry } from './platform/index.js';

/**
 * 层内加载顺序决定覆盖关系，不能靠文件名字典序：`2.24.0.json` 会排在 `base.json` 前面，
 * 结果版本层反被基础层覆盖（实测如此）。这里显式定义优先级：
 *   base.json 最先（最低）→ `<版本号>.json` 按版本号升序 → 其他杂项文件最后（最高）
 */
function layerRank(name: string): [number, number[], string] {
  if (name === '个人覆盖.json') return [3, [], name];
  if (name.toLowerCase() === 'base.json') return [0, [], name];
  const version = name.match(/^(\d+(?:\.\d+)*)\.json$/);
  if (version) {
    const rank = parseAppVersionRank(version[1]!);
    if (rank) return [1, rank, name];
  }
  return [2, [], name];
}

export function compareLayers(a: string, b: string): number {
  const [ra, va, na] = layerRank(a);
  const [rb, vb, nb] = layerRank(b);
  if (ra !== rb) return ra - rb;
  for (let i = 0; i < Math.max(va.length, vb.length); i += 1) {
    const diff = (va[i] ?? 0) - (vb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return na.localeCompare(nb);
}

const PLACEHOLDER_TOKEN_RE = /\{\{?[a-zA-Z0-9_.-]+\}?\}|\$\{[^}]+\}|\$\d+|%(?:\d+\$)?[sdifu]/g;
const placeholderSignature = (s: string): string =>
  (s.includes('{') || s.includes('$') || s.includes('%'))
    ? (s.match(PLACEHOLDER_TOKEN_RE)?.sort().join('|') ?? '')
    : '';

export function validateEntries(data: unknown, file = bt('dictionary.default_file_label')): Record<string, string> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(bt('dictionary.err.must_be_object', { file }));
  const entries: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(data)) {
    if (typeof value !== 'string') throw new Error(bt('dictionary.err.non_string_value', { file }));
    const normalized = normalize(key);
    if (!normalized || normalized.length > 2000 || value.length > 4000 || normalized === '__proto__' || normalized === 'constructor' || normalized === 'prototype') {
      throw new Error(bt('dictionary.err.invalid_entry', { file }));
    }
    if (Object.hasOwn(entries, normalized)) throw new Error(bt('dictionary.err.duplicate_normalized', { file }));
    if (placeholderSignature(key) !== placeholderSignature(value)) throw new Error(bt('dictionary.err.placeholder_mismatch', { file }));
    entries[normalized] = value;
  }
  return entries;
}

const LEGACY_LAYER_FILE = /^增量补全-(\d+\.\d+\.\d+)\.json$/;

/**
 * 合并历史碎片层到统一增量层。
 *
 * 只压平“受支持版本”的碎片层。未知/未来版本的专用译文保留在原文件（加载器会按 targetVersion 过滤），
 * 避免把只对某个新版本有效的译文推广成全版本生效。非版本名（如 `增量补全-legacy.json`）仍按原行为合并。
 * 默认受支持版本取自 `SUPPORTED_BUNDLES`，测试/迁移工具可用 `supportedVersions` 覆盖。
 */
export async function migrateLegacyIncrementalDictionaries(userDir: string, options: { supportedVersions?: Iterable<string> } = {}): Promise<void> {
  return withProcessLease(join(userDir, 'incremental-write.lock'), () => migrateLegacyLocked(userDir, options));
}

async function migrateLegacyLocked(userDir: string, options: { supportedVersions?: Iterable<string> }): Promise<void> {
  try {
    const supported = new Set(options.supportedVersions ?? SUPPORTED_BUNDLES.keys());
    const files = await readdir(userDir);
    const legacyFiles = files
      .filter(f => /^增量补全-.+\.json$/.test(f) && !f.endsWith('.quarantine') && !f.includes('.migrated') && f !== '增量补全-fixture.json')
      .filter(file => {
        const version = file.match(LEGACY_LAYER_FILE)?.[1];
        return !version || supported.has(version);
      });
    if (!legacyFiles.length) return;
    const unifiedPath = join(userDir, '增量补全.json');
    let combined: Record<string, string> = {};
    try {
      const existingRaw = await readFile(unifiedPath, 'utf8');
      try {
        combined = validateEntries(JSON.parse(existingRaw), bt('dictionary.label.existing_incremental'));
      } catch {
        // 现有统一词典损坏：绝不能退回空对象后覆盖原文件！必须保留原件，停止自动合并，避免丢失原内容
        return;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return;
      }
      combined = {};
    }

    const successfullyValidatedFiles: string[] = [];
    for (const file of legacyFiles.sort(compareLayers)) {
      try {
        const raw = await readFile(join(userDir, file), 'utf8');
        const data = JSON.parse(raw);
        const validated = validateEntries(data, file);
        for (const [k, v] of Object.entries(validated)) {
          if (!Object.hasOwn(combined, k)) combined[k] = v;
        }
        successfullyValidatedFiles.push(file);
      } catch {
        // 输入损坏时保留原文件，绝不加入成功迁移列表，不删除、不重命名
      }
    }

    if (!successfullyValidatedFiles.length) {
      // 没有任一成功解析的旧文件，不作任何写盘或文件变动，原文件完整保留
      return;
    }

    const sorted = Object.fromEntries(Object.entries(combined).sort(([a], [b]) => a.localeCompare(b)));
    validateEntries(sorted);
    const expectedDigest = createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
    await atomicJson(unifiedPath, sorted);
    const checkBack = validateEntries(JSON.parse(await readFile(unifiedPath, 'utf8')), bt('dictionary.label.write_check'));
    const actualDigest = createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(checkBack).sort(([a], [b]) => a.localeCompare(b))))).digest('hex');
    if (Object.keys(checkBack).length < Object.keys(sorted).length || actualDigest !== expectedDigest) {
      throw new Error(bt('dictionary.err.migration_mismatch'));
    }

    // 成功迁移的旧文件：保留在可恢复的 .migrated 备份中，若已存在同名恢复副本则使用唯一后缀禁止覆盖
    for (const file of successfullyValidatedFiles) {
      try {
        const defaultBackup = join(userDir, `${file}.migrated`);
        const exists = await lstat(defaultBackup).then(() => true).catch(() => false);
        const targetBackup = exists
          ? join(userDir, `${file}.migrated.${Date.now()}-${randomUUID().slice(0, 8)}`)
          : defaultBackup;
        await atomicRenameWithRetry(join(userDir, file), targetBackup);
      } catch {}
    }
  } catch {}
}

export const INCREMENTAL_DICTIONARY_FILE = '增量补全.json';
export const incrementalDictionaryPath = (userDir: string) => join(userDir, INCREMENTAL_DICTIONARY_FILE);
