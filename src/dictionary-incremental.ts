import { withProcessLease } from './process-lock.js';
import { mkdir, readFile, readdir, lstat } from 'node:fs/promises';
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

/* ------------------------------------------------------------------ 增量补全层：按 key / 按批次删除与撤销 */

export const INCREMENTAL_DICTIONARY_FILE = '增量补全.json';
export const incrementalDictionaryPath = (userDir: string) => join(userDir, INCREMENTAL_DICTIONARY_FILE);
const textDigest = (text: string) => createHash('sha256').update(text).digest('hex');
const sortedEntries = (entries: Record<string, string>) => Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
const serialized = (entries: Record<string, string>) => JSON.stringify(sortedEntries(entries), null, 2) + '\n';

/** 删除前的撤销快照；`batchId` 供按补译批次追溯。 */
export type IncrementalSnapshot = {
  schema: 1;
  at: string;
  batchId?: string;
  file: string;
  removed: Record<string, string>;
};

export type IncrementalRemovalOptions = {
  /** 删除前写撤销快照的路径；提供后可用 restoreIncrementalSnapshot 撤销。 */
  snapshotPath?: string;
  /** CAS：当前增量文件原文的 sha256（来自 readIncrementalEntries）；不一致说明已被其他位置/批次修改，拒绝删除。 */
  expectedDigest?: string;
  /** 补译批次标识，写入撤销快照。 */
  batchId?: string;
  /** 只计算结果，不写盘。 */
  dryRun?: boolean;
};

export type IncrementalRemoval = {
  ok: true;
  file: string;
  /** 实际删除的增量词条（规范化后的键）。 */
  removed: string[];
  /** 请求删除但增量层本来就不存在的键（幂等，不算失败）。 */
  missing: string[];
  /** 删除后增量层剩余条数。 */
  remaining: number;
  /** 将写入（dryRun 下为预期写入）文件的 sha256，可作为下一次 expectedDigest。 */
  digest: string;
  dryRun: boolean;
  snapshot?: { path: string; batchId?: string };
};

export type IncrementalBatch = { id?: string; keys: string[] };

type IncrementalState = { raw: string; entries: Record<string, string>; digest: string };

async function readIncremental(userDir: string): Promise<IncrementalState | undefined> {
  const file = incrementalDictionaryPath(userDir);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let entries: Record<string, string>;
  try {
    entries = validateEntries(JSON.parse(raw), INCREMENTAL_DICTIONARY_FILE);
  } catch (error) {
    // 损坏时只读不写：调用方必须能知道“无法安全删除”，又不能让操作覆盖原文件
    throw new Error(bt('dictionary.err.incremental_parse', { file: INCREMENTAL_DICTIONARY_FILE, error: (error as Error).message }));
  }
  return { raw, entries, digest: textDigest(raw) };
}

/**
 * 读取增量层当前词条与原文摘要。`digest` 可作为删除/撤销时的 CAS 期望值，避免覆盖并发写入。
 * 文件不存在时返回空的 entries 与空文本摘要（幂等删除场景）。
 */
export async function readIncrementalEntries(userDir: string): Promise<{ entries: Record<string, string>; digest: string; exists: boolean }> {
  const current = await readIncremental(userDir);
  return current
    ? { entries: { ...current.entries }, digest: current.digest, exists: true }
    : { entries: Object.create(null) as Record<string, string>, digest: textDigest(''), exists: false };
}

/**
 * 从增量补译层删除指定词条。这是“错误自动译文只能覆盖不能删”问题的存储 API：
 * 按 key 删除、按批次（传一组 key + batchId）删除、dryRun 预览、expectedDigest CAS、删除前撤销快照。
 * 写入使用原子写 + 写后核对；增量层损坏时抛错且不触碰原文件。
 */
export async function removeIncrementalEntries(userDir: string, keys: string[], options: IncrementalRemovalOptions = {}): Promise<IncrementalRemoval> {
  if (!Array.isArray(keys) || !keys.length) throw new Error(bt('dictionary.err.remove_need_one'));
  if (keys.length > 1000) throw new Error(bt('dictionary.err.remove_max'));
  const targets = [...new Set(keys.map(key => {
    if (typeof key !== 'string' || !key.trim()) throw new Error(bt('dictionary.err.remove_empty_key'));
    return normalize(key);
  }))];
  const execute = async (): Promise<IncrementalRemoval> => {
    const file = incrementalDictionaryPath(userDir);
    const current = await readIncremental(userDir);
    if (options.expectedDigest !== undefined) {
      const currentDigest = current?.digest ?? textDigest('');
      if (options.expectedDigest !== currentDigest) throw new Error(bt('dictionary.err.incremental_modified'));
    }
    const entries: Record<string, string> = current ? { ...current.entries } : (Object.create(null) as Record<string, string>);
    const removed: string[] = [];
    const missing: string[] = [];
    const removedEntries: Record<string, string> = Object.create(null);
    for (const key of targets) {
      if (!Object.hasOwn(entries, key)) { missing.push(key); continue; }
      removedEntries[key] = entries[key]!;
      delete entries[key];
      removed.push(key);
    }
    const digest = textDigest(serialized(entries));
    const write = !options.dryRun && removed.length > 0;
    if (write && options.snapshotPath) {
      const snapshot: IncrementalSnapshot = { schema: 1, at: new Date().toISOString(), ...(options.batchId ? { batchId: options.batchId } : {}), file, removed: removedEntries };
      await atomicJson(options.snapshotPath, snapshot);
    }
    if (write) {
      await atomicJson(file, sortedEntries(entries));
      const writtenRaw = await readFile(file, 'utf8');
      let checkBack: Record<string, string>;
      try {
        checkBack = validateEntries(JSON.parse(writtenRaw), bt('dictionary.label.incremental_write_check'));
      } catch (error) {
        throw new Error(bt('dictionary.err.write_check_failed', { error: (error as Error).message }));
      }
      if (Object.keys(checkBack).length !== Object.keys(entries).length || textDigest(writtenRaw) !== digest) {
        throw new Error(bt('dictionary.err.write_mismatch'));
      }
      for (const key of removed) if (Object.hasOwn(checkBack, key)) throw new Error(bt('dictionary.err.still_present', { key }));
    }
    return {
      ok: true,
      file,
      removed,
      missing,
      remaining: Object.keys(entries).length,
      digest,
      dryRun: !!options.dryRun,
      ...(write && options.snapshotPath ? { snapshot: { path: options.snapshotPath, ...(options.batchId ? { batchId: options.batchId } : {}) } } : {}),
    };
  };
  const dirExists = await lstat(userDir).then(st => st.isDirectory()).catch(() => false);
  if (!dirExists) return execute();
  return withProcessLease(join(userDir, 'incremental-write.lock'), execute);
}

/** 按补译批次删除：批次 = 一组 key + 可选批次标识，等价于带 batchId 的 removeIncrementalEntries。 */
export async function removeIncrementalBatch(userDir: string, batch: IncrementalBatch, options: Omit<IncrementalRemovalOptions, 'batchId'> = {}): Promise<IncrementalRemoval> {
  if (!batch || !Array.isArray(batch.keys)) throw new Error(bt('dictionary.err.batch_keys_required'));
  return removeIncrementalEntries(userDir, batch.keys, { ...options, ...(batch.id ? { batchId: batch.id } : {}) });
}

/**
 * 用撤销快照恢复被删除的增量词条。默认覆盖同键现值；`overwriteExisting:false` 时保留现值并报告 skipped。
 * 返回 restored/skipped/remaining，便于 UI 或运维核对。
 */
export async function restoreIncrementalSnapshot(
  userDir: string,
  snapshotPath: string,
  options: { overwriteExisting?: boolean } = {}
): Promise<{ restored: string[]; skipped: string[]; remaining: number }> {
  let snapshot: IncrementalSnapshot;
  try {
    const parsed = JSON.parse(await readFile(snapshotPath, 'utf8')) as Partial<IncrementalSnapshot>;
    if (!parsed || parsed.schema !== 1 || !parsed.removed || typeof parsed.removed !== 'object' || Array.isArray(parsed.removed)) throw new Error(bt('dictionary.err.missing_schema_removed'));
    snapshot = parsed as IncrementalSnapshot;
  } catch (error) {
    throw new Error(bt('dictionary.err.undo_invalid', { error: (error as Error).message }));
  }
  const incoming = validateEntries(snapshot.removed, bt('dictionary.label.undo_snapshot'));
  await mkdir(userDir, { recursive: true, mode: 0o700 });
  return withProcessLease(join(userDir, 'incremental-write.lock'), async () => {
    const current = await readIncremental(userDir);
    const entries: Record<string, string> = current ? { ...current.entries } : (Object.create(null) as Record<string, string>);
    const restored: string[] = [];
    const skipped: string[] = [];
    for (const [key, value] of Object.entries(incoming)) {
      if (Object.hasOwn(entries, key) && entries[key] !== value && options.overwriteExisting === false) { skipped.push(key); continue; }
      entries[key] = value;
      restored.push(key);
    }
    if (restored.length) {
      await atomicJson(incrementalDictionaryPath(userDir), sortedEntries(entries));
      const writtenRaw = await readFile(incrementalDictionaryPath(userDir), 'utf8');
      const checkBack = validateEntries(JSON.parse(writtenRaw), bt('dictionary.label.undo_check'));
      if (Object.keys(checkBack).length !== Object.keys(entries).length || textDigest(writtenRaw) !== textDigest(serialized(entries))) {
        throw new Error(bt('dictionary.err.undo_write_mismatch'));
      }
    }
    return { restored: restored.sort(), skipped: skipped.sort(), remaining: Object.keys(entries).length };
  });
}
