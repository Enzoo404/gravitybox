import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { UsageLedger } from '../../dist/usage-ledger.js';
import { createSandbox } from './sandbox.mjs';

/**
 * Create an isolated UsageLedger bound to a sandbox with LIFO cleanup
 * (always closes SQLite/worker handles before removing temp files).
 */
export async function createTestLedger(t, opts = {}) {
  const closeTimeoutMs = opts.closeTimeoutMs ?? 2000;
  let sandbox = null;
  let dir;
  if (opts.stateDir) {
    dir = opts.stateDir;
    await mkdir(dir, { recursive: true });
  } else {
    sandbox = await createSandbox(t, opts.prefix ?? 'gb-ledger-');
    dir = opts.subDir ? sandbox.join(opts.subDir) : sandbox.dir;
    if (opts.subDir) {
      await mkdir(dir, { recursive: true });
    }
  }

  const ledger = new UsageLedger(dir);
  const close = () => ledger.close(closeTimeoutMs);

  if (sandbox) {
    sandbox.register(close);
  } else if (t && typeof t.after === 'function') {
    t.after(async () => {
      try {
        await close();
      } catch {}
    });
  }

  return {
    ledger,
    dir,
    stateDir: dir,
    dbPath: join(dir, 'usage-ledger-v2.sqlite'),
    sandbox,
    close,
  };
}

/**
 * Build a well-formed ledger event object with deterministic defaults.
 */
export function makeLedgerEvent(overrides = {}) {
  const input = overrides.input_tokens ?? 1000;
  const output = overrides.output_tokens ?? 200;
  const cached = overrides.cached_tokens ?? 0;
  const cacheWrite = overrides.cache_write_tokens ?? 0;
  const total =
    overrides.total_tokens ?? (input + output + cached + cacheWrite);

  return {
    event_key: overrides.event_key ?? `evt-${randomUUID().replace(/-/g, '')}`,
    model: overrides.model ?? 'gemini-3-pro',
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    total_tokens: total,
    timestamp_seconds: overrides.timestamp_seconds ?? Math.floor(Date.now() / 1000),
    environment_kind: overrides.environment_kind ?? 'local',
    environment_id: overrides.environment_id ?? 'local',
    ...overrides,
  };
}

/**
 * Build a minimal billing pricing table for UsageLedger / revaluation tests.
 */
export function makePricingTable(overrides = {}) {
  const base = {
    'gemini-3-pro': {
      input: 2,
      output: 10,
      cached: 0.2,
      cacheWrite: 0.5,
      provenance: { source: 'test', verification: 'confirmed' },
    },
    'gemini-2.5-flash': {
      input: 0.15,
      output: 0.6,
      cached: 0.0375,
      provenance: { source: 'test', verification: 'confirmed' },
    },
    'claude-sonnet-4-6': {
      input: 3,
      output: 15,
      cached: 0.3,
      cacheWrite: 3.75,
      provenance: { source: 'test', verification: 'confirmed' },
    },
  };
  return { ...base, ...overrides };
}
