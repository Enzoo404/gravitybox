import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { gateHealthPath } from './paths.mjs';

const MAX_HISTORY = 30;

/**
 * 记录历次门禁运行趋势（耗时、缓存命中率、失败门禁、Flaky 证据），防止门禁随项目演进静默变慢。
 */
export async function recordGateHealth(root, entry) {
  const path = gateHealthPath(root);
  let history = [];
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8'));
      if (Array.isArray(parsed?.runs)) history = parsed.runs;
    } catch {
      history = [];
    }
  }
  history.push({
    at: new Date().toISOString(),
    profile: entry.profile,
    ok: Boolean(entry.ok),
    totalMs: Math.round(entry.totalMs ?? 0),
    cacheHits: Number(entry.cacheHits ?? 0),
    cacheEligible: Number(entry.cacheEligible ?? 0),
    failedIds: Array.isArray(entry.failedIds) ? entry.failedIds : [],
    flakyEvidence: Array.isArray(entry.flakyEvidence) ? entry.flakyEvidence : [],
  });
  if (history.length > MAX_HISTORY) {
    history = history.slice(-MAX_HISTORY);
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ schemaVersion: 1, runs: history }, null, 2)}\n`, 'utf8');
  return history;
}
