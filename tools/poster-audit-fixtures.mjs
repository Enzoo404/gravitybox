/**
 * Deterministic synthetic annual-report fixtures for poster layout audits.
 * No real user data; load profiles: rich (6 medals), sparse (light user), 3 medals, zero medals, empty report.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { computeAnnualReport } = await import(pathToFileURL(join(root, 'dist', 'annual-report.js')).href);

function ev(ts, o = {}) {
  const total = o.total ?? 180_000;
  const cached = Math.round(total * (o.cacheRatio ?? 0.84));
  const input = Math.round(total * 0.1);
  return {
    timestamp: Math.floor(ts / 1000),
    account_id: 'acc_fixture',
    env_kind: o.ssh ? 'ssh' : 'local',
    env_id: o.ssh ? `ssh:host-0${o.ssh}` : 'local',
    model: o.model ?? 'claude-opus-4-6',
    thinking_effort: o.effort ?? 'high',
    total_tokens: total,
    input_tokens: input,
    output_tokens: total - cached - input,
    cached_tokens: cached,
    cache_write_tokens: 0,
    streaming_duration_seconds: o.stream ?? 26,
    ttft_seconds: 1.1,
    source_id: o.session ?? `s_${ts}`,
    db_file: 'fixture.db',
    usd: o.usd ?? 0.24,
    priced: true,
    cache_saved_usd: o.saved ?? 1.35,
    turn_index: o.turn ?? 1,
    turn_active_seconds: o.turnSec ?? 48,
    turn_tool_calls: o.tools ?? 3,
  };
}

function richEvents() {
  const events = [];
  const models = ['claude-sonnet-4-6', 'claude-opus-4-6', 'gemini-3-pro', 'gpt-5.2'];
  for (let yr = 2025; yr <= 2026; yr++) {
    for (let m = yr === 2025 ? 10 : 0; m <= 11; m++) {
      const dim = new Date(yr, m + 1, 0).getDate();
      for (let d = 1; d <= dim; d++) {
        if ((d + m) % 3 === 0 && !(m === 9 && d <= 28)) continue;
        const peak = yr === 2026 && m === 9 && d === 18;
        const night = yr === 2026 && m === 10 && d === 12;
        const hour = night ? 2 : d % 5 === 0 ? 23 : 15 + (d % 7);
        const primary = yr === 2026 && m >= 5 ? 'claude-opus-4-6' : 'claude-sonnet-4-6';
        const count = peak ? 14 : m === 9 ? 5 : 2;
        for (let k = 0; k < count; k++) {
          events.push(ev(new Date(yr, m, d, hour, (k * 7) % 60).getTime(), {
            model: k === 0 || k < count - 1 ? primary : models[(d + k) % models.length],
            total: peak ? 1_900_000 : 180_000,
            usd: peak ? 1.8 : 0.24,
            saved: peak ? 9.6 : 1.35,
            ssh: d % 4 === 0 ? (d % 3) + 1 : 0,
            session: `sess_${yr}_${m}_${d}`,
            turn: k + 1,
          }));
        }
      }
    }
  }
  for (let step = 0; step < 142; step++) {
    events.push(ev(new Date(2026, 8, 14, 22, Math.floor(step / 3) % 60, step % 60).getTime(), {
      total: 48_200,
      usd: 0.08,
      saved: 0.42,
      session: 'marathon_142',
      turn: step < 10 ? 1 : step,
      turnSec: step < 10 ? 1104 : 18,
      tools: step < 10 ? 24 : 1,
    }));
  }
  return events;
}

function sparseEvents() {
  // Light user: joined in September, ~40 active days, single model, no SSH, short streaks.
  const events = [];
  for (let m = 8; m <= 11; m++) {
    for (let d = 2; d <= 28; d += 3) {
      for (let k = 0; k < 3; k++) {
        events.push(ev(new Date(2026, m, d, 14 + k, 10).getTime(), {
          model: 'claude-sonnet-4-6',
          effort: 'medium',
          total: 90_000,
          usd: 0.12,
          saved: 0.3,
          session: `sp_${m}_${d}`,
          turn: k + 1,
        }));
      }
    }
  }
  return events;
}

export function buildPosterAuditFixtures() {
  const nowMs = new Date(2026, 11, 22, 12, 0, 0).getTime();
  const rich = richEvents();
  const richZh = computeAnnualReport(rich, { year: 2026, nowMs, locale: 'zh-Hans' });
  const richEn = computeAnnualReport(rich, { year: 2026, nowMs, locale: 'en' });
  const sparseZh = computeAnnualReport(sparseEvents(), { year: 2026, nowMs, locale: 'zh-Hans' });
  const zeroMedalZh = structuredClone(richZh);
  zeroMedalZh.milestones = [];
  const emptyZh = computeAnnualReport([], { year: 2026, nowMs, locale: 'zh-Hans' });
  const threeMedalEn = structuredClone(richEn);
  threeMedalEn.milestones = threeMedalEn.milestones.slice(0, 3);
  return {
    'rich-zh': richZh,
    'rich-en': richEn,
    'sparse-zh': sparseZh,
    'three-medal-en': threeMedalEn,
    'zero-medal-zh': zeroMedalZh,
    'empty-zh': emptyZh,
  };
}
