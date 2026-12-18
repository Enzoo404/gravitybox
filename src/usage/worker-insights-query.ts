import type { DatabaseSync } from 'node:sqlite';
import {
    isEmailSharedAcrossMultipleIds,
    type EventIndexFilter,
} from '../usage-aggregate.js';
import type { QuotaCycleSnapshotQueryOptions } from '../quota-cycle-snapshots.js';
import {
    InsightsAccumulator,
    resolveInsightsWindowBounds,
    type InsightsPreloadedMeta,
    type InsightsQueryOptions,
    type LedgerScopeRollup,
    type LedgerScopeRollupAccount,
    type LedgerScopeRollupEnvironment,
} from '../usage-insights.js';
import {
    AnnualReportAccumulator,
    resolveAnnualReportBounds,
    type AnnualReportPreloadedMeta,
    type AnnualReportQueryOptions,
} from '../annual-report.js';
import { bt } from '../i18n.js';
import {
    isUninitializedOrPartialDb,
    withReadTransaction,
} from './worker-validation.js';
import {
    countQuotaCycleSnapshots,
    readQuotaCycleSnapshotRows,
    readQuotaCycleSnapshotsForInsights,
} from './worker-quota-reader.js';
import {
    isEventIndexReadyForInsights,
    preloadAnnualMetaFromIndex,
    preloadFallbackAccountIdentityPairs,
    preloadInsightsMetaFromIndex,
} from './worker-insights-preload.js';
import { streamInsightEventSamples } from './worker-insights-stream.js';

function isEmailConflictingInLedger(
    conn: DatabaseSync,
    emailLower: string,
    asOfExclusiveSec: number,
    useIndex: boolean,
    requestedAccountId?: string,
): boolean {
    return isEmailSharedAcrossMultipleIds(conn, emailLower, {
        requestedAccountId,
        asOfExclusiveSec,
        useIndex,
    });
}

export function handleLoadQuotaSnapshotsOp(db: DatabaseSync, version: number, options: unknown) {
    if (isUninitializedOrPartialDb(db, version)) {
        return [];
    }
    if (version !== 2 && version !== 3) {
        throw Error(bt('ledger.err.unsupported_version'));
    }
    return readQuotaCycleSnapshotRows(db, (options ?? {}) as QuotaCycleSnapshotQueryOptions);
}

export function handleQueryInsightsOp(db: DatabaseSync, options: unknown) {
    const queryOpts = (options ?? {}) as InsightsQueryOptions;
    const nowMs = typeof queryOpts.nowMs === 'number' && Number.isFinite(queryOpts.nowMs) && queryOpts.nowMs > 0
        ? queryOpts.nowMs
        : Date.now();
    // D05: Run all metadata, snapshot, and streaming reads inside a single read-only SQLite snapshot transaction
    const acc = withReadTransaction(db, () => {
        const txVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
        if (isUninitializedOrPartialDb(db, txVersion)) {
            return { accumulator: new InsightsAccumulator({ ...queryOpts, nowMs }, []), scopeRollup: undefined };
        }
        if (txVersion !== 2 && txVersion !== 3) {
            throw Error(bt('ledger.err.unsupported_version'));
        }
        const asOfExclusiveSec = Math.floor(nowMs / 1000) + 1;
        const bounds = resolveInsightsWindowBounds(queryOpts.range ?? '90d', nowMs);
        const effectiveEndExclusiveSec = Math.min(bounds.endExclusiveSec, asOfExclusiveSec);
        const useIndex = isEventIndexReadyForInsights(db);
        const filterAccId = typeof queryOpts.accountId === 'string' ? queryOpts.accountId.trim() : '';
        const rawFilterAccEmail = typeof queryOpts.accountEmail === 'string' ? queryOpts.accountEmail.trim().toLowerCase() : '';
        const emailIsConflicting = Boolean(
            filterAccId &&
            filterAccId !== 'all' &&
            filterAccId !== 'unattributed' &&
            !filterAccId.includes('@') &&
            rawFilterAccEmail &&
            isEmailConflictingInLedger(db, rawFilterAccEmail, asOfExclusiveSec, useIndex, filterAccId)
        );
        const filterAccEmail = emailIsConflicting ? '' : rawFilterAccEmail;
        const resolvedOpts: InsightsQueryOptions = {
            ...queryOpts,
            nowMs,
            accountEmail: filterAccEmail || undefined,
        };
        const snapshotBaseQuery: QuotaCycleSnapshotQueryOptions = {
            // D08: Half-open window intersection requires cycle_reset_sec > startSec (strict)
            ...(bounds.startSec !== null ? { sinceResetExclusiveSec: bounds.startSec } : {}),
            maxCycleStartSec: effectiveEndExclusiveSec,
            // D06: Enforce the exact report as-of cutoff on both first_observed_at and peak_observed_at
            maxObservedAtSec: asOfExclusiveSec,
            maxPeakObservedAtSec: asOfExclusiveSec,
            ...(filterAccId && filterAccId !== 'all' ? { accountId: filterAccId } : {}),
            ...(filterAccEmail && filterAccId !== 'unattributed' ? { accountEmail: filterAccEmail } : {}),
        };
        // E04: Count total & <10% idle snapshots in window before pushing down minUsedPct=10 + cursor scan
        const quotaSnapshotCounts = countQuotaCycleSnapshots(db, snapshotBaseQuery, 10);
        const preloadResult = useIndex ? preloadInsightsMetaFromIndex(db, resolvedOpts, bounds.startSec, asOfExclusiveSec) : undefined;
        const indexMeta = preloadResult?.meta;
        const fallbackPairs = useIndex ? undefined : preloadFallbackAccountIdentityPairs(db, asOfExclusiveSec);
        const snapshots = readQuotaCycleSnapshotsForInsights(
            db,
            {
                ...snapshotBaseQuery,
                minUsedPct: 10,
                limit: 5000,
            },
            asOfExclusiveSec,
            useIndex,
            indexMeta?.accountIdentityPairs ?? fallbackPairs,
        );
        const useOrderedStream = useIndex ? (indexMeta?.streamOrderedBySessionGroup === true) : true;
        const preloadedMeta: InsightsPreloadedMeta = {
            ...(indexMeta ?? {
                accountIdentityPairs: fallbackPairs,
                accountIdentityPairsComplete: true,
                streamOrderedBySessionGroup: true,
            }),
            quotaSnapshotCounts,
            takePreWindowSessionKeysOwnership: true,
        };
        const accumulator = new InsightsAccumulator(resolvedOpts, snapshots, preloadedMeta);
        // P1-11: Drop worker-side references immediately after ownership transfer so only one Set stays live
        if (indexMeta) {
            indexMeta.preWindowPromptSessionKeys = undefined;
        }
        preloadedMeta.preWindowPromptSessionKeys = undefined;
        const minCycleStart = accumulator.getMinCycleStartSec();
        // E09: Look back 2h (22:00-23:59) before window start so 04:00-04:59 on day 1 preserves late-night continuity
        const rhythmLookbackStart = bounds.startSec !== null ? Math.max(0, bounds.startSec - 7200) : null;
        const pushStart = useIndex && rhythmLookbackStart !== null
            ? (minCycleStart !== null ? Math.min(rhythmLookbackStart, minCycleStart - 120) : rhythmLookbackStart)
            : null;
        // D26/D02: Push down account & environment filters while preserving account-global cross-environment
        // quota attribution, without leaking conflicting emails across distinct account IDs.
        const hasQuotaMatchers = accumulator.hasActiveCycleMatchers();
        const extraQuotaEmails = new Set<string>();
        if (hasQuotaMatchers && filterAccId && filterAccId !== 'all' && filterAccId !== 'unattributed') {
            for (const snap of snapshots) {
                const em = snap.account_email_lower.trim().toLowerCase();
                if (
                    em &&
                    em !== filterAccEmail &&
                    em !== filterAccId.toLowerCase() &&
                    !isEmailConflictingInLedger(db, em, asOfExclusiveSec, useIndex, filterAccId)
                ) {
                    extraQuotaEmails.add(em);
                }
            }
        }
        const insightsPushFilter: EventIndexFilter | undefined = useIndex
            ? {
                ...(extraQuotaEmails.size <= 1
                    ? {
                        accountId: resolvedOpts.accountId,
                        accountEmail: filterAccEmail || (extraQuotaEmails.size === 1 ? [...extraQuotaEmails][0] : undefined),
                    }
                    : {}),
                ...(!hasQuotaMatchers ? { environmentId: resolvedOpts.environmentId } : {}),
            }
            : undefined;
        const fallbackScopeAcc = !useIndex && queryOpts.includeScopeRollup
            ? new Map<string, LedgerScopeRollupAccount>()
            : null;
        const fallbackScopeEnv = !useIndex && queryOpts.includeScopeRollup
            ? new Map<string, LedgerScopeRollupEnvironment>()
            : null;
        streamInsightEventSamples(
            db,
            sample => {
                if (fallbackScopeAcc && fallbackScopeEnv && sample.timestamp > 0 && sample.timestamp < asOfExclusiveSec) {
                    const ak = `${sample.account_id}\0${sample.account_email_lower}`;
                    const pa = fallbackScopeAcc.get(ak);
                    if (pa) {
                        pa.total_tokens += sample.total_tokens;
                        pa.request_count += 1;
                    } else {
                        fallbackScopeAcc.set(ak, { account_id: sample.account_id, account_email_lower: sample.account_email_lower, total_tokens: sample.total_tokens, request_count: 1 });
                    }
                    const ek = sample.env_kind === 'ssh' ? sample.env_id : 'local';
                    if (ek) {
                        const pe = fallbackScopeEnv.get(ek);
                        if (pe) {
                            pe.total_tokens += sample.total_tokens;
                            pe.request_count += 1;
                        } else {
                            fallbackScopeEnv.set(ek, { env_kind: sample.env_kind, env_id: ek, env_label: sample.env_kind === 'ssh' ? ek : '', total_tokens: sample.total_tokens, request_count: 1 });
                        }
                    }
                }
                accumulator.addEvent(sample);
            },
            useIndex
                ? {
                    startSec: pushStart,
                    endExclusiveSec: effectiveEndExclusiveSec,
                    useIndex: true,
                    filter: insightsPushFilter,
                    orderBySessionGroup: useOrderedStream,
                }
                : { useIndex: false, endExclusiveSec: asOfExclusiveSec, orderBySessionGroup: true },
        );
        const resolvedScopeRollup: LedgerScopeRollup | undefined = preloadResult?.scopeRollup ?? (
            fallbackScopeAcc && fallbackScopeEnv
                ? { accounts: [...fallbackScopeAcc.values()], environments: [...fallbackScopeEnv.values()] }
                : undefined
        );
        return { accumulator, scopeRollup: resolvedScopeRollup };
    });
    const finalized = acc.accumulator.finalize();
    if (acc.scopeRollup) {
        return { ...finalized, _scope_rollup: acc.scopeRollup };
    }
    return finalized;
}

export function handleQueryAnnualReportOp(db: DatabaseSync, options: unknown) {
    const queryOpts = (options ?? {}) as AnnualReportQueryOptions;
    const nowMs = typeof queryOpts.nowMs === 'number' && Number.isFinite(queryOpts.nowMs) && queryOpts.nowMs > 0
        ? queryOpts.nowMs
        : Date.now();
    // D05: Run all metadata and streaming reads inside a single read-only SQLite snapshot transaction
    const acc = withReadTransaction(db, () => {
        const txVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
        if (isUninitializedOrPartialDb(db, txVersion)) {
            return { accumulator: new AnnualReportAccumulator({ ...queryOpts, nowMs }), scopeRollup: undefined };
        }
        if (txVersion !== 2 && txVersion !== 3) {
            throw Error(bt('ledger.err.unsupported_version'));
        }
        const asOfExclusiveSec = Math.floor(nowMs / 1000) + 1;
        const bounds = resolveAnnualReportBounds(queryOpts.year, nowMs);
        const effectiveEndExclusiveSec = Math.min(bounds.endExclusiveSec, asOfExclusiveSec);
        const useIndex = isEventIndexReadyForInsights(db);
        const filterAccId = typeof queryOpts.accountId === 'string' ? queryOpts.accountId.trim() : '';
        const rawFilterAccEmail = typeof queryOpts.accountEmail === 'string' ? queryOpts.accountEmail.trim().toLowerCase() : '';
        const emailIsConflicting = Boolean(
            filterAccId &&
            filterAccId !== 'all' &&
            filterAccId !== 'unattributed' &&
            !filterAccId.includes('@') &&
            rawFilterAccEmail &&
            isEmailConflictingInLedger(db, rawFilterAccEmail, asOfExclusiveSec, useIndex, filterAccId)
        );
        const resolvedOpts: AnnualReportQueryOptions = {
            ...queryOpts,
            nowMs,
            accountEmail: emailIsConflicting ? undefined : (rawFilterAccEmail || undefined),
        };
        const preloadResult = useIndex
            ? preloadAnnualMetaFromIndex(db, resolvedOpts, bounds, nowMs)
            : undefined;
        const useOrderedStream = useIndex ? (preloadResult?.meta.streamOrderedBySessionGroup === true) : true;
        const preloadedMeta: AnnualReportPreloadedMeta = preloadResult?.meta ?? {
            accountIdentityPairs: preloadFallbackAccountIdentityPairs(db, asOfExclusiveSec),
            accountIdentityPairsComplete: true,
            streamOrderedBySessionGroup: true,
        };
        const accumulator = new AnnualReportAccumulator(resolvedOpts, preloadedMeta);
        const fallbackScopeAcc = !useIndex && queryOpts.includeScopeRollup
            ? new Map<string, LedgerScopeRollupAccount>()
            : null;
        const fallbackScopeEnv = !useIndex && queryOpts.includeScopeRollup
            ? new Map<string, LedgerScopeRollupEnvironment>()
            : null;
        streamInsightEventSamples(
            db,
            sample => {
                if (fallbackScopeAcc && fallbackScopeEnv && sample.timestamp > 0 && sample.timestamp < asOfExclusiveSec) {
                    const ak = `${sample.account_id}\0${sample.account_email_lower}`;
                    const pa = fallbackScopeAcc.get(ak);
                    if (pa) {
                        pa.total_tokens += sample.total_tokens;
                        pa.request_count += 1;
                    } else {
                        fallbackScopeAcc.set(ak, { account_id: sample.account_id, account_email_lower: sample.account_email_lower, total_tokens: sample.total_tokens, request_count: 1 });
                    }
                    const ek = sample.env_kind === 'ssh' ? sample.env_id : 'local';
                    if (ek) {
                        const pe = fallbackScopeEnv.get(ek);
                        if (pe) {
                            pe.total_tokens += sample.total_tokens;
                            pe.request_count += 1;
                        } else {
                            fallbackScopeEnv.set(ek, { env_kind: sample.env_kind, env_id: ek, env_label: sample.env_kind === 'ssh' ? ek : '', total_tokens: sample.total_tokens, request_count: 1 });
                        }
                    }
                }
                accumulator.addEvent(sample);
            },
            useIndex
                ? {
                    // E09: Look back 2h before Jan 1 00:00 so Jan 1 04:00-04:59 preserves Dec 31 22:00-23:59 continuity
                    startSec: bounds.startSec > 0 ? Math.max(0, bounds.startSec - 7200) : null,
                    endExclusiveSec: effectiveEndExclusiveSec,
                    useIndex: true,
                    filter: {
                        accountId: resolvedOpts.accountId,
                        accountEmail: resolvedOpts.accountEmail,
                        environmentId: resolvedOpts.environmentId,
                    },
                    orderBySessionGroup: useOrderedStream,
                }
                : { useIndex: false, endExclusiveSec: asOfExclusiveSec, orderBySessionGroup: true },
        );
        const resolvedScopeRollup: LedgerScopeRollup | undefined = preloadResult?.scopeRollup ?? (
            fallbackScopeAcc && fallbackScopeEnv
                ? { accounts: [...fallbackScopeAcc.values()], environments: [...fallbackScopeEnv.values()] }
                : undefined
        );
        return { accumulator, scopeRollup: resolvedScopeRollup };
    });
    const finalized = acc.accumulator.finalize();
    if (acc.scopeRollup) {
        return { ...finalized, _scope_rollup: acc.scopeRollup };
    }
    return finalized;
}
