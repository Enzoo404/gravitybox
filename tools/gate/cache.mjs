import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { gateCacheDir } from './paths.mjs';

const CACHE_SCHEMA_VERSION = 1;
const SKIPPED_WALK_DIRS = new Set(['.git', 'node_modules', '.cache', 'target', 'build', 'dist', '成品']);

async function walkRelFiles(root, relDir, out) {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return;
  const entries = await readdir(absDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIPPED_WALK_DIRS.has(entry.name)) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await walkRelFiles(root, rel, out);
    } else if (entry.isFile()) {
      out.push(rel.replaceAll('\\', '/'));
    }
  }
}

/**
 * 计算确定性内容寻址哈希（含文件路径 + 字节内容 + 运行时/平台/额外盐值）。
 */
export async function computeGateInputHash(root, { gateId, files = [], dirs = [], extra = {} } = {}) {
  const relSet = new Set();
  for (const file of files) {
    const clean = String(file || '')
      .replaceAll('\\', '/')
      .replace(/^\.\//, '');
    if (clean && existsSync(join(root, clean))) relSet.add(clean);
  }
  for (const dir of dirs) {
    const clean = String(dir || '')
      .replaceAll('\\', '/')
      .replace(/^\.\//, '')
      .replace(/\/$/, '');
    if (!clean) continue;
    const walked = [];
    await walkRelFiles(root, clean, walked);
    for (const item of walked) relSet.add(item);
  }
  const sorted = [...relSet].sort();
  const hash = createHash('sha256');
  hash.update(`schema:${CACHE_SCHEMA_VERSION}\0gate:${gateId}\0`);
  hash.update(`platform:${process.platform}:${process.arch}:node:${process.versions.node}\0`);
  hash.update(`extra:${JSON.stringify(extra)}\0`);
  for (const rel of sorted) {
    const abs = join(root, rel);
    try {
      const content = await readFile(abs);
      hash.update(`file:${rel}\0`).update(content).update('\0');
    } catch {
      hash.update(`missing:${rel}\0`);
    }
  }
  return hash.digest('hex');
}

function cacheEntryPath(root, gateId, inputHash) {
  const safeId = String(gateId).replace(/[^A-Za-z0-9_.-]/g, '_');
  return join(gateCacheDir(root), safeId, `${inputHash}.json`);
}

export async function readGateCache(root, gateId, inputHash) {
  const entryPath = cacheEntryPath(root, gateId, inputHash);
  if (!existsSync(entryPath)) return null;
  try {
    const parsed = JSON.parse(await readFile(entryPath, 'utf8'));
    if (parsed?.schemaVersion !== CACHE_SCHEMA_VERSION || parsed?.inputHash !== inputHash || parsed?.ok !== true) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function writeGateCache(root, gateId, inputHash, { durationMs = 0, summary = '', metadata = {} } = {}) {
  const entryPath = cacheEntryPath(root, gateId, inputHash);
  await mkdir(join(entryPath, '..'), { recursive: true });
  const payload = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    gateId,
    inputHash,
    ok: true,
    durationMs,
    summary,
    metadata,
    at: new Date().toISOString(),
  };
  await writeFile(entryPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return entryPath;
}

export async function pruneGateCache(root, { maxAgeDays = 14 } = {}) {
  const base = gateCacheDir(root);
  if (!existsSync(base)) return { removed: 0 };
  const cutoff = Date.now() - maxAgeDays * 86_400_000;
  let removed = 0;

  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        try {
          const st = await stat(abs);
          if (st.mtimeMs < cutoff) {
            await rm(abs, { force: true });
            removed += 1;
          }
        } catch {
          // ignore race
        }
      }
    }
  }

  await walk(base);
  return { removed, relDir: relative(root, base).replaceAll('\\', '/') };
}
