import test from 'node:test';
import assert from 'node:assert/strict';

import { encodeQrMatrix, renderQrSvgGroup } from '../dist/qr-svg.js';
import {
  GRAVITYBOX_REPO_SHORT,
  GRAVITYBOX_REPO_URL,
  renderAnnualLongPosterSvg,
  renderAnnualPdfPageSvgs,
  renderAnnualSummaryPosterSvg,
  renderInsightCardPosterSvg,
  sanitizePosterNickname,
} from '../dist/insights-poster.js';
import { INSIGHT_CARD_ORDER, computeInsightsReport } from '../dist/usage-insights.js';
import { computeAnnualReport } from '../dist/annual-report.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';

function buildRichFixtures() {
  const nowMs = Date.UTC(2026, 11, 6, 12, 0, 0);
  const events = [];
  for (let i = 0; i < 24; i++) {
    const day = 1 + (i % 18);
    const hr = [1, 2, 10, 14, 21, 23][i % 6];
    const ts = Math.floor(Date.UTC(2026, 10 + Math.floor(i / 18), day, hr, 15, 0) / 1000);
    events.push({
      timestamp: ts,
      account_id: 'acc_1',
      account_email_lower: 'private-user@example.invalid',
      env_kind: i % 3 === 0 ? 'ssh' : 'local',
      env_id: i % 3 === 0 ? 'ssh:secret-prod-server' : 'local',
      model: i % 2 === 0 ? 'claude-sonnet-4-6' : 'gemini-3-pro',
      thinking_effort: i % 3 === 0 ? 'high' : 'medium',
      input_tokens: 18_000,
      output_tokens: 3_600,
      cached_tokens: 142_000,
      cache_write_tokens: 0,
      total_tokens: 163_600,
      streaming_duration_seconds: 38,
      ttft_seconds: 1.05,
      source_id: `sess_${i % 5}`,
      db_file: `sess_${i % 5}.pb`,
      usd: 0.42,
      priced: true,
      cache_saved_usd: 0.36,
    });
  }
  const c1Start = Math.floor(Date.UTC(2026, 10, 5, 8, 0, 0) / 1000);
  const c2Start = Math.floor(Date.UTC(2026, 10, 10, 8, 0, 0) / 1000);
  const snapshots = [
    {
      snapshot_key: `email:private-user@example.invalid|claude|5h|${c1Start + 18000}`,
      account_id: 'acc_1',
      account_email: 'private-user@example.invalid',
      account_email_lower: 'private-user@example.invalid',
      subscription_tier: 'PRO',
      environment_kind: 'local',
      environment_id: 'local',
      pool_key: 'claude',
      pool_display_name: 'Claude',
      is_standalone: false,
      included_subfamilies: [],
      excluded_subfamilies: [],
      window_kind: '5h',
      cycle_start_sec: c1Start,
      cycle_reset_sec: c1Start + 18000,
      cycle_bucket_sec: c1Start + 18000,
      min_remaining_pct: 60,
      latest_remaining_pct: 60,
      max_used_pct: 40,
      first_observed_at: c1Start + 600,
      last_observed_at: c1Start + 12000,
      peak_observed_at: c1Start + 12000,
      observation_count: 4,
      source: 'live',
    },
    {
      snapshot_key: `email:private-user@example.invalid|claude|5h|${c2Start + 18000}`,
      account_id: 'acc_1',
      account_email: 'private-user@example.invalid',
      account_email_lower: 'private-user@example.invalid',
      subscription_tier: 'PRO',
      environment_kind: 'local',
      environment_id: 'local',
      pool_key: 'claude',
      pool_display_name: 'Claude',
      is_standalone: false,
      included_subfamilies: [],
      excluded_subfamilies: [],
      window_kind: '5h',
      cycle_start_sec: c2Start,
      cycle_reset_sec: c2Start + 18000,
      cycle_bucket_sec: c2Start + 18000,
      min_remaining_pct: 82,
      latest_remaining_pct: 82,
      max_used_pct: 18,
      first_observed_at: c2Start + 600,
      last_observed_at: c2Start + 12000,
      peak_observed_at: c2Start + 12000,
      observation_count: 2,
      source: 'live',
    },
  ];
  return { nowMs, events, snapshots };
}

test('encodeQrMatrix generates valid ISO QR finder patterns and compact SVG path', () => {
  const qr = encodeQrMatrix(GRAVITYBOX_REPO_URL);
  assert.ok(qr.version >= 3 && qr.version <= 5);
  assert.equal(qr.size, 17 + qr.version * 4);
  // Top-left 7x7 finder corners must be dark, inner ring light, center 3x3 dark
  assert.equal(qr.modules[0][0], true);
  assert.equal(qr.modules[0][6], true);
  assert.equal(qr.modules[1][1], false);
  assert.equal(qr.modules[3][3], true);
  // Dark module at (size - 8, 8)
  assert.equal(qr.modules[qr.size - 8][8], true);

  const svg = renderQrSvgGroup(GRAVITYBOX_REPO_URL, { x: 0, y: 0, boxSize: 80 });
  assert.ok(svg.includes('<path d="M'));
  assert.ok(svg.includes('aria-label="QR Code"'));
});

test('sanitizePosterNickname blocks emails and escapes XML injection safely', () => {
  assert.equal(sanitizePosterNickname('user@example.invalid'), '');
  assert.equal(sanitizePosterNickname('  Enzoo<script>  '), 'Enzoo<script>');
  assert.equal(sanitizePosterNickname('a'.repeat(40)).length, 24);
});

test('all 8 card posters and 3 annual export formats render valid SVG with mandatory watermark and zero PII leakage', () => {
  const { nowMs, events, snapshots } = buildRichFixtures();
  const report = computeInsightsReport(events, snapshots, { range: '90d', nowMs, locale: 'zh-Hans' });
  const annual = computeAnnualReport(events, { year: 2026, nowMs, locale: 'zh-Hans' });

  for (const cardId of INSIGHT_CARD_ORDER) {
    for (const theme of ['dark', 'light']) {
      const poster = renderInsightCardPosterSvg(report, cardId, {
        theme,
        showQrCode: true,
        nickname: 'Dev<Tag>&1',
      });
      assert.equal(poster.width, 1080);
      assert.equal(poster.height, 1350);
      assert.ok(poster.svg.startsWith('<?xml version="1.0"'));
      assert.ok(poster.svg.includes('GravityBox'));
      assert.ok(poster.svg.includes(GRAVITYBOX_REPO_SHORT));
      assert.ok(poster.svg.includes('aria-label="QR Code"'));
      assert.ok(poster.svg.includes('@Dev&lt;Tag&gt;&amp;1'), 'nickname must be XML-escaped');
      assert.equal(poster.svg.includes('private-user@example.invalid'), false, 'email must never leak into poster');
      assert.equal(poster.svg.includes('secret-prod-server'), false, 'SSH hostname must never leak into poster');
    }
  }

  // Watermark stays mandatory even when showQrCode=false
  const noQr = renderAnnualSummaryPosterSvg(annual, { theme: 'dark', showQrCode: false });
  assert.equal(noQr.svg.includes('aria-label="QR Code"'), false);
  assert.ok(noQr.svg.includes('GravityBox'));
  assert.ok(noQr.svg.includes(GRAVITYBOX_REPO_SHORT));
  assert.equal(noQr.svg.includes('private-user@example.invalid'), false);

  const longPoster = renderAnnualLongPosterSvg(annual, { theme: 'light', showQrCode: true });
  assert.equal(longPoster.width, 1080);
  assert.ok(longPoster.height > 2500);
  assert.ok(longPoster.svg.includes('GravityBox'));

  const pdfPages = renderAnnualPdfPageSvgs(annual, { theme: 'dark', showQrCode: true });
  assert.equal(pdfPages.pages.length, 7);
  for (const pageSvg of pdfPages.pages) {
    assert.ok(pageSvg.includes('GravityBox'));
    assert.equal(pageSvg.includes('private-user@example.invalid'), false);
  }
});

test('IPC insights_poster_svg dispatches card and annual formats cleanly', async () => {
  const { nowMs, events, snapshots } = buildRichFixtures();
  const report = computeInsightsReport(events, snapshots, { range: '90d', nowMs, locale: 'en' });
  const annual = computeAnnualReport(events, { year: 2026, nowMs, locale: 'en' });
  const replies = [];
  const fakeCtx = {
    usageManager: {
      getInsightsSummary: async () => report,
      getAnnualReport: async () => annual,
    },
  };

  assert.equal(
    await handleInsightsReadCommand('insights_poster_svg', { kind: 'card', cardId: 'coding_rhythm', theme: 'dark' }, r => replies.push(r), fakeCtx),
    true,
  );
  assert.equal(
    await handleInsightsReadCommand('insights_poster_svg', { kind: 'annual_pdf_pages', year: 2026, theme: 'light' }, r => replies.push(r), fakeCtx),
    true,
  );
  assert.equal(replies.length, 2);
  assert.equal(replies[0].ok, true);
  assert.equal(replies[0].kind, 'card');
  assert.ok(replies[0].svg.includes('Coding Rhythm'));
  assert.equal(replies[1].ok, true);
  assert.equal(replies[1].kind, 'annual_pdf_pages');
  assert.equal(replies[1].pages.length, 7);
});
