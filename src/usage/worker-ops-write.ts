import type { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LedgerEvent } from '../usage-ledger.js';
import {
    UPSERT_EVENT_INDEX_SQL,
    invalidateAggregateIndexCache,
    isCompatibleLegacyEventMatch,
    isEventIndexCurrent,
    isValidRateLockPrice,
    markEventIndexSynced,
    resetEventIndexBackfillState,
    runUpsertEventIndex,
    safeRollback,
    type AggregateOptions,
} from '../usage-aggregate.js';
import { revalueLedger } from '../usage-revalue.js';
import {
    validQuotaCycleSnapshotInput,
    type QuotaCycleSnapshotInput,
} from '../quota-cycle-snapshots.js';
import { bt } from '../i18n.js';
import {
    compactUnitPrice,
    ensureQuotaObsMetaColumns,
    getDbIdentity,
    hasCompletedLegacyImport,
    refreshImportedRatesStamp,
    syncRateLocksJsonMirrorIfBounded,
} from './worker-validation.js';
import {
    ensureImportedLegacyBaseline,
    ensureImportedLegacyRates,
    reconcileDuplicateLegacyAliases,
    repairConflictingLegacyAliases,
} from './worker-legacy-migration.js';
import {
    createRateProfileEncoder,
    hasEventSeqColumns,
    hasRateProfilesTable,
    rateProfilesLeftJoinSql,
    resolvedRatePriceExpr,
    selectFirstEventSeq,
    selectRateLockByKeyStmt,
} from './ledger-storage.js';

export function handleRecordQuotaSnapshotsOp(
    db: DatabaseSync,
    path: string,
    options: { snapshots?: unknown[] } | undefined
): { recorded: number } {
    const rawList = Array.isArray(options?.snapshots) ? options.snapshots : [];
    const snapshots: QuotaCycleSnapshotInput[] = [];
    for (const item of rawList) {
        if (!validQuotaCycleSnapshotInput(item)) {
            throw Error('INVALID_QUOTA_CYCLE_SNAPSHOT');
        }
        snapshots.push(item);
    }
    if (snapshots.length === 0) return { recorded: 0 };
    db.exec(
        "CREATE TABLE IF NOT EXISTS quota_cycle_snapshot_observations(snapshot_key TEXT NOT NULL, observed_at INTEGER NOT NULL, remaining_pct REAL NOT NULL, subscription_tier TEXT, environment_kind TEXT, environment_id TEXT, pool_display_name TEXT, is_standalone INTEGER, included_subfamilies TEXT, excluded_subfamilies TEXT, cycle_start_sec INTEGER, cycle_reset_sec INTEGER, has_meta INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(snapshot_key, observed_at));" +
        "CREATE TABLE IF NOT EXISTS quota_cycle_snapshot_legacy_bounds(snapshot_key TEXT PRIMARY KEY, legacy_first_observed_at INTEGER NOT NULL, legacy_last_observed_at INTEGER NOT NULL);"
    );
    ensureQuotaObsMetaColumns(db);
    const selectExistingSnap = db.prepare(
        'SELECT account_id, account_email, account_email_lower, subscription_tier, environment_kind, environment_id, pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, min_remaining_pct, latest_remaining_pct, max_used_pct, first_observed_at, last_observed_at, peak_observed_at, observation_count, source FROM quota_cycle_snapshots WHERE snapshot_key = ?'
    );
    const selectEmailSnapByAccBucket = db.prepare(
        "SELECT snapshot_key FROM quota_cycle_snapshots WHERE account_id = ? AND pool_key = ? AND window_kind = ? AND cycle_bucket_sec = ? AND snapshot_key LIKE 'email:%' LIMIT 1"
    );
    // H-57: On same-second conflict during identity migration, keep the lower remaining_pct and its matching metadata.
    const migrateObsToTargetKey = db.prepare(`
        INSERT INTO quota_cycle_snapshot_observations(
            snapshot_key, observed_at, remaining_pct, subscription_tier, environment_kind, environment_id,
            pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, has_meta
        )
        SELECT ?, observed_at, remaining_pct, subscription_tier, environment_kind, environment_id,
               pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, has_meta
        FROM quota_cycle_snapshot_observations WHERE snapshot_key = ?
        ON CONFLICT(snapshot_key, observed_at) DO UPDATE SET
            subscription_tier = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.subscription_tier ELSE quota_cycle_snapshot_observations.subscription_tier END,
            environment_kind = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.environment_kind ELSE quota_cycle_snapshot_observations.environment_kind END,
            environment_id = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.environment_id ELSE quota_cycle_snapshot_observations.environment_id END,
            pool_display_name = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.pool_display_name ELSE quota_cycle_snapshot_observations.pool_display_name END,
            is_standalone = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.is_standalone ELSE quota_cycle_snapshot_observations.is_standalone END,
            included_subfamilies = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.included_subfamilies ELSE quota_cycle_snapshot_observations.included_subfamilies END,
            excluded_subfamilies = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.excluded_subfamilies ELSE quota_cycle_snapshot_observations.excluded_subfamilies END,
            cycle_start_sec = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.cycle_start_sec ELSE quota_cycle_snapshot_observations.cycle_start_sec END,
            cycle_reset_sec = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.cycle_reset_sec ELSE quota_cycle_snapshot_observations.cycle_reset_sec END,
            has_meta = MAX(quota_cycle_snapshot_observations.has_meta, excluded.has_meta),
            remaining_pct = MIN(quota_cycle_snapshot_observations.remaining_pct, excluded.remaining_pct)
    `);
    const deleteObsForKey = db.prepare('DELETE FROM quota_cycle_snapshot_observations WHERE snapshot_key = ?');
    const deleteLegacyBoundsForKey = db.prepare('DELETE FROM quota_cycle_snapshot_legacy_bounds WHERE snapshot_key = ?');
    const deleteSnapshotRow = db.prepare('DELETE FROM quota_cycle_snapshots WHERE snapshot_key = ?');
    const countObsForKey = db.prepare('SELECT COUNT(*) AS n FROM quota_cycle_snapshot_observations WHERE snapshot_key = ?');
    const hasAnyObservationForKey = db.prepare('SELECT 1 AS ok FROM quota_cycle_snapshot_observations WHERE snapshot_key = ? LIMIT 1');
    const selectLegacyBounds = db.prepare('SELECT legacy_first_observed_at, legacy_last_observed_at FROM quota_cycle_snapshot_legacy_bounds WHERE snapshot_key = ?');
    const upsertLegacyBounds = db.prepare(
        'INSERT INTO quota_cycle_snapshot_legacy_bounds(snapshot_key, legacy_first_observed_at, legacy_last_observed_at) VALUES(?,?,?) ON CONFLICT(snapshot_key) DO UPDATE SET legacy_first_observed_at = MIN(quota_cycle_snapshot_legacy_bounds.legacy_first_observed_at, excluded.legacy_first_observed_at), legacy_last_observed_at = MAX(quota_cycle_snapshot_legacy_bounds.legacy_last_observed_at, excluded.legacy_last_observed_at)'
    );
    const selectObservationAtTimestamp = db.prepare('SELECT remaining_pct, has_meta FROM quota_cycle_snapshot_observations WHERE snapshot_key = ? AND observed_at = ? LIMIT 1');
    const recordLegacySeedObservationKey = db.prepare(
        'INSERT INTO quota_cycle_snapshot_observations(snapshot_key, observed_at, remaining_pct, has_meta) VALUES(?,?,?,0) ON CONFLICT(snapshot_key, observed_at) DO UPDATE SET remaining_pct = MIN(quota_cycle_snapshot_observations.remaining_pct, excluded.remaining_pct)'
    );
    // H-58: Same-second shallower replay must never overwrite metadata of the deeper winning observation.
    const recordObservationKey = db.prepare(`
        INSERT INTO quota_cycle_snapshot_observations(
            snapshot_key, observed_at, remaining_pct, subscription_tier, environment_kind, environment_id,
            pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, has_meta
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1)
        ON CONFLICT(snapshot_key, observed_at) DO UPDATE SET
            subscription_tier = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.subscription_tier ELSE quota_cycle_snapshot_observations.subscription_tier END,
            environment_kind = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.environment_kind ELSE quota_cycle_snapshot_observations.environment_kind END,
            environment_id = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.environment_id ELSE quota_cycle_snapshot_observations.environment_id END,
            pool_display_name = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.pool_display_name ELSE quota_cycle_snapshot_observations.pool_display_name END,
            is_standalone = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.is_standalone ELSE quota_cycle_snapshot_observations.is_standalone END,
            included_subfamilies = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.included_subfamilies ELSE quota_cycle_snapshot_observations.included_subfamilies END,
            excluded_subfamilies = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.excluded_subfamilies ELSE quota_cycle_snapshot_observations.excluded_subfamilies END,
            cycle_start_sec = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.cycle_start_sec ELSE quota_cycle_snapshot_observations.cycle_start_sec END,
            cycle_reset_sec = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.cycle_reset_sec ELSE quota_cycle_snapshot_observations.cycle_reset_sec END,
            has_meta = 1,
            remaining_pct = MIN(quota_cycle_snapshot_observations.remaining_pct, excluded.remaining_pct)
    `);
    // H-59: Shared legacy seeding helper used by both normal and ID-only -> email migration paths.
    const ensureLegacySeedAndBounds = (
        snapKey: string,
        row: {
            first_observed_at?: unknown;
            last_observed_at?: unknown;
            peak_observed_at?: unknown;
            latest_remaining_pct?: unknown;
            min_remaining_pct?: unknown;
        },
    ): { legacy_first_observed_at: number; legacy_last_observed_at: number } | undefined => {
        const existingBounds = selectLegacyBounds.get(snapKey) as { legacy_first_observed_at?: unknown; legacy_last_observed_at?: unknown } | undefined;
        if (existingBounds && Number.isFinite(Number(existingBounds.legacy_first_observed_at)) && Number.isFinite(Number(existingBounds.legacy_last_observed_at))) {
            return {
                legacy_first_observed_at: Number(existingBounds.legacy_first_observed_at),
                legacy_last_observed_at: Number(existingBounds.legacy_last_observed_at),
            };
        }
        if (hasAnyObservationForKey.get(snapKey)?.ok) return undefined;
        const prevLast = Number(row.last_observed_at ?? 0);
        const prevPeak = Number(row.peak_observed_at ?? 0);
        const prevFirst = Number(row.first_observed_at ?? 0);
        const prevLatest = Number(row.latest_remaining_pct ?? 100);
        const prevMin = Number(row.min_remaining_pct ?? 100);
        if (Number.isFinite(prevLast) && prevLast > 0) {
            recordLegacySeedObservationKey.run(snapKey, Math.floor(prevLast), prevLatest);
        }
        if (Number.isFinite(prevPeak) && prevPeak > 0 && Math.floor(prevPeak) !== Math.floor(prevLast)) {
            recordLegacySeedObservationKey.run(snapKey, Math.floor(prevPeak), prevMin);
        }
        if (Number.isFinite(prevFirst) && prevFirst > 0 && Number.isFinite(prevLast) && prevLast >= prevFirst) {
            const f = Math.floor(prevFirst);
            const l = Math.floor(prevLast);
            upsertLegacyBounds.run(snapKey, f, l);
            return { legacy_first_observed_at: f, legacy_last_observed_at: l };
        }
        return undefined;
    };
    const upsertSnapshot = db.prepare(`
        INSERT INTO quota_cycle_snapshots(
            snapshot_key, account_id, account_email, account_email_lower, subscription_tier,
            environment_kind, environment_id, pool_key, pool_display_name, is_standalone,
            included_subfamilies, excluded_subfamilies, window_kind,
            cycle_start_sec, cycle_reset_sec, cycle_bucket_sec,
            min_remaining_pct, latest_remaining_pct, max_used_pct,
            first_observed_at, last_observed_at, peak_observed_at,
            observation_count, source
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
        ON CONFLICT(snapshot_key) DO UPDATE SET
            account_id = CASE
                WHEN quota_cycle_snapshots.account_id = '' AND excluded.account_id <> '' THEN excluded.account_id
                WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at AND excluded.account_id <> '' THEN excluded.account_id
                ELSE quota_cycle_snapshots.account_id
            END,
            account_email = CASE
                WHEN quota_cycle_snapshots.account_email = '' AND excluded.account_email <> '' THEN excluded.account_email
                WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at AND excluded.account_email <> '' THEN excluded.account_email
                ELSE quota_cycle_snapshots.account_email
            END,
            account_email_lower = CASE
                WHEN quota_cycle_snapshots.account_email_lower = '' AND excluded.account_email_lower <> '' THEN excluded.account_email_lower
                WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at AND excluded.account_email_lower <> '' THEN excluded.account_email_lower
                ELSE quota_cycle_snapshots.account_email_lower
            END,
            subscription_tier = CASE
                WHEN quota_cycle_snapshots.subscription_tier = '' AND excluded.subscription_tier <> '' THEN excluded.subscription_tier
                WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at AND excluded.subscription_tier <> '' THEN excluded.subscription_tier
                ELSE quota_cycle_snapshots.subscription_tier
            END,
            environment_kind = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.environment_kind ELSE quota_cycle_snapshots.environment_kind END,
            environment_id = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.environment_id ELSE quota_cycle_snapshots.environment_id END,
            pool_display_name = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at AND excluded.pool_display_name <> '' THEN excluded.pool_display_name ELSE quota_cycle_snapshots.pool_display_name END,
            is_standalone = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.is_standalone ELSE quota_cycle_snapshots.is_standalone END,
            included_subfamilies = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.included_subfamilies ELSE quota_cycle_snapshots.included_subfamilies END,
            excluded_subfamilies = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.excluded_subfamilies ELSE quota_cycle_snapshots.excluded_subfamilies END,
            cycle_start_sec = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.cycle_start_sec ELSE quota_cycle_snapshots.cycle_start_sec END,
            cycle_reset_sec = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.cycle_reset_sec ELSE quota_cycle_snapshots.cycle_reset_sec END,
            min_remaining_pct = MIN(quota_cycle_snapshots.min_remaining_pct, excluded.min_remaining_pct),
            latest_remaining_pct = CASE
                WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.latest_remaining_pct
                WHEN excluded.last_observed_at = quota_cycle_snapshots.last_observed_at THEN MIN(quota_cycle_snapshots.latest_remaining_pct, excluded.latest_remaining_pct)
                ELSE quota_cycle_snapshots.latest_remaining_pct
            END,
            max_used_pct = MAX(quota_cycle_snapshots.max_used_pct, excluded.max_used_pct),
            first_observed_at = MIN(quota_cycle_snapshots.first_observed_at, excluded.first_observed_at),
            last_observed_at = MAX(quota_cycle_snapshots.last_observed_at, excluded.last_observed_at),
            peak_observed_at = CASE
                WHEN excluded.min_remaining_pct < quota_cycle_snapshots.min_remaining_pct - 0.000001
                THEN excluded.peak_observed_at
                ELSE quota_cycle_snapshots.peak_observed_at
            END,
            observation_count = quota_cycle_snapshots.observation_count + ?
    `);
    let recordedCount = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
        for (const item of snapshots) {
            let effectiveKey = item.snapshot_key;
            let existingRow = selectExistingSnap.get(effectiveKey) as {
                account_id?: unknown;
                account_email_lower?: unknown;
                subscription_tier?: unknown;
                min_remaining_pct?: unknown;
                latest_remaining_pct?: unknown;
                first_observed_at?: unknown;
                last_observed_at?: unknown;
                peak_observed_at?: unknown;
            } | undefined;
            const existingAccId = typeof existingRow?.account_id === 'string' ? existingRow.account_id.trim() : '';
            const incomingAccId = item.account_id.trim();
            // P1-01: Conflicting explicit account_id sharing the same email must never collapse into one row.
            if (existingAccId && incomingAccId && existingAccId !== incomingAccId) {
                effectiveKey = `id:${incomingAccId}|${item.pool_key}|${item.window_kind}|${item.cycle_bucket_sec}`;
                existingRow = selectExistingSnap.get(effectiveKey) as typeof existingRow;
            } else if (incomingAccId && effectiveKey.startsWith('id:')) {
                // Reverse arrival: an email-keyed row already exists for this explicit account_id in the same cycle bucket
                const existingEmailRow = selectEmailSnapByAccBucket.get(
                    incomingAccId,
                    item.pool_key,
                    item.window_kind,
                    item.cycle_bucket_sec
                ) as { snapshot_key?: unknown } | undefined;
                if (typeof existingEmailRow?.snapshot_key === 'string' && existingEmailRow.snapshot_key) {
                    effectiveKey = existingEmailRow.snapshot_key;
                    existingRow = selectExistingSnap.get(effectiveKey) as typeof existingRow;
                }
            } else if (incomingAccId && effectiveKey.startsWith('email:')) {
                // P1-01 forward merge: an earlier ID-only row (`id:<accountId>|...`) exists for the same cycle;
                // atomically fold it and its observations into the canonical `email:` row so the cycle never splits.
                const idOnlyKey = `id:${incomingAccId}|${item.pool_key}|${item.window_kind}|${item.cycle_bucket_sec}`;
                if (idOnlyKey !== effectiveKey) {
                    const idOnlyRow = selectExistingSnap.get(idOnlyKey) as Record<string, unknown> | undefined;
                    if (idOnlyRow) {
                        // H-59: Seed both idOnlyRow and any pre-existing target email row BEFORE migrating observations,
                        // so pre-upgrade legacy time bounds are preserved across the ID->email fold.
                        const idLegacyBounds = ensureLegacySeedAndBounds(idOnlyKey, idOnlyRow);
                        if (existingRow) {
                            ensureLegacySeedAndBounds(effectiveKey, existingRow);
                        }
                        migrateObsToTargetKey.run(effectiveKey, idOnlyKey);
                        deleteObsForKey.run(idOnlyKey);
                        if (idLegacyBounds) {
                            upsertLegacyBounds.run(
                                effectiveKey,
                                idLegacyBounds.legacy_first_observed_at,
                                idLegacyBounds.legacy_last_observed_at,
                            );
                            deleteLegacyBoundsForKey.run(idOnlyKey);
                        }
                        // Seed or merge idOnlyRow summary into effectiveKey before applying incoming observation
                        const mergedObsCount = Math.max(
                            Number(idOnlyRow.observation_count ?? 1),
                            Number((countObsForKey.get(effectiveKey) as { n?: unknown } | undefined)?.n ?? 0)
                        );
                        upsertSnapshot.run(
                            effectiveKey,
                            incomingAccId,
                            item.account_email,
                            item.account_email.trim().toLowerCase(),
                            String(idOnlyRow.subscription_tier || item.subscription_tier || ''),
                            String(idOnlyRow.environment_kind || item.environment_kind || 'local'),
                            String(idOnlyRow.environment_id || item.environment_id || 'local'),
                            item.pool_key,
                            String(idOnlyRow.pool_display_name || item.pool_display_name || ''),
                            Number(idOnlyRow.is_standalone ?? (item.is_standalone ? 1 : 0)),
                            String(idOnlyRow.included_subfamilies || JSON.stringify(item.included_subfamilies)),
                            String(idOnlyRow.excluded_subfamilies || JSON.stringify(item.excluded_subfamilies)),
                            item.window_kind,
                            Number(idOnlyRow.cycle_start_sec ?? item.cycle_start_sec),
                            Number(idOnlyRow.cycle_reset_sec ?? item.cycle_reset_sec),
                            item.cycle_bucket_sec,
                            Number(idOnlyRow.min_remaining_pct ?? 100),
                            Number(idOnlyRow.latest_remaining_pct ?? 100),
                            Number(idOnlyRow.max_used_pct ?? 0),
                            Number(idOnlyRow.first_observed_at ?? item.observed_at),
                            Number(idOnlyRow.last_observed_at ?? item.observed_at),
                            Number(idOnlyRow.peak_observed_at ?? item.observed_at),
                            String(idOnlyRow.source || item.source || 'live'),
                            0,
                        );
                        db.prepare('UPDATE quota_cycle_snapshots SET observation_count = MAX(observation_count, ?) WHERE snapshot_key = ?')
                            .run(mergedObsCount, effectiveKey);
                        deleteSnapshotRow.run(idOnlyKey);
                        existingRow = selectExistingSnap.get(effectiveKey) as typeof existingRow;
                        recordedCount += 1;
                    }
                }
            }
            // P1-01 / R4 / H-59: Seed pre-upgrade snapshot rows via the shared helper before recording incoming observation.
            const legacyBounds = existingRow
                ? ensureLegacySeedAndBounds(effectiveKey, existingRow)
                : undefined;
            const inLegacyCoveredWindow = Boolean(
                legacyBounds &&
                Number.isFinite(Number(legacyBounds.legacy_first_observed_at)) &&
                Number.isFinite(Number(legacyBounds.legacy_last_observed_at)) &&
                item.observed_at >= Number(legacyBounds.legacy_first_observed_at) &&
                item.observed_at <= Number(legacyBounds.legacy_last_observed_at)
            );
            const existingObsAtSec = selectObservationAtTimestamp.get(effectiveKey, item.observed_at) as {
                remaining_pct?: unknown;
                has_meta?: unknown;
            } | undefined;
            const existedObservationAtSec = Boolean(existingObsAtSec);
            const obsDeepens = Boolean(existingObsAtSec)
                && item.remaining_pct < Number(existingObsAtSec!.remaining_pct ?? 100) - 0.000001;
            const obsWouldMutate = !existingObsAtSec
                || obsDeepens
                || Number(existingObsAtSec.has_meta ?? 0) === 0;
            const isNewObservation = !existedObservationAtSec;
            const countsAsNewObservation = isNewObservation && !inLegacyCoveredWindow;
            const didMutate = !existingRow || (() => {
                const prevLast = Number(existingRow.last_observed_at ?? 0);
                const prevFirst = Number(existingRow.first_observed_at ?? 0);
                const prevMin = Number(existingRow.min_remaining_pct ?? 100);
                const prevLatest = Number(existingRow.latest_remaining_pct ?? 100);
                const prevAccId = typeof existingRow.account_id === 'string' ? existingRow.account_id.trim() : '';
                const prevTier = typeof existingRow.subscription_tier === 'string' ? existingRow.subscription_tier.trim() : '';
                return (
                    countsAsNewObservation ||
                    item.observed_at > prevLast ||
                    item.observed_at < prevFirst ||
                    item.remaining_pct < prevMin - 0.000001 ||
                    (item.observed_at === prevLast && item.remaining_pct < prevLatest - 0.000001) ||
                    (prevAccId === '' && incomingAccId !== '') ||
                    (prevTier === '' && item.subscription_tier.trim() !== '') ||
                    obsDeepens
                );
            })();
            if (!didMutate) continue;
            if (obsWouldMutate) {
                recordObservationKey.run(
                    effectiveKey,
                    item.observed_at,
                    item.remaining_pct,
                    item.subscription_tier,
                    item.environment_kind,
                    item.environment_id,
                    item.pool_display_name,
                    item.is_standalone ? 1 : 0,
                    JSON.stringify(item.included_subfamilies),
                    JSON.stringify(item.excluded_subfamilies),
                    item.cycle_start_sec,
                    item.cycle_reset_sec,
                );
            }
            upsertSnapshot.run(
                effectiveKey,
                incomingAccId,
                item.account_email,
                item.account_email.trim().toLowerCase(),
                item.subscription_tier,
                item.environment_kind,
                item.environment_id,
                item.pool_key,
                item.pool_display_name,
                item.is_standalone ? 1 : 0,
                JSON.stringify(item.included_subfamilies),
                JSON.stringify(item.excluded_subfamilies),
                item.window_kind,
                item.cycle_start_sec,
                item.cycle_reset_sec,
                item.cycle_bucket_sec,
                item.remaining_pct,
                item.remaining_pct,
                item.used_pct,
                item.observed_at,
                item.observed_at,
                item.observed_at,
                item.source,
                countsAsNewObservation ? 1 : 0,
            );
            recordedCount += 1;
        }
        db.exec('COMMIT');
    } catch (error) {
        safeRollback(db);
        throw error;
    }
    if (recordedCount > 0 && process.platform !== 'win32') chmodSync(path, 0o600);
    return { recorded: recordedCount };
}

export function handlePurgeForkedClonesOp(
    db: DatabaseSync,
    path: string,
    options: { targets?: Array<{ dbFile?: unknown; excludedGenIndices?: unknown[] }> } | undefined
): { deleted: number } {
    const rawTargets = Array.isArray(options?.targets) ? options.targets : [];
    const targets: Array<{ dbFile: string; excludedSet: Set<number> }> = [];
    for (const item of rawTargets) {
        if (!item || typeof item !== 'object') continue;
        const dbFile = typeof item.dbFile === 'string' ? item.dbFile.trim() : '';
        if (!dbFile) continue;
        const rawIndices = Array.isArray(item.excludedGenIndices) ? item.excludedGenIndices : [];
        const excludedSet = new Set<number>();
        for (const n of rawIndices) {
            if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) {
                excludedSet.add(n);
            }
        }
        if (excludedSet.size > 0) {
            targets.push({ dbFile, excludedSet });
        }
    }
    if (targets.length === 0) {
        return { deleted: 0 };
    }

    const selectByDb = db.prepare(
        "SELECT event_key, payload, json_extract(payload, '$.generation_index') AS gen_idx, json_extract(payload, '$.legacy_event_key') AS legacy_event_key FROM events WHERE json_extract(payload, '$.db_file') = ? AND json_extract(payload, '$.generation_index') IS NOT NULL"
    );
    const selectEventByKey = db.prepare('SELECT payload FROM events WHERE event_key = ?');
    const selectAliasByEvent = db.prepare('SELECT legacy_key FROM event_aliases WHERE event_key = ?');
    const selectAliasOwner = db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key = ?');
    const deleteEvent = db.prepare('DELETE FROM events WHERE event_key = ?');
    const deleteEventIndex = db.prepare('DELETE FROM event_index WHERE event_key = ?');
    const deleteRevision = db.prepare('DELETE FROM event_revisions WHERE event_key = ?');
    const deleteRateLock = db.prepare('DELETE FROM rate_locks WHERE event_key = ?');
    const deleteAlias = db.prepare('DELETE FROM event_aliases WHERE event_key = ? OR legacy_key = ?');
    const deleteAliasPair = db.prepare('DELETE FROM event_aliases WHERE legacy_key = ? AND event_key = ?');

    let deleted = 0;
    const eventKeysToDelete = new Set<string>();
    const allCleanupKeys = new Set<string>();
    const aliasPairsToUnbind: Array<[string, string]> = [];
    const revBeforePurge = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
    const indexWasCurrentBeforePurge = isEventIndexCurrent(db, revBeforePurge);

    db.exec('BEGIN IMMEDIATE');
    try {
        for (const target of targets) {
            const rows = selectByDb.all(target.dbFile) as Array<{
                event_key: unknown;
                payload: unknown;
                gen_idx: unknown;
                legacy_event_key: unknown;
            }>;
            for (const row of rows) {
                const genIdx = typeof row.gen_idx === 'number' ? row.gen_idx : Number.NaN;
                if (!Number.isSafeInteger(genIdx) || !target.excludedSet.has(genIdx)) continue;
                const eventKey = typeof row.event_key === 'string' ? row.event_key : '';
                if (!eventKey) continue;
                let targetParsed: LedgerEvent | null = null;
                try {
                    targetParsed = JSON.parse(String(row.payload)) as LedgerEvent;
                } catch {
                    targetParsed = null;
                }
                eventKeysToDelete.add(eventKey);
                allCleanupKeys.add(eventKey);
                // P0-01: Only follow verified aliases pointing to this canonical eventKey; never unconditionally
                // delete row.legacy_event_key when it belongs to an independent/conflicting canonical row.
                for (const aliasRow of selectAliasByEvent.all(eventKey) as Array<{ legacy_key?: unknown }>) {
                    const legacyKey = typeof aliasRow.legacy_key === 'string' ? aliasRow.legacy_key : '';
                    if (!legacyKey || legacyKey === eventKey) continue;
                    const legacyEvRow = selectEventByKey.get(legacyKey) as { payload?: unknown } | undefined;
                    if (legacyEvRow?.payload) {
                        let compatible = false;
                        if (targetParsed) {
                            try {
                                const legacyParsed = JSON.parse(String(legacyEvRow.payload)) as LedgerEvent;
                                compatible = isCompatibleLegacyEventMatch(targetParsed, legacyParsed);
                            } catch {
                                compatible = false;
                            }
                        }
                        if (compatible) {
                            eventKeysToDelete.add(legacyKey);
                            allCleanupKeys.add(legacyKey);
                        } else {
                            aliasPairsToUnbind.push([legacyKey, eventKey]);
                        }
                    } else {
                        // Pure alias row with no independent event row in events table
                        const owner = selectAliasOwner.get(legacyKey) as { event_key?: unknown } | undefined;
                        if (owner?.event_key === eventKey) {
                            allCleanupKeys.add(legacyKey);
                        }
                    }
                }
            }
        }

        const upsertEventIndex = db.prepare(UPSERT_EVENT_INDEX_SQL);
        const hasSeqCols = hasEventSeqColumns(db);
        const selectMaxSeqByKey = hasSeqCols
            ? db.prepare('SELECT MAX(COALESCE((SELECT updated_seq FROM events WHERE event_key = ?), 0), COALESCE((SELECT MAX(seq) FROM event_revisions WHERE event_key = ?), 0)) AS seq')
            : db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM event_revisions WHERE event_key = ?');
        const insertRev = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
        const setEventSeq = hasSeqCols
            ? db.prepare('UPDATE events SET created_seq=CASE WHEN created_seq>0 THEN created_seq ELSE ? END, updated_seq=? WHERE event_key=?')
            : null;
        let indexRepairIncomplete = false;
        for (const [legacyKey, targetKey] of aliasPairsToUnbind) {
            deleteAliasPair.run(legacyKey, targetKey);
            // P0-C: Re-index revived independent event in the same transaction so event_index never misses it.
            if (indexWasCurrentBeforePurge && !eventKeysToDelete.has(legacyKey)) {
                const revivedRow = selectEventByKey.get(legacyKey) as { payload?: unknown } | undefined;
                if (revivedRow?.payload) {
                    try {
                        const revivedEvent = JSON.parse(String(revivedRow.payload)) as LedgerEvent;
                        const maxSeqRow = hasSeqCols
                            ? (selectMaxSeqByKey.get(legacyKey, legacyKey) as { seq?: unknown } | undefined)
                            : (selectMaxSeqByKey.get(legacyKey) as { seq?: unknown } | undefined);
                        let revivedSeq = Number(maxSeqRow?.seq ?? 0);
                        if (revivedSeq <= 0) {
                            const revInfo = insertRev.run(legacyKey, Number(revivedEvent.timestamp_seconds ?? 0), String(revivedRow.payload));
                            revivedSeq = Number(revInfo.lastInsertRowid ?? 0);
                            if (setEventSeq && revivedSeq > 0) {
                                setEventSeq.run(revivedSeq, revivedSeq, legacyKey);
                            }
                        }
                        runUpsertEventIndex(upsertEventIndex, { ...revivedEvent, event_key: legacyKey }, revivedSeq);
                    } catch {
                        indexRepairIncomplete = true;
                    }
                }
            }
        }
        for (const eventKey of eventKeysToDelete) {
            deleted += Number(deleteEvent.run(eventKey).changes ?? 0);
            deleteEventIndex.run(eventKey);
            deleteRevision.run(eventKey);
        }
        // 锚点保护：若恰好删掉 prune 后仅存的 maxSeq event_revisions 锚点行，但 events 仍有历史行，
        // 必须从剩余 events 中按最大 updated_seq 补回锚点，防止 MAX(seq) 倒退回 0 导致 pinned 快照归零。
        let revAfterPurge = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
        if (hasSeqCols) {
            const maxEventRow = db.prepare(
                'SELECT event_key, timestamp, payload, updated_seq FROM events WHERE updated_seq > ? ORDER BY updated_seq DESC LIMIT 1',
            ).get(revAfterPurge) as { event_key?: unknown; timestamp?: unknown; payload?: unknown; updated_seq?: unknown } | undefined;
            const anchorSeq = Number(maxEventRow?.updated_seq ?? 0);
            if (maxEventRow && anchorSeq > revAfterPurge && typeof maxEventRow.event_key === 'string') {
                db.prepare('INSERT OR IGNORE INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, ?, ?)').run(
                    anchorSeq,
                    maxEventRow.event_key,
                    Number(maxEventRow.timestamp ?? 0),
                    String(maxEventRow.payload ?? '{}'),
                );
                revAfterPurge = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? revAfterPurge);
            }
        }
        for (const key of allCleanupKeys) {
            deleteEventIndex.run(key);
            deleteRateLock.run(key);
            deleteAlias.run(key, key);
        }

        if (deleted > 0) {
            db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(0);
        }
        if (indexWasCurrentBeforePurge && !indexRepairIncomplete) {
            markEventIndexSynced(db, revAfterPurge, { skipCounts: true });
        } else if (deleted > 0 || indexRepairIncomplete) {
            resetEventIndexBackfillState(db);
        }
        db.exec('COMMIT');
    } catch (error) {
        safeRollback(db);
        throw error;
    }

    if (deleted > 0) {
        invalidateAggregateIndexCache(getDbIdentity(path));
        if (process.platform !== 'win32') chmodSync(path, 0o600);
        const ratesPath = join(dirname(path), 'usage-rate-locks.json');
        if (existsSync(ratesPath)) {
            syncRateLocksJsonMirrorIfBounded(db, path, ratesPath);
        }
    }
    return { deleted };
}

export function handleRevalueOp(
    db: DatabaseSync,
    path: string,
    legacyPath: string,
    options: AggregateOptions & {
        action: 'preview' | 'apply' | 'restore';
        mode?: 'force_all' | 'unpriced_only' | 'conflicting_legacy_only';
        targetEventKeys?: ReadonlyArray<string>;
        previewId?: string;
        confirmed?: boolean;
    },
    getLegacyEvents: () => LedgerEvent[]
) {
    if (!hasCompletedLegacyImport(db)) {
        ensureImportedLegacyBaseline(db, path, legacyPath, getLegacyEvents(), options?.action === 'preview');
    } else if (options?.action === 'preview') {
        try { ensureImportedLegacyRates(db, path); } catch {}
    }
    reconcileDuplicateLegacyAliases(db);
    repairConflictingLegacyAliases(db);
    const revResult = revalueLedger(db, path, options);
    if (options?.action === 'apply' || options?.action === 'restore') {
        invalidateAggregateIndexCache(getDbIdentity(path));
        refreshImportedRatesStamp(path, db);
    }
    return revResult;
}

export function handleSaveLocksOp(
    db: DatabaseSync,
    path: string,
    options: { entries: Record<string, unknown>; removeKeys?: string[] }
): { saved: number } {
    const hasSeqCols = hasEventSeqColumns(db);
    const hasProfiles = hasRateProfilesTable(db);
    const rateEncoder = createRateProfileEncoder(db);
    const sequence = db.prepare('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key=?');
    const sequenceFromEvents = hasSeqCols ? db.prepare('SELECT created_seq AS seq FROM events WHERE event_key=?') : null;
    const put = db.prepare('INSERT INTO rate_locks VALUES(?,?,?) ON CONFLICT(event_key) DO UPDATE SET unit_price=excluded.unit_price,usd=excluded.usd');
    const remove = db.prepare('DELETE FROM rate_locks WHERE event_key=?');
    let minSeq = Number.POSITIVE_INFINITY;
    let changed = false;
    db.exec('BEGIN IMMEDIATE');
    try {
        const entryList = Object.entries<unknown>(options.entries);
        const removeKeys: string[] = Array.isArray(options?.removeKeys) ? options.removeKeys : [];
        const usePointLookup = entryList.length + removeKeys.length <= 512;
        const selectOneLock = usePointLookup
            ? selectRateLockByKeyStmt(db, hasProfiles)
            : null;
        const existing = usePointLookup ? null : new Map<string, { unit_price: string; usd: number }>();
        if (existing) {
            const joinSql = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
            const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
            for (const row of db.prepare(`SELECT l.event_key,${priceExpr} AS unit_price,l.usd FROM rate_locks l ${joinSql}`).iterate() as Iterable<{ event_key?: unknown; unit_price?: unknown; usd?: unknown }>) {
                existing.set(String(row.event_key), { unit_price: String(row.unit_price), usd: Number(row.usd) });
            }
        }
        const getPrevLock = (key: string): { unit_price: string; usd: number } | undefined => {
            if (existing) return existing.get(key);
            const row = selectOneLock!.get(key) as { unit_price?: unknown; usd?: unknown } | undefined;
            return row ? { unit_price: String(row.unit_price), usd: Number(row.usd) } : undefined;
        };
        for (const [key, rawEntry] of entryList) {
            const entry = rawEntry && typeof rawEntry === 'object' ? (rawEntry as { usd?: unknown; price?: unknown }) : null;
            if (
                !entry ||
                typeof entry.usd !== 'number' ||
                !Number.isFinite(entry.usd) ||
                entry.usd < 0 ||
                !isValidRateLockPrice(entry.price)
            ) {
                throw Error(bt('ledger.err.invalid_rate_lock'));
            }
            const price = JSON.stringify(compactUnitPrice(entry.price));
            const prev = getPrevLock(key);
            if (!prev || prev.unit_price !== price || prev.usd !== Number(entry.usd)) {
                changed = true;
                const seq = selectFirstEventSeq(db, key, {
                    fromEvents: sequenceFromEvents,
                    fromRevisions: sequence,
                });
                if (typeof seq === 'number')
                    minSeq = Math.min(minSeq, seq);
                put.run(key, rateEncoder.encode(price), entry.usd);
            }
        }
        for (const key of removeKeys) {
            if (!Object.hasOwn(options.entries, key) && getPrevLock(key)) {
                remove.run(key);
                changed = true;
                const seq = selectFirstEventSeq(db, key, {
                    fromEvents: sequenceFromEvents,
                    fromRevisions: sequence,
                });
                if (typeof seq === 'number')
                    minSeq = Math.min(minSeq, seq);
            }
        }
        if (changed) {
            const effectiveMinSeq = Number.isFinite(minSeq) ? minSeq : 0;
            db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(effectiveMinSeq);
        }
        db.exec('COMMIT');
    } catch (error) {
        safeRollback(db);
        throw error;
    }
    if (changed) {
        invalidateAggregateIndexCache(getDbIdentity(path));
    }
    return { saved: Object.keys(options.entries).length };
}

export function handleImportLegacyBaselineOp(
    db: DatabaseSync,
    path: string,
    legacyPath: string,
    getLegacyEvents: () => LedgerEvent[]
) {
    if (!hasCompletedLegacyImport(db)) {
        const legacyEvents = getLegacyEvents();
        ensureImportedLegacyBaseline(db, path, legacyPath, legacyEvents, true);
    } else {
        try { ensureImportedLegacyRates(db, path); } catch {}
    }
    reconcileDuplicateLegacyAliases(db);
    repairConflictingLegacyAliases(db);
    if (process.platform !== 'win32') chmodSync(path, 0o600);
    const instanceId = ((db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined)?.value as string | undefined) ?? null;
    const maxSeq = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
    const rateRevision = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get()?.n ?? 0);
    const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
    return {
        imported: true,
        ledgerState: {
            exists: true,
            instanceId,
            maxSeq,
            rateRevision,
            eventsCount,
        },
    };
}
