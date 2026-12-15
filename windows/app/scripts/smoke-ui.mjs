import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = fileURLToPath(new URL('./', import.meta.url));
const appRoot = resolve(scriptDir, '..');
const repoRoot = resolve(appRoot, '..', '..');
const distDir = join(appRoot, 'dist');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export const UNRESOLVED_I18N_KEY_RE =
  /\b(?:nav|overview|accounts|usage|usage_log|insights|annual_report|settings|about|menu_panel|quota|ssh|common|status|sidebar|maintenance|pricing_sheet|assistant_account|oauth)\.[a-z][a-z0-9_.-]+\b/g;

/** Scan windows/app/src for any var(--*) CSS custom property not declared in styles/tokens.css. */
export async function findUndefinedCssVariables(srcRoot = join(appRoot, 'src')) {
  const tokensText = await readFile(join(srcRoot, 'styles', 'tokens.css'), 'utf8');
  const defined = new Set();
  for (const m of tokensText.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) {
    defined.add(m[1]);
  }
  const missing = [];
  const walk = async (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (/\.(?:ts|tsx|css)$/.test(entry.name)) {
        const text = await readFile(full, 'utf8');
        const lines = text.split(/\r?\n/);
        lines.forEach((line, idx) => {
          for (const m of line.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*(?:,|\))/g)) {
            if (!defined.has(m[1])) {
              missing.push(`${m[1]} @ ${full.slice(srcRoot.length + 1)}:${idx + 1}`);
            }
          }
        });
      }
    }
  };
  await walk(srcRoot);
  return missing;
}

/** Browser-side helper snippet for exact alpha-composited WCAG 2.1 contrast & background alpha checks. */
const BROWSER_WCAG_HELPER = `
  const parseColor = (str) => {
    const m = String(str || '').match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,/\\s]+([\\d.]+))?\\s*\\)/i);
    if (!m) return { r: 0, g: 0, b: 0, a: 0 };
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  };
  const blendOver = (fg, bg) => {
    const a = fg.a;
    return {
      r: fg.r * a + bg.r * (1 - a),
      g: fg.g * a + bg.g * (1 - a),
      b: fg.b * a + bg.b * (1 - a),
      a: 1,
    };
  };
  const effectiveBg = (el) => {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const c = parseColor(getComputedStyle(cur).backgroundColor);
      if (c.a > 0) chain.push(c);
      if (c.a >= 0.999) break;
      cur = cur.parentElement;
    }
    let acc = document.documentElement.dataset.theme === 'dark'
      ? { r: 28, g: 28, b: 30, a: 1 }
      : { r: 245, g: 246, b: 249, a: 1 };
    for (let i = chain.length - 1; i >= 0; i--) acc = blendOver(chain[i], acc);
    return acc;
  };
  const relLum = ({ r, g, b }) => {
    const ch = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const contrastRatio = (fgEl, bgEl = fgEl) => {
    const bg = effectiveBg(bgEl);
    const rawFg = parseColor(getComputedStyle(fgEl).color);
    const fg = rawFg.a < 1 ? blendOver(rawFg, bg) : rawFg;
    const l1 = relLum(fg), l2 = relLum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
`;

/** Detect any unresolved GravityBox i18n keys in visible page text. */
export function detectUnresolvedI18nKeys(visibleText) {
  const found = new Set();
  for (const match of String(visibleText ?? '').matchAll(UNRESOLVED_I18N_KEY_RE)) {
    found.add(match[0]);
  }
  return [...found];
}

/** Locate a Chromium/Edge binary suitable for headless CDP smoke runs on macOS, Windows, or Linux. */
export function resolveSmokeBrowserBin({ env = process.env, platform = process.platform, projectRoot = repoRoot, exists = existsSync } = {}) {
  for (const key of ['CHROME_BIN', 'CHROME_PATH', 'PUPPETEER_EXECUTABLE_PATH', 'EDGE_BIN']) {
    const val = env?.[key]?.trim();
    if (val && exists(val)) return val;
  }
  const candidates = [];
  if (platform === 'darwin') {
    const cacheDir = join(projectRoot, '.cache');
    if (exists(cacheDir)) {
      try {
        const entries = readdirSync(cacheDir).filter(name => name.startsWith('test-chrome-')).sort().reverse();
        for (const name of entries) {
          candidates.push(join(cacheDir, name, 'chrome-headless-shell'));
        }
      } catch {}
    }
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else if (platform === 'win32') {
    const pf = env?.ProgramFiles || 'C:\\Program Files';
    const pf86 = env?.['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = env?.LOCALAPPDATA || '';
    candidates.push(
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
    if (localAppData) {
      candidates.push(
        join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      );
    }
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }
  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return candidate;
  }
  return null;
}

/** Build the browser init script that installs a faithful Tauri 2 IPC & event mock using synthetic privacy-safe data. */
export function buildTauriMockInitScript({ version = '1.4.0', initialLanguage = 'zh-Hans', initialTheme = 'light', fixtureProfile = 'default' } = {}) {
  const configJson = JSON.stringify({ version, initialLanguage, initialTheme, fixtureProfile });
  return `(() => {
    const SEED = ${configJson};
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const reset5hIso = new Date(nowMs + 2 * 3600 * 1000 + 35 * 60 * 1000).toISOString();
    const resetWeeklyIso = new Date(nowMs + 4 * 86400 * 1000 + 6 * 3600 * 1000).toISOString();
    const toIsoDay = (offsetDays) => {
      const d = new Date(nowMs + offsetDays * 86400 * 1000);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return y + '-' + m + '-' + day;
    };
    const todayIso = toIsoDay(0);

    const state = {
      tauriCalls: [],
      backendCommands: [],
      usageEventsPayloads: [],
      usageSummaryPayloads: [],
      failNextQuotaRefresh: false,
      failNextScopedUsage: false,
      autostart: false,
      darkMode: SEED.initialTheme === 'dark',
      trayEnglish: SEED.initialLanguage === 'en',
      uiConfig: {
        schema: 2,
        lastPage: 0,
        quotaRefreshMinutes: 0,
        hudEnabled: true,
        autoPricingSyncEnabled: false,
        autoDictionarySyncEnabled: false,
        launchAntigravityOnStart: false,
        syncAntigravityLifecycle: false,
        autoUpdateEnabled: false,
        accountsCollapsed: false,
        menuSelectedTab: 0,
        menuUsagePeriod: 0,
        menuUsageEnvironmentId: 'all',
        menuTrendMetric: 'tokens',
        applicationChannel: 'stable',
        appLanguage: SEED.initialLanguage,
        themeMode: SEED.initialTheme,
        antigravityProxyMode: 'off',
        antigravityProxyManualUrl: '',
        privacyMaskAccounts: false,
      },
      proxy: {
        mode: 'off',
        manualUrl: '',
        effectiveUrl: null,
        source: 'off',
        runningState: 'matched',
      },
      autoSwitchConfig: {
        enabled: true,
        strategy: 'priority',
        monitored_model: 'gemini-3-pro-high',
        reserve_percentage: 20,
        candidate_min_percentage: 50,
      },
      dictionarySync: {
        autoSyncEnabled: false,
        active: false,
        builtinAntigravityVersion: '2.40.0',
        latestAntigravityVersion: '2.40.0',
        entryCount: 1420,
        lastCheckAt: nowSec - 1800,
        lastCheckSuccess: true,
        lastSyncError: null,
      },
      pricingAutoSync: false,
    };

    const sshEnvironments = [
      {
        environmentId: 'ssh:dev-box.example.test',
        kind: 'ssh',
        hostLabel: 'dev-box.example.test',
        lifecycleState: 'online',
        online: true,
        windowCount: 1,
        accountEmail: 'alice@example.test',
        accountName: 'Alice Demo',
        subscriptionTier: 'PRO',
        matchedLocalAccountId: 'acc-alice',
        lastQuotaObservedAt: nowSec - 30,
        lastUsageSyncedAt: nowSec - 45,
        focused: false,
        quota: {
          quotaGroups: [
            {
              key: 'gemini_pro',
              displayName: 'Gemini 3.1 Pro',
              brands: ['gemini'],
              availability: 'available',
              quotaState: 'ok',
              windows: [
                { id: '5h', period: '5h', label: '5h', remaining: 0.82, resetTime: reset5hIso, known: true, stale: false },
                { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.74, resetTime: resetWeeklyIso, known: true, stale: false },
              ],
            },
          ],
        },
      },
      {
        environmentId: 'ssh:prod-gpu-inference-node-us-west-01.example.test',
        kind: 'ssh',
        hostLabel: 'prod-gpu-inference-node-us-west-01.example.test',
        lifecycleState: 'online',
        online: true,
        windowCount: 2,
        accountEmail: 'alice@example.test',
        accountName: 'Alice Demo',
        subscriptionTier: 'PRO',
        matchedLocalAccountId: 'acc-alice',
        lastQuotaObservedAt: nowSec - 60,
        lastUsageSyncedAt: nowSec - 90,
        focused: false,
        quota: {
          quotaGroups: [
            {
              key: 'gemini_pro',
              displayName: 'Gemini 3.1 Pro',
              brands: ['gemini'],
              availability: 'available',
              quotaState: 'ok',
              windows: [
                { id: '5h', period: '5h', label: '5h', remaining: 0.82, resetTime: reset5hIso, known: true, stale: false },
                { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.74, resetTime: resetWeeklyIso, known: true, stale: false },
              ],
            },
          ],
        },
      },
      {
        environmentId: 'ssh:build-node.example.test',
        kind: 'ssh',
        hostLabel: 'build-node.example.test',
        lifecycleState: 'offline_recent',
        online: false,
        windowCount: 0,
        accountEmail: 'bob@example.test',
        accountName: 'Bob Standby',
        subscriptionTier: 'ULTRA',
        matchedLocalAccountId: 'acc-bob',
        lastQuotaObservedAt: nowSec - 3600,
        lastUsageSyncedAt: nowSec - 3600,
        focused: false,
      },
      ...(SEED.fixtureProfile === 'd3_1_unsaved'
        ? [
            {
              environmentId: 'ssh:unsaved-box.example.test',
              kind: 'ssh',
              hostLabel: 'unsaved-box.example.test',
              lifecycleState: 'online',
              online: true,
              windowCount: 1,
              accountEmail: 'unsaved-ssh@example.test',
              accountName: 'Unsaved SSH',
              subscriptionTier: 'PRO',
              lastQuotaObservedAt: nowSec - 40,
              lastUsageSyncedAt: nowSec - 45,
              focused: false,
              quota: {
                quotaGroups: [
                  {
                    key: 'gemini_pro',
                    displayName: 'Gemini 3.1 Pro',
                    brands: ['gemini'],
                    availability: 'available',
                    quotaState: 'ok',
                    windows: [
                      { id: '5h', period: '5h', label: '5h', remaining: 0.72, resetTime: reset5hIso, known: true, stale: false },
                      { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.68, resetTime: resetWeeklyIso, known: true, stale: false },
                    ],
                  },
                ],
              },
            },
          ]
        : []),
    ];

    const quotaGroupsPrimary = [
      {
        key: 'gemini_pro',
        displayName: 'Gemini 3.1 Pro',
        brands: ['gemini'],
        availability: 'available',
        quotaState: 'ok',
        windows: [
          { id: '5h', period: '5h', label: '5h', remaining: 0.82, resetTime: reset5hIso, known: true, stale: false },
          { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.74, resetTime: resetWeeklyIso, known: true, stale: false },
        ],
      },
      {
        key: 'claude_sonnet',
        displayName: 'Claude Sonnet 4.6',
        brands: ['claude'],
        availability: 'available',
        quotaState: 'ok',
        windows: [
          { id: '5h', period: '5h', label: '5h', remaining: 0.64, resetTime: reset5hIso, known: true, stale: false },
          { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.58, resetTime: resetWeeklyIso, known: true, stale: false },
        ],
      },
    ];

    const quotaGroupsStandby = [
      {
        key: 'gemini_pro',
        displayName: 'Gemini 3.1 Pro',
        brands: ['gemini'],
        availability: 'available',
        quotaState: 'ok',
        windows: [
          { id: '5h', period: '5h', label: '5h', remaining: 1.0, resetTime: reset5hIso, known: true, stale: false },
          { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.96, resetTime: resetWeeklyIso, known: true, stale: false },
        ],
      },
    ];

    const trayObsGroups = [
      {
        key: 'gemini_pro',
        displayName: 'Gemini 3.1 Pro',
        brands: ['gemini'],
        availability: 'available',
        quotaState: 'ok',
        windows: [
          {
            id: '5h',
            period: '5h',
            label: '5h',
            remaining: 0.88,
            resetTime: reset5hIso,
            known: true,
            stale: false,
            observedAt: nowSec - 120,
          },
        ],
      },
    ];

    const accounts =
      SEED.fixtureProfile === 'd3_1_local_unsaved'
        ? []
        : SEED.fixtureProfile === 'tray_observed_fallback'
        ? [
            {
              id: 'acc-obs',
              email: 'obs@example.test',
              name: 'Obs Fallback',
              subscription_tier: 'PRO',
              disabled: false,
              validation_blocked: false,
              quotaSourceEnvironmentId: 'local',
              credentialReadiness: { state: 'ready', message: 'Ready' },
              quotaGroups: trayObsGroups,
              quota: { quotaGroups: trayObsGroups },
            },
            {
              id: 'acc-unknown-time',
              email: 'unknown-time@example.test',
              name: 'Unknown Timestamp',
              subscription_tier: 'ULTRA',
              disabled: false,
              validation_blocked: false,
              quotaSourceEnvironmentId: 'local',
              credentialReadiness: { state: 'ready', message: 'Ready' },
              quotaGroups: quotaGroupsStandby,
              quota: { quotaGroups: quotaGroupsStandby },
            },
          ]
        : [
            {
              id: 'acc-alice',
              email: 'alice@example.test',
              name: 'Alice Demo',
              subscription_tier: 'PRO',
              disabled: false,
              validation_blocked: false,
              quota_last_updated: nowSec - 25,
              quotaSourceEnvironmentId: 'local',
              activeRemoteEnvIds: ['ssh:dev-box.example.test'],
              credentialReadiness: { state: 'ready', message: 'Ready' },
              quotaGroups: quotaGroupsPrimary,
              quota: { quotaGroups: quotaGroupsPrimary },
            },
            {
              id: 'acc-bob',
              email: 'bob@example.test',
              name: 'Bob Standby',
              subscription_tier: 'ULTRA',
              disabled: false,
              validation_blocked: false,
              quota_last_updated: nowSec - 300,
              quotaSourceEnvironmentId: 'local',
              credentialReadiness: { state: 'ready', message: 'Ready' },
              quotaGroups: quotaGroupsStandby,
              quota: { quotaGroups: quotaGroupsStandby },
            },
          ];

    const byModel = [
      {
        model: 'Claude Sonnet 4.6',
        modelId: 'claude-sonnet-4-6',
        promptTokens: 320000,
        candidatesTokens: 48000,
        cachedTokens: 210000,
        cacheWriteTokens: 18000,
        totalTokens: 596000,
        requestCount: 42,
        estimatedUsd: 2.34,
        priced: true,
        pricingStatus: 'current',
        avgOutputTps: 68.4,
        speedSampleCount: 38,
        speedOutputTokens: 46200,
        speedDurationSeconds: 675.4,
      },
      {
        model: 'Gemini 3.1 Pro',
        modelId: 'gemini-3.1-pro',
        promptTokens: 410000,
        candidatesTokens: 61500,
        cachedTokens: 280000,
        cacheWriteTokens: 0,
        totalTokens: 751500,
        requestCount: 55,
        estimatedUsd: 1.82,
        priced: true,
        pricingStatus: 'current',
        avgOutputTps: 94.2,
        speedSampleCount: 51,
        speedOutputTokens: 60100,
        speedDurationSeconds: 638.0,
      },
    ];

    const byModelEffort = [
      {
        model: 'Gemini 3.1 Pro',
        modelId: 'gemini-3.1-pro-high',
        thinkingEffort: 'high',
        promptTokens: 260000,
        candidatesTokens: 41500,
        cachedTokens: 180000,
        totalTokens: 481500,
        requestCount: 34,
        estimatedUsd: 1.24,
        priced: true,
        pricingStatus: 'current',
        avgOutputTps: 88.5,
        speedSampleCount: 32,
        speedOutputTokens: 40500,
        speedDurationSeconds: 457.6,
      },
      {
        model: 'Gemini 3.1 Pro',
        modelId: 'gemini-3.1-pro-low',
        thinkingEffort: 'low',
        promptTokens: 150000,
        candidatesTokens: 20000,
        cachedTokens: 100000,
        totalTokens: 270000,
        requestCount: 21,
        estimatedUsd: 0.58,
        priced: true,
        pricingStatus: 'current',
        avgOutputTps: 108.1,
        speedSampleCount: 19,
        speedOutputTokens: 19600,
        speedDurationSeconds: 181.3,
      },
      {
        model: 'Claude Sonnet 4.6',
        modelId: 'claude-sonnet-4-6-thinking',
        thinkingEffort: 'thinking',
        promptTokens: 320000,
        candidatesTokens: 48000,
        cachedTokens: 210000,
        cacheWriteTokens: 18000,
        totalTokens: 596000,
        requestCount: 42,
        estimatedUsd: 2.34,
        priced: true,
        pricingStatus: 'current',
        avgOutputTps: 68.4,
        speedSampleCount: 38,
        speedOutputTokens: 46200,
        speedDurationSeconds: 675.4,
      },
    ];

    const todayHourly = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      totalTokens: hour >= 8 && hour <= 18 ? 45000 + ((hour * 19371) % 140000) : 0,
      requestCount: hour >= 8 && hour <= 18 ? 4 + (hour % 9) : 0,
      estimatedUsd: hour >= 8 && hour <= 18 ? Number((0.18 + (hour % 5) * 0.11).toFixed(2)) : 0,
    }));

    const dailyTrends = Array.from({ length: 14 }, (_, idx) => ({
      date: toIsoDay(idx - 13),
      totalTokens: 650000 + ((idx * 173241) % 900000),
      requestCount: 48 + ((idx * 17) % 60),
      estimatedUsd: Number((2.1 + (idx % 6) * 0.65).toFixed(2)),
    }));

    const availableAccounts = [
      { id: 'acc-alice', label: 'Alice Demo (alice@example.test)', email: 'alice@example.test', name: 'Alice Demo', type: 'account', total_tokens: 1020000, request_count: 74 },
      { id: 'acc-bob', label: 'Bob Standby (bob@example.test)', email: 'bob@example.test', name: 'Bob Standby', type: 'account', total_tokens: 327500, request_count: 23 },
    ];

    const scaleUsageEntries = (rows, multiplier) =>
      rows.map((row) => ({
        ...row,
        promptTokens: Math.round((row.promptTokens || 0) * multiplier),
        candidatesTokens: Math.round((row.candidatesTokens || 0) * multiplier),
        cachedTokens: Math.round((row.cachedTokens || 0) * multiplier),
        ...(typeof row.cacheWriteTokens === 'number'
          ? { cacheWriteTokens: Math.round(row.cacheWriteTokens * multiplier) }
          : {}),
        totalTokens: Math.round((row.totalTokens || 0) * multiplier),
        requestCount: Math.round((row.requestCount || 0) * multiplier),
        estimatedUsd: Number(((row.estimatedUsd || 0) * multiplier).toFixed(2)),
        speedSampleCount: Math.round((row.speedSampleCount || 0) * multiplier),
        speedOutputTokens: Math.round((row.speedOutputTokens || 0) * multiplier),
        speedDurationSeconds: Number(((row.speedDurationSeconds || 0) * multiplier).toFixed(1)),
      }));

    const buildUsageReply = (
      period,
      startDate,
      endDate,
      environmentId = 'all',
      accountId = 'all',
      startSec = null,
      endExclusiveSec = null,
    ) => {
      const hasExactTs =
        period === 'custom' &&
        typeof startSec === 'number' &&
        typeof endExclusiveSec === 'number' &&
        endExclusiveSec > startSec;
      const durationSec = hasExactTs ? endExclusiveSec - startSec : 0;
      const multiplier =
        hasExactTs
          ? durationSec <= 6 * 3600
            ? 0.85
            : durationSec > 2 * 86400
            ? 4.2
            : 2.1
          : period === 'today'
          ? 1
          : period === '7d'
          ? 5
          : period === '30d'
          ? 14
          : period === 'all'
          ? 22
          : 3;
      const totalTokens = Math.round(1347500 * multiplier);
      const requestCount = Math.round(97 * multiplier);
      const estimatedUsd = Number((4.16 * multiplier).toFixed(2));
      const scaledByModel = scaleUsageEntries(byModel, multiplier);
      const scaledByModelEffort = scaleUsageEntries(byModelEffort, multiplier);
      const isCustom = period === 'custom';
      const resolvedStart = startDate || toIsoDay(-6);
      const resolvedEnd = endDate || todayIso;
      const parsedStart = Date.parse(resolvedStart + 'T00:00:00Z');
      const parsedEnd = Date.parse(resolvedEnd + 'T00:00:00Z');
      const dayCount = Number.isFinite(parsedStart) && Number.isFinite(parsedEnd) && parsedEnd >= parsedStart
        ? Math.floor((parsedEnd - parsedStart) / 86400000) + 1
        : 7;
      return {
        ok: true,
        period,
        snapshotId: 'snap-' + period + '-fixture',
        selectedEnvironmentId: environmentId || 'all',
        selectedAccountId: accountId || 'all',
        availableAccounts,
        availableEnvironments: sshEnvironments,
        environmentBreakdown: {
          localSharePct: 74,
          sshSharePct: 26,
          localTokens: Math.round(totalTokens * 0.74),
          sshTokens: Math.round(totalTokens * 0.26),
          localRequests: Math.round(requestCount * 0.74),
          sshRequests: Math.round(requestCount * 0.26),
          hasSshData: true,
          offlineSshHosts: [],
        },
        summary: {
          totalTokens,
          promptTokens: Math.round(730000 * multiplier),
          candidatesTokens: Math.round(109500 * multiplier),
          cachedTokens: Math.round(490000 * multiplier),
          cacheWriteTokens: Math.round(18000 * multiplier),
          requestCount,
          estimatedUsd,
          cacheHitRate: 40.2,
          avgOutputTps: 81.2,
          medianOutputTps: 79.6,
          speedSampleCount: Math.round(89 * multiplier),
          speedOutputTokens: Math.round(106300 * multiplier),
          speedDurationSeconds: Number((1313.4 * multiplier).toFixed(1)),
          hasThinkingEffortVariants: true,
          databasesScanned: 2,
          databasesDiscovered: 2,
          pricedModels: 2,
          unpricedModels: 0,
          lastScannedAt: nowSec - 15,
          availability: 'live',
        },
        byModel: scaledByModel,
        byModelEffort: scaledByModelEffort,
        hasThinkingEffortVariants: true,
        avgOutputTps: 81.2,
        speedSampleCount: Math.round(89 * multiplier),
        speedOutputTokens: Math.round(106300 * multiplier),
        speedDurationSeconds: Number((1313.4 * multiplier).toFixed(1)),
        todayHourly,
        dailyTrends,
        ...(isCustom
          ? {
              customRange: {
                startDate: resolvedStart,
                endDate: resolvedEnd,
                ...(hasExactTs
                  ? {
                      startSec,
                      endExclusiveSec,
                      isExactTimestamp: true,
                      useHourly: durationSec <= 48 * 3600,
                    }
                  : {}),
                dayCount,
                isSingleDay: resolvedStart === resolvedEnd,
              },
            }
          : {}),
      };
    };

    const buildMaintenanceScan = () => ({
      ok: true,
      retentionDays: 7,
      safeBytes: 186400000,
      statefulBytes: 42800000,
      buckets: {
        runtimeCache: { clearableBytes: 186400000, count: 2 },
        historyLogs: { clearableBytes: 42800000, count: 1 },
      },
      entries: [
        { id: 'gpu-cache', name: 'GPUPersistentCache', label: 'GPU Cache', category: 'safe', clearable: true, bytes: 124000000, path: 'C:\\\\Users\\\\demo\\\\AppData\\\\Roaming\\\\Antigravity\\\\GPUCache' },
        { id: 'code-cache', name: 'CodeCache', label: 'Code Cache', category: 'safe', clearable: true, bytes: 62400000, path: 'C:\\\\Users\\\\demo\\\\AppData\\\\Roaming\\\\Antigravity\\\\Code Cache' },
        { id: 'step-logs', name: 'AgentTaskStepLogs', label: 'Expired Task Logs', category: 'stateful', clearable: true, bytes: 42800000, path: 'C:\\Users\\demo\\.gemini\\antigravity\\logs' },
      ],
      protectedEntries: [
        { id: 'state-db', name: 'state.vscdb', label: 'Workspace & Auth State', bytes: 18200000 },
      ],
      snapshots: [],
    });

    const buildPricingPayload = () => ({
      ok: true,
      synced: false,
      prices: {
        'gemini-3.1-pro': { input: 1.25, output: 10.0, cached: 0.3125 },
        'claude-sonnet-4-6': { input: 3.0, output: 15.0, cached: 0.3, cacheWrite: 3.75 },
      },
      retiredPrices: {},
      modelCatalogState: {
        'gemini-3.1-pro': { availability: 'current', hostOrder: 1 },
        'claude-sonnet-4-6': { availability: 'current', hostOrder: 2 },
      },
      pricingStatus: {
        'gemini-3.1-pro': 'current',
        'claude-sonnet-4-6': 'current',
      },
      unpricedLiveModels: [],
      status: {
        enabled: state.pricingAutoSync,
        source: 'builtin',
        lastCheckedAt: nowSec - 600,
        lastSyncedAt: null,
        updatedAt: '2026-11-01',
      },
    });

    const handleBackendRequest = (payload = {}) => {
      const command = String(payload.command || '');
      state.backendCommands.push(command);
      switch (command) {
        case 'status':
          return {
            ok: true,
            status: {
              mode: 'connected',
              appVersion: '2.40.0',
              locale: state.uiConfig.appLanguage === 'en' ? 'en' : 'zh-Hans',
              configuredLanguage: state.uiConfig.appLanguage || 'system',
              translationEnabled: true,
              hudEnabled: Boolean(state.uiConfig.hudEnabled),
              applicationChannel: 'stable',
              activeAccountEmail: 'alice@example.test',
              activeFiveHourQuota: 82,
              activeSubscriptionTier: 'PRO',
              liveAccountEmail: 'alice@example.test',
              accountsRevision: 'rev-1',
              pricingRevision: 1,
              runningTasks: 0,
              environments: sshEnvironments,
              remoteSessions: sshEnvironments,
              sshWindowsCount: 1,
              activeSshHosts: ['dev-box.example.test'],
            },
          };
        case 'dashboard_summary': {
          const today = buildUsageReply('today', undefined, undefined, payload.environmentId || 'all', 'all');
          const dashAcc =
            SEED.fixtureProfile === 'd3_1_local_unsaved'
              ? {
                  total: 0,
                  currentAccountId: null,
                  activeEmail: 'local-live@example.test',
                  configuredEmail: 'local-live@example.test',
                  isLiveVerified: true,
                  activeName: 'Local Live Unsaved',
                  activeTier: 'PRO',
                  liveAccountEmail: 'local-live@example.test',
                  readyCount: 1,
                  autoSwitchEnabled: false,
                  quotaGroups: quotaGroupsPrimary,
                  quota: { quotaGroups: quotaGroupsPrimary },
                }
              : SEED.fixtureProfile === 'tray_observed_fallback'
              ? {
                  ...accounts[0],
                  total: accounts.length,
                  currentAccountId: 'acc-obs',
                  activeEmail: 'obs@example.test',
                  configuredEmail: 'obs@example.test',
                  isLiveVerified: true,
                  activeName: 'Obs Fallback',
                  activeTier: 'PRO',
                  liveAccountEmail: 'obs@example.test',
                  readyCount: 2,
                  autoSwitchEnabled: false,
                }
              : {
                  ...accounts[0],
                  total: accounts.length,
                  currentAccountId: 'acc-alice',
                  activeEmail: 'alice@example.test',
                  configuredEmail: 'alice@example.test',
                  isLiveVerified: true,
                  activeName: 'Alice Demo',
                  activeTier: 'PRO',
                  liveAccountEmail: 'alice@example.test',
                  readyCount: 2,
                  autoSwitchEnabled: state.autoSwitchConfig.enabled,
                };
          return {
            ok: true,
            accounts: dashAcc,
            usage: {
              todayTokens: today.summary.totalTokens,
              totalTokens: today.summary.totalTokens * 12,
              estimatedUsd: today.summary.estimatedUsd,
              allTimeEstimatedUsd: Number((today.summary.estimatedUsd * 12).toFixed(2)),
              requestCount: today.summary.requestCount,
              totalRequestCount: today.summary.requestCount * 12,
              pricingModels: 2,
              todayPricedModels: 2,
              todayHourly,
              byModel,
            },
            environments: sshEnvironments,
            maintenance: { safeBytes: 186400000, statefulBytes: 42800000 },
          };
        }
        case 'account_list':
          return {
            ok: true,
            activeId: SEED.fixtureProfile === 'd3_1_local_unsaved' ? null : accounts[0]?.id ?? null,
            currentAccountId: SEED.fixtureProfile === 'd3_1_local_unsaved' ? null : accounts[0]?.id ?? null,
            identityState: 'verified',
            accounts,
            pendingSwitch: false,
          };
        case 'auto_switch_get':
          return { ok: true, config: { ...state.autoSwitchConfig } };
        case 'auto_switch_set':
          state.autoSwitchConfig = { ...state.autoSwitchConfig, ...(payload.config || {}) };
          return { ok: true, config: { ...state.autoSwitchConfig } };
        case 'auto_switch_best':
          return { ok: true, currentAccount: accounts[0], bestCandidate: accounts[1], account: accounts[1], shouldSwitch: false, reason: 'Current account has healthy quota' };
        case 'usage_summary': {
          state.usageSummaryPayloads.push({
            period: payload.period,
            environmentId: payload.environmentId || 'all',
            accountId: payload.accountId || 'all',
            startSec: payload.startSec ?? null,
            endExclusiveSec: payload.endExclusiveSec ?? null,
          });
          if (state.failNextScopedUsage && ((payload.environmentId && payload.environmentId !== 'all') || (payload.accountId && payload.accountId !== 'all'))) {
            const msg = typeof state.failNextScopedUsage === 'string' ? state.failNextScopedUsage : 'Simulated scoped ledger read error';
            state.failNextScopedUsage = false;
            throw new Error(msg);
          }
          const period = payload.period || 'today';
          const base = buildUsageReply(
            period,
            payload.startDate,
            payload.endDate,
            payload.environmentId,
            payload.accountId,
            payload.startSec ?? null,
            payload.endExclusiveSec ?? null,
          );
          if (period !== 'custom' && (!payload.accountId || payload.accountId === 'all') && (!payload.environmentId || payload.environmentId === 'all')) {
            base.periods = {
              today: buildUsageReply('today'),
              '7d': buildUsageReply('7d'),
              '30d': buildUsageReply('30d'),
              all: buildUsageReply('all'),
            };
          }
          return base;
        }
        case 'usage_events':
          state.usageEventsPayloads.push({
            period: payload.period,
            startDate: payload.startDate,
            endDate: payload.endDate,
            startSec: payload.startSec,
            endExclusiveSec: payload.endExclusiveSec,
            environmentId: payload.environmentId,
            accountId: payload.accountId,
            offset: payload.offset,
            force: payload.force,
          });
          return {
            ok: true,
            snapshot_id: 'snap-events-fixture',
            total: 2,
            rows: [
              {
                id: 'evt-1',
                timestamp: nowSec - 120,
                model: 'gemini-3.1-pro-high',
                thinkingEffort: 'high',
                promptTokens: 18400,
                candidatesTokens: 2450,
                cachedTokens: 12000,
                totalTokens: 32850,
                estimatedUsd: 0.052,
                priced: true,
                outputTps: 91.4,
                environmentId: 'local',
                accountEmail: 'alice@example.test',
              },
              {
                id: 'evt-2',
                timestamp: nowSec - 480,
                model: 'claude-sonnet-4-6-thinking',
                thinkingEffort: 'thinking',
                promptTokens: 24100,
                candidatesTokens: 3120,
                cachedTokens: 16000,
                totalTokens: 43220,
                estimatedUsd: 0.124,
                priced: true,
                outputTps: 69.2,
                environmentId: 'ssh:dev-box.example.test',
                accountEmail: 'alice@example.test',
              },
            ],
          };
        case 'usage_snapshot_release':
          return { ok: true };
        case 'insights_summary': {
          const isEn = state.uiConfig?.appLanguage === 'en';
          const heatmapRow = [0, 0, 0, 0, 0, 0, 0, 1, 2, 4, 6, 5, 3, 4, 5, 6, 5, 4, 3, 4, 7, 9, 11, 5];
          return {
            ok: true,
            report: {
              schema_version: 2,
              meta: {
                range: payload.range || '90d',
                actual_start_date: '2026-09-10',
                actual_end_date: todayIso,
                covered_days: 88,
                active_days: 42,
                total_requests: 1480,
                priced_token_pct: 100,
                available_years: [2026, 2025],
              },
              filters: {
                selected_account_id: payload.accountId || 'all',
                selected_environment_id: payload.environmentId || 'all',
                has_ssh_data: true,
              },
              available_accounts: [
                { id: 'acc-1', email: 'alice@example.test', name: 'Alice', label: 'Alice' },
                { id: 'acc-2', email: 'bob@example.test', name: 'Bob', label: 'Bob' },
              ],
              available_environments: [
                { id: 'local', kind: 'local', label: isEn ? 'Local' : '本机' },
                { id: 'ssh:dev-box.example.test', kind: 'ssh', host_label: 'dev-box', label: 'dev-box', online: true },
              ],
              card_order: ['quota_value', 'compute_value', 'model_mix', 'cache_hit', 'coding_rhythm', 'token_velocity', 'session_depth', 'dev_profile'],
              card_groups: [
                {
                  id: 'spotlight',
                  title: isEn ? 'Identity & Partners' : '核心画像与搭档',
                  cards: [
                    { id: 'dev_profile', weight: 'hero' },
                    { id: 'model_mix', weight: 'wide' },
                  ],
                },
                {
                  id: 'efficiency_value',
                  title: isEn ? 'Efficiency, Value & Quota' : '效率、价值与配额',
                  cards: [
                    { id: 'compute_value', weight: 'standard' },
                    { id: 'cache_hit', weight: 'standard' },
                  ],
                },
                {
                  id: 'rhythm_experience',
                  title: isEn ? 'Rhythm, Depth & Velocity' : '节律、深潜与体感',
                  cards: [
                    { id: 'coding_rhythm', weight: 'standard' },
                    { id: 'session_depth', weight: 'standard' },
                    { id: 'token_velocity', weight: 'standard' },
                    { id: 'quota_value', weight: 'standard' },
                  ],
                },
              ],
              cards: {
                quota_value: {
                  id: 'quota_value',
                  title: isEn ? 'Quota Value' : '额度价值',
                  subtitle: isEn ? 'PRO 5h pool estimate' : 'PRO 5h 池估算',
                  headline_value: '$42.6',
                  headline_unit: '/ 5h',
                  summary_line: isEn ? '4 valid cycles' : '4 个有效周期',
                  badge: 'PRO',
                  metrics: [
                    { id: 'avg', label: isEn ? 'Cycle Avg' : '周期均值', value: '$42.2', detail: '4 cycles' },
                    { id: 'latest', label: isEn ? 'Latest' : '最近周期', value: '$42.6', detail: '12-03' },
                    { id: 'cache', label: isEn ? 'Avg Cache' : '平均缓存', value: '82%', detail: '5h' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Cycle Value Steady' : '满额等效稳定', detail: isEn ? 'Recent 4 cycles averaged $42.2 equivalent value.' : '近 4 个有效周期平均等效价值约 $42.2。' },
                  ],
                  narrative: [isEn ? 'Steady full-cycle equivalent value.' : '近 4 个有效周期平均等效价值约 $42.6。'],
                  sparkline: [36.2, 41.8, 44.5, 42.6],
                  has_data: true,
                  data: {
                    status: 'ready',
                    valid_cycle_count: 4,
                    series: [
                      {
                        series_id: 'claude-5h-pro',
                        pool_key: 'claude',
                        pool_display_name: 'Claude',
                        window_kind: '5h',
                        subscription_tier: 'PRO',
                        avg_implied_full_usd: 42.2,
                        points: [
                          { snapshot_key: 'a1b2c3d4e5f60001', date_label: '2026-11-01', implied_full_usd: 36.2, cache_rate_pct: 78, is_rough: true },
                          { snapshot_key: 'a1b2c3d4e5f60002', date_label: '2026-12-03', implied_full_usd: 42.6, cache_rate_pct: 84, is_rough: false },
                        ],
                      },
                    ],
                    series_summaries: [
                      {
                        series_id: 'claude-5h-pro',
                        pool_key: 'claude',
                        pool_display_name: 'Claude',
                        window_kind: '5h',
                        subscription_tier: 'PRO',
                        headline_value: '$42.6',
                        headline_unit: '/ 5h',
                        avg_implied_full_usd: 42.2,
                        metrics: [
                          { id: 'avg', label: isEn ? 'Cycle Avg' : '周期均值', value: '$42.2', detail: '4 cycles' },
                          { id: 'latest', label: isEn ? 'Latest' : '最近周期', value: '$42.6', detail: '12-03' },
                          { id: 'cache', label: isEn ? 'Avg Cache' : '平均缓存', value: '82%', detail: '5h' },
                        ],
                      },
                    ],
                  },
                },
                compute_value: {
                  id: 'compute_value',
                  title: isEn ? 'Compute Value' : '算力账单',
                  subtitle: isEn ? 'API equivalent' : '等效 API 价值',
                  headline_value: '$410.25',
                  headline_unit: isEn ? 'Saved $184' : '省 $184',
                  summary_line: isEn ? '128M tokens' : '1.28 亿 tokens',
                  metrics: [
                    { id: 'gross', label: isEn ? 'Pre-cache' : '缓存前', value: '$594.3', detail: '-31%' },
                    { id: 'saved', label: isEn ? 'Cache Saved' : '缓存省下', value: '$184.0', detail: '1.45×' },
                    { id: 'unit', label: isEn ? 'Effective Rate' : '折合单价', value: '$3.2/1M', detail: '100%' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Cache Cut Cost 31%' : '缓存压低 31.0% 算力成本', detail: isEn ? 'Peak landed on 12-04 ($61.0).' : '峰值出现在 12-04（$61.0）。' },
                  ],
                  narrative: [isEn ? 'Balanced daily compute usage.' : '日均算力消耗平稳。'],
                  sparkline: [24, 38, 52, 61],
                  has_data: true,
                  data: {
                    pricing_coverage: 'full',
                    total_usd: 410.25,
                    total_cache_saved_usd: 184,
                    total_gross_usd: 594.25,
                    cache_save_pct: 31,
                    cost_breakdown: { output_usd: 190, input_usd: 95, cache_write_usd: 75, cache_read_usd: 50.25, cache_read_gross_saved_usd: 205, cache_write_premium_usd: 21, net_cache_saved_usd: 184, has_breakdown: true },
                    buckets: [
                      { label: '2026-11-28', usd: 24, cache_saved_usd: 11, tokens: 9000000 },
                      { label: '2026-12-04', usd: 61, cache_saved_usd: 28, tokens: 22800000 },
                    ],
                  },
                },
                model_mix: {
                  id: 'model_mix',
                  title: isEn ? 'Model Mix' : '模型偏好',
                  subtitle: isEn ? 'Top model share' : '主力模型占比',
                  headline_value: 'Claude Opus',
                  headline_unit: '54%',
                  badge: isEn ? 'Dual Core' : '双核主力',
                  summary_line: isEn ? '4 models · 54% primary' : '4 款模型 · 主力占 54%',
                  metrics: [
                    { id: 'top', label: isEn ? 'Primary' : '主力引擎', value: '54%', detail: 'Claude Opus' },
                    { id: 'deep', label: isEn ? 'Deep Effort' : '深度思考', value: '38%', detail: 'H/XH/MAX' },
                    { id: 'handoff', label: isEn ? 'Multi-Model' : '多模接力', value: '22%', detail: '14 sessions' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Opus Leads Architecture' : 'Claude Opus 承担 54% 主力吞吐', detail: isEn ? 'Deep thinking concentrates in long sessions.' : '深度思考档集中于长会话攻坚。' },
                  ],
                  narrative: [isEn ? 'Claude Opus leads deep coding.' : 'Claude Opus 为主力编码模型。'],
                  sparkline: [54, 31, 15],
                  has_data: true,
                  data: {
                    default_sub_mode: 0,
                    deep_thinking_share_pct: 38,
                    has_other_trend_series: true,
                    top_models: [
                      { model: 'claude-opus-4-6', display_name: 'Claude Opus 4.6', short_name: 'Opus 4.6', share_pct: 54, requests: 640, tokens: 69000000, usd: 221.5 },
                      { model: 'gemini-3-pro', display_name: 'Gemini 3 Pro', short_name: '3 Pro', share_pct: 31, requests: 480, tokens: 39000000, usd: 127.2 },
                      { model: 'gemini-3-flash', display_name: 'Gemini 3 Flash', short_name: '3 Flash', share_pct: 15, requests: 360, tokens: 20000000, usd: 61.5 },
                    ],
                    trend_models: ['claude-opus-4-6', 'gemini-3-pro'],
                    trend_model_labels: { 'claude-opus-4-6': 'Claude Opus 4.6', 'gemini-3-pro': 'Gemini 3 Pro' },
                    trend_buckets: [
                      { label: '2026-10', shares: { 'claude-opus-4-6': 44, 'gemini-3-pro': 41, __other__: 15 } },
                      { label: '2026-11', shares: { 'claude-opus-4-6': 52, 'gemini-3-pro': 33, __other__: 15 } },
                      { label: '2026-12', shares: { 'claude-opus-4-6': 58, 'gemini-3-pro': 29, __other__: 13 } },
                    ],
                    handoff_pairs: [
                      { from_model: 'claude-opus-4-6', from_display_name: 'Claude Opus', to_model: 'gemini-3-flash', to_display_name: 'Gemini 3 Flash', count: 12 },
                    ],
                  },
                },
                cache_hit: {
                  id: 'cache_hit',
                  title: isEn ? 'Cache Hit' : '缓存效率',
                  subtitle: isEn ? 'Prompt cache ratio' : '提示缓存命中率',
                  headline_value: '82.4%',
                  headline_unit: isEn ? 'Hit Rate' : '命中率',
                  summary_line: isEn ? 'Saved ~$184' : '约省 $184',
                  metrics: [
                    { id: 'warm', label: isEn ? 'Warm Hit' : '热命中率', value: '86.1%', detail: '≥75%' },
                    { id: 'reuse', label: isEn ? 'Write Reuse' : '读写回报', value: '6.8×', detail: 'Cache' },
                    { id: 'gt200k', label: '>200K', value: '12%', detail: 'Prompt' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Healthy Context Reuse' : '长上下文缓存稳定高于 75% 基线', detail: isEn ? '82.4% of prompt tokens served from cache.' : '82.4% 的提示 Token 直接命中缓存。' },
                  ],
                  narrative: [isEn ? 'Strong context reuse.' : '长上下文复用良好。'],
                  sparkline: [76, 80.5, 84.2, 82.4],
                  has_data: true,
                  data: {
                    overall_hit_rate_pct: 82.4,
                    cached_share_pct: 82.4,
                    write_share_pct: 9.2,
                    uncached_share_pct: 8.4,
                    buckets: [
                      { label: '2026-11', hit_rate_pct: 76, cached_tokens: 18000000 },
                      { label: '2026-12', hit_rate_pct: 82.4, cached_tokens: 24000000 },
                    ],
                    by_model: [
                      { display_name: 'Claude Opus', hit_rate_pct: 85.1, write_share_pct: 8.4, cached_tokens: 21000000, requests: 640 },
                      { display_name: 'Gemini 3 Pro', hit_rate_pct: 78.2, write_share_pct: 10.1, cached_tokens: 14000000, requests: 480 },
                    ],
                    prompt_size_buckets: [
                      { id: 'le_32k', requests: 420, share_pct: 28.4, tokens: 8000000 },
                      { id: '32k_100k', requests: 610, share_pct: 41.2, tokens: 38000000 },
                      { id: '100k_200k', requests: 290, share_pct: 19.6, tokens: 44000000 },
                      { id: 'gt_200k', requests: 160, share_pct: 10.8, tokens: 38000000 },
                    ],
                  },
                },
                coding_rhythm: {
                  id: 'coding_rhythm',
                  title: isEn ? 'Coding Rhythm' : '编码节律',
                  subtitle: isEn ? 'Peak hour' : '高频时段',
                  headline_value: '22:00',
                  headline_unit: isEn ? 'Peak' : '峰值',
                  badge: isEn ? 'Evening Flow' : '晚间心流',
                  summary_line: isEn ? '42 active days · 14d streak' : '活跃 42 天 · 最长连击 14 天',
                  metrics: [
                    { id: 'streak', label: isEn ? 'Streak' : '最长连击', value: isEn ? '14d' : '14 天', detail: '11-18 ~ 12-01' },
                    { id: 'split', label: isEn ? 'Weekday' : '工作日', value: '74%', detail: '26%' },
                    { id: 'night', label: isEn ? 'Late Night' : '深夜时刻', value: '01:40', detail: '11-24' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Golden Flow 21:00–23:59' : '黄金心流集中在 21:00–23:59', detail: isEn ? 'Weekday intensity dominates at 74%.' : '工作日占比 74%，最长连击 14 天。' },
                  ],
                  narrative: [isEn ? 'Evening focus window.' : '晚间集中编码。'],
                  sparkline: [2, 8, 16, 38, 20],
                  has_data: true,
                  data: {
                    peak_hour: 22,
                    weekday_share_pct: 74,
                    weekend_share_pct: 26,
                    hourly_requests: [0, 0, 0, 0, 0, 0, 0, 2, 5, 12, 18, 16, 10, 14, 20, 22, 19, 15, 12, 18, 28, 34, 42, 21],
                    heatmap_requests: [heatmapRow, heatmapRow, heatmapRow, heatmapRow, heatmapRow, heatmapRow, heatmapRow],
                    daily: [
                      { date: '2026-12-01', requests: 42, tokens: 3200000 },
                      { date: '2026-12-02', requests: 28, tokens: 2100000 },
                      { date: '2026-12-04', requests: 65, tokens: 5600000 },
                    ],
                  },
                },
                token_velocity: {
                  id: 'token_velocity',
                  title: isEn ? 'Token Velocity' : '生成速度',
                  subtitle: isEn ? 'Weighted output speed' : '加权输出速率',
                  headline_value: '148.6',
                  headline_unit: 'tok/s',
                  summary_line: isEn ? 'Median TTFT 1.42s · P90 3.10s' : '中位首字 1.42s · P90 3.10s',
                  metrics: [
                    { id: 'tps', label: isEn ? 'Avg Speed' : '加权速率', value: '148.6', detail: 'tok/s' },
                    { id: 'ttft', label: isEn ? 'Median TTFT' : '中位首字', value: '1.42s', detail: 'P90 3.10s' },
                    { id: 'stream', label: isEn ? 'Streaming' : '流式时长', value: '2.4h', detail: '90d' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Responsive Streaming' : '输出速率流畅，思考延迟税 +0.8s', detail: isEn ? 'Deep thinking adds 0.8s median TTFT.' : '深度思考档中位首字仅增加 0.8 秒。' },
                  ],
                  narrative: [isEn ? 'Smooth token streaming.' : '近期输出流畅。'],
                  sparkline: [128, 142, 156, 148.6],
                  has_data: true,
                  data: {
                    avg_tps: 148.6,
                    median_ttft_sec: 1.42,
                    p90_ttft_sec: 3.1,
                    buckets: [
                      { label: '2026-11', avg_tps: 132.4, median_ttft_sec: 1.55, p90_ttft_sec: 3.4 },
                      { label: '2026-12', avg_tps: 148.6, median_ttft_sec: 1.42, p90_ttft_sec: 3.1 },
                    ],
                    by_model: [
                      { display_name: 'Gemini 3 Flash', short_name: '3 Flash', avg_tps: 214.0, median_ttft_sec: 0.92, p90_ttft_sec: 1.8 },
                      { display_name: 'Claude Opus', short_name: 'Opus 4.6', avg_tps: 118.4, median_ttft_sec: 1.85, p90_ttft_sec: 3.6 },
                    ],
                    by_effort: [
                      { group: 'standard', requests: 920, avg_tps: 162.0, median_ttft_sec: 1.15, p90_ttft_sec: 2.3 },
                      { group: 'deep', requests: 560, avg_tps: 128.5, median_ttft_sec: 1.95, p90_ttft_sec: 4.1 },
                    ],
                  },
                },
                session_depth: {
                  id: 'session_depth',
                  title: isEn ? 'Session Depth' : '会话深度',
                  subtitle: isEn ? 'Steps per session' : '单会话推理步数',
                  headline_value: '18.4',
                  headline_unit: isEn ? 'steps' : '步/会话',
                  badge: 'SSH 26%',
                  summary_line: isEn ? 'Max 96 steps · P90 42 steps' : '最长 96 步 · P90 42 步',
                  metrics: [
                    { id: 'med', label: isEn ? 'Median' : '中位步数', value: isEn ? '14 steps' : '14 步', detail: 'P90 42' },
                    { id: 'max', label: isEn ? 'Deepest' : '最长战役', value: isEn ? '96 steps' : '96 步', detail: 'Claude Opus' },
                    { id: 'ssh', label: 'SSH', value: '26%', detail: 'dev-box' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Deep Multi-Step Threads' : '偏好多步长线攻坚', detail: isEn ? '36% of sessions exceed 20 reasoning steps.' : '36% 会话超过 20 步推理。' },
                  ],
                  narrative: [isEn ? 'Deep engineering sessions.' : '偏向多轮深度开发。'],
                  sparkline: [18, 46, 28, 8],
                  has_data: true,
                  data: {
                    median_turns: 14,
                    p90_turns: 42,
                    distribution: [
                      { id: 'short', label: isEn ? 'Quick' : '短问', range_label: '1–5', sessions: 18, share_pct: 18 },
                      { id: 'medium', label: isEn ? 'Standard' : '常规', range_label: '6–20', sessions: 46, share_pct: 46 },
                      { id: 'long', label: isEn ? 'Deep' : '长线', range_label: '21–60', sessions: 28, share_pct: 28 },
                      { id: 'deep', label: isEn ? 'Marathon' : '深潜', range_label: '61+', sessions: 8, share_pct: 8 },
                    ],
                    by_model: [
                      { display_name: 'Claude Opus', sessions: 42, avg_turns: 24.5, median_turns: 19, p90_turns: 48, deep_share_pct: 45 },
                      { display_name: 'Gemini 3 Pro', sessions: 31, avg_turns: 13.2, median_turns: 10, p90_turns: 28, deep_share_pct: 22 },
                    ],
                    environment_share: { has_ssh: true, local_share_pct: 74, ssh_share_pct: 26 },
                  },
                },
                dev_profile: {
                  id: 'dev_profile',
                  title: isEn ? 'Dev Profile' : '开发画像',
                  subtitle: isEn ? 'Local signature' : '本机特征画像',
                  headline_value: isEn ? 'Night Architect' : '深夜架构师',
                  headline_unit: '',
                  badge: isEn ? '42 active days' : '42 活跃日',
                  summary_line: isEn ? 'Deep focus · High cache' : '深度长会话 · 高缓存',
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Orthogonal Balance' : '高复用与深夜深潜双核驱动', detail: isEn ? 'Driven by 82.4% cache reuse and deep evening sessions.' : '由 82.4% 高缓存复用与晚间深度攻坚共同塑造。' },
                  ],
                  narrative: [isEn ? 'Late-evening deep dives.' : '晚间攻坚并善用缓存。'],
                  sparkline: [82, 74, 91, 68],
                  has_data: true,
                  data: {
                    status: 'ready',
                    archetype_tagline: isEn ? 'Late-night deep architecture with disciplined context reuse.' : '擅长晚间深度攻坚与高复用长上下文协作。',
                    modifiers: [
                      { id: 'night_owl', label: isEn ? 'Night Owl' : '夜航选手', detail: '22:00' },
                      { id: 'high_cache', label: isEn ? 'Cache Master' : '缓存达人', detail: '82.4%' },
                    ],
                    traits: isEn ? ['Night Owl', 'Cache Master'] : ['夜航选手', '缓存达人'],
                    dimensions: [
                      { id: 'cache_reuse', label: isEn ? 'Cache Reuse' : '上下文复用', axis_short_label: isEn ? 'Cache' : '复用', score_pct: 84, value_label: '82.4%', detail: '≥75%' },
                      { id: 'deep_thinking', label: isEn ? 'Deep Thinking' : '深度思考', axis_short_label: isEn ? 'Thinking' : '思考', score_pct: 76, value_label: '38%', detail: 'H/XH/MAX' },
                      { id: 'session_depth', label: isEn ? 'Session Depth' : '长线攻坚', axis_short_label: isEn ? 'Depth' : '深潜', score_pct: 81, value_label: '18.4', detail: 'P90 42' },
                      { id: 'model_agility', label: isEn ? 'Model Agility' : '多模广度', axis_short_label: isEn ? 'Models' : '多模', score_pct: 68, value_label: '4', detail: 'Multi-model' },
                      { id: 'cadence_stability', label: isEn ? 'Cadence' : '节律稳定', axis_short_label: isEn ? 'Cadence' : '节律', score_pct: 74, value_label: '42d', detail: '14d streak' },
                    ],
                    highlights: [
                      { id: 'streak', label: isEn ? 'Longest Streak' : '最长连击', value: isEn ? '14 days' : '14 天', detail: '2026-11-18 ~ 12-01' },
                      { id: 'peak', label: isEn ? 'Peak Day' : '单日巅峰', value: '5.6M', detail: '2026-12-04' },
                      { id: 'deepest', label: isEn ? 'Deepest Dive' : '最长深潜', value: isEn ? '96 steps' : '96 步', detail: 'Claude Opus' },
                    ],
                  },
                },
              },
            },
          };
        }
        case 'annual_report': {
          const isEn = state.uiConfig?.appLanguage === 'en';
          return {
            ok: true,
            report: {
              has_data: true,
              available_years: [2026, 2025],
              slides: [
                { id: 'cover', eyebrow: '01 / 06', title: isEn ? 'Your 2026' : '你的 2026', headline_value: '128.0M', headline_unit: 'Tokens', caption: '2026-09-10 – ' + todayIso, bullets: [isEn ? '1,480 calls' : '1,480 次调用'], data: {} },
                { id: 'model_journey', eyebrow: '02 / 06', title: isEn ? 'Your Core Engine & Stack' : '最默契的主力与演进', headline_value: 'Claude Opus', headline_unit: '54%', caption: isEn ? 'Model share & evolution' : '本命引擎与时代演变', bullets: [], data: { top_models: [{ display_name: 'Claude Opus', share_pct: 54 }, { display_name: 'Gemini Pro', share_pct: 31 }], months: [{ month: '2026-10', display_name: 'Gemini Pro', share_pct: 52, month_tokens: 40_000_000, intensity_pct: 80 }, { month: '2026-11', display_name: 'Claude Opus', share_pct: 60, month_tokens: 50_000_000, intensity_pct: 100 }] } },
                { id: 'compute_alchemy', eyebrow: '03 / 06', title: isEn ? 'The Compound Power of Cache' : '上下文复用的复利奇迹', headline_value: '$410.25', headline_unit: '82.4%', caption: isEn ? 'Monthly spend & cache savings' : '月度算力与缓存节省', bullets: [], data: { monthly: [{ month: '2026-10', usd: 120, cache_saved_usd: 220 }, { month: '2026-11', usd: 180, cache_saved_usd: 340 }, { month: '2026-12', usd: 110.25, cache_saved_usd: 195 }] } },
                { id: 'rhythm_and_depth', eyebrow: '04 / 06', title: isEn ? 'When Flow Runs Deep' : '心流节律与最深一役', headline_value: '22:00', headline_unit: isEn ? '96 steps' : '96 步', caption: isEn ? 'Hourly activity & deep threads' : '24 小时生物钟与深潜战役', bullets: [], data: { hourly_requests: [0,0,0,0,0,0,0,2,5,12,18,16,10,14,20,22,19,15,12,18,28,34,42,21] } },
                { id: 'memorable_moments', eyebrow: '05 / 06', title: isEn ? 'Timestamps Worth Keeping' : '值得铭记的时间坐标', headline_value: '2026-10-18', headline_unit: '130.3M', caption: isEn ? 'Three real moments' : '三帧真实瞬间', bullets: [], data: {} },
                { id: 'dev_profile', eyebrow: '06 / 06', title: isEn ? 'Developer Passport' : '年度开发者档案', headline_value: isEn ? 'Midnight Architect' : '午夜星轨建筑师', headline_unit: '2026', caption: 'GravityBox', bullets: [], data: { traits: isEn ? ['Night Owl', 'Cache Master'] : ['夜航选手', '缓存达人'] } },
              ],
            },
          };
        }
        case 'insights_poster_svg': {
          const isLong = payload.kind === 'annual_long';
          const h = isLong ? 2400 : 1440;
          const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="' + h + '" viewBox="0 0 1080 ' + h + '"><rect width="1080" height="' + h + '" fill="#111214"/><text x="68" y="120" fill="#F4F0E8" font-size="48">GravityBox</text></svg>';
          if (isLong) {
            return { ok: true, width: 1080, height: h, svg, suggestedFilename: 'GravityBox-Replay-2026-long.png' };
          }
          const pages = Array.from({ length: 6 }, () => ({ width: 1080, height: 1440, svg }));
          return { ok: true, width: 1080, height: 1440, svg, pages, suggestedFilename: 'GravityBox-Replay-2026.png' };
        }
        case 'maintenance_scan':
          return buildMaintenanceScan();
        case 'maintenance_preflight':
        case 'account_switch_preflight':
          return { ok: true, state: 'safe', running: false, appRunning: false, uiRunning: false, stableRunning: false, insidersRunning: false, detachedDaemonCount: 0, safe: true };
        case 'proxy_get':
          return { ok: true, proxy: { ...state.proxy }, ...state.proxy };
        case 'proxy_set': {
          const nextMode = payload.mode || 'off';
          const nextManual = payload.manualUrl || '';
          const nextEffective = nextMode === 'manual' ? (nextManual || null) : null;
          const isMismatch = nextEffective === 'http://127.0.0.1:10808';
          state.proxy = {
            mode: nextMode,
            manualUrl: nextManual,
            effectiveUrl: nextEffective,
            source: nextMode,
            runningState: nextMode === 'off' ? undefined : (isMismatch ? 'mismatch' : 'matched'),
            runningActualUrl: nextMode === 'off' ? null : (isMismatch ? 'http://127.0.0.1:7890' : nextEffective),
          };
          return { ok: true, proxy: { ...state.proxy }, ...state.proxy };
        }
        case 'dictionary_sync_status':
          return { ok: true, status: { ...state.dictionarySync } };
        case 'dictionary_sync_set':
          state.dictionarySync.autoSyncEnabled = Boolean(payload.enabled);
          return { ok: true, status: { ...state.dictionarySync } };
        case 'dictionary_sync_check':
          state.dictionarySync.lastCheckAt = Math.floor(Date.now() / 1000);
          state.dictionarySync.lastCheckSuccess = true;
          state.dictionarySync.lastSyncError = null;
          return {
            ok: true,
            synced: true,
            upToDateWithBuiltin: true,
            active: Boolean(state.dictionarySync.active),
            entryCount: state.dictionarySync.entryCount,
            builtinAntigravityVersion: state.dictionarySync.builtinAntigravityVersion,
            latestAntigravityVersion: state.dictionarySync.latestAntigravityVersion,
            status: { ...state.dictionarySync },
          };
        case 'dictionary_sync_clear':
          state.dictionarySync.active = false;
          return {
            ok: true,
            restored: true,
            entryCount: state.dictionarySync.entryCount,
            builtinAntigravityVersion: state.dictionarySync.builtinAntigravityVersion,
            status: { ...state.dictionarySync },
          };
        case 'api_pricing_get':
        case 'pricing_sync_check':
          return buildPricingPayload();
        case 'pricing_sync_set':
          state.pricingAutoSync = Boolean(payload.enabled);
          return { ok: true };
        case 'release_update_check':
          if (state.releaseUpdateReply) return state.releaseUpdateReply;
          return {
            ok: true,
            currentVersion: SEED.version,
            latestVersion: SEED.version,
            hasUpdate: false,
            releaseUrl: 'https://github.com/Enzoo404/gravitybox/releases/tag/v' + SEED.version,
            publishedAt: '2026-11-28T00:00:00Z',
          };
        case 'release_update_download_start':
          state.updateDownloadState = state.nextUpdateDownloadState || {
            phase: 'downloading',
            version: payload.version || '9.9.9',
            tagName: payload.tagName || 'v9.9.9',
            downloadedBytes: 12 * 1024 * 1024,
            totalBytes: 25 * 1024 * 1024,
            percent: 48,
            silent: Boolean(payload.silent),
            cached: false,
            error: null,
            errorCode: null,
          };
          return { ok: true, state: state.updateDownloadState };
        case 'release_update_download_status':
          return {
            ok: true,
            state: state.updateDownloadState || {
              phase: 'idle',
              version: null,
              tagName: null,
              downloadedBytes: 0,
              totalBytes: null,
              percent: null,
              silent: false,
              cached: false,
              error: null,
              errorCode: null,
            },
          };
        case 'release_update_download_cancel':
          state.updateDownloadState = {
            ...(state.updateDownloadState || {}),
            phase: 'cancelled',
            silent: false,
          };
          return { ok: true, state: state.updateDownloadState };
        case 'language_set':
          state.uiConfig.appLanguage = payload.language || 'system';
          return { ok: true };
        case 'hud_set':
          state.uiConfig.hudEnabled = Boolean(payload.enabled);
          return { ok: true };
        case 'privacy_mask_set':
          state.uiConfig.privacyMaskAccounts = Boolean(payload.enabled);
          return { ok: true, privacyMaskAccounts: Boolean(payload.enabled) };
        case 'task_list':
          return { ok: true, tasks: [] };
        case 'account_save_current':
        case 'account_export_backup':
        case 'account_switch':
        case 'account_switch_rollback':
        case 'account_rename':
        case 'account_delete':
        case 'account_reorder':
        case 'auto_switch_set':
        case 'pause':
        case 'resume':
        case 'translation_set':
          if (state.backendOverrides && Object.prototype.hasOwnProperty.call(state.backendOverrides, command)) {
            const override = state.backendOverrides[command];
            delete state.backendOverrides[command];
            return typeof override === 'function' ? override(payload) : override;
          }
          return { ok: true };
        case 'account_switch_preflight':
          if (state.backendOverrides && Object.prototype.hasOwnProperty.call(state.backendOverrides, command)) {
            const override = state.backendOverrides[command];
            delete state.backendOverrides[command];
            return typeof override === 'function' ? override(payload) : override;
          }
          return {
            ok: true,
            uiRunning: false,
            insidersRunning: false,
            detachedDaemonCount: 0,
            detachedDaemonKinds: [],
            detachedDaemonPids: [],
          };
        case 'quota_refresh_start':
        case 'quota_refresh_all':
        case 'quota_refresh':
        case 'remote_quota_refresh':
          if (state.failNextQuotaRefresh) {
            const msg = typeof state.failNextQuotaRefresh === 'string' ? state.failNextQuotaRefresh : 'Simulated quota refresh error';
            state.failNextQuotaRefresh = false;
            throw new Error(msg);
          }
          return { ok: true, refreshed: true };
        default:
          throw new Error('Unregistered mock backend command: ' + String(command));
      }
    };

    let nextCbId = 1;
    const callbacks = new Map();
    const listeners = new Map();

    window.__GB_SMOKE_STATE__ = state;
    window.__GB_SMOKE_EMIT__ = (eventName, payload) => {
      const map = listeners.get(eventName);
      if (!map) return 0;
      let fired = 0;
      for (const [, handlerId] of map.entries()) {
        const entry = callbacks.get(handlerId);
        if (entry && typeof entry.callback === 'function') {
          entry.callback({ event: eventName, id: handlerId, payload });
          fired += 1;
        }
      }
      return fired;
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener(event, eventId) {
        const map = listeners.get(event);
        if (map) map.delete(eventId);
      },
    };
    window.__TAURI_INTERNALS__ = {
      transformCallback(callback, once = false) {
        const id = nextCbId++;
        callbacks.set(id, { callback, once });
        return id;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      convertFileSrc(filePath, protocol = 'asset') {
        return protocol + '://localhost/' + encodeURIComponent(String(filePath || ''));
      },
      async invoke(cmd, args = {}) {
        state.tauriCalls.push(cmd);
        switch (cmd) {
          case 'plugin:event|listen': {
            const id = nextCbId++;
            if (!listeners.has(args.event)) listeners.set(args.event, new Map());
            listeners.get(args.event).set(id, args.handler);
            return id;
          }
          case 'plugin:event|unlisten':
            return null;
          case 'backend_request':
            return handleBackendRequest(args.payload);
          case 'load_ui_config':
            return { ...state.uiConfig };
          case 'save_ui_config':
            state.uiConfig = { ...state.uiConfig, ...(args.config || {}) };
            return { ...state.uiConfig };
          case 'broadcast_privacy_mask':
            return null;
          case 'get_app_info':
            return {
              version: SEED.version,
              stateDir: 'C:\\\\Users\\\\demo\\\\AppData\\\\Roaming\\\\GravityBox',
              pipeName: '\\\\\\\\.\\\\pipe\\\\gravitybox-0123456789abcdef-fedcba9876543210',
              osLabel: 'Windows 11 x86_64 (Smoke Mock)',
              installMode: state.installMode || 'nsis',
              installDir: (state.installMode || 'nsis') === 'nsis'
                ? 'C:\\\\Users\\\\demo\\\\AppData\\\\Local\\\\Programs\\\\GravityBox'
                : null,
              antigravity: {
                installDir: 'C:\\\\Users\\\\demo\\\\AppData\\\\Local\\\\Programs\\\\Antigravity',
                exePath: 'C:\\\\Users\\\\demo\\\\AppData\\\\Local\\\\Programs\\\\Antigravity\\\\Antigravity.exe',
                installed: true,
                version: '2.40.0',
                running: true,
                debugPortReady: true,
              },
            };
          case 'consume_post_update_notice':
            return state.postUpdateNotice || null;
          case 'install_windows_update':
            state.installedUpdateVersions = state.installedUpdateVersions || [];
            state.installedUpdateVersions.push(args?.version || '');
            if (state.holdInstallPending) {
              return await new Promise((resolve, reject) => {
                state.releasePendingInstall = resolve;
                state.rejectPendingInstall = reject;
              });
            }
            return null;
          case 'get_autostart':
            return state.autostart;
          case 'set_autostart':
            state.autostart = Boolean(args.enabled);
            return null;
          case 'get_antigravity_running':
            return true;
          case 'set_window_dark_mode':
            state.darkMode = Boolean(args.isDark);
            return null;
          case 'sync_tray_language':
            state.trayEnglish = Boolean(args.isEnglish);
            return null;
          case 'set_tray_autohide_suppressed':
          case 'show_main_window':
          case 'hide_tray_window_cmd':
          case 'open_external_url':
          case 'open_folder':
          case 'reveal_in_explorer':
          case 'open_recycle_bin':
          case 'restart_backend':
          case 'launch_antigravity_cmd':
          case 'save_json_file':
          case 'save_csv_file':
          case 'save_binary_file':
          case 'quit_app':
            return null;
          case 'plugin:dialog|save':
            return state.nextSaveDialogPath || null;
          case 'safe_relaunch_antigravity_cmd':
            return { ok: true, debugPortReady: true, needsBackgroundExitConfirmation: false, reason: 'ready', message: 'Ready' };
          case 'quit_antigravity_and_wait_cmd':
            return { closed: true, reason: 'clean_exit' };
          default:
            return null;
        }
      },
    };
  })();`;
}

export class MinimalCDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = null;
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  async connect() {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error('CDP connect timeout')), 8000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolveOpen(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); rejectOpen(new Error('CDP connect failed')); }, { once: true });
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (typeof msg.id === 'number') {
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error) waiter.reject(new Error(`CDP ${waiter.method} error: ${msg.error.message || msg.error.code}`));
        else waiter.resolve(msg.result ?? {});
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params ?? {});
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolveCmd, rejectCmd) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCmd(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, { method, resolve: resolveCmd, reject: rejectCmd, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed';
      throw new Error(`Page eval exception: ${desc}`);
    }
    return res.result?.value;
  }
  close() {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('CDP closed'));
    }
    this.pending.clear();
    try { this.ws?.close(); } catch {}
  }
}

async function waitUntil(fn, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 60));
  }
  throw new Error(`等待超时 [${label}]${lastErr ? ': ' + lastErr.message : ''}`);
}

export function startDistServer({ preview = false, version = '1.4.0' } = {}) {
  const mockScript = preview ? buildTauriMockInitScript({ version }) : null;
  return new Promise((resolveSrv, rejectSrv) => {
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (preview && url.pathname === '/__smoke_tauri_mock.js') {
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(mockScript);
          return;
        }
        if (url.pathname === '/favicon.ico' && !existsSync(join(distDir, 'favicon.ico'))) {
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
        const fullPath = resolve(distDir, relPath);
        if (!fullPath.startsWith(distDir + (process.platform === 'win32' ? '\\' : '/')) && fullPath !== join(distDir, 'index.html')) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        let data = await readFile(fullPath);
        const ext = extname(fullPath).toLowerCase();
        if (preview && ext === '.html') {
          const html = data.toString('utf8').replace('<head>', '<head><script src="/__smoke_tauri_mock.js"></script>');
          data = Buffer.from(html, 'utf8');
        }
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end('Not Found');
      }
    });
    server.once('error', rejectSrv);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveSrv({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function cliFlagValue(args, flag) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) return args[i + 1] ?? null;
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return null;
}

async function captureShot(cdp, screenshotDir, filename) {
  if (!screenshotDir) return;
  await new Promise(r => setTimeout(r, 150));
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(screenshotDir, filename), Buffer.from(data, 'base64'));
}

async function assertViewHealthy(cdp, label, errors) {
  await new Promise(r => setTimeout(r, 120));
  assert.equal(errors.length, 0, `${label} 出现页面/控制台错误:\n${errors.join('\n')}`);
  const metrics = await cdp.evaluate(`(() => {
    const text = document.body?.innerText || '';
    const docEl = document.documentElement;
    const overflow = Math.max(0, (docEl.scrollWidth || 0) - (docEl.clientWidth || 0));
    return { textLen: text.trim().length, text, overflow, theme: docEl.dataset.theme || '' };
  })()`);
  assert.ok(metrics.textLen > 30, `${label} 页面文本为空或疑似白屏 (len=${metrics.textLen})`);
  assert.ok(metrics.overflow <= 4, `${label} 存在横向溢出 (${metrics.overflow}px)`);
  const unresolved = detectUnresolvedI18nKeys(metrics.text);
  assert.deepEqual(unresolved, [], `${label} 存在未解析的 i18n Key: ${unresolved.join(', ')}`);
  return metrics;
}

async function runSmoke({ screenshotDir = null } = {}) {
  const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'));
  const version = pkg.version || '1.4.0';
  if (!existsSync(join(distDir, 'index.html'))) {
    throw new Error(`未找到生产前端构建产物：${join(distDir, 'index.html')}，请先运行 npm --prefix windows/app run build`);
  }
  const browserBin = resolveSmokeBrowserBin();
  if (!browserBin) {
    throw new Error('未找到可用 Chromium/Edge 测试浏览器，请通过 CHROME_BIN 指定路径');
  }
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const { server, origin } = await startDistServer({ preview: false, version });
  const profileDir = await mkdtemp(join(tmpdir(), 'gb-win-ui-smoke-'));
  let browser = null;
  let browserCdp = null;
  let browserStderr = '';
  const openClients = [];
  const checks = [];

  const runCheck = async (name, fn) => {
    const started = performance.now();
    await fn();
    const ms = Math.round(performance.now() - started);
    checks.push({ name, ok: true, ms });
    process.stdout.write(`[smoke-win-ui] PASS ${name} (${ms}ms)\n`);
  };

  try {
    browser = spawn(
      browserBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        `--user-data-dir=${profileDir}`,
        '--remote-debugging-port=0',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    browser.stderr?.on('data', chunk => { browserStderr = (browserStderr + chunk.toString('utf8')).slice(-8000); });

    const port = await waitUntil(async () => {
      if (browser.exitCode !== null) {
        throw new Error(`测试浏览器提前退出 (code=${browser.exitCode}): ${browserStderr.slice(-400)}`);
      }
      const raw = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8');
      const num = Number(raw.split(/\r?\n/)[0]);
      return Number.isInteger(num) && num > 0 ? num : null;
    }, 20000, 'DevToolsActivePort');

    const versionInfo = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    browserCdp = new MinimalCDP(versionInfo.webSocketDebuggerUrl);
    await browserCdp.connect();
    openClients.push(browserCdp);

    const openMockedPage = async ({ hash, width, height, initialTheme = 'light', initialLanguage = 'zh-Hans', fixtureProfile = 'default' }) => {
      const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
      const pageTarget = await waitUntil(async () => {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return list.find(t => t.id === targetId) || null;
      }, 8000, `target ${hash}`);
      const cdp = new MinimalCDP(pageTarget.webSocketDebuggerUrl);
      await cdp.connect();
      openClients.push(cdp);

      const errors = [];
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Log.enable').catch(() => {});
      cdp.on('Runtime.exceptionThrown', (params) => {
        const desc = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Uncaught exception';
        errors.push(`[exception] ${desc}`);
      });
      cdp.on('Runtime.consoleAPICalled', (params) => {
        if (params.type === 'error') {
          const msg = (params.args || []).map(a => a.value ?? a.description ?? a.type).join(' ');
          errors.push(`[console.error] ${msg}`);
        }
      });
      cdp.on('Log.entryAdded', (params) => {
        if (params.entry?.level === 'error') {
          const urlSuffix = params.entry.url ? ` (${params.entry.url})` : '';
          errors.push(`[log.error] ${params.entry.text || ''}${urlSuffix}`);
        }
      });

      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: initialTheme }],
      });
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: buildTauriMockInitScript({ version, initialTheme, initialLanguage, fixtureProfile }),
      });
      await cdp.send('Page.navigate', { url: `${origin}/index.html${hash}` });
      const readyExpr = hash.includes('#annual')
        ? `document.readyState === 'complete' && Boolean(document.querySelector('[data-testid="annual-report-modal"]'))`
        : `document.readyState === 'complete' && (document.body?.innerText?.trim()?.length || 0) > 40`;
      await waitUntil(async () => cdp.evaluate(readyExpr), 10000, `render ${hash}`);
      return { cdp, errors, targetId };
    };

    const { cdp: main, errors: mainErrors } = await openMockedPage({ hash: '#main', width: 1000, height: 700, initialTheme: 'light', initialLanguage: 'zh-Hans' });

    await runCheck('静态门禁-全仓 CSS 变量存在性校验 (tokens.css)', async () => {
      const undefinedVars = await findUndefinedCssVariables();
      assert.deepEqual(undefinedVars, [], `发现未在 tokens.css 中定义的 CSS 变量:\n${undefinedVars.join('\n')}`);
    });

    await runCheck('主窗口-总览页与缓存清理弹窗 (1000x700 浅色)', async () => {
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('alice@example.test') && document.body.innerText.includes('82%')`), 8000, 'overview data + quota');
      await assertViewHealthy(main, '总览页', mainErrors);
      await captureShot(main, screenshotDir, '01-overview-light.png');

      // Open and close Maintenance modal from header quick chip
      const openedMaint = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /可释放|Reclaimable/i.test(b.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedMaint, true, '总览页未找到缓存清理入口按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay'))`), 5000, 'maintenance modal open');
      await assertViewHealthy(main, '缓存清理弹窗', mainErrors);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'maintenance modal close');
    });

    await runCheck('主窗口-账号页、1.3.0 隐私遮挡与添加账号弹窗', async () => {
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[1]?.click()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('alice@example.test') && document.body.innerText.includes('bob@example.test')`), 8000, 'accounts list');
      await assertViewHealthy(main, '账号页', mainErrors);
      // Verify friendly monitored model display name & .gb-pill-truncate structural ellipsis
      const accountsCheck = await main.evaluate(`(() => {
        const text = document.body.innerText || '';
        const pills = Array.from(document.querySelectorAll('.gb-pill-truncate'));
        const missingEllipsis = pills.filter((p) => !p.querySelector('.gb-ellipsis-text')).length;
        return {
          hasFriendlyModel: text.includes('Gemini 3 Pro') && !text.includes('gemini-3-pro-high'),
          pillCount: pills.length,
          missingEllipsis,
        };
      })()`);
      assert.equal(accountsCheck.hasFriendlyModel, true, '账号页备用推荐应展示友好模型名（Gemini 3 Pro），不应暴露原始 slug');
      assert.ok(accountsCheck.pillCount > 0, '账号页应存在 .gb-pill-truncate 胶囊以验证省略结构');
      assert.equal(accountsCheck.missingEllipsis, 0, `存在 ${accountsCheck.missingEllipsis} 个 .gb-pill-truncate 缺少 .gb-ellipsis-text 子节点`);
      await captureShot(main, screenshotDir, '02-accounts-light.png');

      // Toggle 1.3.0 privacy mask
      await main.evaluate(`document.querySelector('.gb-privacy-eye-btn')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelector('.gb-privacy-eye-btn')?.getAttribute('aria-pressed') === 'true' && !document.body.innerText.includes('alice@example.test')`), 5000, 'privacy mask on');
      await assertViewHealthy(main, '账号页-隐私遮挡', mainErrors);
      await captureShot(main, screenshotDir, '03-accounts-masked.png');

      // Restore privacy mask off
      await main.evaluate(`document.querySelector('.gb-privacy-eye-btn')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelector('.gb-privacy-eye-btn')?.getAttribute('aria-pressed') === 'false' && document.body.innerText.includes('alice@example.test')`), 5000, 'privacy mask off');

      // Open AddAccountModal and verify B07-01 negative business-error paths (save & backup)
      const openedAddAccount = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('.gb-page-header button')).find(b => /管理账号|添加账号|Manage Accounts|Add Account/i.test(b.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedAddAccount, true, '账号页未找到管理/添加账号按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay'))`), 5000, 'add account modal open');
      await assertViewHealthy(main, '添加账号弹窗', mainErrors);

      // B07-01 (1): account_save_current returns transport OK + { ok: false, error } -> modal stays open, no success toast, error visible
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.backendOverrides = {
          account_save_current: { ok: false, error: '当前未检测到有效登录凭据（负向测试）' },
        };
        const btn = Array.from(document.querySelectorAll('.gb-modal-overlay button')).find(b => /保存当前账号|Save Current/i.test(b.textContent || ''));
        if (!btn) throw new Error('missing save current button');
        btn.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`document.querySelector('.gb-modal-overlay')?.innerText.includes('当前未检测到有效登录凭据（负向测试）')`),
        5000,
        'save current business error rendered in modal',
      );
      const saveErrState = await main.evaluate(`({
        modalOpen: Boolean(document.querySelector('.gb-modal-overlay')),
        bodyText: document.body.innerText,
      })`);
      assert.equal(saveErrState.modalOpen, true, 'B07-01: 保存账号业务失败时弹窗不得自动关闭');
      assert.ok(!/账号已保存|Account saved/i.test(saveErrState.bodyText), 'B07-01: 保存账号业务失败不得出现成功提示');

      // B07-01 (2): account_export_backup returns { ok: false, error } -> modal stays open, no export success toast, error visible
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.nextSaveDialogPath = 'C:\\\\Users\\\\demo\\\\Desktop\\\\gb-negative-backup.json';
        window.__GB_SMOKE_STATE__.backendOverrides = {
          account_export_backup: { ok: false, error: '备份目录不可写（负向测试）' },
        };
        const btn = Array.from(document.querySelectorAll('.gb-modal-overlay button')).find(b => /导出备份|Export Backup|导出/i.test(b.textContent || ''));
        if (!btn) throw new Error('missing export button');
        btn.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`Array.from(document.querySelectorAll('.gb-modal-overlay button')).some(b => /继续导出|Continue Export/i.test(b.textContent || ''))`),
        5000,
        'export picker modal open',
      );
      await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('.gb-modal-overlay button')).find(b => /继续导出|Continue Export/i.test(b.textContent || ''));
        if (!btn) throw new Error('missing confirm export button');
        btn.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`document.querySelector('.gb-modal-overlay')?.innerText.includes('备份目录不可写（负向测试）')`),
        5000,
        'export backup business error rendered in modal',
      );
      const exportErrState = await main.evaluate(`({
        modalOpen: Boolean(document.querySelector('.gb-modal-overlay')),
        bodyText: document.body.innerText,
      })`);
      assert.equal(exportErrState.modalOpen, true, 'B07-01: 导出备份业务失败时弹窗不得自动关闭');
      assert.ok(!/已导出 .* 个账号|Exported .* account/i.test(exportErrState.bodyText), 'B07-01: 导出备份业务失败不得出现成功提示');

      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'add account modal close');

      // B07-01 (3): account_switch returns { ok: false, error } -> error toast shown, never "switched to"
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.backendOverrides = {
          account_switch_preflight: { ok: true, uiRunning: false, insidersRunning: false, detachedDaemonCount: 0, detachedDaemonKinds: [], detachedDaemonPids: [] },
          account_switch: { ok: false, error: '目标账号凭据校验拒绝（负向测试）' },
        };
        const btn = Array.from(document.querySelectorAll('button')).find(b => /^切换账号$|^Switch$/i.test((b.textContent || '').trim()));
        if (!btn) throw new Error('missing switch button');
        btn.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay')) || document.body.innerText.includes('目标账号凭据校验拒绝（负向测试）')`),
        5000,
        'switch confirm or error visible',
      );
      const hasConfirmModal = await main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay'))`);
      if (hasConfirmModal) {
        await main.evaluate(`(() => {
          const btn = Array.from(document.querySelectorAll('.gb-modal-overlay button.gb-btn-primary, .gb-modal-overlay button.gb-btn-danger'))[0];
          if (btn) btn.click();
        })()`);
      }
      await waitUntil(
        async () => main.evaluate(`document.body.innerText.includes('目标账号凭据校验拒绝（负向测试）')`),
        5000,
        'account switch business error toast visible',
      );
      const switchErrText = await main.evaluate(`document.body.innerText`);
      assert.ok(!/已切换至|Switched to/i.test(switchErrText), 'B07-01: 切号业务失败不得提示已切换成功');
    });

    await runCheck('主窗口-用量页、1.3.0 按思考档切换、自定义日历与明细/定价弹窗', async () => {
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[2]?.click()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('81.2') && document.body.innerText.includes('Claude Sonnet 4.6')`), 8000, 'usage loaded');
      await assertViewHealthy(main, '用量页-按模型', mainErrors);
      await captureShot(main, screenshotDir, '04-usage-model.png');

      // Verify v1.3.1 single-row UsagePage header (no legacy second context-bar row) & merged scope menu
      const headerLayoutCheck = await main.evaluate(`(() => {
        const row = document.querySelector('[data-testid="win-usage-header-row"]');
        const legacyBar = document.querySelector('.gb-usage-context-bar');
        const title = row?.querySelector('.gb-page-title');
        const scopeBtn = document.querySelector('[data-testid="win-usage-scope-trigger"]');
        const periodSeg = document.querySelector('[data-testid="win-usage-period-segment"]');
        const moreBtn = document.querySelector('[data-testid="win-usage-custom-trigger"]');
        const refreshBtn = document.querySelector('[data-testid="win-usage-refresh-btn"]');
        const exportBtn = document.querySelector('[data-testid="win-usage-export-btn"]');
        if (!row || !title || !moreBtn || !refreshBtn || !exportBtn) return null;
        const rowRect = row.getBoundingClientRect();
        const rects = [title, scopeBtn, periodSeg, moreBtn, refreshBtn, exportBtn]
          .filter(Boolean)
          .map((el) => el.getBoundingClientRect());
        const singleRow = rects.every((r) => Math.abs((r.top + r.bottom) / 2 - (rowRect.top + rowRect.bottom) / 2) <= 6);
        const noOverflow = rects.every((r) => r.right <= rowRect.right + 1.5);
        let noOverlap = true;
        for (let i = 1; i < rects.length; i += 1) {
          if (rects[i - 1].right > rects[i].left + 1) noOverlap = false;
        }
        return {
          hasLegacyBar: Boolean(legacyBar),
          singleRow,
          noOverflow,
          noOverlap,
          scopeVisible: Boolean(scopeBtn),
          scopeText: scopeBtn?.textContent?.trim() || '',
          moreText: moreBtn.textContent?.trim() || '',
          periodVisible: Boolean(periodSeg),
        };
      })()`);
      assert.ok(headerLayoutCheck && !headerLayoutCheck.hasLegacyBar, '用量页不应再渲染旧的第二行 .gb-usage-context-bar');
      assert.ok(headerLayoutCheck.singleRow && headerLayoutCheck.noOverflow && headerLayoutCheck.noOverlap, `用量页单行顶栏对齐/防重叠检查失败: ${JSON.stringify(headerLayoutCheck)}`);
      assert.ok(headerLayoutCheck.scopeVisible && headerLayoutCheck.periodVisible, `默认宽度下应同时显示作用域胶囊与 4 段常用周期: ${JSON.stringify(headerLayoutCheck)}`);
      assert.match(headerLayoutCheck.moreText, /更多|More/, `时间胶囊未选中自定义时应显示「更多/More」(实际: ${headerLayoutCheck.moreText})`);

      // Open merged scope menu and verify grouped Environment/Account items + abbreviated label on selection
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-menu"]'))`), 5000, 'usage scope menu');
      const scopeMenuInfo = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const m = document.querySelector('[data-testid="win-usage-scope-menu"]');
        if (!m) return null;
        return {
          alpha: parseColor(getComputedStyle(m).backgroundColor).a,
          text: m.innerText || '',
          itemCount: m.querySelectorAll('.gb-usage-scope-item').length,
        };
      })()`);
      assert.ok(scopeMenuInfo && scopeMenuInfo.alpha >= 0.85 && scopeMenuInfo.itemCount >= 2, `作用域菜单检查失败: ${JSON.stringify(scopeMenuInfo)}`);
      const pickedAcc = await main.evaluate(`(() => {
        const items = Array.from(document.querySelectorAll('[data-testid^="win-usage-scope-acc-"]'))
          .filter((el) => el.getAttribute('data-testid') !== 'win-usage-scope-acc-all');
        if (!items.length) return false;
        items[0].click();
        return true;
      })()`);
      assert.equal(pickedAcc, true, '作用域菜单中未找到具体账号选项');
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-scope-menu"]')`), 5000, 'scope menu close after pick');
      const activeScopeCheck = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="win-usage-scope-trigger"]');
        return { active: Boolean(btn?.classList.contains('is-active')), text: btn?.textContent?.trim() || '' };
      })()`);
      assert.ok(activeScopeCheck.active && activeScopeCheck.text.length > 0 && !activeScopeCheck.text.includes('@'), `选中账号后作用域胶囊应激活并显示简称（不含 @）: ${JSON.stringify(activeScopeCheck)}`);
      // Reset account back to all
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-acc-all"]'))`), 5000, 'scope menu reopen');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-acc-all"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-scope-menu"]')`), 5000, 'scope menu close reset');

      // Switch to 1.3.0 thinking effort split (now anchored in Model Breakdown card header)
      const switchedEffort = await main.evaluate(`(() => {
        const seg = document.querySelector('[data-testid="win-usage-breakdown-header"] [data-testid="win-usage-effort-segment"]');
        if (!seg) return false;
        const btns = Array.from(seg.querySelectorAll('.gb-segmented-btn'));
        const target = btns.find(b => /思考档|Thinking|Effort/i.test(b.textContent || ''));
        if (!target) return false;
        target.click();
        return true;
      })()`);
      assert.equal(switchedEffort, true, '未在模型用量卡片标题栏找到「按思考档」切换按钮');
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('High') && document.body.innerText.includes('Low')`), 5000, 'thinking effort badges');
      await assertViewHealthy(main, '用量页-按思考档', mainErrors);
      await captureShot(main, screenshotDir, '05-usage-thinking.png');

      // Switch to hybrid custom date range popover (official cycles + embedded calendar)
      const switchedCustom = await main.evaluate(`(() => {
        const trigger = document.querySelector('[data-testid="win-usage-custom-trigger"]');
        if (!trigger) return false;
        trigger.click();
        return true;
      })()`);
      assert.equal(switchedCustom, true, '未找到「更多」日期区间按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-custom-popover"], [role="dialog"]'))`), 5000, 'custom range popover');
      await assertViewHealthy(main, '用量页-自定义日历', mainErrors);
      const customPopoverCheck = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const pop = document.querySelector('[data-testid="win-usage-custom-popover"]');
        if (!pop) return null;
        const bg = parseColor(getComputedStyle(pop).backgroundColor);
        const rect = pop.getBoundingClientRect();
        const selectedDays = Array.from(pop.querySelectorAll('.gb-calendar-day.is-selected'));
        const dayContrasts = selectedDays.map((d) => {
          const circle = d.querySelector('.gb-calendar-day-circle') || d;
          return contrastRatio(d, circle);
        });
        const hintEl = pop.querySelector('[data-testid="win-custom-calendar-hint"]');
        const calBoxEl = pop.querySelector('.gb-custom-range-calendar-box');
        const hintRect = hintEl ? hintEl.getBoundingClientRect() : null;
        const calBoxRect = calBoxEl ? calBoxEl.getBoundingClientRect() : null;
        return {
          alpha: bg.a,
          left: rect.left,
          right: rect.right,
          height: rect.height,
          innerWidth: window.innerWidth,
          selectedCount: selectedDays.length,
          minDayContrast: dayContrasts.length ? Math.min(...dayContrasts) : 0,
          hintText: (hintEl?.textContent || '').trim(),
          hintInsetOffset: hintRect && calBoxRect ? hintRect.left - calBoxRect.left : -1,
        };
      })()`);
      assert.ok(customPopoverCheck && customPopoverCheck.alpha >= 0.85, `UsageCustomRangePopover 背景不透明度不足 (alpha=${customPopoverCheck?.alpha})`);
      assert.ok(customPopoverCheck.left >= 0 && customPopoverCheck.right <= customPopoverCheck.innerWidth, `UsageCustomRangePopover 越界 (${customPopoverCheck.left}..${customPopoverCheck.right} / ${customPopoverCheck.innerWidth})`);
      assert.ok(customPopoverCheck.selectedCount > 0 && customPopoverCheck.minDayContrast >= 4.5, `自定义日历选中日期对比度不足 (${customPopoverCheck.minDayContrast.toFixed(2)})`);
      assert.equal(customPopoverCheck.hintText, '点击日历选择起止日期', `日历底栏提示文案应为「点击日历选择起止日期」，实际: ${customPopoverCheck.hintText}`);
      assert.ok(customPopoverCheck.hintInsetOffset >= 8 && customPopoverCheck.hintInsetOffset <= 14, `日历底栏提示应与日历卡片 10px 内边距齐平，实际偏移 ${customPopoverCheck.hintInsetOffset}`);

      // Verify in-place days <-> months <-> years drill-down, zero height jump, and Escape layer return
      await main.evaluate(`document.querySelector('[data-testid="win-calendar-title-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelectorAll('[data-testid="win-calendar-months-grid"] .gb-calendar-picker-cell').length === 12`), 5000, 'calendar months grid');
      const monthsHeight = await main.evaluate(`document.querySelector('[data-testid="win-usage-custom-popover"]')?.getBoundingClientRect().height || 0`);
      assert.ok(Math.abs(monthsHeight - customPopoverCheck.height) <= 2, `切至月份网格时浮层高度不应跳动 (${monthsHeight} vs ${customPopoverCheck.height})`);

      await main.evaluate(`document.querySelector('[data-testid="win-calendar-title-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelectorAll('[data-testid="win-calendar-years-grid"] .gb-calendar-picker-cell').length === 12`), 5000, 'calendar years grid');
      const yearsHeight = await main.evaluate(`document.querySelector('[data-testid="win-usage-custom-popover"]')?.getBoundingClientRect().height || 0`);
      assert.ok(Math.abs(yearsHeight - customPopoverCheck.height) <= 2, `切至年份网格时浮层高度不应跳动 (${yearsHeight} vs ${customPopoverCheck.height})`);

      await main.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-calendar-months-grid"]')) && Boolean(document.querySelector('[data-testid="win-usage-custom-popover"]'))`), 5000, 'Escape from years returns to months without closing popover');

      await main.evaluate(`document.querySelector('[data-testid="win-calendar-title-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-calendar-year-2024"]'))`), 5000, 're-enter years grid');
      await main.evaluate(`document.querySelector('[data-testid="win-calendar-year-2024"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-calendar-months-grid"]')) && (document.querySelector('[data-testid="win-calendar-title-btn"]')?.textContent || '').includes('2024')`), 5000, 'select year 2024 transitions to months');
      await main.evaluate(`document.querySelector('[data-testid="win-calendar-month-5"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-calendar-grid')) && (document.querySelector('[data-testid="win-calendar-title-btn"]')?.textContent || '').includes('2024年5月')`), 5000, 'select month 5 transitions back to 2024-05 days grid');

      await captureShot(main, screenshotDir, '06-usage-custom-datepicker.png');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-custom-popover"]')`), 5000, 'custom range popover close');

      // Open UsagePage export menu and assert opaque surface
      const openedUsageExport = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="win-usage-export-btn"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedUsageExport, true, '用量页未找到导出下拉按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-export-menu"]'))`), 5000, 'usage export menu');
      const usageExportAlpha = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const m = document.querySelector('[data-testid="win-usage-export-menu"]');
        return m ? parseColor(getComputedStyle(m).backgroundColor).a : 0;
      })()`);
      assert.ok(usageExportAlpha >= 0.85, `UsagePage 导出菜单背景不透明度不足 (alpha=${usageExportAlpha})`);
      await main.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-export-menu"]')`), 5000, 'usage export menu close');

      // Open and close UsageLogModal and verify its export menu opacity
      const openedLog = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /请求明细|Request Log/i.test(b.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedLog, true, '用量页未找到请求明细按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay')) && document.body.innerText.includes('gemini-3.1-pro-high')`), 5000, 'usage log modal');
      await assertViewHealthy(main, '请求明细弹窗', mainErrors);
      const openedLogExport = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('.gb-modal-overlay button')).find(b => b.getAttribute('aria-haspopup') === 'menu');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedLogExport, true, '请求明细弹窗未找到导出下拉按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-log-export-menu"]'))`), 5000, 'usage log export menu');
      const logExportAlpha = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const m = document.querySelector('[data-testid="win-usage-log-export-menu"]');
        return m ? parseColor(getComputedStyle(m).backgroundColor).a : 0;
      })()`);
      assert.ok(logExportAlpha >= 0.85, `UsageLogModal 导出菜单背景不透明度不足 (alpha=${logExportAlpha})`);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'usage log modal close');

      const openedPricing = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /价格基准|Pricing/i.test(b.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedPricing, true, '用量页未找到价格基准按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay')) && document.body.innerText.includes('$10.00')`), 5000, 'pricing modal');
      await assertViewHealthy(main, '价格基准弹窗', mainErrors);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'pricing modal close');

      // Verify inline Quota Equivalence, Pricing & Request Log disclosure pills (unified capsule style, no trailing ellipsis, AA contrast) & 2x2 comparison modal
      const pillMetrics = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const pill = document.querySelector('[data-testid="win-usage-quota-est-btn"]');
        const reqPill = document.querySelector('[data-testid="win-usage-request-details-btn"]');
        const pricingPill = document.querySelector('[data-testid="win-usage-pricing-btn"]');
        const heading = document.querySelector('[data-testid="win-usage-trend-heading"]');
        if (!pill || !reqPill || !pricingPill) return null;
        const pRect = pill.getBoundingClientRect();
        const rRect = reqPill.getBoundingClientRect();
        const prRect = pricingPill.getBoundingClientRect();
        const hRect = heading ? heading.getBoundingClientRect() : null;
        const overlap = hRect
          ? pRect.left < hRect.right + 1 &&
            pRect.right > hRect.left - 1 &&
            pRect.top < hRect.bottom + 1 &&
            pRect.bottom > hRect.top - 1
          : false;
        return {
          visible: pRect.width > 20 && Math.abs(pRect.height - 24) <= 1,
          reqVisible: rRect.width > 20 && Math.abs(rRect.height - pRect.height) <= 1,
          pricingVisible: prRect.width > 20 && Math.abs(prRect.height - pRect.height) <= 1,
          allUnifiedClass:
            pill.classList.contains('gb-disclosure-pill') &&
            reqPill.classList.contains('gb-disclosure-pill') &&
            pricingPill.classList.contains('gb-disclosure-pill') &&
            !pill.classList.contains('gb-usage-inline-pill-accent'),
          reqHasPillClass: reqPill.classList.contains('gb-usage-inline-pill'),
          reqHasChevron: Boolean(reqPill.querySelector('.gb-usage-inline-pill-chevron')),
          pricingHasChevron: Boolean(pricingPill.querySelector('.gb-disclosure-pill-chevron')),
          reqText: (reqPill.textContent || '').trim(),
          reqContrast: contrastRatio(reqPill),
          pricingContrast: contrastRatio(pricingPill),
          overlap,
          contrast: contrastRatio(pill),
          quotaCmdsBefore: window.__GB_SMOKE_STATE__.backendCommands.filter((c) => /^quota_refresh/.test(c)).length,
        };
      })()`);
      assert.ok(pillMetrics && pillMetrics.visible, '用量页未渲染 Token 用量标题右侧 24px 胶囊入口');
      assert.ok(pillMetrics.allUnifiedClass && pillMetrics.pricingVisible && pillMetrics.pricingHasChevron, `用量页三个弹卡入口必须共享 gb-disclosure-pill 全胶囊样式与右箭头 (${JSON.stringify(pillMetrics)})`);
      assert.ok(pillMetrics.reqVisible && pillMetrics.reqHasPillClass && pillMetrics.reqHasChevron, `请求明细按钮应共用 gb-usage-inline-pill 胶囊样式与右箭头 (${JSON.stringify(pillMetrics)})`);
      assert.equal(pillMetrics.reqText, '请求明细', `请求明细按钮应去掉省略号，实际: ${pillMetrics.reqText}`);
      assert.ok(pillMetrics.reqContrast >= 4.5, `「请求明细」微胶囊文字对比度不足 (${pillMetrics.reqContrast.toFixed(2)})`);
      assert.ok(pillMetrics.pricingContrast >= 4.5, `「价格基准」微胶囊文字对比度不足 (${pillMetrics.pricingContrast.toFixed(2)})`);
      assert.equal(pillMetrics.overlap, false, '「≈ 额度估算」微胶囊与右上角趋势标题发生矩形碰撞');
      assert.ok(pillMetrics.contrast >= 4.5, `「≈ 额度估算」微胶囊文字对比度不足 (${pillMetrics.contrast.toFixed(2)})`);

      await main.evaluate(`document.querySelector('[data-testid="win-usage-quota-est-btn"]')?.click()`);
      await waitUntil(
        async () =>
          main.evaluate(
            `Boolean(document.querySelector('[data-testid="win-quota-est-modal"]')) && document.querySelectorAll('.gb-quota-est-card').length === 4 && (document.querySelector('[data-testid="win-quota-est-modal"]')?.innerText || '').includes('$')`,
          ),
        5000,
        'quota equivalence 2x2 modal loaded',
      );
      await assertViewHealthy(main, '官方额度估算弹窗', mainErrors);
      const modalCheck = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const panel = document.querySelector('.gb-modal-panel');
        const cards = Array.from(document.querySelectorAll('.gb-quota-est-card'));
        const cardTitles = cards.map((c) => (c.querySelector('.gb-quota-est-card-title')?.textContent || '').trim());
        const cardMetrics = cards.map((c) => {
          const r = c.getBoundingClientRect();
          const bg = parseColor(getComputedStyle(c).backgroundColor);
          const hero = c.querySelector('.gb-quota-est-hero:not(.is-dash)');
          return {
            w: r.width,
            h: r.height,
            isReady: c.classList.contains('is-ready'),
            bgAlpha: bg.a,
            textLen: (c.innerText || '').trim().length,
            heroContrast: hero ? contrastRatio(hero, c) : null,
          };
        });
        const readyContrasts = cardMetrics.map((m) => m.heroContrast).filter((v) => typeof v === 'number');
        const quotaCmdsAfter = window.__GB_SMOKE_STATE__.backendCommands.filter((c) => /^quota_refresh/.test(c)).length;
        return {
          panelAlpha: panel ? parseColor(getComputedStyle(panel).backgroundColor).a : 0,
          cardCount: cards.length,
          cardTitles,
          allVisible: cardMetrics.every((m) => m.w > 180 && m.h > 80 && m.textLen > 12 && (!m.isReady || m.bgAlpha >= 0.65)),
          minHeroContrast: readyContrasts.length ? Math.min(...readyContrasts) : 0,
          quotaCmdsAfter,
        };
      })()`);
      assert.ok(modalCheck.panelAlpha >= 0.65, `官方额度估算弹窗面板背景过透 (alpha=${modalCheck.panelAlpha})`);
      assert.equal(modalCheck.cardCount, 4, `官方额度估算弹窗应展示 4 张 2x2 卡片，实际 ${modalCheck.cardCount}`);
      assert.ok(
        modalCheck.cardTitles.some((s) => s.includes('5 小时')) && modalCheck.cardTitles.some((s) => s.includes('每周')),
        `官方额度估算卡片标题应包含「5 小时」与「每周」，实际 ${JSON.stringify(modalCheck.cardTitles)}`,
      );
      assert.equal(modalCheck.allVisible, true, '官方额度估算弹窗存在不可见或透明卡片');
      assert.ok(modalCheck.minHeroContrast >= 4.5, `官方额度估算卡片主值对比度不足 (${modalCheck.minHeroContrast.toFixed(2)})`);
      assert.equal(
        modalCheck.quotaCmdsAfter,
        pillMetrics.quotaCmdsBefore,
        '打开官方额度估算弹窗时严禁触发任何后台配额刷新 RPC',
      );

      // Verify rules popover opens from info button, keeps tier pct labels unclipped, uses $20/10%/$200 example, keeps footer footnote, and first Escape dismisses only the popover
      await main.evaluate(`document.querySelector('[data-testid="win-quota-est-info-btn"]')?.click()`);
      await waitUntil(
        async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-quota-est-rules-popover"]'))`),
        3000,
        'quota est rules popover opened',
      );
      const rulesCheck = await main.evaluate(`(() => {
        const pctEls = Array.from(document.querySelectorAll('[data-testid="win-quota-est-rules-popover"] .gb-quota-est-popover-pct'));
        const detailEls = Array.from(document.querySelectorAll('[data-testid="win-quota-est-rules-popover"] .gb-quota-est-popover-tier-detail'));
        const pctTexts = pctEls.map((el) => (el.textContent || '').trim());
        const detailLefts = detailEls.map((el) => el.getBoundingClientRect().left);
        const allPctUnclipped = pctEls.length === 3 && pctEls.every((el) => el.scrollWidth <= el.clientWidth + 1);
        const allDetailsAligned = detailLefts.length === 3 && detailLefts.every((x) => Math.abs(x - detailLefts[0]) <= 0.5);
        const footText = (document.querySelector('.gb-quota-est-footnote')?.textContent || '').trim();
        const popoverText = (document.querySelector('[data-testid="win-quota-est-rules-popover"]')?.innerText || '').trim();
        return { pctTexts, allPctUnclipped, allDetailsAligned, footText, popoverText };
      })()`);
      assert.equal(rulesCheck.allPctUnclipped, true, `估算说明左列阈值发生挤压裁切: ${JSON.stringify(rulesCheck)}`);
      assert.equal(rulesCheck.allDetailsAligned, true, `估算说明右侧解释列未严格左对齐: ${JSON.stringify(rulesCheck)}`);
      assert.ok(rulesCheck.pctTexts.includes('≥ 5%') && !rulesCheck.pctTexts.includes('5%–14%'), `估算说明应为 3 档（含 ≥ 5%、不含 5%–14%），实际: ${JSON.stringify(rulesCheck.pctTexts)}`);
      assert.ok(rulesCheck.footText.includes('「已花费用 ÷ 已用比例」'), `底部注脚应保留「已花费用 ÷ 已用比例」，实际: ${rulesCheck.footText}`);
      assert.ok(rulesCheck.popoverText.includes('$20') && rulesCheck.popoverText.includes('10%') && rulesCheck.popoverText.includes('$200'), `估算说明公式示例应为 $20 / 10% / $200`);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(
        async () => main.evaluate(`!document.querySelector('[data-testid="win-quota-est-rules-popover"]') && Boolean(document.querySelector('[data-testid="win-quota-est-modal"]'))`),
        3000,
        'first Escape closed rules popover without closing modal',
      );

      // Verify ≈ prefix on full USD & Tokens subline, plus inline quota refresh failure banner display
      const estFormatOk = await main.evaluate(`(() => {
        const heroes = Array.from(document.querySelectorAll('.gb-quota-est-hero:not(.is-dash)'));
        const subs = Array.from(document.querySelectorAll('.gb-quota-est-card.is-ready .gb-quota-est-subline'));
        return heroes.length > 0 && heroes.every((el) => /^[≈≥]\\s*\\$/.test((el.textContent || '').trim()))
          && subs.length > 0 && subs.every((el) => /^≈\\s+\\S+\\s+tokens/.test((el.textContent || '').trim()));
      })()`);
      assert.equal(estFormatOk, true, '官方额度估算卡片主值与满额 Token 必须展示 ≈ 前缀');
      await main.evaluate(`window.__GB_SMOKE_STATE__.failNextQuotaRefresh = 'Simulated quota refresh failure'; document.querySelector('[data-testid="win-quota-est-refresh-btn"]')?.click();`);
      await waitUntil(
        async () => main.evaluate(`(document.querySelector('[data-testid="win-quota-est-error-banner"]')?.innerText || '').includes('Simulated quota refresh failure')`),
        5000,
        'quota est inline refresh error banner',
      );

      // Verify no redundant standalone privacy toggle inside modal, and live sync with global Ctrl+Shift+M shortcut
      const hasStandaloneMaskBtn = await main.evaluate(`Boolean(document.querySelector('[data-testid="win-quota-est-mask-btn"]'))`);
      assert.equal(hasStandaloneMaskBtn, false, '官方额度估算弹窗不应再渲染冗余的独立遮挡开关');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'M', ctrlKey: true, shiftKey: true, bubbles: true }))`);
      await waitUntil(
        async () =>
          main.evaluate(
            `!(document.querySelector('[data-testid="win-quota-est-modal"]')?.innerText || '').includes('alice@example.test')`,
          ),
        5000,
        'quota est modal global privacy mask on',
      );
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'M', ctrlKey: true, shiftKey: true, bubbles: true }))`);
      await waitUntil(
        async () =>
          main.evaluate(
            `(document.querySelector('[data-testid="win-quota-est-modal"]')?.innerText || '').includes('alice@example.test')`,
          ),
        5000,
        'quota est modal global privacy mask off',
      );

      // Click Inspect Cycle inside modal and verify modal closes and UsagePage switches to official cycle
      const clickedInspect = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid^="win-quota-est-inspect-"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(clickedInspect, true, '官方额度估算弹窗中未找到「查看该时段」按钮');
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-quota-est-modal"]')`), 5000, 'quota est modal closed after inspect');
      await waitUntil(
        async () =>
          main.evaluate(
            `(() => { const t = document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || ''; return /5h|5\\s*小时|Weekly|每周/i.test(t); })()`,
          ),
        5000,
        'usage page switched to official quota cycle',
      );
      const postInspectCollision = await main.evaluate(`(() => {
        const pill = document.querySelector('[data-testid="win-usage-quota-est-btn"]');
        const heading = document.querySelector('[data-testid="win-usage-trend-heading"]');
        if (!pill || !heading) return true;
        const pRect = pill.getBoundingClientRect();
        const hRect = heading.getBoundingClientRect();
        return (
          pRect.left < hRect.right + 1 &&
          pRect.right > hRect.left - 1 &&
          pRect.top < hRect.bottom + 1 &&
          pRect.bottom > hRect.top - 1
        );
      })()`);
      assert.equal(postInspectCollision, false, '切换至官方配额周期后，「≈ 额度估算」微胶囊与右上角趋势标题发生碰撞');
      await assertViewHealthy(main, '用量页-官方周期联动', mainErrors);

      // Verify UsageLogModal retains exact startSec/endExclusiveSec across refresh while on official quota cycle
      await main.evaluate(`window.__GB_SMOKE_STATE__.usageEventsPayloads.length = 0;`);
      await main.evaluate(`Array.from(document.querySelectorAll('button')).find(b => /请求明细|Request Log/i.test(b.textContent || ''))?.click();`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay')) && window.__GB_SMOKE_STATE__.usageEventsPayloads.length >= 1`), 5000, 'usage log modal opened on exact cycle');
      await main.evaluate(`Array.from(document.querySelectorAll('.gb-modal-overlay button')).find(b => /刷新|Refresh/i.test(b.textContent || ''))?.click();`);
      await waitUntil(async () => main.evaluate(`window.__GB_SMOKE_STATE__.usageEventsPayloads.length >= 2`), 5000, 'usage log modal refreshed on exact cycle');
      const exactPayloads = await main.evaluate(`window.__GB_SMOKE_STATE__.usageEventsPayloads.slice(-2)`);
      assert.ok(
        exactPayloads.every((p) => p.period === 'custom' && typeof p.startSec === 'number' && typeof p.endExclusiveSec === 'number' && p.endExclusiveSec > p.startSec),
        `官方周期下打开或刷新 UsageLogModal 必须持续携带 startSec/endExclusiveSec: ${JSON.stringify(exactPayloads)}`,
      );
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'usage log modal exact cycle close');

      // Switch to local environment, inspect cycle again -> verify automatic reset to all
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-env-local"]'))`), 5000, 'scope menu env local');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-env-local"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-scope-menu"]') && /本机|Local/.test(document.querySelector('[data-testid="win-usage-scope-trigger"]')?.textContent || '')`), 5000, 'env set to local');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-quota-est-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid^="win-quota-est-inspect-"]'))`), 5000, 'quota est modal reopen for env reset check');
      await main.evaluate(`document.querySelector('[data-testid^="win-quota-est-inspect-"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-quota-est-modal"]') && /全部|All/.test(document.querySelector('[data-testid="win-usage-scope-trigger"]')?.textContent || '')`), 5000, 'inspect cycle auto resets env from local to all');

      // Reset to Today (handle both expanded period segment & folded common popover), verifying exit restores local env
      const hasExpandedPeriodSeg = await main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-period-segment"] .gb-segmented-btn'))`);
      if (hasExpandedPeriodSeg) {
        await main.evaluate(`document.querySelector('[data-testid="win-usage-period-segment"] .gb-segmented-btn')?.click()`);
      } else {
        await main.evaluate(`document.querySelector('[data-testid="win-usage-custom-trigger"]')?.click()`);
        await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-common-today"]'))`), 5000, 'folded common today button');
        await main.evaluate(`document.querySelector('[data-testid="win-usage-common-today"]')?.click()`);
      }
      await waitUntil(async () => main.evaluate(`/本机|Local/.test(document.querySelector('[data-testid="win-usage-scope-trigger"]')?.textContent || '')`), 5000, 'exiting cycle restores local env');
      await main.evaluate(`window.__GB_SMOKE_STATE__.failNextScopedUsage = 'Simulated scoped read error'; document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click();`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-env-all"]'))`), 5000, 'scope menu open before scoped error');
      await main.evaluate(`(() => { const acc = Array.from(document.querySelectorAll('[data-testid^="win-usage-scope-acc-"]')).find((el) => el.getAttribute('data-testid') !== 'win-usage-scope-acc-all'); acc?.click(); })()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-read-error-banner"]'))`), 5000, 'scoped read error banner visible');
      const uncachedErrText = await main.evaluate(`document.querySelector('[data-testid="win-usage-read-error-banner"]')?.innerText || ''`);
      assert.ok(/读取失败|Read failed/.test(uncachedErrText) && uncachedErrText.includes('Simulated scoped read error'), `无缓存 scoped 报错应显示 read_failed: ${uncachedErrText}`);
      assert.equal(/保留上次结果|showing previous|showing snapshot/i.test(uncachedErrText), false, `无缓存 scoped 报错不得误报「保留上次结果」: ${uncachedErrText}`);
      await main.evaluate(`document.querySelector('[data-testid="win-usage-read-error-retry-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-read-error-banner"]') && document.body.innerText.includes('Claude Sonnet 4.6')`), 5000, 'scoped read error recovered on retry');
      await main.evaluate(`window.__GB_SMOKE_STATE__.failNextScopedUsage = 'Second scoped failure'; document.querySelector('[data-testid="win-usage-refresh-btn"]')?.click();`);
      await waitUntil(async () => main.evaluate(`(document.querySelector('[data-testid="win-usage-read-error-banner"]')?.innerText || '').includes('Second scoped failure')`), 5000, 'cached scoped refresh error banner');
      const cachedErrText = await main.evaluate(`document.querySelector('[data-testid="win-usage-read-error-banner"]')?.innerText || ''`);
      assert.ok(/保留上次结果|showing (previous|snapshot)/i.test(cachedErrText), `已有该查询缓存后二次刷新失败应提示保留上次结果: ${cachedErrText}`);
      await main.evaluate(`document.querySelector('[data-testid="win-usage-read-error-retry-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-read-error-banner"]') && document.body.innerText.includes('Claude Sonnet 4.6')`), 5000, 'second scoped read error recovered');
      // Restore account & environment cleanly back to all
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-env-all"]'))`), 5000, 'restore env all');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-env-all"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-scope-menu"]')`), 5000, 'scope menu closed after env all');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-acc-all"]'))`), 5000, 'restore acc all');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-acc-all"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-scope-menu"]')`), 5000, 'scope restored to all');
    });

    await runCheck('主窗口-洞察页三层 Bento、核心洞见条详情弹窗与年度回顾 6 章 + 长卷剧场翻页', async () => {
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[3]?.click()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('额度价值') && document.body.innerText.includes('开发画像')`), 8000, 'insights loaded');
      await assertViewHealthy(main, '洞察页-中文', mainErrors);
      const bentoCheck = await main.evaluate(`(() => {
        const spotlight = Boolean(document.querySelector('[data-testid="insights-group-spotlight"]'));
        const pairedGrid = Boolean(document.querySelector('[data-testid="insights-bento-paired-grid"]'));
        const interactiveCount = document.querySelectorAll('button.gb-card.gb-insight-tile').length;
        const hasGroupHeadings = document.body.innerText.includes('效率、价值与配额') || document.body.innerText.includes('节律、深潜与体感');
        const hasFooterInfo = Boolean(document.querySelector('[data-testid="insights-view-usage-link"]')) || document.body.innerText.includes('本地账本覆盖') || document.body.innerText.includes('查看用量明细');
        const scopeBtn = document.querySelector('[data-testid="insights-scope-trigger"]');
        const periodSeg = document.querySelector('.gb-usage-period-seg');
        const scopeBeforePeriod = Boolean(scopeBtn && periodSeg && (scopeBtn.compareDocumentPosition(periodSeg) & Node.DOCUMENT_POSITION_FOLLOWING));
        return { spotlight, pairedGrid, interactiveCount, hasGroupHeadings, hasFooterInfo, scopeBeforePeriod };
      })()`);
      assert.equal(bentoCheck.spotlight, true, '洞察页缺少 Spotlight 首屏焦点行');
      assert.equal(bentoCheck.pairedGrid, true, '洞察页缺少 2 列配对网格');
      assert.equal(bentoCheck.hasGroupHeadings, false, '洞察页不应渲染分组标题');
      assert.equal(bentoCheck.hasFooterInfo, false, '洞察页底部不应保留账本覆盖信息或用量明细链接');
      assert.equal(bentoCheck.scopeBeforePeriod, true, '洞察页合并作用域胶囊应位于时间分段左侧（与用量页一致）');
      assert.equal(bentoCheck.interactiveCount, 8, `洞察页 8 张卡片应全部具备 .gb-insight-tile（实际 ${bentoCheck.interactiveCount}）`);
      await captureShot(main, screenshotDir, '06b-insights-zh.png');

      // Open detail modal on dev_profile and verify takeaway + 3-col highlights + layered Escape
      const openedProfile = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="insight-card-dev_profile"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedProfile, true, '洞察页未找到「开发画像」卡片');
      await waitUntil(async () => main.evaluate(`Boolean(document.getElementById('gb-insight-detail-title')) && Boolean(document.querySelector('[data-testid="insight-detail-takeaway"]')) && Boolean(document.querySelector('[data-testid="dev-profile-highlights"]'))`), 5000, 'dev_profile detail takeaway & highlights');
      const hasLegacyHighlightsHeading = await main.evaluate(`document.body.innerText.includes('本地高光战绩')`);
      assert.equal(hasLegacyHighlightsHeading, false, '开发画像展开卡片不应再显示多余的「本地高光战绩」标题行');
      // Verify unified single Share menu on InsightDetailModal (Copy Image / Save Image, zero PDF)
      await main.evaluate(`document.querySelector('[data-testid="insight-detail-share-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelectorAll('[role="menuitem"]').length === 2 && Boolean(document.querySelector('[data-testid="insight-detail-copy-image"]')) && Boolean(document.querySelector('[data-testid="insight-detail-save-png"]'))`), 5000, 'insight detail share menu has 2 PNG items without PDF');
      await main.evaluate(`document.querySelector('[data-testid="insight-detail-share-btn"]')?.click()`);
      await assertViewHealthy(main, '洞察详情弹窗-开发画像', mainErrors);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.getElementById('gb-insight-detail-title')`), 5000, 'dev_profile detail closed');

      // Open session_depth detail modal and verify step buckets + takeaway
      const openedDepth = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="insight-card-session_depth"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedDepth, true, '洞察页未找到「会话深度」卡片');
      await waitUntil(async () => main.evaluate(`Boolean(document.getElementById('gb-insight-detail-title')) && Boolean(document.querySelector('[data-testid="insight-detail-takeaway"]'))`), 5000, 'session_depth detail opened');
      await assertViewHealthy(main, '洞察详情弹窗-会话深度', mainErrors);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.getElementById('gb-insight-detail-title')`), 5000, 'session_depth detail closed');

      // Open annual report theater modal, check 01 / 08 -> 02 / 08, style popover + layered Esc
      const hadYearEndBannerBefore = await main.evaluate(`Boolean(document.querySelector('[data-testid="insights-year-end-card"]'))`);
      const openedAnnual = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="insights-annual-report-btn"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedAnnual, true, '洞察页未找到年度回顾入口按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.getElementById('gb-annual-report-title')) && document.querySelector('[data-testid="annual-poster-stage"]')?.getAttribute('data-slide-index') === '0' && Boolean(document.querySelector('[data-testid="annual-next-btn"]')) && Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg'))`), 5000, 'annual report modal opened slide 0');
      const noRedundantChrome = await main.evaluate(`!document.body.innerText.includes('← 上一页') && !document.body.innerText.includes('下一页 →') && !document.querySelector('[data-testid="annual-slide-counter"]') && !document.querySelector('[data-testid="annual-finale-bar"]')`);
      assert.equal(noRedundantChrome, true, '年度回顾精简顶栏不应包含文字箭头、页码计数器或遮挡底栏的末页悬浮条');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`document.querySelector('[data-testid="annual-poster-stage"]')?.getAttribute('data-slide-index') === '1'`), 5000, 'annual report stepped to slide 1');
      // Open Edit popover (Theme + Language + Apply Nickname, pure 3:4 stage + 7th long-scroll slide) & layered Esc
      await main.evaluate(`document.querySelector('[data-testid="annual-style-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="annual-style-popover"]'))`), 5000, 'annual style popover opened');
      const hasV60Controls = await main.evaluate(`!document.querySelector('[data-testid="annual-aspect-3-4"]') && !document.querySelector('[data-testid="annual-poster-aspect-segment"]') && !document.querySelector('[data-testid="annual-hide-cost-switch"]') && Boolean(document.querySelector('[data-testid="annual-nickname-apply"]')) && document.querySelector('[data-testid="annual-poster-stage"]')?.getAttribute('data-poster-aspect') === '3:4'`);
      assert.equal(hasV60Controls, true, '编辑弹窗应锁定 3:4 画幅，移除隐藏等效金额开关并保留署名应用按钮');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="annual-style-popover"]') && Boolean(document.getElementById('gb-annual-report-title'))`), 5000, 'layered Escape closed popover only');
      // Step directly to 7th page (Annual Long Scroll) via key '7'
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: '7', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`document.querySelector('[data-testid="annual-poster-stage"]')?.getAttribute('data-slide-index') === '6'`), 5000, 'annual report stepped to 7th slide (annual_long)');
      // Verify unified Share menu (Current Page: Copy / Save Image; Full Replay: Save All 6 / Save Full Scroll; no PDF)
      await main.evaluate(`document.querySelector('[data-testid="annual-export-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelectorAll('[role="menuitem"]').length === 4 && Boolean(document.querySelector('[data-testid="annual-export-all-pngs"]')) && Boolean(document.querySelector('[data-testid="annual-copy-image-item"]')) && !document.querySelector('[data-testid="annual-export-pdf"]') && !document.querySelector('[data-testid="annual-copy-share-caption"]')`), 5000, 'annual share menu has 4 grouped items without PDF or share caption');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await assertViewHealthy(main, '年度回顾纵向画廊', mainErrors);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.getElementById('gb-annual-report-title')`), 5000, 'annual report modal closed');
      if (hadYearEndBannerBefore) {
        const stillVisibleAfterOpen = await main.evaluate(`Boolean(document.querySelector('[data-testid="insights-year-end-card"]'))`);
        assert.equal(stillVisibleAfterOpen, true, '打开年度回顾不应静默隐藏顶部年度回顾横幅卡片（仅显式关闭按钮才隐藏）');
      }
    });

    await runCheck('主窗口-设置页、词典热同步交互与中英实时切换', async () => {
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[4]?.click()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('刷新与同步') && document.body.innerText.includes('2.40.0')`), 8000, 'settings loaded');
      await assertViewHealthy(main, '设置页-中文', mainErrors);
      await captureShot(main, screenshotDir, '07-settings-zh.png');

      // Trigger 1.3.0 dictionary hot-sync check and auto-sync toggle
      const clickedDictCheck = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /词典|dictionary/i.test(b.getAttribute('aria-label') || '') && /立即检查|Check Now/i.test(b.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(clickedDictCheck, true, '设置页未找到词典热同步「立即检查」按钮');
      await waitUntil(async () => main.evaluate(`window.__GB_SMOKE_STATE__.backendCommands.includes('dictionary_sync_check')`), 5000, 'dictionary_sync_check invoked');

      const toggledDictOn = await main.evaluate(`(() => {
        const sw = Array.from(document.querySelectorAll('button[role="switch"]')).find(b => /词典|Dictionary/i.test(b.getAttribute('aria-label') || ''));
        if (!sw) return false;
        sw.click();
        return true;
      })()`);
      assert.equal(toggledDictOn, true, '设置页未找到「自动同步汉化词典」开关');
      await waitUntil(async () => main.evaluate(`window.__GB_SMOKE_STATE__.backendCommands.includes('dictionary_sync_set') && Array.from(document.querySelectorAll('button[role="switch"]')).some(b => /词典|Dictionary/i.test(b.getAttribute('aria-label') || '') && b.getAttribute('aria-checked') === 'true')`), 5000, 'dictionary_sync_set on');
      // Restore toggle off
      await main.evaluate(`(() => {
        const sw = Array.from(document.querySelectorAll('button[role="switch"]')).find(b => /词典|Dictionary/i.test(b.getAttribute('aria-label') || ''));
        sw?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`Array.from(document.querySelectorAll('button[role="switch"]')).some(b => /词典|Dictionary/i.test(b.getAttribute('aria-label') || '') && b.getAttribute('aria-checked') === 'false')`), 5000, 'dictionary_sync_set off');
      await assertViewHealthy(main, '设置页-词典热同步交互', mainErrors);

      // Verify Windows proxy runningState rendering (matched hides relaunch; mismatch shows actualUrl + relaunch)
      const proxySelectReady = await main.evaluate(`(() => {
        const sel = Array.from(document.querySelectorAll('select')).find(s => /代理转发|Proxy Forwarding/i.test(s.getAttribute('aria-label') || ''));
        if (!sel) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, 'manual');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      assert.equal(proxySelectReady, true, '设置页未找到代理模式选择器');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('input[aria-label="手动代理地址"]'))`), 5000, 'manual proxy input visible');

      await main.evaluate(`(() => {
        const input = document.querySelector('input[aria-label="手动代理地址"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'http://127.0.0.1:7890');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').trim() === '应用');
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('当前生效：http://127.0.0.1:7890') && !Array.from(document.querySelectorAll('button')).some(b => /安全重启生效/.test(b.textContent || ''))`), 5000, 'proxy matched hides relaunch');

      await main.evaluate(`(() => {
        const input = document.querySelector('input[aria-label="手动代理地址"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'http://127.0.0.1:10808');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').trim() === '应用');
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('代理已变更为 http://127.0.0.1:10808（当前进程：http://127.0.0.1:7890）') && Array.from(document.querySelectorAll('button')).some(b => /安全重启生效/.test(b.textContent || ''))`), 5000, 'proxy mismatch shows actualUrl and relaunch');

      // Restore proxy mode back to off
      await main.evaluate(`(() => {
        const sel = Array.from(document.querySelectorAll('select')).find(s => /代理转发|Proxy Forwarding/i.test(s.getAttribute('aria-label') || ''));
        if (!sel) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, 'off');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('input[aria-label="手动代理地址"]')`), 5000, 'proxy restored to off');
      await assertViewHealthy(main, '设置页-代理状态分流', mainErrors);

      // Switch language to English and verify live i18n update
      const switchedEn = await main.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('.gb-segmented-btn, option'));
        const enBtn = btns.find(el => el.tagName === 'BUTTON' && /^English$/i.test((el.textContent || '').trim()));
        if (enBtn) { enBtn.click(); return true; }
        const sel = Array.from(document.querySelectorAll('select')).find(s => Array.from(s.options).some(o => o.value === 'en'));
        if (sel) { sel.value = 'en'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; }
        return false;
      })()`);
      assert.equal(switchedEn, true, '未找到 English 语言切换控件');
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('Overview') && document.body.innerText.includes('Refresh & Sync')`), 5000, 'english locale');
      await assertViewHealthy(main, '设置页-英文', mainErrors);

      // Switch back to zh-Hans
      await main.evaluate(`(() => {
        const zhBtn = Array.from(document.querySelectorAll('.gb-segmented-btn')).find(el => /简体中文/.test(el.textContent || ''));
        if (zhBtn) { zhBtn.click(); return; }
        const sel = Array.from(document.querySelectorAll('select')).find(s => Array.from(s.options).some(o => o.value === 'zh-Hans'));
        if (sel) { sel.value = 'zh-Hans'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('总览')`), 5000, 'zh locale restored');
    });

    await runCheck('主窗口-关于页与受控更新检查', async () => {
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[5]?.click()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('v${version}') && document.body.innerText.includes('Antigravity 2.40.0')`), 8000, 'about loaded');
      await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check for Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`window.__GB_SMOKE_STATE__.backendCommands.includes('release_update_check')`), 5000, 'update check invoked');
      await assertViewHealthy(main, '关于页', mainErrors);
      await captureShot(main, screenshotDir, '08-about-light.png');

      // GitHub 限流：短文案 + 「前往下载页」替代「可重试」，不再裸露 HTTP 403
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.releaseUpdateReply = {
          ok: false, currentVersion: '${version}', latestVersion: null, hasUpdate: false,
          releaseUrl: 'https://github.com/Enzoo404/gravitybox/releases', publishedAt: null,
          errorCode: 'rate_limited', retryAt: Date.now() + 25 * 60 * 1000, error: 'HTTP 403',
        };
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('GitHub 访问受限') && document.body.innerText.includes('前往下载页')`), 5000, 'rate limited copy');
      const rateLimitedRow = await main.evaluate(`(() => {
        const text = document.body.innerText;
        return { hasRaw403: text.includes('HTTP 403'), hasRetry: Array.from(document.querySelectorAll('button')).some(b => (b.textContent || '').trim() === '可重试') };
      })()`);
      assert.equal(rateLimitedRow.hasRaw403, false, '限流时不得裸露 HTTP 403');
      assert.equal(rateLimitedRow.hasRetry, false, '限流解除前不显示「可重试」');
      await assertViewHealthy(main, '关于页-GitHub限流', mainErrors);
      await captureShot(main, screenshotDir, '08b-about-rate-limited-light.png');

      // 普通 403：提示检查网络或代理，保留「可重试」
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.releaseUpdateReply = {
          ok: false, currentVersion: '${version}', latestVersion: null, hasUpdate: false,
          releaseUrl: 'https://github.com/Enzoo404/gravitybox/releases', publishedAt: null,
          errorCode: 'access_denied', retryAt: null, error: 'HTTP 403',
        };
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('GitHub 拒绝访问') && Array.from(document.querySelectorAll('button')).some(b => (b.textContent || '').trim() === '可重试')`), 5000, 'access denied copy');
      await captureShot(main, screenshotDir, '08c-about-access-denied-light.png');

      // 恢复默认「已是最新」，避免影响后续用例
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.releaseUpdateReply = null;
        localStorage.removeItem('gb.updateCheckRetryAt');
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('已是最新版本')`), 5000, 'up to date restored');

      // 1.4.0 Windows NSIS 全自动应用内更新：静默预下载不顶走要点 -> 就绪 -> 重启并安装锁定关闭
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.installMode = 'nsis';
        window.__GB_SMOKE_STATE__.releaseUpdateReply = {
          ok: true,
          currentVersion: '${version}',
          latestVersion: '9.9.9',
          tagName: 'v9.9.9',
          hasUpdate: true,
          windowsAssetAvailable: true,
          windowsInstallerAvailable: true,
          windowsInstallerUrl: 'https://github.com/Enzoo404/gravitybox/releases/download/v9.9.9/GravityBox-9.9.9-win-x64-setup.exe',
          windowsInstallerSha256Url: 'https://github.com/Enzoo404/gravitybox/releases/download/v9.9.9/GravityBox-9.9.9-win-x64-setup.exe.sha256',
          releaseUrl: 'https://github.com/Enzoo404/gravitybox/releases/tag/v9.9.9',
          publishedAt: '2026-12-08T00:00:00Z',
          changelog: 'English fallback header\\n\\n<!-- app-update-zh\\n- Windows 新增应用内全自动静默升级与 SHA-256 校验\\n- 优化 GitHub 限流时的网页优先更新检查\\n-->',
        };
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-update-sheet"][data-view-mode="notes"]'))`),
        5000,
        'update sheet opens in notes view during silent pre-download',
      );
      await waitUntil(
        async () => main.evaluate(`document.body.innerText.includes('后台正在预下载安装包') && document.body.innerText.includes('Windows 新增应用内全自动静默升级')`),
        5000,
        'silent pre-download does not displace release notes',
      );
      await captureShot(main, screenshotDir, '08d-update-sheet-preloading-light.png');

      // 推进后台下载完成进入 readyToInstall：标题变为「更新已就绪」，主按钮变为「重启并安装」
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.updateDownloadState = {
          phase: 'ready',
          version: '9.9.9',
          tagName: 'v9.9.9',
          downloadedBytes: 25 * 1024 * 1024,
          totalBytes: 25 * 1024 * 1024,
          percent: 100,
          silent: false,
          cached: false,
          error: null,
          errorCode: null,
        };
      })()`);
      await waitUntil(
        async () => main.evaluate(`document.body.innerText.includes('更新已就绪') && document.body.innerText.includes('重启并安装')`),
        5000,
        'update sheet transitions to readyToInstall',
      );
      await captureShot(main, screenshotDir, '08e-update-sheet-ready-light.png');

      // 点击「重启并安装」进入 installing 锁定关闭态（Escape 不可关闭）
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.holdInstallPending = true;
        const btn = document.querySelector('[data-update-primary="true"]');
        btn?.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-update-sheet"][data-update-status="installing"]'))`),
        5000,
        'update sheet enters installing lock state',
      );
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      const stillOpen = await main.evaluate(`Boolean(document.querySelector('[data-testid="win-update-sheet"][data-update-status="installing"]'))`);
      assert.equal(stillOpen, true, 'installing 期间必须锁定 Escape 关闭');
      await captureShot(main, screenshotDir, '08f-update-sheet-installing-light.png');

      // 模拟安装失败退出锁定态（验证回退要点视图与「重试更新」主按钮），再关闭并恢复干净态
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.holdInstallPending = false;
        window.__GB_SMOKE_STATE__.rejectPendingInstall?.(new Error('模拟文件占用导致安装中止'));
      })()`);
      await waitUntil(
        async () => main.evaluate(`document.body.innerText.includes('重试更新') && document.body.innerText.includes('模拟文件占用')`),
        5000,
        'failed install unlocks sheet with retry button',
      );
      await main.evaluate(`(() => {
        const later = Array.from(document.querySelectorAll('button')).find(b => /稍后再说|Later/i.test(b.textContent || ''));
        later?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-update-sheet"]')`), 5000, 'update sheet closed');
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.releaseUpdateReply = null;
        window.__GB_SMOKE_STATE__.updateDownloadState = { phase: 'idle', version: null, tagName: null, downloadedBytes: 0, totalBytes: null, percent: null, silent: false, cached: false, error: null, errorCode: null };
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('已是最新版本')`), 5000, 'up to date restored after auto-update smoke');
    });

    await runCheck('主窗口-深色主题与最小窗口尺寸 (880x580) 防碰撞/吸顶/英文浮层边界/对比度门禁', async () => {
      await main.evaluate(`document.querySelector('.gb-sidebar-footer button.gb-icon-btn')?.click()`);
      await waitUntil(async () => main.evaluate(`document.documentElement.dataset.theme === 'dark'`), 5000, 'dark theme');
      await main.send('Emulation.setDeviceMetricsOverride', { width: 880, height: 580, deviceScaleFactor: 2, mobile: false });
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[0]?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-overview-ssh-strip"]'))`), 5000, 'overview ssh strip');
      await assertViewHealthy(main, '总览页-深色880x580', mainErrors);
      const overviewMetrics = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const strip = document.querySelector('[data-testid="win-overview-ssh-strip"]');
        let siblingOverlap = false;
        if (strip && strip.children.length >= 2) {
          const leftRect = strip.children[0].getBoundingClientRect();
          const rightRect = strip.children[1].getBoundingClientRect();
          siblingOverlap = leftRect.right > rightRect.left + 0.5 && leftRect.top < rightRect.bottom && rightRect.top < leftRect.bottom;
        }
        const proPill = Array.from(document.querySelectorAll('.gb-pill-blue')).find((el) => /PRO/i.test(el.textContent || ''));
        const proContrast = proPill ? contrastRatio(proPill) : 0;
        const suffixes = Array.from(document.querySelectorAll('.gb-quota-period-suffix'));
        const overflowingSuffixes = suffixes.filter((el) => el.scrollWidth > el.clientWidth + 0.5).length;
        return { siblingOverlap, proContrast, suffixCount: suffixes.length, overflowingSuffixes };
      })()`);
      assert.equal(overviewMetrics.siblingOverlap, false, '880x580 多 SSH 总览页顶条发生兄弟控件碰撞重叠');
      assert.ok(overviewMetrics.proContrast >= 4.5, `深色总览页 PRO 徽章对比度不足 (${overviewMetrics.proContrast.toFixed(2)})`);
      assert.ok(overviewMetrics.suffixCount > 0 && overviewMetrics.overflowingSuffixes === 0, `QuotaBar 周期后缀发生截断溢出 (${overviewMetrics.overflowingSuffixes}/${overviewMetrics.suffixCount})`);
      await captureShot(main, screenshotDir, '09-overview-dark-880x580.png');

      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[2]?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-usage-sticky-header'))`), 5000, 'usage sticky header');
      await assertViewHealthy(main, '用量页-深色880x580', mainErrors);
      const stickyHeight = await main.evaluate(`document.querySelector('.gb-usage-sticky-header')?.getBoundingClientRect().height || 0`);
      assert.ok(stickyHeight > 0 && stickyHeight <= 68, `880x580 多 SSH 用量页单行吸顶头过高 (${Math.round(stickyHeight)}px > 68px)`);
      await captureShot(main, screenshotDir, '10-usage-dark-880x580.png');

      // Verify Insights page, InsightDetailModal & AnnualReportModal fit cleanly at 880x580 with zero bottom clipping
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[3]?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="insight-card-dev_profile"]'))`), 6000, 'insights dark 880x580');
      await assertViewHealthy(main, '洞察页-深色880x580', mainErrors);
      await main.evaluate(`document.querySelector('[data-testid="insight-card-session_depth"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.getElementById('gb-insight-detail-title'))`), 5000, 'detail modal 880x580');
      await new Promise((r) => setTimeout(r, 260));
      await captureShot(main, screenshotDir, '10a-detail-dark-880x580.png');
      const detailFit = await main.evaluate(`(() => {
        const panel = document.querySelector('.gb-modal-panel');
        const doneBtn = Array.from(panel?.querySelectorAll('button') || []).find((b) => /完成|Done/.test(b.textContent || ''));
        if (!panel || !doneBtn) return { ok: false, reason: 'missing' };
        const pr = panel.getBoundingClientRect();
        const dr = doneBtn.getBoundingClientRect();
        const outer = panel.firstElementChild?.getBoundingClientRect();
        const kids = Array.from(panel.firstElementChild?.children || []).map((c) => {
          const r = c.getBoundingClientRect();
          return { h: Math.round(r.height), top: Math.round(r.top), bot: Math.round(r.bottom), sh: c.scrollHeight };
        });
        return {
          ok:
            pr.left >= -0.5 &&
            pr.right <= window.innerWidth + 0.5 &&
            dr.bottom <= window.innerHeight + 0.5 &&
            dr.bottom <= pr.bottom + 0.5 &&
            dr.height >= 20,
          panelLeft: Math.round(pr.left),
          panelRight: Math.round(pr.right),
          panelTop: Math.round(pr.top),
          panelH: Math.round(pr.height),
          outerH: outer ? Math.round(outer.height) : 0,
          doneBottom: Math.round(dr.bottom),
          winW: window.innerWidth,
          winH: window.innerHeight,
          kids,
        };
      })()`);
      assert.equal(detailFit.ok, true, `880x580 下洞察详情弹窗底部「完成」按钮被裁切: ${JSON.stringify(detailFit)}`);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.getElementById('gb-insight-detail-title')`), 5000, 'detail modal closed 880x580');

      await main.evaluate(`document.querySelector('[data-testid="insights-annual-report-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="annual-poster-stage"]')) && Boolean(document.querySelector('[data-testid="annual-close-btn"]'))`), 5000, 'annual vertical gallery 880x580');
      await new Promise((r) => setTimeout(r, 260));
      const annualFit = await main.evaluate(`(() => {
        const panel = document.querySelector('.gb-modal-panel');
        const closeBtn = document.querySelector('[data-testid="annual-close-btn"]');
        const stage = document.querySelector('[data-testid="annual-poster-stage"]');
        if (!panel || !closeBtn || !stage) return { ok: false, reason: 'missing' };
        const pr = panel.getBoundingClientRect();
        const sr = stage.getBoundingClientRect();
        return {
          ok:
            pr.left >= -0.5 &&
            pr.right <= window.innerWidth + 0.5 &&
            pr.bottom <= window.innerHeight + 0.5 &&
            pr.height > pr.width &&
            sr.height >= 400,
          panelW: Math.round(pr.width),
          panelH: Math.round(pr.height),
          stageW: Math.round(sr.width),
          stageH: Math.round(sr.height),
          winW: window.innerWidth,
          winH: window.innerHeight,
        };
      })()`);
      assert.equal(annualFit.ok, true, `880x580 下年度回顾纵向画廊被裁切或未呈纵向展开: ${JSON.stringify(annualFit)}`);
      await captureShot(main, screenshotDir, '10b-annual-dark-880x580.png');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.getElementById('gb-annual-report-title')`), 5000, 'annual theater closed 880x580');

      // R-01 + R-12 + T3-03 + T3-04: Standalone #annual window regression test (theme switch, refocus, same-year switch, real mask/unmask)
      const { cdp: annualStandalone, errors: annualStandaloneErrors, targetId: annualStandaloneTargetId } = await openMockedPage({
        hash: '?year=2026&years=2026,2025&accountId=acc-1&environmentId=ssh:dev-box.example.test&scope=Alice%20Demo%20%C2%B7%20dev-box.example.test#annual',
        width: 440,
        height: 640,
        initialTheme: 'dark',
        initialLanguage: 'zh-Hans',
      });
      await waitUntil(
        async () => annualStandalone.evaluate(`Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg')) && Boolean(document.querySelector('[data-testid="annual-close-btn"]')) && document.body.innerText.includes('Alice Demo') && document.body.innerText.includes('dev-box.example.test')`),
        8000,
        'standalone #annual initial render with visible unmasked scopeLabel'
      );
      // 1) Toggle theme dark -> light via ui-config-changed (previously wiped reportReadyKey -> permanent blank stage)
      const firedTheme = await annualStandalone.evaluate(`window.__GB_SMOKE_EMIT__('ui-config-changed', { themeMode: 'light' })`);
      assert.ok(firedTheme >= 1, 'standalone #annual 应注册 ui-config-changed 监听器');
      await waitUntil(
        async () => annualStandalone.evaluate(`document.documentElement.dataset.theme === 'light' && Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg'))`),
        5000,
        'standalone #annual stays rendered after theme toggle'
      );
      // 2) Refocus with fresh availableYears array reference via gb:annual-report-params
      const firedRefocus = await annualStandalone.evaluate(`window.__GB_SMOKE_EMIT__('gb:annual-report-params', { year: 2026, availableYears: [2026, 2025], accountId: 'acc-1', environmentId: 'ssh:dev-box.example.test', scopeLabel: 'Alice Demo · dev-box.example.test' })`);
      assert.ok(firedRefocus >= 1, 'standalone #annual 应注册 gb:annual-report-params 监听器');
      await new Promise((r) => setTimeout(r, 200));
      const stillHasSvgAfterRefocus = await annualStandalone.evaluate(`Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg'))`);
      assert.equal(stillHasSvgAfterRefocus, true, 'R-01: 独立 #annual 窗口二次聚焦后不得白屏卡死');
      // 3) T3-03: User selects 2025 inside #annual, then main window refocuses with year: 2025 -> must stay rendered
      await annualStandalone.evaluate(`(() => {
        const sel = document.querySelector('select');
        if (!sel) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, '2025');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitUntil(
        async () => annualStandalone.evaluate(`document.querySelector('select')?.value === '2025' && Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg'))`),
        5000,
        'standalone #annual switched to 2025'
      );
      await annualStandalone.evaluate(`window.__GB_SMOKE_EMIT__('gb:annual-report-params', { year: 2025, availableYears: [2026, 2025], accountId: 'acc-1', environmentId: 'ssh:dev-box.example.test', scopeLabel: 'Alice Demo · dev-box.example.test' })`);
      await new Promise((r) => setTimeout(r, 200));
      const stillHasSvgAfterSameYear = await annualStandalone.evaluate(`Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg'))`);
      assert.equal(stillHasSvgAfterSameYear, true, 'T3-03: 独立 #annual 窗口切至 2025 后收到同年份聚焦事件不得白屏');
      // 4) T3-04: Privacy mask toggle masks AND cleanly unmasks SSH host & nickname segments in standalone scopeLabel
      await annualStandalone.evaluate(`window.__GB_SMOKE_EMIT__('ui-privacy-mask-session', { privacyMaskAccounts: true })`);
      await waitUntil(
        async () => annualStandalone.evaluate(`!document.body.innerText.includes('dev-box.example.test') && !document.body.innerText.includes('Alice Demo')`),
        4000,
        'standalone #annual privacy masks host and nickname'
      );
      await annualStandalone.evaluate(`window.__GB_SMOKE_EMIT__('ui-privacy-mask-session', { privacyMaskAccounts: false })`);
      await waitUntil(
        async () => annualStandalone.evaluate(`document.body.innerText.includes('dev-box.example.test') && document.body.innerText.includes('Alice Demo')`),
        4000,
        'standalone #annual privacy unmasks host and nickname'
      );
      assert.deepEqual(annualStandaloneErrors, [], `独立 #annual 窗口运行出现前端错误: ${annualStandaloneErrors.join('; ')}`);
      try { annualStandalone.close(); } catch {}
      await browserCdp.send('Target.closeTarget', { targetId: annualStandaloneTargetId }).catch(() => {});

      // Open English 880x580 UsageCustomRangePopover and verify zero left/right clipping & single-row header
      const { cdp: mainEn, errors: mainEnErrors } = await openMockedPage({ hash: '#main', width: 880, height: 580, initialTheme: 'light', initialLanguage: 'en' });
      await mainEn.evaluate(`document.querySelectorAll('.gb-nav-item')[2]?.click()`);
      await waitUntil(async () => mainEn.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-custom-trigger"]'))`), 8000, 'en usage custom trigger');
      await mainEn.evaluate(`document.querySelector('[data-testid="win-usage-custom-trigger"]')?.click()`);
      await waitUntil(async () => mainEn.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-custom-popover"]'))`), 5000, 'en custom popover');
      const enPopBounds = await mainEn.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const pop = document.querySelector('[data-testid="win-usage-custom-popover"]');
        const r = pop.getBoundingClientRect();
        const cardH = document.querySelector('[data-testid="win-usage-summary-card"]')?.getBoundingClientRect().height || 0;
        const stickyH = document.querySelector('.gb-usage-sticky-header')?.getBoundingClientRect().height || 0;
        return {
          left: r.left,
          right: r.right,
          width: r.width,
          height: r.height,
          cardH,
          innerWidth: window.innerWidth,
          alpha: parseColor(getComputedStyle(pop).backgroundColor).a,
          stickyH,
        };
      })()`);
      assert.equal(mainEnErrors.length, 0, `英文 880x580 用量页出现错误:\n${mainEnErrors.join('\n')}`);
      assert.ok(enPopBounds.alpha >= 0.85, `英文 880x580 Popover 背景透明 (alpha=${enPopBounds.alpha})`);
      assert.ok(enPopBounds.left >= 0 && enPopBounds.right <= enPopBounds.innerWidth, `英文 880x580 Popover 越界裁切 (${enPopBounds.left}..${enPopBounds.right} / ${enPopBounds.innerWidth})`);
      assert.ok(enPopBounds.cardH >= 40 && enPopBounds.cardH <= 68, `英文 880x580 Popover 摘要卡异常拉伸或缺失 (${Math.round(enPopBounds.cardH)}px)`);
      assert.ok(enPopBounds.stickyH <= 68, `英文 880x580 用量页单行吸顶头过高 (${Math.round(enPopBounds.stickyH)}px > 68px)`);

      // Verify narrow-width adaptive fold: period segment folds into More trigger and popover shows Common section
      await mainEn.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => mainEn.evaluate(`!document.querySelector('[data-testid="win-usage-custom-popover"]')`), 5000, 'en popover close before fold check');
      await mainEn.send('Emulation.setDeviceMetricsOverride', { width: 680, height: 580, deviceScaleFactor: 2, mobile: false });
      await waitUntil(async () => mainEn.evaluate(`!document.querySelector('[data-testid="win-usage-period-segment"]')`), 5000, 'en narrow adaptive fold');
      await mainEn.evaluate(`document.querySelector('[data-testid="win-usage-custom-trigger"]')?.click()`);
      await waitUntil(async () => mainEn.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-common-section"]'))`), 5000, 'folded popover common section');
      await mainEn.evaluate(`document.querySelector('[data-testid="win-usage-common-7d"]')?.click()`);
      await waitUntil(
        async () => mainEn.evaluate(`!document.querySelector('[data-testid="win-usage-custom-popover"]') && /7 Days|近 7 天/.test(document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || '')`),
        5000,
        'folded common period select 7d',
      );
      await mainEn.send('Emulation.setDeviceMetricsOverride', { width: 880, height: 580, deviceScaleFactor: 2, mobile: false });
      await mainEn.evaluate(`document.querySelectorAll('.gb-nav-item')[1]?.click()`);
      await waitUntil(async () => mainEn.evaluate(`document.querySelectorAll('.gb-quota-period-suffix').length > 0`), 6000, 'en accounts quota suffixes');
      const enSuffixOverflow = await mainEn.evaluate(`Array.from(document.querySelectorAll('.gb-quota-period-suffix')).filter(el => el.scrollWidth > el.clientWidth + 0.5).length`);
      assert.equal(enSuffixOverflow, 0, `英文 880x580 账号页存在 ${enSuffixOverflow} 处 QuotaBar 周期后缀截断`);
    });

    await runCheck('系统托盘窗口 (#tray 424x535 浅色/深色与用量/配额/账号三标签 + WCAG 对比度)', async () => {
      const { cdp: tray, errors: trayErrors } = await openMockedPage({ hash: '#tray', width: 424, height: 535, initialTheme: 'light', initialLanguage: 'zh-Hans' });
      await waitUntil(async () => tray.evaluate(`document.body.innerText.includes('1.35M') && document.body.innerText.includes('40.2%')`), 8000, 'tray usage loaded');
      await assertViewHealthy(tray, '托盘窗口-用量', trayErrors);
      const trayLightWcag = await tray.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const activePeriod = document.querySelector('.gb-tray-period-chips .gb-tray-period-chip.active, .gb-segmented-full .gb-segmented-btn.active');
        const activeMetric = Array.from(document.querySelectorAll('.gb-tray-card .gb-segmented-btn')).find((b) => parseColor(getComputedStyle(b).backgroundColor).a > 0.01);
        return {
          periodContrast: activePeriod ? contrastRatio(activePeriod) : 0,
          metricContrast: activeMetric ? contrastRatio(activeMetric) : 0,
        };
      })()`);
      assert.ok(trayLightWcag.periodContrast >= 4.5, `浅色托盘选中期段对比度不足 (${trayLightWcag.periodContrast.toFixed(2)})`);
      assert.ok(trayLightWcag.metricContrast >= 4.5, `浅色托盘选中维度对比度不足 (${trayLightWcag.metricContrast.toFixed(2)})`);
      await captureShot(tray, screenshotDir, '11-tray-usage-light.png');

      // Switch to Quota tab inside TrayWindow
      const switchedQuotaTab = await tray.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const target = btns.find(b => /^(配额|Quota)$/i.test((b.textContent || '').trim()));
        if (!target) return false;
        target.click();
        return true;
      })()`);
      assert.equal(switchedQuotaTab, true, '托盘窗口未找到配额标签按钮');
      await waitUntil(async () => tray.evaluate(`document.body.innerText.includes('82%') && document.body.innerText.includes('Gemini 3.1 Pro')`), 5000, 'tray quota tab');
      await assertViewHealthy(tray, '托盘窗口-配额', trayErrors);
      const trayLightPro = await tray.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const pro = Array.from(document.querySelectorAll('.gb-pill-blue')).find((el) => /PRO/i.test(el.textContent || ''));
        return pro ? contrastRatio(pro) : 0;
      })()`);
      assert.ok(trayLightPro >= 4.5, `浅色托盘 PRO 徽章对比度不足 (${trayLightPro.toFixed(2)})`);
      await captureShot(tray, screenshotDir, '12-tray-quota-light.png');

      // Switch to Accounts tab inside TrayWindow
      const switchedAccountsTab = await tray.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const target = btns.find(b => /^(账号|Accounts)$/i.test((b.textContent || '').trim()));
        if (!target) return false;
        target.click();
        return true;
      })()`);
      assert.equal(switchedAccountsTab, true, '托盘窗口未找到账号标签按钮');
      await waitUntil(async () => tray.evaluate(`document.body.innerText.includes('alice@example.test') && document.body.innerText.includes('bob@example.test')`), 5000, 'tray accounts tab');
      await assertViewHealthy(tray, '托盘窗口-账号', trayErrors);
      await captureShot(tray, screenshotDir, '13-tray-accounts-light.png');

      // Also verify dark theme on #tray (Usage + Quota WCAG >= 4.5)
      const { cdp: trayDark, errors: trayDarkErrors } = await openMockedPage({ hash: '#tray', width: 424, height: 535, initialTheme: 'dark', initialLanguage: 'zh-Hans' });
      await waitUntil(async () => trayDark.evaluate(`document.documentElement.dataset.theme === 'dark' && document.body.innerText.includes('1.35M') && document.body.innerText.includes('40.2%')`), 8000, 'tray dark usage loaded');
      await assertViewHealthy(trayDark, '托盘窗口-深色', trayDarkErrors);
      const trayDarkWcag = await trayDark.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const activePeriod = document.querySelector('.gb-tray-period-chips .gb-tray-period-chip.active, .gb-segmented-full .gb-segmented-btn.active');
        const activeMetric = Array.from(document.querySelectorAll('.gb-tray-card .gb-segmented-btn')).find((b) => parseColor(getComputedStyle(b).backgroundColor).a > 0.01);
        return {
          periodContrast: activePeriod ? contrastRatio(activePeriod) : 0,
          metricContrast: activeMetric ? contrastRatio(activeMetric) : 0,
        };
      })()`);
      assert.ok(trayDarkWcag.periodContrast >= 4.5, `深色托盘选中期段对比度不足 (${trayDarkWcag.periodContrast.toFixed(2)})`);
      assert.ok(trayDarkWcag.metricContrast >= 4.5, `深色托盘选中维度对比度不足 (${trayDarkWcag.metricContrast.toFixed(2)})`);
      await captureShot(trayDark, screenshotDir, '14-tray-usage-dark.png');

      await trayDark.evaluate(`(() => {
        const target = Array.from(document.querySelectorAll('button')).find(b => /^(配额|Quota)$/i.test((b.textContent || '').trim()));
        target?.click();
      })()`);
      await waitUntil(async () => trayDark.evaluate(`document.body.innerText.includes('82%') && document.body.innerText.includes('PRO')`), 5000, 'tray dark quota tab');
      const trayDarkPro = await trayDark.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const pro = Array.from(document.querySelectorAll('.gb-pill-blue')).find((el) => /PRO/i.test(el.textContent || ''));
        return pro ? contrastRatio(pro) : 0;
      })()`);
      assert.ok(trayDarkPro >= 4.5, `深色托盘 PRO 徽章对比度不足 (${trayDarkPro.toFixed(2)})`);
    });

    await runCheck('回归门禁-D3-1 未保存 SSH/本机实时账号周期下钻保持 + Win-P2-5 托盘 observedAt 与未知采样时间兜底', async () => {
      // 1. D3-1: unsaved SSH account cycle drilldown must not be cleared by useEffect
      const { cdp: sshUnsaved, errors: sshUnsavedErrs } = await openMockedPage({
        hash: '#main',
        width: 1000,
        height: 700,
        initialTheme: 'light',
        initialLanguage: 'zh-Hans',
        fixtureProfile: 'd3_1_unsaved',
      });
      await sshUnsaved.evaluate(`document.querySelectorAll('.gb-nav-item')[2]?.click()`);
      await waitUntil(async () => sshUnsaved.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-trigger"]'))`), 8000, 'unsaved ssh usage loaded');
      await sshUnsaved.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => sshUnsaved.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-env-ssh:unsaved-box.example.test"]'))`), 5000, 'unsaved ssh host in scope menu');
      await sshUnsaved.evaluate(`document.querySelector('[data-testid="win-usage-scope-env-ssh:unsaved-box.example.test"]')?.click()`);
      await waitUntil(
        async () =>
          sshUnsaved.evaluate(
            `!document.querySelector('[data-testid="win-usage-scope-menu"]') && /unsaved-box/i.test(document.querySelector('[data-testid="win-usage-scope-trigger"]')?.textContent || '')`,
          ),
        5000,
        'unsaved ssh scope selected',
      );
      await waitUntil(async () => sshUnsaved.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-quota-est-btn"]'))`), 5000, 'unsaved ssh quota est btn');
      await sshUnsaved.evaluate(`document.querySelector('[data-testid="win-usage-quota-est-btn"]')?.click()`);
      await waitUntil(async () => sshUnsaved.evaluate(`Boolean(document.querySelector('[data-testid^="win-quota-est-inspect-"]'))`), 5000, 'unsaved ssh inspect cycle btn');
      await sshUnsaved.evaluate(`document.querySelector('[data-testid^="win-quota-est-inspect-"]')?.click()`);
      await waitUntil(
        async () =>
          sshUnsaved.evaluate(
            `!document.querySelector('[data-testid="win-quota-est-modal"]') && /5h|5\\s*小时/i.test(document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || '')`,
          ),
        5000,
        'unsaved ssh cycle drilldown selected',
      );
      await new Promise((r) => setTimeout(r, 250));
      const sshCycleStillActive = await sshUnsaved.evaluate(
        `/5h|5\\s*小时/i.test(document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || '') && window.__GB_SMOKE_STATE__.usageSummaryPayloads.some((p) => p.accountId === 'unsaved-ssh@example.test' && p.environmentId === 'all')`,
      );
      assert.equal(sshCycleStillActive, true, 'D3-1: 未保存 SSH 账号下钻周期后被错误清空或未传递 accountId');
      await assertViewHealthy(sshUnsaved, 'D3-1-未保存SSH周期', sshUnsavedErrs);

      // 2. D3-1: unsaved local live account (liveAccountEmail) cycle drilldown
      const { cdp: localUnsaved, errors: localUnsavedErrs } = await openMockedPage({
        hash: '#main',
        width: 1000,
        height: 700,
        initialTheme: 'light',
        initialLanguage: 'zh-Hans',
        fixtureProfile: 'd3_1_local_unsaved',
      });
      await localUnsaved.evaluate(`document.querySelectorAll('.gb-nav-item')[2]?.click()`);
      await waitUntil(async () => localUnsaved.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-quota-est-btn"]'))`), 8000, 'unsaved local usage loaded');
      await localUnsaved.evaluate(`document.querySelector('[data-testid="win-usage-quota-est-btn"]')?.click()`);
      await waitUntil(async () => localUnsaved.evaluate(`Boolean(document.querySelector('[data-testid^="win-quota-est-inspect-"]'))`), 5000, 'unsaved local inspect cycle btn');
      await localUnsaved.evaluate(`document.querySelector('[data-testid^="win-quota-est-inspect-"]')?.click()`);
      await waitUntil(
        async () =>
          localUnsaved.evaluate(
            `!document.querySelector('[data-testid="win-quota-est-modal"]') && /5h|5\\s*小时/i.test(document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || '')`,
          ),
        5000,
        'unsaved local cycle drilldown selected',
      );
      await new Promise((r) => setTimeout(r, 250));
      const localCycleStillActive = await localUnsaved.evaluate(
        `/5h|5\\s*小时/i.test(document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || '') && window.__GB_SMOKE_STATE__.usageSummaryPayloads.some((p) => p.accountId === 'local-live@example.test')`,
      );
      assert.equal(localCycleStillActive, true, 'D3-1: 未保存本机实时账号下钻周期后被错误清空');
      await assertViewHealthy(localUnsaved, 'D3-1-未保存本机周期', localUnsavedErrs);

      // 3. Win-P2-5: TrayWindow window-level observedAt recovery & menu_panel.quota.unknown_time fallback
      const { cdp: trayObs, errors: trayObsErrs } = await openMockedPage({
        hash: '#tray',
        width: 424,
        height: 535,
        initialTheme: 'light',
        initialLanguage: 'zh-Hans',
        fixtureProfile: 'tray_observed_fallback',
      });
      await trayObs.evaluate(`(() => { const b = Array.from(document.querySelectorAll('button')).find((el) => /^(配额|Quota)$/i.test((el.textContent || '').trim())); b?.click(); })()`);
      await waitUntil(async () => trayObs.evaluate(`document.body.innerText.includes('88%')`), 5000, 'tray obs quota tab');
      const obsQuotaText = await trayObs.evaluate(`document.body.innerText`);
      assert.ok(obsQuotaText.includes('更新于') && !obsQuotaText.includes('采样时间未知'), `窗口级 observedAt 应回退展示更新时间而非未知: ${obsQuotaText}`);
      await trayObs.evaluate(`(() => { const b = Array.from(document.querySelectorAll('button')).find((el) => /^(账号|Accounts)$/i.test((el.textContent || '').trim())); b?.click(); })()`);
      await waitUntil(async () => trayObs.evaluate(`document.body.innerText.includes('unknown-time@example.test')`), 5000, 'tray obs accounts tab');
      await trayObs.evaluate(`(() => {
        const cards = Array.from(document.querySelectorAll('.gb-tray-card'));
        const target = cards.find((c) => (c.innerText || '').includes('unknown-time@example.test'));
        target?.firstElementChild?.click();
      })()`);
      await waitUntil(async () => trayObs.evaluate(`document.body.innerText.includes('采样时间未知')`), 5000, 'tray unknown_time fallback visible');
      await assertViewHealthy(trayObs, 'Win-P2-5-托盘采样时间兜底', trayObsErrs);
    });

    const invokedSummary = await main.evaluate(`({
      tauriCount: window.__GB_SMOKE_STATE__.tauriCalls.length,
      backendUnique: [...new Set(window.__GB_SMOKE_STATE__.backendCommands)].sort(),
    })`);
    assert.ok(invokedSummary.backendUnique.includes('dashboard_summary'), '未触发 dashboard_summary');
    assert.ok(invokedSummary.backendUnique.includes('account_list'), '未触发 account_list');
    assert.ok(invokedSummary.backendUnique.includes('usage_summary'), '未触发 usage_summary');
    assert.ok(invokedSummary.backendUnique.includes('dictionary_sync_status'), '未触发 dictionary_sync_status');
    assert.ok(invokedSummary.backendUnique.includes('dictionary_sync_check'), '未触发 dictionary_sync_check');
    assert.ok(invokedSummary.backendUnique.includes('dictionary_sync_set'), '未触发 dictionary_sync_set');
    assert.ok(invokedSummary.backendUnique.includes('proxy_get'), '未触发 proxy_get');
    assert.ok(invokedSummary.backendUnique.includes('maintenance_scan'), '未触发 maintenance_scan');
    process.stdout.write(`[smoke-win-ui] 全部 ${checks.length} 项前端冒烟通过；覆盖后端 IPC 命令 ${invokedSummary.backendUnique.length} 个 (${invokedSummary.backendUnique.join(', ')})\n`);
    if (screenshotDir) {
      process.stdout.write(`[smoke-win-ui] 截图已输出至：${screenshotDir}\n`);
    }
  } finally {
    if (browserCdp) {
      await browserCdp.send('Browser.close').catch(() => {});
    }
    for (const client of openClients) client.close();
    if (browser && browser.exitCode === null) {
      const waitExit = (ms) => new Promise((resolveWait) => {
        if (!browser || browser.exitCode !== null) return resolveWait();
        const done = () => { clearTimeout(t); resolveWait(); };
        const t = setTimeout(() => { browser.off('exit', done); resolveWait(); }, ms);
        browser.once('exit', done);
      });
      await waitExit(600);
      if (browser.exitCode === null) {
        if (process.platform === 'win32' && browser.pid) {
          await new Promise((resolveKill) => {
            execFile('taskkill.exe', ['/T', '/F', '/PID', String(browser.pid)], { windowsHide: true }, () => resolveKill());
          });
        } else {
          try { browser.kill('SIGTERM'); } catch {}
          await waitExit(400);
          if (browser.exitCode === null) {
            try { browser.kill('SIGKILL'); } catch {}
          }
        }
      }
    }
    await new Promise(r => server.close(() => r()));
    await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
}

async function runPreview() {
  const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'));
  const version = pkg.version || '1.4.0';
  if (!existsSync(join(distDir, 'index.html'))) {
    throw new Error(`未找到生产前端构建产物：${join(distDir, 'index.html')}，请先运行 npm --prefix windows/app run build`);
  }
  const { origin } = await startDistServer({ preview: true, version });
  process.stdout.write(`[preview-win-ui] Windows 前端本地 Mock 预览已就绪（按 Ctrl+C 退出）：\n`);
  process.stdout.write(`  主窗口 (1000x700): ${origin}/index.html#main\n`);
  process.stdout.write(`  托盘窗 (424x535):  ${origin}/index.html#tray\n`);
}

const isMain = typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isMain) {
  const argv = process.argv.slice(2);
  if (argv.includes('--preview')) {
    runPreview().catch(err => {
      console.error(`[preview-win-ui] ${err?.message ?? err}`);
      process.exitCode = 1;
    });
  } else {
    const shotArg = cliFlagValue(argv, '--screenshots');
    const screenshotDir = shotArg ? resolve(shotArg) : null;
    runSmoke({ screenshotDir }).catch(err => {
      console.error(`[smoke-win-ui] ${err?.message ?? err}`);
      process.exitCode = 1;
    });
  }
}
