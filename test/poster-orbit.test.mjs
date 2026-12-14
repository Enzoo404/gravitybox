import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPosterAuditFixtures } from '../tools/poster-audit-fixtures.mjs';
import { renderAnnualLongPosterSvg, renderAnnualPdfPageSvgs, renderAnnualSlidePosterSvg } from '../dist/poster/annual-render.js';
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

test('Orbit journey aligns the switch with its month and never infers one from a single model', () => {
  const a = structuredClone(samples['rich-zh']);
  const change = a.model_bond.transition_moment;
  const journey = render(a, 'model_journey');
  assert.match(journey, /6月\s+·\s+Claude Sonnet 4\.6 → Claude Opus 4\.6/);
  const marker = svg => svg.match(/<g aria-label="主力模型切换"><circle cx="([^"]+)"/)?.[1];
  assert.ok(marker(journey));
  change.month = '2026-10';
  const moved = render(a, 'model_journey');
  assert.ok(Number(marker(moved)) > Number(marker(journey)));
  assert.match(moved, /10月\s+·\s+Claude Sonnet 4\.6 → Claude Opus 4\.6/);
  for (const key of ['sparse-zh', 'solo-full-zh']) {
    const solo = render(samples[key], 'model_journey');
    assert.doesNotMatch(solo, /主力模型切换|→/);
    assert.equal(marker(solo), undefined);
  }
});

test('Orbit keeps the larger calendar and monthly labels without altering the editorial heatmap', () => {
  const annual = samples['rich-zh'];
  const mobile = renderAnnualLongPosterSvg(annual, orbit).svg;
  const editorial = renderAnnualLongPosterSvg(annual).svg;
  assert.match(mobile, /font-size="34"[^>]*>1月<\/text>/);
  assert.match(editorial, /font-size="16"[^>]*>1月<\/text>/);
  assert.match(render(annual, 'model_journey'), /font-size="34"[^>]*>06<\/text>/);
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
});
