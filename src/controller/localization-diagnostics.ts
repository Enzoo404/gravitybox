import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  classifyCoverage,
  coverageScopes,
  coverageTranslationLookup,
  recountCoverage,
  resolveCoverageTranslation,
  type CoverageReport,
} from '../coverage.js';
import type { Dictionary } from '../dictionary.js';
import type { AssistantStatus } from './types.js';

export interface LocalizationDiagnosticsDeps {
  getStatus: () => AssistantStatus;
  getStateDir: () => string | undefined;
}

export interface LocalizationDiagnosticsState {
  coverage?: CoverageReport;
  coverageMissingForKey?: string;
  effectiveDictionary: () => Dictionary;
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
