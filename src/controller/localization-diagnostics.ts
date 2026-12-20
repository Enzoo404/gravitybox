import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describeContext, scopedKey } from '../candidates.js';
import {
  classifyCoverage,
  coverageScopes,
  coverageTranslationLookup,
  createCoverage,
  nativeSources,
  recountCoverage,
  resolveCoverageTranslation,
  type CoverageReport,
} from '../coverage.js';
import { deepMarkdown, sanitizeNativeMenus, type DeepReport } from '../deep-scan.js';
import type { Dictionary } from '../dictionary.js';
import { discover, type Endpoint } from '../discovery.js';
import { atomicJson, atomicText } from '../files.js';
import { readPluginCatalog } from '../plugin-catalog.js';
import type { AssistantStatus, TranslateFn } from './types.js';

export interface LocalizationDiagnosticsDeps {
  getEndpoint: () => Endpoint | undefined;
  getStatus: () => AssistantStatus;
  getDictionary: () => Dictionary;
  getFixture: () => { port: number; origin: string } | undefined;
  getAppPath: () => string;
  getProfile: () => string;
  getStateDir: () => string | undefined;
  activeAppPath: () => string;
  publish: (mode?: string, message?: string) => void;
  t: TranslateFn;
}

export interface LocalizationDiagnosticsState {
  coverage?: CoverageReport;
  coverageMissingForKey?: string;
  effectiveDictionary: () => Dictionary;
}

export function isCoverageEntryEditable(entry: CoverageReport['entries'][number]): boolean {
  return (
    entry.confidence === 'ui' &&
    !['native', 'review', 'dynamic'].includes(entry.status) &&
    coverageScopes(entry).length <= 1
  );
}

export async function loadOrRefreshCoverageReport(
  deps: LocalizationDiagnosticsDeps,
  state: LocalizationDiagnosticsState,
): Promise<CoverageReport | undefined> {
  const status = deps.getStatus();
  const stateDir = deps.getStateDir();
  const dictionary = state.effectiveDictionary();
  if (
    state.coverage &&
    (state.coverage.appVersion !== status.appVersion || state.coverage.bundleSha256 !== status.bundleSha256)
  ) {
    state.coverage = undefined;
  }
  const versionKey = `${status.appVersion ?? ''}:${status.bundleSha256 ?? ''}`;
  if (!state.coverage && stateDir && state.coverageMissingForKey !== versionKey) {
    try {
      const saved = JSON.parse(await readFile(join(stateDir, 'reports/coverage.json'), 'utf8'));
      if (saved.schema === 1 && saved.appVersion === status.appVersion && saved.bundleSha256 === status.bundleSha256) {
        state.coverage = saved;
        state.coverageMissingForKey = undefined;
      } else {
        state.coverageMissingForKey = versionKey;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') state.coverageMissingForKey = versionKey;
    }
  }
  if (state.coverage && (!state.coverage.statusCounts || !state.coverage.observedCounts))
    recountCoverage(state.coverage);
  if (state.coverage && state.coverage.dictionaryVersion !== dictionary.version) {
    const lookup = coverageTranslationLookup(dictionary);
    for (const entry of state.coverage.entries) {
      if (entry.status === 'native') continue;
      /* 先按已知场景精确命中 @ui:<route>|<kind>|<原文>，再退回普通键/任意场景译文。 */
      const resolved = resolveCoverageTranslation(entry.key, lookup, coverageScopes(entry));
      const next = resolved.translation;
      if (next !== entry.translation) {
        delete entry.observed;
        delete entry.observations;
      }
      entry.translation = next;
      entry.scoped = resolved.scoped;
      entry.status = resolved.ambiguous ? 'review' : classifyCoverage(entry.key, next, entry.status === 'dynamic');
      if (entry.confidence === 'literal' && entry.status === 'missing') entry.status = 'review';
    }
    state.coverage.dictionaryVersion = dictionary.version;
    recountCoverage(state.coverage);
  }
  return state.coverage;
}

export async function prepareCoverageEditTarget(
  deps: LocalizationDiagnosticsDeps,
  state: LocalizationDiagnosticsState,
  key: unknown,
) {
  if (typeof key !== 'string') throw new Error(deps.t('controller.coverage.select_entry'));
  const report = await loadOrRefreshCoverageReport(deps, state);
  const entry = report?.entries.find((e) => e.key === key);
  if (!entry || !isCoverageEntryEditable(entry)) throw new Error(deps.t('controller.coverage.not_editable'));
  const scope = coverageScopes(entry)[0];
  const normalized = key.replace(/\s+/g, ' ').trim();
  const target = scope ? scopedKey(normalized, scope.kind, scope.route) : normalized;
  const dictionary = state.effectiveDictionary();
  return {
    key: target,
    displayKey: key,
    context: scope ? describeContext(scope) : deps.t('controller.coverage.general_context'),
    value: dictionary.entries[target] ?? entry.translation ?? '',
    version: dictionary.version,
  };
}

export async function prepareDeepScanPayload(deps: LocalizationDiagnosticsDeps, state: LocalizationDiagnosticsState) {
  if (deps.getFixture()) throw new Error(deps.t('controller.scan.fixture_unsupported'));
  const endpoint = await discover(deps.getAppPath(), deps.getProfile());
  const currentEndpoint = deps.getEndpoint();
  const status = deps.getStatus();
  if (!endpoint || endpoint.pid !== currentEndpoint?.pid || endpoint.appVersion !== status.appVersion) {
    throw new Error(deps.t('controller.scan.connect_app_first'));
  }
  const dictionary = state.effectiveDictionary();
  const sources = await nativeSources(endpoint.appPath ?? deps.activeAppPath());
  const report = createCoverage(sources, dictionary, endpoint.appVersion, status.bundleSha256 ?? '');
  const defaults = [
    'Antigravity',
    'File',
    'Edit',
    'View',
    'Window',
    'Help',
    'Services',
    'Hide Antigravity',
    'Hide Others',
    'Show All',
    'Quit Antigravity',
    'About Antigravity',
    'Undo',
    'Redo',
    'Cut',
    'Copy',
    'Paste',
    'Paste and Match Style',
    'Delete',
    'Select All',
    'Minimize',
    'Zoom',
    'Bring All to Front',
    'Open Recent',
    'Clear Menu',
  ];
  const names = [...defaults, ...report.entries.map((e) => e.key)];
  return {
    pid: endpoint.pid,
    nativeKeys: [
      ...new Set([
        ...names,
        ...names.map((k) => dictionary.entries[k]).filter((v): v is string => typeof v === 'string'),
      ]),
    ]
      .filter((k) => k.length <= 200)
      .slice(0, 1200),
  };
}

export async function runMetadataScanReport(
  deps: LocalizationDiagnosticsDeps,
  state: LocalizationDiagnosticsState,
  signal: AbortSignal,
  nativeInput?: unknown,
  onCommit?: () => void,
) {
  const prepared = await prepareDeepScanPayload(deps, state);
  signal.throwIfAborted();
  const status = deps.getStatus();
  const dictionary = deps.getDictionary();
  const report =
    (await loadOrRefreshCoverageReport(deps, state)) ??
    createCoverage([], dictionary, status.appVersion ?? 'unknown', status.bundleSha256 ?? '', []);
  const deep: DeepReport = {
    schema: 1,
    scope: 'metadata',
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    state: 'partial',
    steps: [],
    plugins: await readPluginCatalog(join(homedir(), '.gemini/config/plugins'), signal),
    nativeMenus: sanitizeNativeMenus(nativeInput, new Set(prepared.nativeKeys)),
    notes: [deps.t('controller.scan.note_metadata_only'), deps.t('controller.scan.note_local_only')],
  };
  const reportFilename = deps.t('deep_scan.report_filename');
  deep.state = deep.nativeMenus.state === 'read' && !deep.plugins.limited ? 'complete' : 'partial';
  report.deep = deep;
  signal.throwIfAborted();
  onCommit?.();
  const directory = join(deps.getStateDir()!, 'reports');
  await atomicJson(join(directory, 'coverage.json'), report, signal);
  await atomicJson(join(directory, 'deep-scan.json'), deep, signal);
  await atomicText(join(directory, reportFilename), deepMarkdown(deep), signal);
  state.coverage = report;
  deps.publish();
  return {
    ok: deep.state === 'complete',
    partial: true,
    message: deps.t('controller.scan.summary', {
      count: deep.plugins.entries.length,
      menuMessage: deep.nativeMenus.message,
    }),
  };
}
