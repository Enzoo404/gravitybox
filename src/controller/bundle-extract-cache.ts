import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ExtractedString, extractUiStrings } from '../bundle.js';
import { atomicJson } from '../files.js';

export const BUNDLE_EXTRACT_CACHE_VERSION = 1;
const MAX_CACHED_BUNDLES = 4;
const SHA256_RE = /^[0-9a-f]{64}$/;

interface CachedBundleEntry {
  sha: string;
  updatedAt: number;
  extracted: ExtractedString[];
}

interface BundleExtractCacheFile {
  version: number;
  entries: CachedBundleEntry[];
}

function cacheFilePath(stateDir: string): string {
  return join(stateDir, 'cache', 'bundle-extract-v1.json');
}

function isValidExtractedString(item: unknown): item is ExtractedString {
  if (!item || typeof item !== 'object') return false;
  const rec = item as Record<string, unknown>;
  return (
    typeof rec.text === 'string' &&
    typeof rec.count === 'number' &&
    Number.isFinite(rec.count) &&
    rec.count > 0 &&
    Array.isArray(rec.kinds) &&
    rec.kinds.every((k) => typeof k === 'string')
  );
}

function parseCacheEntries(raw: unknown): CachedBundleEntry[] {
  if (!raw || typeof raw !== 'object') return [];
  const rec = raw as Record<string, unknown>;
  if (rec.version !== BUNDLE_EXTRACT_CACHE_VERSION || !Array.isArray(rec.entries)) return [];
  const valid: CachedBundleEntry[] = [];
  for (const item of rec.entries) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.sha === 'string' &&
      SHA256_RE.test(entry.sha) &&
      typeof entry.updatedAt === 'number' &&
      Number.isFinite(entry.updatedAt) &&
      Array.isArray(entry.extracted) &&
      entry.extracted.every(isValidExtractedString)
    ) {
      valid.push({
        sha: entry.sha,
        updatedAt: entry.updatedAt,
        extracted: entry.extracted,
      });
    }
  }
  return valid;
}

export async function readCachedBundleExtraction(
  stateDir: string | undefined,
  sha: string,
): Promise<ExtractedString[] | undefined> {
  if (!stateDir || !SHA256_RE.test(sha)) return undefined;
  try {
    const raw = JSON.parse(await readFile(cacheFilePath(stateDir), 'utf8')) as unknown;
    const entries = parseCacheEntries(raw);
    return entries.find((e) => e.sha === sha)?.extracted;
  } catch {
    return undefined;
  }
}

export async function writeCachedBundleExtraction(
  stateDir: string | undefined,
  sha: string,
  extracted: ExtractedString[],
): Promise<void> {
  if (!stateDir || !SHA256_RE.test(sha)) return;
  try {
    let entries: CachedBundleEntry[] = [];
    try {
      const existing = JSON.parse(await readFile(cacheFilePath(stateDir), 'utf8')) as unknown;
      entries = parseCacheEntries(existing).filter((e) => e.sha !== sha);
    } catch {
      entries = [];
    }
    entries.unshift({ sha, updatedAt: Date.now(), extracted });
    const payload: BundleExtractCacheFile = {
      version: BUNDLE_EXTRACT_CACHE_VERSION,
      entries: entries.slice(0, MAX_CACHED_BUNDLES),
    };
    await atomicJson(cacheFilePath(stateDir), payload);
  } catch {
    // Cache persistence is best-effort and must never fail background bundle inspection.
  }
}

export async function resolveBaseExtractedStrings(
  stateDir: string | undefined,
  sha: string,
  source: string,
  extractor: (src: string, opts?: { includeJsxRuntime?: boolean }) => ExtractedString[] = extractUiStrings,
): Promise<ExtractedString[]> {
  const cached = await readCachedBundleExtraction(stateDir, sha);
  if (cached) return cached;
  const extracted = extractor(source, { includeJsxRuntime: true });
  await writeCachedBundleExtraction(stateDir, sha, extracted);
  return extracted;
}
