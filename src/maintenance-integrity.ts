import { lstat } from 'node:fs/promises';
import { computePathFingerprint, type JournalMove, type MaintenanceManifest } from './maintenance-journal.js';
import type { ManifestSidecarRef } from './maintenance-safety.js';
import { pathsEqual } from './platform/index.js';

export type SnapshotIntegrityStatus = 'verified' | 'unverified' | 'corrupted';

export interface VerifiedArtifactRecord {
  size: number;
  digest: string;
  kind: 'file' | 'directory';
}

export interface SnapshotIntegrityTarget {
  from: string;
  to: string;
  requiredSidecars?: readonly ManifestSidecarRef[];
}

export interface SnapshotIntegrityReport {
  status: SnapshotIntegrityStatus;
  reason?: string;
  failedPath?: string;
  verifiedPaths: Map<string, VerifiedArtifactRecord>;
}

/**
 * Resolve the immutable original clear-transaction evidence moves for a snapshot.
 * Prefers `manifest.clearEvidence.moves` so restore retries can never overwrite clear digests;
 * falls back to `manifest.transaction.moves` only for legacy committed `clear` manifests.
 */
export function resolveClearEvidenceMoves(manifest: MaintenanceManifest): JournalMove[] | null {
  const clearEvidence = manifest.clearEvidence as { moves?: unknown } | undefined;
  if (clearEvidence && Array.isArray(clearEvidence.moves) && clearEvidence.moves.length > 0) {
    return clearEvidence.moves as JournalMove[];
  }
  const tx = manifest.transaction;
  if (tx && tx.purpose === 'clear' && tx.phase === 'committed' && Array.isArray(tx.moves) && tx.moves.length > 0) {
    return tx.moves;
  }
  return null;
}

async function verifySingleArtifact(
  targetPath: string,
  expectedFrom: string,
  evidenceMoves: readonly JournalMove[] | null,
): Promise<
  | { status: 'verified'; record: VerifiedArtifactRecord }
  | { status: 'unverified'; reason: string }
  | { status: 'corrupted'; reason: string }
> {
  const st = await lstat(targetPath).catch(() => null);
  if (!st || st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
    return { status: 'corrupted', reason: `missing or invalid artifact at ${targetPath}` };
  }
  const actualKind: 'file' | 'directory' = st.isDirectory() ? 'directory' : 'file';

  if (!evidenceMoves || evidenceMoves.length === 0) {
    return { status: 'unverified', reason: 'legacy manifest missing original clear fingerprint evidence' };
  }

  const matched = evidenceMoves.find((mv) => typeof mv.to === 'string' && pathsEqual(mv.to, targetPath));
  if (!matched) {
    return { status: 'unverified', reason: `missing original clear evidence record for ${targetPath}` };
  }
  if (expectedFrom && typeof matched.from === 'string' && !pathsEqual(matched.from, expectedFrom)) {
    return { status: 'corrupted', reason: `clear evidence source path mismatch for ${targetPath}` };
  }
  if (matched.kind && matched.kind !== actualKind) {
    return { status: 'corrupted', reason: `artifact type changed (${matched.kind} -> ${actualKind}) at ${targetPath}` };
  }
  if (
    typeof matched.size !== 'number' ||
    !Number.isSafeInteger(matched.size) ||
    matched.size < 0 ||
    typeof matched.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(matched.digest)
  ) {
    return { status: 'unverified', reason: `incomplete clear fingerprint metadata for ${targetPath}` };
  }
  if (matched.digestPrecision === 'partial') {
    return {
      status: 'unverified',
      reason: `partial digest precision cannot guarantee full integrity for ${targetPath}`,
    };
  }

  let fp: Awaited<ReturnType<typeof computePathFingerprint>>;
  try {
    fp = await computePathFingerprint(targetPath);
  } catch (error) {
    return {
      status: 'corrupted',
      reason: `failed to fingerprint ${targetPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!fp) {
    return { status: 'unverified', reason: `cannot compute complete fingerprint for ${targetPath}` };
  }
  if (fp.precision !== 'full') {
    return { status: 'unverified', reason: `current snapshot fingerprint is partial for ${targetPath}` };
  }
  if (fp.kind !== actualKind) {
    return { status: 'corrupted', reason: `artifact kind mismatch for ${targetPath}` };
  }
  if (fp.size !== matched.size || fp.digest !== matched.digest) {
    return {
      status: 'corrupted',
      reason: `fingerprint mismatch at ${targetPath} (expected size=${matched.size}, actual size=${fp.size})`,
    };
  }

  return {
    status: 'verified',
    record: {
      size: fp.size,
      digest: fp.digest,
      kind: fp.kind,
    },
  };
}

/**
 * Shared full-snapshot integrity verification used by both `listSnapshotHistory` and `restoreSnapshotFromVaultForHost`.
 * Checks every moved entry and every expected sidecar against immutable original clear evidence.
 */
export async function verifySnapshotIntegrity(
  manifest: MaintenanceManifest,
  targets: readonly SnapshotIntegrityTarget[],
): Promise<SnapshotIntegrityReport> {
  const verifiedPaths = new Map<string, VerifiedArtifactRecord>();
  if (targets.length === 0) {
    return { status: 'corrupted', reason: 'snapshot contains no targets', verifiedPaths };
  }
  const evidenceMoves = resolveClearEvidenceMoves(manifest);
  let firstUnverified: { reason: string; failedPath: string } | null = null;

  for (const target of targets) {
    const checkList: Array<{ from: string; to: string }> = [{ from: target.from, to: target.to }];
    if (Array.isArray(target.requiredSidecars)) {
      for (const sc of target.requiredSidecars) {
        checkList.push({ from: sc.from, to: sc.to });
      }
    }
    for (const item of checkList) {
      const res = await verifySingleArtifact(item.to, item.from, evidenceMoves);
      if (res.status === 'corrupted') {
        return {
          status: 'corrupted',
          reason: res.reason,
          failedPath: item.to,
          verifiedPaths,
        };
      }
      if (res.status === 'unverified') {
        if (!firstUnverified) {
          firstUnverified = { reason: res.reason, failedPath: item.to };
        }
        continue;
      }
      verifiedPaths.set(item.to, res.record);
    }
  }

  if (firstUnverified) {
    return {
      status: 'unverified',
      reason: firstUnverified.reason,
      failedPath: firstUnverified.failedPath,
      verifiedPaths,
    };
  }
  return { status: 'verified', verifiedPaths };
}

/**
 * Re-verifies a snapshot source path right before moving it into place, closing TOCTOU replacement races.
 */
export async function reverifySnapshotSourceBeforeMove(
  sourcePath: string,
  expected: VerifiedArtifactRecord,
): Promise<void> {
  const fp = await computePathFingerprint(sourcePath);
  if (
    !fp ||
    fp.precision !== 'full' ||
    fp.kind !== expected.kind ||
    fp.size !== expected.size ||
    fp.digest !== expected.digest
  ) {
    throw Error(`SNAPSHOT_CHANGED_AFTER_PRECHECK: ${sourcePath}`);
  }
}
