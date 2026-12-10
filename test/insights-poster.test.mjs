import test from 'node:test';
import assert from 'node:assert/strict';

import { computeFormatBits, encodeQrMatrix, renderQrSvgGroup } from '../dist/qr-svg.js';
import {
  GRAVITYBOX_REPO_SHORT,
  GRAVITYBOX_REPO_URL,
  renderAnnualLongPosterSvg,
  renderAnnualPdfPageSvgs,
  renderAnnualSlidePosterSvg,
  renderAnnualSummaryPosterSvg,
  renderInsightCardPosterSvg,
  sanitizePosterNickname,
} from '../dist/insights-poster.js';
import { INSIGHT_CARD_ORDER, computeInsightsReport } from '../dist/usage-insights.js';
import { ANNUAL_SLIDE_ORDER, computeAnnualReport } from '../dist/annual-report.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';

function decodeQrBytePayload(qr) {
  const { size, mask, modules, version } = qr;
  // Verify both ISO/IEC 18004 §7.9 format copies against expected 15-bit format word
  const expected = computeFormatBits(mask);

  // Copy 1: (8,0..5)=bits 14..9, (8,7)=8, (8,8)=7, (7,8)=6, (5..0,8)=bits 5..0
  let copy1 = 0;
  for (let i = 0; i <= 5; i++) copy1 = (copy1 << 1) | (modules[8][i] ? 1 : 0);
  copy1 = (copy1 << 1) | (modules[8][7] ? 1 : 0);
  copy1 = (copy1 << 1) | (modules[8][8] ? 1 : 0);
  copy1 = (copy1 << 1) | (modules[7][8] ? 1 : 0);
  for (let i = 5; i >= 0; i--) copy1 = (copy1 << 1) | (modules[i][8] ? 1 : 0);
  assert.equal(copy1, expected, `QR format copy 1 mismatch: got 0x${copy1.toString(16)}, expected 0x${expected.toString(16)}`);

  // Copy 2: bottom-left 7 vertical modules (size-1..size-7, 8) = bits 14..8, fixed dark (size-8, 8), top-right 8 horizontal (8, size-8..size-1) = bits 7..0
  let copy2 = 0;
  for (let i = 0; i < 7; i++) copy2 = (copy2 << 1) | (modules[size - 1 - i][8] ? 1 : 0);
  assert.equal(modules[size - 8][8], true, 'QR fixed dark module (size-8, 8) must be true');
  for (let i = 0; i < 8; i++) copy2 = (copy2 << 1) | (modules[8][size - 8 + i] ? 1 : 0);
  assert.equal(copy2, expected, `QR format copy 2 mismatch: got 0x${copy2.toString(16)}, expected 0x${expected.toString(16)}`);

  // Reconstruct function-module mask for Versions 2..6
  const alignCentersMap = { 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34] };
  const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));
  const markFinder = (tr, lc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr;
        const c = lc + dc;
        if (r >= 0 && r < size && c >= 0 && c < size) isFunc[r][c] = true;
      }
    }
  };
  markFinder(0, 0);
  markFinder(0, size - 7);
  markFinder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) {
    isFunc[6][i] = true;
    isFunc[i][6] = true;
  }
  const centers = alignCentersMap[version];
  for (const cr of centers) {
    for (const cc of centers) {
      if ((cr === 6 && cc === 6) || (cr === 6 && cc === size - 7) || (cr === size - 7 && cc === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) isFunc[cr + dr][cc + dc] = true;
      }
    }
  }
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunc[8][i] = true;
      isFunc[i][8] = true;
    }
  }
  for (let i = size - 8; i < size; i++) {
    isFunc[8][i] = true;
    isFunc[i][8] = true;
  }
  isFunc[size - 8][8] = true;

  const maskFn = (m, r, c) => {
    switch (m) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  };

  // Unmask & read zigzag bits
  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const upward = ((right + 1) & 2) === 0;
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        const dark = modules[r][c] ^ (maskFn(mask, r, c) ? 1 : 0);
        bits.push(dark ? 1 : 0);
      }
    }
  }

  // De-interleave data blocks for V2..V6 Level M
  const specs = {
    2: { dataCw: 28, blocks: 1 },
    3: { dataCw: 44, blocks: 1 },
    4: { dataCw: 64, blocks: 2 },
    5: { dataCw: 86, blocks: 2 },
    6: { dataCw: 108, blocks: 4 },
  };
  const sp = specs[version];
  const rawCws = [];
  for (let i = 0; i < sp.dataCw; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
    rawCws.push(b);
  }
  const blockLen = sp.dataCw / sp.blocks;
  const dataCws = [];
  for (let blk = 0; blk < sp.blocks; blk++) {
    for (let i = 0; i < blockLen; i++) {
      dataCws.push(rawCws[i * sp.blocks + blk]);
    }
  }

  const dataBits = [];
  for (const cw of dataCws) {
    for (let b = 7; b >= 0; b--) dataBits.push((cw >> b) & 1);
  }
  const readBits = (offset, len) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | dataBits[offset + i];
    return v;
  };
  const mode = readBits(0, 4);
  assert.equal(mode, 0b0100, 'Expected Byte mode (0100)');
  const byteLen = readBits(4, 8);
  const out = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    out[i] = readBits(12 + i * 8, 8);
  }
  return new TextDecoder().decode(out);
}

function buildRichFixtures({ includeSsh = true, allTwelveMonths = false } = {}) {
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
  const events = [];
  const totalCount = allTwelveMonths ? 48 : 24;
  const models = ['claude-opus-4-6', 'claude-sonnet-4-6', 'gemini-3-pro', 'gpt-5-codex'];
  for (let i = 0; i < totalCount; i++) {
    const month = allTwelveMonths ? (i % 12) : (9 + Math.floor(i / 8));
    const day = 1 + (i % 18);
    const hr = [1, 2, 10, 14, 21, 23][i % 6];
    const ts = Math.floor(Date.UTC(2026, month, day, hr, 15, 0) / 1000);
    const isSsh = includeSsh && i % 3 === 0;
    events.push({
      timestamp: ts,
      account_id: 'acc_1',
      account_email_lower: 'private-user@example.invalid',
      env_kind: isSsh ? 'ssh' : 'local',
      env_id: isSsh ? 'ssh:secret-prod-server' : 'local',
      model: models[allTwelveMonths ? Math.floor(month / 3) % models.length : (i % 2)],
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
      cache_saved_usd: 0.86,
      input_usd: 0.12,
      output_usd: 0.18,
      cache_read_usd: 0.08,
      cache_write_usd: 0.04,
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

test('encodeQrMatrix passes ISO/IEC 18004 §7.9 format bit order and full bitstream round-trip decode', () => {
  const payloads = [
    'https://gb.dev', // V2
    GRAVITYBOX_REPO_URL, // V3 (38 bytes)
    'https://github.com/Enzoo404/gravitybox/releases/tag/v1.3.1', // V4
  ];
  for (const payload of payloads) {
    const qr = encodeQrMatrix(payload);
    assert.ok(qr.version >= 2 && qr.version <= 6);
    assert.equal(qr.size, 17 + qr.version * 4);
    assert.ok(qr.mask >= 0 && qr.mask <= 7);
    assert.equal(qr.modules[0][0], true);
    assert.equal(qr.modules[0][6], true);
    assert.equal(qr.modules[1][1], false);
    assert.equal(qr.modules[3][3], true);
    assert.equal(qr.modules[qr.size - 8][8], true);

    const decoded = decodeQrBytePayload(qr);
    assert.equal(decoded, payload, `Decoded QR bitstream must exactly match "${payload}"`);
  }

  const svgDefault = renderQrSvgGroup(GRAVITYBOX_REPO_URL, { x: 0, y: 0, boxSize: 88 });
  assert.ok(svgDefault.includes('<path d="M'));
  assert.ok(svgDefault.includes('aria-label="QR Code"'));

  const svgBordered = renderQrSvgGroup(GRAVITYBOX_REPO_URL, {
    x: 10,
    y: 10,
    boxSize: 88,
    quiet: 4,
    borderColor: 'rgba(15,23,42,0.14)',
  });
  assert.ok(svgBordered.includes('stroke="rgba(15,23,42,0.14)"'));
});

test('sanitizePosterNickname blocks embedded emails, filesystem paths, and enforces ≤ 20 visual units', () => {
  assert.equal(sanitizePosterNickname('user@example.invalid'), '');
  assert.equal(sanitizePosterNickname('Enzoo (me@example.invalid)'), '');
  assert.equal(sanitizePosterNickname('contact team@example.test now'), '');
  assert.equal(sanitizePosterNickname('/Users/demo/work'), '');
  assert.equal(sanitizePosterNickname('C:\\Users\\demo\\repo'), '');
  assert.equal(sanitizePosterNickname('~/workspace'), '');
  assert.equal(sanitizePosterNickname('  Enzoo<script>  '), 'Enzoo<script>');
  assert.equal(sanitizePosterNickname('a'.repeat(40)).length, 20);
  // 15 CJK chars (30 units) should be capped at 10 CJK chars (20 units)
  assert.equal(sanitizePosterNickname('一二三四五六七八九十甲乙丙丁戊'), '一二三四五六七八九十');
});

test('all 8 card posters and all 8 annual chapters (3:4 + 9:16 + long + PDF) render Gravity Replay 3.0 brand system with zero PII', () => {
  const { nowMs, events, snapshots } = buildRichFixtures({ includeSsh: true, allTwelveMonths: true });
  const report = computeInsightsReport(events, snapshots, { range: '90d', nowMs, locale: 'zh-Hans' });
  const annual = computeAnnualReport(events, { year: 2026, nowMs, locale: 'zh-Hans' });

  for (const cardId of INSIGHT_CARD_ORDER) {
    for (const theme of ['dark', 'light']) {
      const poster = renderInsightCardPosterSvg(report, cardId, {
        theme,
        showQrCode: true,
        nickname: 'Dev<Tag>&1',
      });
      assert.equal(poster.width, 1200);
      assert.equal(poster.height, 760);
      assert.ok(poster.svg.startsWith('<?xml version="1.0"'));
      assert.ok(poster.svg.includes('GravityBox'));
      assert.ok(poster.svg.includes('aria-label="GravityBox Icon"'), 'card poster must use official Dual-Arch icon');
      assert.ok(poster.svg.includes(GRAVITYBOX_REPO_SHORT));
      assert.ok(poster.svg.includes('aria-label="QR Code"'));
      assert.ok(poster.svg.includes('width="80" height="80"'), 'card QR size must be 80px to survive 0.72x social JPEG compression');
      assert.ok(poster.svg.includes('@Dev&lt;Tag&gt;&amp;1'), 'nickname must be XML-escaped');
      assert.equal(poster.svg.includes('本地深度解读'), false, 'card export must omit legacy prose wall');
      assert.ok(poster.svg.includes('由开源伴侣 GravityBox 纯本地核算 · 零上传'));
      assert.equal(poster.svg.includes('private-user@example.invalid'), false, 'email must never leak into poster');
      assert.equal(poster.svg.includes('secret-prod-server'), false, 'SSH hostname must never leak into poster');
    }
  }

  // Single card regression checks: TTFT amber gradient + dev_profile highlights strip + coding_rhythm Hero/Pill separation
  const ttftCard = renderInsightCardPosterSvg(report, 'token_velocity', { theme: 'dark', subMode: 2 });
  assert.ok(ttftCard.svg.includes('url(#gb-area-amber-card-token_velocity-d)'), 'TTFT orange curve must use amber area gradient');
  const rhythmCard = renderInsightCardPosterSvg(report, 'coding_rhythm', { theme: 'dark' });
  const pillMatch = rhythmCard.svg.match(/<rect x="([\d.]+)" y="142" width="[\d.]+" height="30" rx="15"/);
  assert.ok(pillMatch && Number(pillMatch[1]) >= 360, `coding_rhythm heroPillX (${pillMatch?.[1]}) must leave clearance past 11-char window`);
  const devCard = renderInsightCardPosterSvg(report, 'dev_profile', { theme: 'light' });
  assert.ok(devCard.svg.includes('gb-card-shadow-card-dev_profile-l'), 'single card defs must carry unique uid');
  const firstHl = report.cards.dev_profile.data.highlights[0];
  if (firstHl) {
    assert.ok(devCard.svg.includes(firstHl.label), 'dev_profile card export must restore 3-column highlights strip');
  }

  const computeCardLight = renderInsightCardPosterSvg(report, 'compute_value', { theme: 'light', showQrCode: false, subMode: 0 });
  assert.ok(computeCardLight.svg.includes('实际花费') && computeCardLight.svg.includes('缓存节省'));
  if (report.cards.compute_value.metrics?.[0]?.label) {
    assert.ok(computeCardLight.svg.includes(report.cards.compute_value.metrics[0].label.slice(0, 12)));
  }
  assert.equal(computeCardLight.svg.includes('缓存前毛额'), false);
  const computeCardRate = renderInsightCardPosterSvg(report, 'compute_value', { theme: 'light', showQrCode: false, subMode: 1 });
  assert.ok(computeCardRate.svg.includes('降本率'));
  const computeCardAnatomy = renderInsightCardPosterSvg(report, 'compute_value', { theme: 'light', showQrCode: false, subMode: 2 });
  assert.ok(computeCardAnatomy.svg.includes('成本解剖') && computeCardAnatomy.svg.includes('净花费'));
  const mixSharePoster = renderInsightCardPosterSvg(report, 'model_mix', { theme: 'light', showQrCode: false, subMode: 1 });
  assert.ok(mixSharePoster.svg.includes('模型占比') && mixSharePoster.svg.includes('主力占比'));
  assert.equal(mixSharePoster.svg.includes('模型与思考档'), false, 'model_mix subMode 1 must use dedicated Model Share donut without mixed effort heading');
  const handoffReport = structuredClone(report);
  handoffReport.cards.model_mix.data.handoff_pairs = [
    { from_model: 'gemini-3-pro', from_display_name: 'Gemini 3 Pro', to_model: 'claude-opus-4-6', to_display_name: 'Claude Opus 4.6', count: 31, share_pct: 62 },
    { from_model: 'claude-opus-4-6', from_display_name: 'Claude Opus 4.6', to_model: 'gemini-3-pro', to_display_name: 'Gemini 3 Pro', count: 19, share_pct: 38 },
  ];
  const mixHandoffPoster = renderInsightCardPosterSvg(handoffReport, 'model_mix', { theme: 'light', showQrCode: false, subMode: 2 });
  assert.ok(mixHandoffPoster.svg.includes('模型接力') && mixHandoffPoster.svg.includes('31×'));
  const cacheModelPoster = renderInsightCardPosterSvg(report, 'cache_hit', { theme: 'light', showQrCode: false, subMode: 1 });
  assert.ok(cacheModelPoster.svg.includes('模型对比') && cacheModelPoster.svg.includes('缓存命中'));
  const cacheSizePoster = renderInsightCardPosterSvg(report, 'cache_hit', { theme: 'light', showQrCode: false, subMode: 2 });
  assert.ok(cacheSizePoster.svg.includes('上下文长度'));
  const rhythmCalPoster = renderInsightCardPosterSvg(report, 'coding_rhythm', { theme: 'light', showQrCode: false, subMode: 2 });
  assert.ok(rhythmCalPoster.svg.includes('活跃日历'));
  const depthByModelPoster = renderInsightCardPosterSvg(report, 'session_depth', { theme: 'light', showQrCode: false, subMode: 1 });
  assert.ok(depthByModelPoster.svg.includes('按模型深潜') && depthByModelPoster.svg.includes('中位步数 (P50)'));
  const velScatterPoster = renderInsightCardPosterSvg(report, 'token_velocity', { theme: 'dark', showQrCode: false, subMode: 0 });
  assert.ok(velScatterPoster.svg.includes('模型测速'));

  // All 8 annual slides support 3:4 (1080x1440), 4:5 (1080x1350), and 9:16 (1080x1920) across Dark & Light with clean minimal footer and forced QR
  for (const slideId of ANNUAL_SLIDE_ORDER) {
    for (const [aspect, expectedH, expectedFooterY] of [['3:4', 1440, 1338], ['4:5', 1350, 1248], ['9:16', 1920, 1796]]) {
      for (const theme of ['dark', 'light']) {
        const poster = renderAnnualSlidePosterSvg(annual, slideId, {
          theme,
          aspect,
          showQrCode: true,
          nickname: 'Dev<Tag>&1',
        });
        assert.equal(poster.kind, 'annual_slide');
        assert.equal(poster.width, 1080);
        assert.equal(poster.height, expectedH, `${slideId} (${aspect}) must render height ${expectedH}`);
        assert.ok(poster.svg.startsWith('<?xml version="1.0"'));
        assert.ok(poster.svg.includes('GravityBox'));
        assert.ok(poster.svg.includes('开源 Antigravity 伴侣'));
        assert.equal(poster.svg.includes('100% 本地账本核算'), false, 'annual footer must omit redundant local ledger trust line');
        assert.equal(poster.svg.includes('扫码生成同款'), false, 'annual QR badge must omit bottom CTA text');
        assert.ok(poster.svg.includes('aria-label="QR Code"'), 'annual slide must always render forced QR badge');
        assert.ok(poster.svg.includes('width="66" height="66"'), 'annual compact QR badge must be 66x66px');
        assert.ok(poster.svg.includes(`y1="${expectedFooterY}"`), `annual footer divider for ${aspect} must sit at y=${expectedFooterY}`);
        assert.ok(poster.svg.includes(`>${GRAVITYBOX_REPO_SHORT}<`), 'annual footer repo URL must not append ambiguous dates');
        assert.ok(poster.svg.includes('@Dev&lt;Tag&gt;&amp;1'));
        assert.equal(poster.svg.includes('private-user@example.invalid'), false);
        assert.equal(poster.svg.includes('secret-prod-server'), false);
        // Porcelain light mode check across ALL 8 chapters (including milestones!)
        if (theme === 'light') {
          assert.ok(poster.svg.includes('#FAF9F6'), `${slideId} light theme must use porcelain background`);
        }
      }
    }
  }

  // Opening Cover deduplication + clean eyebrow hierarchy without numeric "01 ·" prefixes (and zero leaked UI hint)
  const cover916 = renderAnnualSlidePosterSvg(annual, 'cover', { theme: 'light' });
  assert.equal(cover916.height, 1920, 'annual slide defaults to canonical 9:16 (1920px height)');
  assert.equal(cover916.svg.includes('01 ·'), false, 'cover slide eyebrow omits redundant numeric 01 prefix');
  assert.ok(cover916.svg.includes('年度开篇'), 'cover slide must render localized eyebrow');
  assert.ok(cover916.svg.includes('年度总算力里程表'), 'zh cover slide must localize odometer heading');
  assert.equal(cover916.svg.includes('年度等效工程量级'), false, 'cover slide must not duplicate equivalent code scale card from summary');
  assert.equal(cover916.svg.includes('缓存累计省下'), false, 'cover slide must not duplicate cache savings from compute/summary');
  const summary916 = renderAnnualSlidePosterSvg(annual, 'dev_profile', { theme: 'light' });
  assert.equal(summary916.svg.includes('08 ·'), false, 'dev_profile slide eyebrow omits redundant numeric 08 prefix');
  assert.ok(summary916.svg.includes('2026 年度总览'), 'dev_profile slide must render clean year summary eyebrow');
  assert.equal(summary916.svg.includes('推荐单图分享'), false, 'dev_profile poster must never leak internal "推荐单图分享" UI hint');

  // Chapter-specific 9:16 Gravity Replay structural checks
  const monthly916 = renderAnnualSlidePosterSvg(annual, 'monthly_models', { theme: 'dark' });
  assert.equal(monthly916.svg.includes('03 ·'), false, 'monthly_models omits redundant numeric 03 prefix');
  assert.ok(monthly916.svg.includes('逐月吞吐与当月主力（真实线性比例）'), 'monthly_models uses honest linear vertical timeline');
  for (let m = 1; m <= 12; m++) {
    assert.ok(monthly916.svg.includes(`${String(m).padStart(2, '0')}月`), `monthly_models 9:16 must render active month ${m} with zero slicing`);
  }

  // Partial-year monthly_models must hide empty months instead of rendering dashed placeholders
  const partialAnnual = structuredClone(annual);
  const partialMonths = annual.monthly_top_models.filter(m => Number(m.month.slice(5, 7)) >= 6);
  partialAnnual.monthly_top_models = partialMonths;
  const partialMonthlySlide = partialAnnual.slides.find(s => s.id === 'monthly_models');
  partialMonthlySlide.data.months = partialMonths;
  partialMonthlySlide.caption = '7 个活跃月中，你在 2026-12 完成主力换挡：Gemini 4 Hydrogen → Gemini 4 Neon';
  const partialMonthlySvg = renderAnnualSlidePosterSvg(partialAnnual, 'monthly_models', { theme: 'light' });
  assert.equal(partialMonthlySvg.svg.includes('本月暂无记录'), false, 'monthly_models must hide empty months');
  assert.equal(partialMonthlySvg.svg.includes('>01月<'), false, 'monthly_models must not render empty leading months');
  assert.ok(partialMonthlySvg.svg.includes('>06月<') && partialMonthlySvg.svg.includes('>12月<'), 'monthly_models must render active Jun-Dec months');
  assert.ok(
    partialMonthlySvg.svg.includes('Gemini 4 Hydrogen → Gemini 4 Neon'),
    'wider subtitle budget must keep monthly transition caption cleanly intact without orphan trailing word',
  );

  // Chapter 04: Pure Cache Alchemy (off-topic velocity telemetry stripped for single-theme focus)
  const compute916 = renderAnnualSlidePosterSvg(annual, 'compute_value', { theme: 'dark' });
  assert.ok(compute916.svg.includes('累计复用缓存') && compute916.svg.includes('最佳缓存效率月'), 'compute_value must focus purely on cache alchemy');
  assert.equal(compute916.svg.includes('响应速度表现'), false, 'compute_value must not embed off-topic response velocity strip');

  // Chapter 05: Strict weekday + weekend = 100% conservation guard (never 70% + 31% = 101%)
  const conservationAnnual = structuredClone(annual);
  conservationAnnual.weekly_rhythm = {
    weekday_requests: 695,
    weekend_requests: 305,
    weekday_share_pct: 69.5,
    weekend_share_pct: 30.5,
    busiest_weekday: 1,
  };
  const rhythmData = conservationAnnual.slides.find(s => s.id === 'coding_rhythm')?.data;
  if (rhythmData) rhythmData.weekly_rhythm = conservationAnnual.weekly_rhythm;
  const rhythmSlide = renderAnnualSlidePosterSvg(conservationAnnual, 'coding_rhythm', { theme: 'dark' });
  assert.ok(rhythmSlide.svg.includes('24 小时编码生物钟'), 'coding_rhythm must render localized 24h polar clock');
  assert.ok(rhythmSlide.svg.includes('工作日 70% · 周末 30%'), 'coding_rhythm weekday + weekend percentages must strictly conserve 100%');
  assert.ok(rhythmSlide.svg.includes('日均 1×'), 'coding_rhythm peak card must render explicit 1x baseline marker');
  assert.ok(rhythmSlide.svg.includes('年度高光记忆'), 'coding_rhythm must embed cinematic memory anchor card');

  const profile916 = renderAnnualSlidePosterSvg(annual, 'dev_profile', { theme: 'dark' });
  assert.equal(profile916.svg.includes('年度高光勋章'), false, 'dev_profile omits redundant mini medal showcase (owned by Ch.07)');
  assert.ok(profile916.svg.includes('GBX-26 //'), 'dev_profile must render zero-PII geek MRZ line');
  assert.ok(profile916.svg.includes('年度编码热力图'), 'canonical 9:16 dev_profile includes activity heatmap');
  assert.ok(profile916.svg.includes('year-mark-'), 'dev_profile renders clean editorial year mark in top-right');

  // Verify Chinese two-char phrase glue (e.g. 复杂架构 must not split 复 / 杂 across lines)
  const phraseAnnual = structuredClone(annual);
  phraseAnnual.profile.archetype_tagline = '擅长以高命中上下文复用撬动 3.5× 算力杠杆，在深夜长会话中稳步攻克复杂架构。';
  const phraseSlide = renderAnnualSlidePosterSvg(phraseAnnual, 'dev_profile', { theme: 'dark' });
  assert.ok(phraseSlide.svg.includes('复杂架构'), 'Chinese phrase 复杂架构 must stay glued on one line');

  // Local-only session_depth must hide 0% SSH strip, show local cadence strip & use step buckets (1–5 / 6–20 / 21–60 / 61+)
  const localOnly = buildRichFixtures({ includeSsh: false });
  const localAnnual = computeAnnualReport(localOnly.events, { year: 2026, nowMs: localOnly.nowMs, locale: 'zh-Hans' });
  const localSession3x4 = renderAnnualSlidePosterSvg(localAnnual, 'session_depth', { theme: 'dark' });
  assert.equal(localSession3x4.svg.includes('SSH 远端'), false, 'pure-local session_depth must hide 0% SSH bar');
  assert.ok(localSession3x4.svg.includes('本机专注深潜节奏'), 'pure-local 3:4 session_depth must show local cadence card');
  assert.ok(localSession3x4.svg.includes('1–5 步') && localSession3x4.svg.includes('61+ 步'));

  // Verify English host(s) never breaks into orphan "(s)" line & model_mix clips dark back-ledge
  const enAnnual = computeAnnualReport(events, { year: 2026, nowMs, locale: 'en' });
  const enSessSlide = enAnnual.slides.find(s => s.id === 'session_depth');
  enSessSlide.caption = '396 sessions · SSH remote contributed 30.8% across 3 host(s)';
  const enSessSvg = renderAnnualSlidePosterSvg(enAnnual, 'session_depth', { theme: 'dark', aspect: '3:4' });
  assert.equal(enSessSvg.svg.includes('>(s)<'), false, 'host(s) must never split into orphan (s) line');
  const modelDarkSvg = renderAnnualSlidePosterSvg(annual, 'model_mix', { theme: 'dark' });
  assert.equal(modelDarkSvg.svg.includes('hero-ledge-'), false, 'redesigned model_mix omits fake decorative top ledge');
  assert.ok(modelDarkSvg.svg.includes('#01 本命主力') && modelDarkSvg.svg.includes('深度推理'), 'model_mix renders frameless spotlight crown and human-translated deep-reasoning rail');
  assert.equal(modelDarkSvg.svg.includes('HIGH+'), false, 'model_mix omits raw HIGH+ engineering jargon');

  // Empty-data long scroll must not emit duplicate $0.01 Y-axis or false 100% local claim
  const emptyAnnual = computeAnnualReport([], { year: 2026, nowMs, locale: 'zh-Hans' });
  const emptyLong = renderAnnualLongPosterSvg(emptyAnnual, { theme: 'dark' });
  assert.equal(emptyLong.svg.includes('$0.01'), false, 'empty long scroll must not show synthetic $0.01 axis');
  assert.equal(emptyLong.svg.includes('100% 本机工作区独立完成'), false, 'empty long scroll must not claim 100% local on 0 sessions');

  // Empty distribution[] guard in session_depth slide & annual_long
  const emptyDistAnnual = structuredClone(localAnnual);
  const emptyDistSlide = emptyDistAnnual.slides.find(s => s.id === 'session_depth');
  emptyDistSlide.data.distribution = [];
  const emptyDistSvg = renderAnnualSlidePosterSvg(emptyDistAnnual, 'session_depth', { theme: 'dark', aspect: '3:4' });
  assert.ok(emptyDistSvg.svg.includes('暂无会话深度分布记录'));
  const emptyDistLong = renderAnnualLongPosterSvg(emptyDistAnnual, { theme: 'dark' });
  assert.ok(emptyDistLong.svg.includes('暂无会话深度分布记录'));

  // Single-card quota_value subMode syncs series_summaries[subMode] hero & metrics
  const multiPoolReport = structuredClone(report);
  multiPoolReport.cards.quota_value.data.status = 'ready';
  multiPoolReport.cards.quota_value.data.series = [
    {
      series_id: 's0', pool_key: 'claude', pool_display_name: 'Claude', window_kind: '5h', subscription_tier: 'PRO',
      headline_value: '$12.50', headline_unit: '/ 5h', badge: 'PRO', summary_line: '',
      avg_implied_full_usd: 12.5, weighted_avg_implied_full_usd: 12.5, avg_implied_full_gross_usd: 40,
      latest_implied_full_usd: 12.5, delta_pct: null, delta_reliable: false, avg_cache_rate_pct: 80, avg_used_pct: 40,
      priced_complete_count: 2, has_partial_pricing: false,
      metrics: [{ label: 'Pool0Metric', value: '$12.50', detail: 'd0' }],
      points: [{ date_label: '11-05', implied_full_usd: 12.5, is_rough: false }, { date_label: '11-10', implied_full_usd: 12.5, is_rough: false }],
    },
    {
      series_id: 's1', pool_key: 'gemini', pool_display_name: 'Gemini', window_kind: 'weekly', subscription_tier: 'ULTRA',
      headline_value: '$88.00', headline_unit: '/ week', badge: 'ULTRA-POOL', summary_line: '',
      avg_implied_full_usd: 88, weighted_avg_implied_full_usd: 88, avg_implied_full_gross_usd: 200,
      latest_implied_full_usd: 88, delta_pct: 5, delta_reliable: true, avg_cache_rate_pct: 85, avg_used_pct: 50,
      priced_complete_count: 2, has_partial_pricing: false,
      metrics: [{ label: 'Pool1Metric', value: '$88.00', detail: 'd1' }],
      points: [{ date_label: '11-05', implied_full_usd: 84, is_rough: false }, { date_label: '11-10', implied_full_usd: 92, is_rough: false }],
    },
  ];
  multiPoolReport.cards.quota_value.data.series_summaries = multiPoolReport.cards.quota_value.data.series;
  const quotaSub1 = renderInsightCardPosterSvg(multiPoolReport, 'quota_value', { theme: 'dark', subMode: 1 });
  assert.ok(quotaSub1.svg.includes('$88.00'), 'quota_value subMode=1 must sync hero from series_summaries[1]');
  assert.ok(quotaSub1.svg.includes('Pool1Metric'), 'quota_value subMode=1 must sync metrics from series_summaries[1]');
  assert.ok(quotaSub1.svg.includes('ULTRA'), 'quota_value modeTag must include tier');

  // Single-card compute_value unpriced pricing_coverage guard (never fabricates $0.00 chart)
  const unpricedReport = structuredClone(report);
  unpricedReport.cards.compute_value.headline_value = '未计价';
  unpricedReport.cards.compute_value.data.pricing_coverage = 'unpriced';
  const unpricedCard = renderInsightCardPosterSvg(unpricedReport, 'compute_value', { theme: 'dark' });
  assert.ok(unpricedCard.svg.includes('未计价'));
  assert.ok(unpricedCard.svg.includes('当前模型未配置定价'));

  // Canonical 9:16 Summary delegates directly to Chapter 08 (single unified flagship share card) with default QR and opt-out support
  const shareDefault = renderAnnualSummaryPosterSvg(annual, { theme: 'dark' });
  assert.equal(shareDefault.width, 1080);
  assert.equal(shareDefault.height, 1920, 'annual_summary locks to canonical 9:16 vertical passport');
  assert.equal(shareDefault.svg, profile916.svg, 'annual_summary delegates directly to canonical 9:16 Chapter 08');
  assert.ok(shareDefault.svg.includes('年度编码热力图'), '9:16 passport must include activity heatmap');
  assert.ok(shareDefault.svg.includes('aria-label="QR Code"'), '9:16 passport must render QR by default');
  assert.ok(shareDefault.svg.includes('GravityBox'));
  assert.ok(shareDefault.svg.includes(`>${GRAVITYBOX_REPO_SHORT}<`));
  assert.equal(shareDefault.svg.includes('private-user@example.invalid'), false);
  const shareNoQr = renderAnnualSummaryPosterSvg(annual, { theme: 'dark', showQrCode: false });
  assert.equal(shareNoQr.svg.includes('aria-label="QR Code"'), false, 'explicit showQrCode: false disables QR');

  // C1 Anti-collision: long English archetype title pairs cleanly with editorial 2026 year mark (no 126px colliding watermark, no concentric circle totem)
  const enProfileLong = structuredClone(enAnnual);
  enProfileLong.profile.archetype_title = 'Multi-Model Orchestrator';
  const enProfileSvg = renderAnnualSlidePosterSvg(enProfileLong, 'dev_profile', { theme: 'dark' }).svg;
  assert.equal(enProfileSvg.includes('font-size="126"'), false, 'long English title must avoid colliding 126px year watermark');
  assert.ok(enProfileSvg.includes('year-mark-'), 'Slide 8 must render clean top-right 2026 editorial year mark');
  assert.ok(enProfileSvg.includes('>2026<'), 'Slide 8 must render crisp 2026 year mark text');
  assert.equal(enProfileSvg.includes('totem-glow-'), false, 'Slide 8 replaces circular totem icon with clean 2026 year mark');

  // C2 Strict equal-width 2-col grid on Slide 8 (both core quad cards share identical column width)
  const topRects = [...profile916.svg.matchAll(/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)" height="[\d.]+" rx="28"/g)];
  assert.ok(topRects.length >= 2 && topRects[0][2] === topRects[1][2], 'Slide 8 top row cards must share identical column width');

  // Slide 1 Cover includes 365-day activity heatmap & Slide 3 uses Era Ribbon for 12-month data
  assert.ok(cover916.svg.includes('年度编码热力图'), 'cover slide must render activity heatmap');
  assert.ok(monthly916.svg.includes('主力模型时代色带'), '12-month slide must render Model Era Ribbon');

  // Four-Act Editorial Long Scroll checks (no duplicate archetype title, 12 months intact, compact height)
  const longPoster = renderAnnualLongPosterSvg(annual, { theme: 'light', showQrCode: true });
  assert.equal(longPoster.width, 1080);
  assert.ok(longPoster.height > 2900 && longPoster.height <= 4200, `long scroll height ${longPoster.height} should be ~3000-4200px`);
  assert.ok(longPoster.svg.includes('GravityBox'));
  assert.ok(longPoster.svg.includes('2026 年度总结与开发者人格'));
  assert.equal(longPoster.svg.includes('08  ·  2026'), false, 'long scroll omits redundant 08 numeric prefix');
  const archTitle = annual.profile.archetype_title;
  const occurrences = longPoster.svg.split(`>${archTitle}<`).length - 1;
  assert.equal(occurrences, 1, `annual_long must not duplicate archetype title "${archTitle}"`);
  assert.ok(longPoster.svg.includes('完整展示 12 个活跃月'));

  // 8-page PDF enforces canonical 9:16 (1080x1920): default QR only on closing chapter (page 8), qrOnAllPages: true puts QR on all 8
  const pdfDefault = renderAnnualPdfPageSvgs(annual, { theme: 'dark' });
  assert.equal(pdfDefault.pages.length, 8);
  assert.equal(pdfDefault.width, 1080);
  assert.equal(pdfDefault.height, 1920);
  assert.ok(pdfDefault.pages[0].includes('年度总算力里程表'));
  assert.ok(pdfDefault.pages[6].includes('rim-milestones-c-d-m0'));
  for (let i = 0; i < 8; i++) {
    const pageSvg = pdfDefault.pages[i];
    assert.equal(pageSvg.includes('aria-label="QR Code"'), i === 7, `default annual PDF page ${i + 1} QR should only appear on closing slide`);
    assert.ok(pageSvg.includes('GravityBox'));
    assert.ok(pageSvg.includes('height="1920"'), `annual PDF page ${i + 1} must lock height to 1920`);
    assert.equal(pageSvg.includes('private-user@example.invalid'), false);
    assert.equal(pageSvg.includes('secret-prod-server'), false);
  }
  const pdfAllQr = renderAnnualPdfPageSvgs(annual, { theme: 'dark', qrOnAllPages: true });
  for (let i = 0; i < 8; i++) {
    assert.ok(pdfAllQr.pages[i].includes('aria-label="QR Code"'), `qrOnAllPages: true must render QR on page ${i + 1}`);
  }
});

test('IPC insights_poster_svg dispatches card, canonical 3:4 annual_slide, and 8-page annual_pdf_pages cleanly', async () => {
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
    await handleInsightsReadCommand('insights_poster_svg', { kind: 'annual_slide', slideId: 'milestones', aspect: '9:16', year: 'all_time', theme: 'dark' }, r => replies.push(r), fakeCtx),
    true,
  );
  assert.equal(
    await handleInsightsReadCommand('insights_poster_svg', { kind: 'annual_pdf_pages', year: 'all_time', theme: 'light', aspect: '9:16', qrOnAllPages: true }, r => replies.push(r), fakeCtx),
    true,
  );
  assert.equal(replies.length, 3);
  assert.equal(replies[0].ok, true);
  assert.equal(replies[0].kind, 'card');
  assert.ok(replies[0].svg.includes('Coding Rhythm'));
  assert.equal(replies[1].ok, true);
  assert.equal(replies[1].kind, 'annual_slide');
  assert.equal(replies[1].height, 1920, 'IPC annual_slide honors explicit 9:16 aspect (1920px height)');
  assert.ok(replies[1].suggestedFilename.includes('milestones.png'));
  assert.equal(replies[2].ok, true);
  assert.equal(replies[2].kind, 'annual_pdf_pages');
  assert.equal(replies[2].height, 1920, 'IPC annual_pdf_pages locks to canonical 9:16 (1920px height)');
  assert.equal(replies[2].pages.length, 8);
  assert.ok(replies[2].pages[0].includes('aria-label="QR Code"'));
});

test('A07 & A08 poster guarantees: 6th quota pool export not clamped at 4, seriesId routing, unpriced gap bars, and no area fill on zoomed 50%+ baseline', async () => {
  const { nowMs, events, snapshots } = buildRichFixtures();
  const baseReport = computeInsightsReport(events, snapshots, { range: '90d', nowMs, locale: 'en' });

  // A07: 6 quota pools — index 5 & explicit seriesId must differ cleanly from index 4
  const multiReport = structuredClone(baseReport);
  multiReport.cards.quota_value.data.status = 'ready';
  multiReport.cards.quota_value.data.series = Array.from({ length: 6 }, (_, i) => ({
    series_id: `pool_${i}`,
    pool_key: `pool_${i}`,
    pool_display_name: `Pool ${i}`,
    window_kind: '5h',
    subscription_tier: 'PRO',
    avg_implied_full_usd: (i + 1) * 10,
    points: [
      { date_label: '11-01', implied_full_usd: (i + 1) * 10, is_rough: false },
      { date_label: '11-05', implied_full_usd: (i + 1) * 11, is_rough: false },
    ],
  }));
  multiReport.cards.quota_value.data.series_summaries = Array.from({ length: 6 }, (_, i) => ({
    series_id: `pool_${i}`,
    pool_key: `pool_${i}`,
    pool_display_name: `Pool ${i}`,
    window_kind: '5h',
    headline_value: `$${(i + 1) * 10}.00`,
    headline_unit: '2 cycles',
    badge: '2 cycles',
    metrics: [{ label: `Metric${i}`, value: `$${(i + 1) * 10}`, detail: 'ok' }],
  }));

  const ipcReplies = [];
  const fakeCtx = {
    usageManager: {
      getInsightsSummary: async () => multiReport,
      getAnnualReport: async () => computeAnnualReport(events, { year: 2026, nowMs, locale: 'en' }),
    },
  };
  await handleInsightsReadCommand('insights_poster_svg', { kind: 'card', cardId: 'quota_value', subMode: 4, theme: 'dark' }, r => ipcReplies.push(r), fakeCtx);
  await handleInsightsReadCommand('insights_poster_svg', { kind: 'card', cardId: 'quota_value', subMode: 5, theme: 'dark' }, r => ipcReplies.push(r), fakeCtx);
  await handleInsightsReadCommand('insights_poster_svg', { kind: 'card', cardId: 'quota_value', subMode: 0, seriesId: 'pool_5', theme: 'dark' }, r => ipcReplies.push(r), fakeCtx);
  assert.ok(ipcReplies[0].svg.includes('$50.00') && ipcReplies[0].svg.includes('Pool 4'));
  assert.ok(ipcReplies[1].svg.includes('$60.00') && ipcReplies[1].svg.includes('Pool 5'), 'subMode=5 must not clamp to 4');
  assert.ok(ipcReplies[2].svg.includes('$60.00') && ipcReplies[2].svg.includes('Pool 5'), 'seriesId must route directly to matching pool');

  // A08: zoomed cache_hit chart (min >= 50%) must NOT fill area under truncated baseline
  const zoomedCache = renderInsightCardPosterSvg(baseReport, 'cache_hit', { theme: 'dark', subMode: 0 });
  assert.equal(zoomedCache.svg.includes('fill="url(#gb-area-emerald-'), false, 'non-zero 50% floor must omit misleading area fill');

  // A08: compute_value poster renders dashed placeholder & legend for unpriced bucket
  const partialCompute = structuredClone(baseReport);
  partialCompute.cards.compute_value.data.buckets.push({
    key: '2026-12-19',
    label: '12-19',
    usd: 0,
    cache_saved_usd: 0,
    gross_usd: 0,
    save_pct: null,
    tokens: 5000,
    requests: 2,
    priced_requests: 0,
    pricing_status: 'unpriced',
  });
  const unpricedGapPoster = renderInsightCardPosterSvg(partialCompute, 'compute_value', { theme: 'dark', subMode: 0 });
  assert.ok(unpricedGapPoster.svg.includes('Unpriced Gap'), 'compute_value poster must display unpriced gap legend');
  assert.ok(unpricedGapPoster.svg.includes('stroke-dasharray="3 3"'), 'unpriced bucket must render dashed gap indicator');
});

test('D01/D05/D09/D12: poster Zero-PII probe, snapshot pinning & seriesId validation, negative cache savings, and full-unpriced annual guard', async () => {
  // D01: intranet email nickname blocked
  assert.equal(sanitizePosterNickname('a@corp'), '');
  assert.equal(sanitizePosterNickname('@builder'), '@builder');

  // D01: email-shaped raw model & accountId never appear in any card or annual poster (SVG/summary/long/PDF)
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
  const piiEvents = [
    {
      timestamp: Math.floor(Date.UTC(2026, 11, 10, 10, 0, 0) / 1000),
      account_id: 'a@example.invalid',
      account_email_lower: 'a@example.invalid',
      env_kind: 'local',
      env_id: 'local',
      model: 'alice@example.invalid',
      thinking_effort: 'high',
      input_tokens: 1_000,
      output_tokens: 200,
      cached_tokens: 500,
      cache_write_tokens: 0,
      total_tokens: 1_700,
      streaming_duration_seconds: 5,
      ttft_seconds: 0.5,
      source_id: 'pii_s',
      db_file: 'pii_s.pb',
      trajectory_id: 'pii_t',
      usd: 1.5,
      priced: true,
      cache_saved_usd: 0.5,
      cache_read_saved_usd: 0.5,
      cache_write_premium_usd: 0,
    },
  ];
  const piiRep = computeInsightsReport(piiEvents, [], { range: '90d', accountId: 'a@example.invalid', nowMs, locale: 'en' });
  const piiAnnual = computeAnnualReport(piiEvents, { year: 2026, accountId: 'a@example.invalid', nowMs, locale: 'en' });
  for (const cardId of INSIGHT_CARD_ORDER) {
    const res = renderInsightCardPosterSvg(piiRep, cardId, { theme: 'dark' });
    assert.doesNotMatch(res.svg, /alice@example\.invalid|a@example\.invalid/i, `card ${cardId} leaked PII`);
  }
  for (const slideId of ANNUAL_SLIDE_ORDER) {
    const res = renderAnnualSlidePosterSvg(piiAnnual, slideId, { theme: 'dark' });
    assert.doesNotMatch(res.svg, /alice@example\.invalid|a@example\.invalid/i, `annual slide ${slideId} leaked PII`);
  }
  assert.doesNotMatch(renderAnnualSummaryPosterSvg(piiAnnual, { theme: 'dark' }).svg, /alice@example\.invalid|a@example\.invalid/i);
  assert.doesNotMatch(renderAnnualLongPosterSvg(piiAnnual, { theme: 'dark' }).svg, /alice@example\.invalid|a@example\.invalid/i);
  for (const page of renderAnnualPdfPageSvgs(piiAnnual, { theme: 'light' }).pages) {
    assert.doesNotMatch(page, /alice@example\.invalid|a@example\.invalid/i);
  }

  // D09: Negative cache savings never produces "SAVED --" or "$-", preserves negative save_pct
  const negEvents = [
    {
      timestamp: Math.floor(Date.UTC(2026, 11, 10, 10, 0, 0) / 1000),
      account_id: 'acc_1',
      account_email_lower: 'dev@example.invalid',
      env_kind: 'local',
      env_id: 'local',
      model: 'claude-sonnet-4-6',
      thinking_effort: 'high',
      input_tokens: 1_000,
      output_tokens: 200,
      cached_tokens: 0,
      cache_write_tokens: 10_000,
      total_tokens: 11_200,
      streaming_duration_seconds: 5,
      ttft_seconds: 0.5,
      source_id: 'neg_s',
      db_file: 'neg_s.pb',
      usd: 4,
      priced: true,
      cache_saved_usd: -1,
      cache_read_saved_usd: 0,
      cache_write_premium_usd: 1,
    },
  ];
  const negIns = computeInsightsReport(negEvents, [], { range: '30d', nowMs, locale: 'en' });
  const negAnnEn = computeAnnualReport(negEvents, { year: 2026, nowMs, locale: 'en' });
  const negAnnZh = computeAnnualReport(negEvents, { year: 2026, nowMs, locale: 'zh-Hans' });
  for (const svg of [
    renderInsightCardPosterSvg(negIns, 'compute_value', { theme: 'dark', subMode: 0 }).svg,
    renderInsightCardPosterSvg(negIns, 'compute_value', { theme: 'dark', subMode: 1 }).svg,
    renderAnnualSlidePosterSvg(negAnnEn, 'compute_value', { theme: 'dark' }).svg,
    renderAnnualSlidePosterSvg(negAnnEn, 'dev_profile', { theme: 'dark' }).svg,
    renderAnnualSummaryPosterSvg(negAnnEn, { theme: 'dark' }).svg,
    renderAnnualLongPosterSvg(negAnnEn, { theme: 'dark' }).svg,
    renderAnnualSlidePosterSvg(negAnnZh, 'compute_value', { theme: 'dark' }).svg,
  ]) {
    assert.doesNotMatch(svg, /SAVED --/);
    assert.doesNotMatch(svg, /\$-/);
  }
  const negCardRateSvg = renderInsightCardPosterSvg(negIns, 'compute_value', { theme: 'dark', subMode: 1 }).svg;
  assert.match(negCardRateSvg, /-33\.3%/, 'negative cost-cut rate must not be clamped to 0%');

  // D12: Full-unpriced annual compute chapter shows Unpriced / 未计价 and never $0.00; full-priced $0.00 still shows $0.00
  const unpricedAnnual = computeAnnualReport([
    {
      ...negEvents[0],
      model: 'unpriced-custom-v1',
      usd: 0,
      priced: false,
      cache_saved_usd: 0,
      cache_read_saved_usd: 0,
      cache_write_premium_usd: 0,
    },
  ], { year: 2026, nowMs, locale: 'en' });
  const unpricedSlide4 = renderAnnualSlidePosterSvg(unpricedAnnual, 'compute_value', { theme: 'dark' }).svg;
  const unpricedSlide8 = renderAnnualSlidePosterSvg(unpricedAnnual, 'dev_profile', { theme: 'dark' }).svg;
  const unpricedSummary = renderAnnualSummaryPosterSvg(unpricedAnnual, { theme: 'dark' }).svg;
  const unpricedLong = renderAnnualLongPosterSvg(unpricedAnnual, { theme: 'dark' }).svg;
  for (const svg of [unpricedSlide4, unpricedSlide8, unpricedSummary, unpricedLong]) {
    assert.match(svg, /Unpriced/);
    assert.doesNotMatch(svg, /\$0\.00/);
  }
  assert.doesNotMatch(unpricedSlide4, /After Cache/);

  const pricedZeroAnnual = computeAnnualReport([
    {
      ...negEvents[0],
      usd: 0,
      priced: true,
      cache_saved_usd: 0,
      cache_read_saved_usd: 0,
      cache_write_premium_usd: 0,
    },
  ], { year: 2026, nowMs, locale: 'en' });
  const pricedZeroSlide4 = renderAnnualSlidePosterSvg(pricedZeroAnnual, 'compute_value', { theme: 'dark' }).svg;
  assert.match(pricedZeroSlide4, /\$0\.00/, 'genuine full-priced $0.00 must still render $0.00');

  // D12: Partial months — unpriced huge month must not be chosen as USD peak month
  const mixedMonthAnnual = computeAnnualReport([
    { ...negEvents[0], timestamp: Math.floor(Date.UTC(2026, 1, 10, 10, 0, 0) / 1000), usd: 2, priced: true, cache_saved_usd: 0, cache_read_saved_usd: 0, cache_write_premium_usd: 0 },
    { ...negEvents[0], timestamp: Math.floor(Date.UTC(2026, 2, 10, 10, 0, 0) / 1000), model: 'unpriced-x', total_tokens: 9_999_999, usd: 0, priced: false, cache_saved_usd: 0, cache_read_saved_usd: 0, cache_write_premium_usd: 0 },
  ], { year: 2026, nowMs, locale: 'en' });
  const mixedSlide4 = renderAnnualSlidePosterSvg(mixedMonthAnnual, 'compute_value', { theme: 'dark' }).svg;
  assert.doesNotMatch(mixedSlide4, /Peak Month 2026-03/);

  // D05: Export snapshot pinning & strict seriesId matching (including >128-char valid seriesId & missing explicit seriesId)
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { UsageStatsManager } = await import('../dist/usage.js');
  const dir = mkdtempSync(join(tmpdir(), 'gb-d05-snap-'));
  const gemDir = mkdtempSync(join(tmpdir(), 'gb-d05-gem-'));
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: gemDir });
  try {
    let reportUsd = 1;
    const longSeriesId = `pool_${'a'.repeat(160)}_6`;
    const buildSnapReport = () => {
      const r = computeInsightsReport([
        { ...negEvents[0], usd: reportUsd, cache_saved_usd: 0, cache_read_saved_usd: 0, cache_write_premium_usd: 0 },
      ], [], { range: '30d', nowMs, locale: 'en' });
      r.cards.quota_value.data.status = 'ready';
      r.cards.quota_value.data.series = [
        ...Array.from({ length: 5 }, (_, i) => ({
          series_id: `pool_${i}`,
          pool_key: `pool_${i}`,
          pool_display_name: `Pool ${i}`,
          window_kind: '5h',
          subscription_tier: 'PRO',
          avg_implied_full_usd: (i + 1) * 10,
          points: [{ date_label: '12-01', implied_full_usd: (i + 1) * 10, is_rough: false }],
        })),
        {
          series_id: longSeriesId,
          pool_key: 'pool_5',
          pool_display_name: 'Pool 6 Long',
          window_kind: '5h',
          subscription_tier: 'PRO',
          avg_implied_full_usd: 60,
          points: [{ date_label: '12-01', implied_full_usd: 60, is_rough: false }],
        },
      ];
      return r;
    };
    mgr.ledger = {
      queryInsights: async () => buildSnapReport(),
      queryAnnualReport: async () => computeAnnualReport([
        { ...negEvents[0], usd: reportUsd, cache_saved_usd: 0, cache_read_saved_usd: 0, cache_write_premium_usd: 0 },
      ], { year: 2026, nowMs, locale: 'en' }),
      close: async () => {},
    };

    const preview1 = await mgr.getInsightsSummary({ range: '30d', accountId: 'acc_a', environmentId: 'local', locale: 'en' });
    assert.ok(preview1.snapshot_id);

    // Simulate new ledger write updating spend to $2.00
    reportUsd = 2;
    mgr.loadedLedgerMaxSeq += 1;

    const ctx = { usageManager: mgr };
    // Export pinned to preview1.snapshot_id MUST still render $1.00
    const pinnedReplies = [];
    await handleInsightsReadCommand('insights_poster_svg', {
      kind: 'card',
      cardId: 'compute_value',
      range: '30d',
      accountId: 'acc_a',
      environmentId: 'local',
      locale: 'en',
      snapshotId: preview1.snapshot_id,
    }, r => pinnedReplies.push(r), ctx);
    assert.equal(pinnedReplies[0].ok, true);
    assert.match(pinnedReplies[0].svg, /\$1\.00/);
    assert.doesNotMatch(pinnedReplies[0].svg, /\$2\.00/);

    // Expired/unknown snapshotId and cross-scope snapshotId MUST fail
    const badSnapReplies = [];
    await handleInsightsReadCommand('insights_poster_svg', {
      kind: 'card', cardId: 'compute_value', range: '30d', accountId: 'acc_a', environmentId: 'local', locale: 'en', snapshotId: 'old',
    }, r => badSnapReplies.push(r), ctx);
    await handleInsightsReadCommand('insights_poster_svg', {
      kind: 'card', cardId: 'compute_value', range: '30d', accountId: 'acc_b', environmentId: 'local', locale: 'en', snapshotId: preview1.snapshot_id,
    }, r => badSnapReplies.push(r), ctx);
    assert.equal(badSnapReplies[0].ok, false);
    assert.equal(badSnapReplies[1].ok, false);

    // Non-existent explicit seriesId fails; valid >128-char 6th seriesId succeeds
    const seriesReplies = [];
    await handleInsightsReadCommand('insights_poster_svg', {
      kind: 'card', cardId: 'quota_value', range: '30d', accountId: 'acc_a', environmentId: 'local', locale: 'en',
      snapshotId: preview1.snapshot_id, seriesId: 'missing_series',
    }, r => seriesReplies.push(r), ctx);
    await handleInsightsReadCommand('insights_poster_svg', {
      kind: 'card', cardId: 'quota_value', range: '30d', accountId: 'acc_a', environmentId: 'local', locale: 'en',
      snapshotId: preview1.snapshot_id, seriesId: longSeriesId,
    }, r => seriesReplies.push(r), ctx);
    assert.equal(seriesReplies[0].ok, false, 'unknown explicit seriesId must fail instead of falling back');
    assert.equal(seriesReplies[1].ok, true, 'valid >128-char 6th seriesId must export');
    assert.match(seriesReplies[1].svg, /Pool 6 Long/);

    // Refresh preview -> new snapshot renders $2.00
    const preview2 = await mgr.getInsightsSummary({ range: '30d', accountId: 'acc_a', environmentId: 'local', locale: 'en' });
    const refreshedReplies = [];
    await handleInsightsReadCommand('insights_poster_svg', {
      kind: 'card', cardId: 'compute_value', range: '30d', accountId: 'acc_a', environmentId: 'local', locale: 'en',
      snapshotId: preview2.snapshot_id,
    }, r => refreshedReplies.push(r), ctx);
    assert.equal(refreshedReplies[0].ok, true);
    assert.match(refreshedReplies[0].svg, /\$2\.00/);
  } finally {
    await mgr.shutdown(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(gemDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Gravity Replay 4.0: 9 archetype totems, frosted hollow-eye QR, tail-only default QR, light WCAG contrast, adaptive heatmap & 9:16 moments', () => {
  const { nowMs, events } = buildRichFixtures();
  const annualZh = computeAnnualReport(events, { year: 2026, nowMs, locale: 'zh-Hans' });
  const annualEn = computeAnnualReport(events, { year: 2026, nowMs, locale: 'en' });

  // 1) All 9 mature archetype IDs render distinct themed atmospheres + top-right editorial 2026 year mark in both dark and light themes
  const archetypes = [
    'marathon_debugger',
    'night_builder',
    'cache_architect',
    'deep_reasoner',
    'high_velocity_shipper',
    'polyglot_orchestrator',
    'loyal_craftsman',
    'multi_host_engineer',
    'steady_craftsman',
  ];
  const atmosphereSignatures = new Set();
  for (const archId of archetypes) {
    const cloned = structuredClone(annualZh);
    cloned.profile.archetype_id = archId;
    const darkSlide = renderAnnualSlidePosterSvg(cloned, 'dev_profile', { theme: 'dark' });
    const lightSlide = renderAnnualSlidePosterSvg(cloned, 'dev_profile', { theme: 'light' });
    assert.ok(darkSlide.svg.includes('year-mark-dev_profile-c-d'), `${archId} dark Slide 8 must include editorial year mark`);
    assert.ok(lightSlide.svg.includes('year-mark-dev_profile-c-l'), `${archId} light Slide 8 must include editorial year mark`);
    assert.ok(darkSlide.svg.includes('>2026<'), `${archId} dark Slide 8 must display 2026 year mark`);
    const gradMatch = darkSlide.svg.match(/id="year-mark-dev_profile-c-d-yr"[^>]*>([\s\S]*?)<\/linearGradient>/);
    assert.ok(gradMatch && gradMatch[1], `${archId} must emit themed year-mark gradient`);
    atmosphereSignatures.add(gradMatch[1]);
  }
  assert.ok(atmosphereSignatures.size >= 6, 'archetypes must span distinct themed year-mark atmospheres');

  // 2) Frosted fused QR uses hollow stroke finder eyes in dark mode (no jarring solid white sticker tray)
  const slide8Dark = renderAnnualSlidePosterSvg(annualZh, 'dev_profile', { theme: 'dark' });
  assert.ok(slide8Dark.svg.includes('aria-label="QR Code"'));
  assert.ok(slide8Dark.svg.includes('stroke="#EEF4FF"'), 'dark frosted QR must render hollow finder-eye strokes in #EEF4FF');
  assert.equal(slide8Dark.svg.includes('fill="#FFFFFF" stroke="#E2E8F0"'), false, 'dark frosted QR must not use white sticker tray');

  // 3) Default 3:4 chapters 1..7 omit QR; chapter 8 renders QR; explicit qrOnAllPages restores all-page QR
  const slide1Default = renderAnnualSlidePosterSvg(annualZh, 'cover', { theme: 'dark' });
  assert.equal(slide1Default.svg.includes('aria-label="QR Code"'), false, 'Slide 1 defaults to clean colophon without QR');
  const slide1WithQr = renderAnnualSlidePosterSvg(annualZh, 'cover', { theme: 'dark', qrOnAllPages: true });
  assert.ok(slide1WithQr.svg.includes('aria-label="QR Code"'), 'qrOnAllPages: true restores QR on Slide 1');

  // 4) Porcelain Gallery light mode contrast & localization guards on Long Scroll and 9:16 Passport
  const longLightZh = renderAnnualLongPosterSvg(annualZh, { theme: 'light' });
  assert.doesNotMatch(longLightZh.svg, /<text[^>]*fill="#34D399"/i, 'light long scroll text must not use low-contrast neon #34D399 on white');
  assert.ok(longLightZh.svg.includes('fill="#047857"'), 'light long scroll must use WCAG AA deep emerald #047857 for savings text');
  assert.ok(longLightZh.svg.includes('★ 巅峰'), 'Chinese long scroll must localize peak badge as ★ 巅峰');
  assert.equal(longLightZh.svg.includes('>PEAK<'), false, 'Chinese long scroll must not leak English PEAK');
  assert.equal(longLightZh.svg.includes('#090D16'), false, 'Porcelain light medals must not render jet-black discs');

  // 5) 9:16 Social Passport includes Memorable Moments & intuitive scale without fabricated rankings
  const richLarge = structuredClone(annualZh);
  richLarge.totals.total_output_tokens = 15_000_000;
  const passportZh = renderAnnualSummaryPosterSvg(richLarge, { theme: 'dark' });
  assert.ok(passportZh.svg.includes('年度高光瞬间'), '9:16 passport must feature Memorable Moments card');
  assert.ok(passportZh.svg.includes('本技术专著'), '9:16 passport must render intuitive book-scale analogy');
  assert.doesNotMatch(passportZh.svg, /击败|超过\s*9\d%|Top\s*1%/i, 'must never fabricate global percentile rankings');

  const richLargeEn = structuredClone(annualEn);
  richLargeEn.totals.total_output_tokens = 15_000_000;
  const passportEn = renderAnnualSummaryPosterSvg(richLargeEn, { theme: 'dark' });
  assert.ok(passportEn.svg.includes('MEMORABLE MOMENTS'));
  assert.ok(passportEn.svg.includes('books'));

  // 6) Adaptive partial-year heatmap crops partial-year users (Oct–Dec) instead of rendering empty Jan–Sep gray void
  const partialCoverSvg = renderAnnualSlidePosterSvg(annualZh, 'cover', { theme: 'dark' }).svg;
  assert.ok(partialCoverSvg.includes('>10月<'), 'partial-year adaptive heatmap must label starting month 10月');
  assert.ok(partialCoverSvg.includes('>12月<'), 'partial-year adaptive heatmap must label ending month 12月');
  assert.equal(partialCoverSvg.includes('>1月<'), false, 'partial-year adaptive heatmap must not waste width on empty 1月');

  // 7) P0 Quality & Consistency guards: month unit, SSH/Local MRZ, SVG theme-isolated defs, rgba normalization,
  //    singular English medals, consistent 2-decimal <$100 USD, CJK anti-widow wrap, and late-Dec review tone
  const multiMonthZh = structuredClone(annualZh);
  const mSlide = multiMonthZh.slides.find(s => s.id === 'monthly_models');
  const sixMonths = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'].map((month, idx) => ({
    month,
    model_id: idx < 3 ? 'claude-sonnet-4-5' : 'claude-opus-4-6',
    display_name: idx < 3 ? 'Claude Sonnet 4.5' : 'Claude Opus 4.6',
    month_tokens: 1_500_000 + idx * 120_000,
    top_model_tokens: 900_000 + idx * 60_000,
    share_pct: 60,
  }));
  multiMonthZh.monthly_top_models = sixMonths;
  if (mSlide?.data) mSlide.data.months = sixMonths;
  const monthlyZh = renderAnnualSlidePosterSvg(multiMonthZh, 'monthly_models', { theme: 'dark' }).svg;
  assert.match(monthlyZh, /\(\d+ 个月\)/, 'Chinese monthly era legend must use "(N 个月)" instead of "(N月)"');
  assert.doesNotMatch(monthlyZh, /\(\d+月\)/, 'Chinese monthly era legend must never print ambiguous "(N月)"');

  const longDark = renderAnnualLongPosterSvg(annualZh, { theme: 'dark' }).svg;
  assert.match(longDark, /\(\d+ 个月\)/, 'Chinese long scroll monthly legend must use "(N 个月)"');
  assert.ok(longDark.includes('HYBRID-SSH // ZERO-UPLOAD'), 'SSH-active annual report MRZ must state HYBRID-SSH // ZERO-UPLOAD');
  assert.equal(longDark.includes('LOCAL-ONLY'), false, 'MRZ must never hardcode contradictory LOCAL-ONLY');

  const localOnlyAnnual = structuredClone(annualZh);
  const localSessSlide = localOnlyAnnual.slides.find(s => s.id === 'session_depth');
  if (localSessSlide?.data?.environment_share) {
    localSessSlide.data.environment_share.has_ssh = false;
    localSessSlide.data.environment_share.ssh_share_pct = 0;
  }
  const localSummary = renderAnnualSummaryPosterSvg(localOnlyAnnual, { theme: 'dark' }).svg;
  assert.ok(localSummary.includes('LOCAL-WS // ZERO-UPLOAD'), 'Local-only annual report MRZ must state LOCAL-WS // ZERO-UPLOAD');

  const sumDark = renderAnnualSummaryPosterSvg(annualZh, { theme: 'dark' }).svg;
  const sumLight = renderAnnualSummaryPosterSvg(annualZh, { theme: 'light' }).svg;
  assert.ok(sumDark.includes('id="bg-dev_profile-c-d"') && sumLight.includes('id="bg-dev_profile-c-l"'), '9:16 summary defs must be theme-scoped');
  assert.equal(sumDark.includes('rgba(') || sumLight.includes('rgba(') || slide8Dark.svg.includes('rgba('), false, 'annual poster SVG attributes must normalize rgba() for CoreSVG/QuickLook compatibility');

  const singleMedalEn = structuredClone(annualEn);
  singleMedalEn.milestones = singleMedalEn.milestones.slice(0, 1);
  singleMedalEn.longest_streak_range = null;
  const singleMedalSlide8 = renderAnnualSlidePosterSvg(singleMedalEn, 'dev_profile', { theme: 'dark' }).svg;
  assert.ok(singleMedalSlide8.includes('1 annual medal unlocked'), 'Slide 8 fallback streak subtext must use singular "1 annual medal unlocked"');
  const singleMedalSummary = renderAnnualSummaryPosterSvg(singleMedalEn, { theme: 'dark' }).svg;
  assert.ok(singleMedalSummary.includes('1 MEDAL'), '9:16 summary medal pill must use singular "1 MEDAL"');

  const sub100Annual = structuredClone(annualZh);
  sub100Annual.totals.total_cache_saved_usd = 18.9;
  sub100Annual.totals.total_gross_usd = 27.45;
  sub100Annual.totals.total_usd = 8.55;
  const sub100Slide4 = renderAnnualSlidePosterSvg(sub100Annual, 'compute_value', { theme: 'dark' }).svg;
  assert.ok(sub100Slide4.includes('$18.90'), 'USD values between $10 and $99.99 must preserve 2 decimals ($18.90)');
  assert.ok(sub100Slide4.includes('$8.55'), 'USD values under $10 must preserve 2 decimals ($8.55)');

  const deepReasonerAnnual = structuredClone(annualZh);
  deepReasonerAnnual.profile.archetype_id = 'deep_reasoner';
  deepReasonerAnnual.profile.archetype_tagline = '遇到硬骨头从不凑合，习惯把高思考档拉满再一锤定音。';
  const deepReasonerSvg = renderAnnualSlidePosterSvg(deepReasonerAnnual, 'dev_profile', { theme: 'dark' }).svg;
  assert.equal(deepReasonerSvg.includes('>定音。</text>'), false, 'anti-widow wrap must never split "一锤定音。" into an orphan line');

  // 4-char CJK anti-widow regression guard (<= 8 visual units must rebalance, never leave ">刚到底。</text>")
  const marathonAnnual = structuredClone(annualZh);
  marathonAnnual.profile.archetype_id = 'marathon_debugger';
  marathonAnnual.profile.archetype_tagline = '不把根因揪出来绝不收手，一条长线程里硬刚到底。';
  const marathonSvg = renderAnnualSlidePosterSvg(marathonAnnual, 'dev_profile', { theme: 'dark' }).svg;
  assert.equal(marathonSvg.includes('>刚到底。</text>'), false, 'anti-widow wrap must never leave a 4-char CJK widow line');

  const dec31Annual = computeAnnualReport(events, { year: 2026, nowMs: new Date(2026, 11, 31, 23, 50, 0).getTime(), locale: 'zh-Hans' });
  const dec31Cover = dec31Annual.slides.find(s => s.id === 'cover');
  assert.equal(dec31Cover?.eyebrow.includes('进行中'), false, 'late December cover eyebrow must switch to year-end review tone');
  assert.equal(dec31Annual.coverage.is_year_in_progress, true, 'statistical coverage.is_year_in_progress must remain true before Jan 1');

  // 8) Visual & Profile upgrades: composable modifiers + secondary archetype + 2026 year mark + consolidated cache card + brand/model hero
  //    + streamlined 9:16 (no redundant 24h strip / no defensive 5D spectrum) + long scroll 4..6 extra medal pills + left-anchored @Nickname
  const p1Annual = structuredClone(annualZh);
  p1Annual.profile.status = 'ready';
  p1Annual.profile.secondary_archetype_id = 'polyglot_orchestrator';
  p1Annual.profile.modifiers = [
    { id: 'ssh_remote', label: 'SSH 远端协同', detail: '22% 远端开发' },
    { id: 'high_cache', label: '高缓存复用', detail: '88% 缓存命中' },
  ];
  const p1Slide8 = renderAnnualSlidePosterSvg(p1Annual, 'dev_profile', { theme: 'dark', nickname: 'Enzoo404' }).svg;
  assert.ok(p1Slide8.includes('✦ SSH 远端协同'), 'Slide 8 must surface composable modifier pills');
  assert.ok(p1Slide8.includes('兼修 ·'), 'Slide 8 must surface secondary archetype pill');
  assert.equal(p1Slide8.includes('五维工程能力光谱'), false, 'Slide 8 replaces defensive 5-axis spectrum with Memorable Moments + Heatmap');
  assert.ok(p1Slide8.includes('year-mark-dev_profile-c-d'), 'Slide 8 renders clean editorial 2026 year mark');
  assert.ok(p1Slide8.includes('ANTHROPIC · CLAUDE'), 'Primary engine tile must render two-line brand + model hero');
  assert.ok(p1Slide8.includes('@Enzoo404'), 'Masthead must render left-anchored @Nickname');

  const p1Summary = renderAnnualSummaryPosterSvg(p1Annual, { theme: 'dark', nickname: 'Enzoo404' }).svg;
  assert.ok(p1Summary.includes('✦ SSH 远端协同'), '9:16 share card must render composable modifier chips');
  assert.equal(p1Summary.includes('24 小时编码节律'), false, '9:16 share card must omit redundant bottom 24h rhythm strip');
  assert.ok(p1Summary.includes('ANTHROPIC · CLAUDE'), '9:16 share card must use two-line brand + model hero');

  const p1LongSixMedals = structuredClone(p1Annual);
  p1LongSixMedals.milestones = p1LongSixMedals.milestones.slice(0, 3);
  for (let idx = 4; idx <= 6; idx++) {
    p1LongSixMedals.milestones.push({
      id: `extra_${idx}`,
      category: 'ssh',
      label: `多机 SSH 远征（${idx} 台）`,
      badge_value: `${idx}台`,
      badge_sub: '远端',
      tier: 'silver',
      unlocked: true,
    });
  }
  const p1LongSvg = renderAnnualLongPosterSvg(p1LongSixMedals, { theme: 'dark' }).svg;
  assert.ok(p1LongSvg.includes('多机 SSH 远征（4 台）'), 'Long scroll Act III must display extra medals 4..6 pill strip');
  assert.ok(p1LongSvg.includes('多机 SSH 远征（6 台）'), 'Long scroll Act III must include 6th medal in pill strip');
});
