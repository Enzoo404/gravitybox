import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPosterAuditFixtures } from '../tools/poster-audit-fixtures.mjs';
import { renderAnnualLongPosterSvg, renderAnnualPdfPageSvgs, renderAnnualSlidePosterSvg } from '../dist/poster/annual-render.js';
import {
  renderAnnualSummaryPosterSvg,
  sanitizePosterNickname,
} from '../dist/insights-poster.js';
import { computeAnnualReport } from '../dist/annual-report.js';
import { sanitizePosterPublicModelLabel } from '../dist/poster/text-layout.js';
import { getCanonicalTrustedPublicDisplayValue } from '../dist/model-catalog.js';
import { ORBIT_LONG_HEIGHT } from '../dist/poster/orbit.js';
import { ARCHETYPE_THEMES } from '../dist/poster/tokens.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';

const samples = buildPosterAuditFixtures();
const orbit = { annualStyle: 'orbit' };
const render = (annual, id, opts = {}) => renderAnnualSlidePosterSvg(annual, id, { ...orbit, ...opts }).svg;

test('Orbit IPC uses the same artwork for slides, passport and PDF, preserving the empty guide', async () => {
  const annual = samples['rich-zh'];
  const ctx = { usageManager: { getAnnualReport: async () => annual } };
  for (const kind of ['annual_slide', 'annual_summary', 'annual_pdf_pages']) {
    let result;
    await handleInsightsReadCommand('insights_poster_svg',
      { kind, theme: 'dark', year: 2026, slideId: 'dev_profile' }, reply => { result = reply; }, ctx);
    assert.ok(result.ok);
    const page = result.pages?.[5] ?? result.svg;
    assert.ok(page.includes('-orbit-'));
    assert.equal(page, render(annual, 'dev_profile'));
  }
  const empty = samples['empty-zh'];
  assert.deepEqual(renderAnnualPdfPageSvgs(empty, orbit).pages, renderAnnualPdfPageSvgs(empty).pages);
});

test('Orbit renders the fixture matrix without missing values, personal names or hidden prices', () => {
  for (const annual of Object.values(samples)) {
    for (const theme of ['light', 'dark']) {
      const opts = { ...orbit, theme, forPdf: true, hideEquivalentCost: true, nickname: 'user@example.invalid' };
      const pages = renderAnnualPdfPageSvgs(annual, opts).pages;
      assert.equal(pages.length, annual.has_data ? 6 : 1);
      for (const svg of pages) {
        assert.doesNotMatch(svg, /NaN|undefined|Infinity|example\.invalid|\$|<script|foreignObject/);
        assert.match(svg, /width="1080" height="1440"/);
      }
    }
  }
});

test('Orbit responds to sparse, one-month, historical and unpriced data without inventing a streak', () => {
  const annual = structuredClone(samples['sparse-zh']);
  annual.monthly_top_models = annual.monthly_top_models.slice(0, 1);
  annual.data_availability = 'historical_only';
  const month = render(annual, 'model_journey');
  assert.match(month, /仅含历史账本/);
  assert.doesNotMatch(month, /NaN|Infinity|主力模型切换/);
  assert.doesNotMatch(render(annual, 'memorable_moments'), /连续活跃 1 天|深夜的一次请求/);
  annual.totals.pricing_coverage = 'unpriced';
  assert.doesNotMatch(render(annual, 'compute_alchemy'), /\$/);
  annual.totals.pricing_coverage = 'full';
  annual.totals.total_cache_saved_usd = -18.9;
  // Orbit posters keep a pure usage focus without dollar estimates.
  assert.doesNotMatch(render(annual, 'compute_alchemy'), /\$/);
  assert.doesNotMatch(renderAnnualLongPosterSvg(annual, orbit).svg, /\$/);
  assert.doesNotMatch(renderAnnualLongPosterSvg(annual, { ...orbit, hideEquivalentCost: true }).svg, /额外成本|\$/);
  assert.doesNotMatch(render(annual, 'compute_alchemy', { hideEquivalentCost: true }), /额外成本|\$/);
});

test('Orbit sanitizes external labels, escapes nicknames and draws distinct deterministic badges', () => {
  const annual = structuredClone(samples['rich-en']);
  annual.slides.find(s => s.id === 'model_journey').data.top_models[0].display_name = 'example@example.invalid';
  annual.model_bond.transition_moment.to_display_name = 'example@example.invalid';
  annual.night_moment.model = 'example@example.invalid';
  for (const id of ['model_journey', 'memorable_moments']) {
    assert.doesNotMatch(render(annual, id), /example\.invalid/);
  }
  assert.match(render(annual, 'cover', { nickname: 'A&B' }), /A&amp;B/);
  const shapes = new Set();
  for (const id of Object.keys(ARCHETYPE_THEMES).filter(id => !id.includes('calibrat'))) {
    annual.profile.archetype_id = id;
    const svg = render(annual, 'dev_profile');
    assert.equal(svg, render(annual, 'dev_profile'));
    shapes.add(svg.replace(/<defs>.*?<\/defs>|<text.*?<\/text>|#[\da-f]{6}/gi, ''));
  }
  assert.equal(shapes.size, 9);
});

test('Orbit long export uses the shared IPC route and preserves cost, attribution and history controls', async () => {
  const annual = structuredClone(samples['rich-zh']);
  annual.data_availability = 'historical_only';
  const ctx = { usageManager: { getAnnualReport: async () => annual } };
  let result;
  await handleInsightsReadCommand('insights_poster_svg', {
    kind: 'annual_long', year: 2026, theme: 'dark', nickname: 'Replay', hideEquivalentCost: true,
  }, reply => { result = reply; }, ctx);
  assert.ok(result.ok);
  assert.equal(result.height, ORBIT_LONG_HEIGHT);
  assert.equal(result.width, 1080);
  assert.ok(result.svg.includes(`viewBox="0 0 1080 ${ORBIT_LONG_HEIGHT}"`));
  for (const label of ['@Replay', '仅含历史账本', '编码足迹', '深思架构师', '22:00', '89.4%']) {
    assert.ok(result.svg.includes(label), label);
  }
  assert.doesNotMatch(result.svg, /\$|rgba\(|undefined|NaN/);
  const normal = renderAnnualLongPosterSvg(annual, orbit);
  assert.doesNotMatch(normal.svg, /\$/);
  assert.equal(normal.svg, renderAnnualLongPosterSvg(annual, orbit).svg);
});

test('Orbit long export handles multi-year, private, sparse and empty activity', () => {
  for (const a of Object.values(samples)) {
    for (const theme of ['dark', 'light']) {
      const annual = structuredClone(a);
      const journey = annual.slides.find(s => s.id === 'model_journey');
      if (journey?.data.top_models?.length) journey.data.top_models[0].display_name = 'test@example.invalid';
      const result = renderAnnualLongPosterSvg(annual, {
        ...orbit, theme, hideEquivalentCost: true, nickname: 'test@example.invalid',
      });
      assert.equal(result.height, annual.has_data ? ORBIT_LONG_HEIGHT : 1440);
      assert.doesNotMatch(result.svg, /NaN|Infinity|undefined|\$|example\.invalid|<script/);
      if (!annual.has_data) assert.equal(result.svg, renderAnnualLongPosterSvg(annual, { theme }).svg);
    }
  }
  const all = renderAnnualLongPosterSvg(samples['all-time-en'], orbit);
  assert.match(all.svg, /\d{4}-\d\d — \d{4}-\d\d/);
});

test('Orbit journey focuses footer copy on the leading model and aligns the star with the peak month', () => {
  const a = structuredClone(samples['rich-zh']);
  const journey = render(a, 'model_journey');
  assert.match(journey, /累计陪你走过 [\d.]+[KMB]? Tokens · [\d,]+ 次调用/);
  assert.doesNotMatch(journey, /接棒成为主力|主力模型切换|→/);
  const marker = svg => svg.match(/<g aria-label="月用量峰值"><circle cx="([^"]+)"/)?.[1];
  const initialPeakX = Number(marker(journey));
  assert.ok(Number.isFinite(initialPeakX));
  // 将峰值月移到首月，星标横坐标应随之左移
  for (const row of a.monthly_top_models) row.month_tokens = 100;
  a.monthly_top_models[0].month_tokens = 999_999;
  const movedFirst = render(a, 'model_journey');
  const firstPeakX = Number(marker(movedFirst));
  // 将峰值月移到末月，星标横坐标应随之右移
  a.monthly_top_models[0].month_tokens = 100;
  a.monthly_top_models.at(-1).month_tokens = 999_999;
  const movedLast = render(a, 'model_journey');
  assert.ok(Number(marker(movedLast)) > firstPeakX);

  const enJourney = render(samples['rich-en'], 'model_journey');
  assert.match(enJourney, /Leading model/);
  assert.doesNotMatch(enJourney, /Most-used model/);
  assert.match(enJourney, /Peak month · [\d.]+[KMB]?/);
  assert.match(enJourney, /[\d.]+[KMB]? tokens · [\d,]+ exchanges with you/);
  assert.doesNotMatch(enJourney, /took the lead|Model change|→/);

  // 年度长卷第 2 段与单页保持一致：聚焦主力模型累计量级且不显示月份数字坐标轴
  const longZh = renderAnnualLongPosterSvg(samples['rich-zh'], orbit).svg;
  assert.match(longZh, /累计陪你走过 [\d.]+[KMB]? Tokens · [\d,]+ 次调用/);
  assert.doesNotMatch(longZh, /font-size="36"[^>]*>06<\/text>/);

  // 第 4 章心流时刻统一使用「次调用」，不与第 1 章「场对话」混用
  assert.match(render(samples['rich-zh'], 'rhythm_and_depth'), /此刻灵感最盛 · 共 [\d,]+ 次调用/);

  // 单月场景不应叠画多月峰值星标
  const singleMonth = structuredClone(samples['sparse-zh']);
  singleMonth.monthly_top_models = singleMonth.monthly_top_models.slice(0, 1);
  assert.equal(marker(render(singleMonth, 'model_journey')), undefined);
});

test('Orbit omits raw month-number ticks under monthly waves while keeping heatmap labels', () => {
  const annual = samples['rich-zh'];
  const mobile = renderAnnualLongPosterSvg(annual, orbit).svg;
  const editorial = renderAnnualLongPosterSvg(annual).svg;
  assert.match(mobile, /font-size="34"[^>]*>1月<\/text>/);
  assert.match(editorial, /font-size="16"[^>]*>1月<\/text>/);
  assert.doesNotMatch(render(annual, 'model_journey'), /font-size="34"[^>]*>06<\/text>/);
  assert.doesNotMatch(mobile, /font-size="36"[^>]*>06<\/text>/);
});

test('Every standalone Orbit export pairs Antigravity header with GravityBox credit', async () => {
  const stripInlineTags = (raw) => {
    let out = '';
    let inTag = false;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch === '<') { inTag = true; continue; }
      if (ch === '>') { inTag = false; continue; }
      if (!inTag) out += ch;
    }
    return out;
  };
  const extractText = svg =>
    [...svg.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/g)].map(m => stripInlineTags(m[1]));
  for (const locale of ['zh', 'en']) {
    const annual = samples['rich-' + locale];
    const ctx = { usageManager: { getAnnualReport: async () => annual } };
    for (const theme of ['light', 'dark']) {
      for (const kind of ['annual_slide', 'annual_summary', 'annual_pdf_pages', 'annual_long']) {
        let reply;
        const request = { kind, year: 2026, theme, nickname: 'Replay', hideProgressDots: true, forPdf: kind === 'annual_pdf_pages' };
        await handleInsightsReadCommand('insights_poster_svg', request, r => { reply = r; }, ctx);
        assert.ok(reply.ok);
        const pages = reply.pages ?? [reply.svg];
        assert.equal(pages.length, kind === 'annual_pdf_pages' ? 6 : 1);
        for (const [idx, svg] of pages.entries()) {
          const labels = extractText(svg);
          assert.equal(labels.filter(label => label === 'Antigravity · GravityBox').length, 1, kind);
          assert.ok(labels.includes('REPLAY / 2026'), kind);
          assert.ok(labels.includes('@Replay'), kind);
          assert.doesNotMatch(svg, /Antigravity 用量回顾|Antigravity Usage|by GravityBox|github\.com/);
          if (kind === 'annual_long' || (kind === 'annual_pdf_pages' && idx === 0)) {
            assert.ok(labels.some(label => label.includes('01.01 — 12.21')), kind);
            assert.doesNotMatch(svg, /2026\.01\.01 — 2026\.12\.21/);
          }
        }
      }
    }
  }
  const anonymous = render(samples['rich-zh'], 'cover');
  assert.doesNotMatch(anonymous, /github\.com|@/);
  const allTimeCover = render(samples['all-time-en'], 'cover');
  assert.match(allTimeCover, /\d{4}\.\d\d\.\d\d — \d{4}\.\d\d\.\d\d/);
});

test('Orbit passport reasons express long-thread, late-night and remote habits as percentages with clean fallbacks', () => {
  const annual = structuredClone(samples['rich-zh']);
  const rhythmSlide = annual.slides.find(s => s.id === 'rhythm_and_depth');
  rhythmSlide.data.distribution = [
    { min_turns: 1, max_turns: 5, sessions: 100 },
    { min_turns: 6, max_turns: 20, sessions: 173 },
    { min_turns: 21, max_turns: 50, sessions: 500 },
    { min_turns: 51, max_turns: null, sessions: 224 },
  ];
  annual.profile.archetype_id = 'marathon_debugger';
  assert.match(render(annual, 'dev_profile'), /难题从不浅尝辄止，72\.6% 的对话超过 20 步/);
  const longMarathon = renderAnnualLongPosterSvg(annual, orbit).svg;
  assert.match(longMarathon, /难题从不浅尝辄止，/);
  assert.match(longMarathon, /72\.6% 的对话超过 20 步/);
  assert.doesNotMatch(longMarathon, /超过 20\.\.\.|超过 20…/);

  rhythmSlide.data.hourly_requests = Array.from({ length: 24 }, (_, h) => (h === 23 ? 385 : h === 14 ? 615 : 0));
  annual.profile.archetype_id = 'night_builder';
  assert.match(render(annual, 'dev_profile'), /你把 38\.5% 的对话，留给了寂静深夜/);

  rhythmSlide.data.environment_share = { has_ssh: true, ssh_share_pct: 42.5 };
  annual.profile.archetype_id = 'multi_host_engineer';
  assert.match(render(annual, 'dev_profile'), /本机与远端并肩，42\.5% 的算力跑在远端/);

  rhythmSlide.data.environment_share = { has_ssh: false, ssh_share_pct: 0 };
  assert.match(render(annual, 'dev_profile'), /本机与远端并肩，在多台环境持续交付/);

  // 口径统一与零值/单天边界守卫
  annual.profile.archetype_id = 'high_velocity_shipper';
  assert.match(render(annual, 'dev_profile'), /每个编码日推进 [\d,]+ 次调用/);

  annual.slides.find(s => s.id === 'model_journey').data.deep_thinking_share_pct = 0;
  annual.profile.archetype_id = 'deep_reasoner';
  assert.doesNotMatch(render(annual, 'dev_profile'), /0% 的推理时刻/);

  annual.longest_streak_range = { days: 1, start: '2026-01-01', end: '2026-01-01' };
  annual.profile.archetype_id = 'steady_craftsman';
  assert.doesNotMatch(render(annual, 'dev_profile'), /最长连续 1 天不断档/);
});

test('P1-07/08/09/10, P2-01 & 3:4 Chapter 03 layout: poster accuracy, Zero-PII nickname, and explicit showQrCode=false', async () => {
  const samplePrivateIp = ['192', '168', '1', '10'].join('.');
  assert.equal(sanitizePosterNickname(samplePrivateIp), '');
  assert.equal(sanitizePosterNickname('fe80::1'), '');
  assert.equal(sanitizePosterNickname('dev.internal'), '');
  assert.equal(sanitizePosterNickname('ssh:prod'), '');
  assert.equal(sanitizePosterNickname('Alice Dev'), 'Alice Dev');

  const sampleList = [];
  for (let m = 0; m < 16; m++) {
    const year = 2025 + Math.floor(m / 12);
    const month = (m % 12) + 1;
    const ts = Math.floor(Date.UTC(year, month - 1, 10, 12, 0, 0) / 1000);
    const model = m < 5 ? 'claude-sonnet-4-5' : m < 11 ? 'claude-opus-4-6' : 'gemini-3.1-pro';
    const tokens = m === 0 ? 900_000 : (m === 10 ? 500_000 : 120_000 + m * 10_000);
    sampleList.push({
      timestamp: ts,
      account_id: 'a1',
      account_email_lower: 'dev@example.invalid',
      env_kind: 'local',
      env_id: 'local',
      model,
      thinking_effort: '',
      input_tokens: Math.round(tokens * 0.4),
      output_tokens: Math.round(tokens * 0.2),
      cached_tokens: Math.round(tokens * 0.4),
      cache_write_tokens: 0,
      total_tokens: tokens,
      streaming_duration_seconds: 5,
      ttft_seconds: 1,
      source_id: 's1',
      db_file: 's1.db',
      usd: 1.5,
      priced: true,
      cache_saved_usd: 0.5,
    });
  }
  const repAll = computeAnnualReport(sampleList, { year: 'all_time', locale: 'zh-Hans', nowMs: Date.UTC(2026, 6, 1) });

  const cover = renderAnnualSlidePosterSvg(repAll, 'cover', { aspect: '9:16', theme: 'light' });
  assert.equal(cover.svg.includes('全年 '), false);
  const passportAll = renderAnnualSlidePosterSvg(repAll, 'dev_profile', { aspect: '9:16', theme: 'light' });
  assert.equal(passportAll.svg.includes('全历史编码热力图'), true);

  const ch02 = renderAnnualSlidePosterSvg(repAll, 'model_journey', { aspect: '3:4', theme: 'dark' });
  assert.equal(ch02.height, 1440);
  assert.equal(ch02.suggestedFilename.includes('-3x4'), false);
  assert.equal(ch02.svg.includes('★ '), true, 'visible 12-month window must highlight its own peak');
  assert.equal(ch02.svg.includes('近 12 个活跃月'), true);
  assert.equal(ch02.svg.includes('全年巅峰'), false);

  const rep100k = computeAnnualReport([sampleList[2], sampleList[3]], { year: 2025, locale: 'zh-Hans', nowMs: Date.UTC(2025, 11, 20) });
  const ch05 = renderAnnualSlidePosterSvg(rep100k, 'memorable_moments', { aspect: '3:4', theme: 'dark' });
  assert.equal(ch05.height, 1440);
  assert.equal(ch05.svg.includes('三帧值得记住的时间切片'), true);
  assert.equal(ch05.svg.includes('年度荣耀勋章柜'), false);

  const sumNoQr = renderAnnualSummaryPosterSvg(repAll, { showQrCode: false, qrOnAllPages: true });
  assert.equal(sumNoQr.svg.includes('aria-label="QR Code"'), false);
  assert.equal(sumNoQr.svg.includes('github.com/'), false);
  const pdfNoQr = renderAnnualPdfPageSvgs(repAll, { showQrCode: false, qrOnAllPages: true });
  assert.equal(pdfNoQr.pages.length, 6);
  assert.equal(pdfNoQr.pages.every(p => !p.includes('aria-label="QR Code"') && !p.includes('github.com/')), true);
  const longNoQr = renderAnnualLongPosterSvg(repAll, { showQrCode: false });
  assert.equal(longNoQr.svg.includes('aria-label="QR Code"'), false);
  assert.equal(longNoQr.svg.includes('github.com/'), false);

  let ipcReply = null;
  await handleInsightsReadCommand(
    'insights_poster_svg',
    { kind: 'annual_summary', year: 'all_time', showQrCode: false, locale: 'zh-Hans' },
    val => { ipcReply = val; },
    {
      usageManager: {
        getAnnualReport: async () => repAll,
      },
    }
  );
  assert.equal(ipcReply?.ok, true);
  assert.equal(String(ipcReply?.svg ?? '').includes('aria-label="QR Code"'), false);
});

test('T3-07: sanitizePosterPublicModelLabel 与 getCanonicalTrustedPublicDisplayValue 统一规范美化 slug 与大小写', () => {
  assert.equal(sanitizePosterPublicModelLabel('gemini-4-argon-trial'), 'Gemini 4 Argon Trial');
  assert.equal(sanitizePosterPublicModelLabel('gemini pro'), 'Gemini Pro');
  assert.equal(getCanonicalTrustedPublicDisplayValue('Gemini 4 Argon Trial'), 'Gemini 4 Argon Trial');
});

test('T3-08: Orbit 引擎修复 NaN 缓存命中、0 节省、23:00–00:00、裸 @ 昵称与 Windows 字体回退', () => {
  const annual = structuredClone(samples['rich-zh']);
  annual.totals.overall_cache_hit_pct = Number.NaN;
  annual.totals.total_cache_saved_usd = 0;
  annual.totals.total_sessions = 1234;
  const rhythmSlide = annual.slides.find((s) => s.id === 'rhythm_and_depth');
  rhythmSlide.data.hourly_requests = Array.from({ length: 24 }, (_, h) => (h === 23 ? 500 : 1));
  annual.night_moment = null;

  const longSvg = renderAnnualLongPosterSvg(annual, { annualStyle: 'orbit', nickname: '@' }).svg;
  assert.doesNotMatch(longSvg, /NaN%|节省 \$0\.00|saved \$0\.00|">@</);
  assert.ok(longSvg.includes('1,234 场对话'), '长卷对话数应格式化千分位');
  assert.ok(longSvg.includes('Segoe UI') && longSvg.includes('Microsoft YaHei'), '应包含 Windows 字体回退');

  const rhythmSvg = renderAnnualSlidePosterSvg(annual, 'rhythm_and_depth', { annualStyle: 'orbit' }).svg;
  assert.ok(rhythmSvg.includes('23:00–00:00'), 'peak=23 应显示 23:00–00:00');
  assert.ok(!rhythmSvg.includes('23:00–24:00'));

  const momentsSvg = renderAnnualSlidePosterSvg(annual, 'memorable_moments', { annualStyle: 'orbit' }).svg;
  assert.ok(!momentsSvg.includes('letter-spacing="-8"'), 'night_moment 缺失回退日期不得套用 letter-spacing="-8"');
});

test('poster/annual-render: Orbit 单页 SVG 输出规范化 rgba() 属性，零残留 rgba(', () => {
  const annual = samples['rich-zh'];
  for (const slideId of ['cover', 'year_in_numbers', 'model_journey', 'rhythm_and_depth', 'memorable_moments', 'dev_profile']) {
    const { svg } = renderAnnualSlidePosterSvg(annual, slideId, { annualStyle: 'orbit', theme: 'dark' });
    assert.doesNotMatch(
      svg,
      /\b(?:fill|stroke|stop-color|color)="rgba\(/,
      `Orbit slide ${slideId} 不得在 SVG 属性中残留未规范化的 rgba(...)`,
    );
  }
});
