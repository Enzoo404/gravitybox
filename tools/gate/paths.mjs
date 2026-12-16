import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SHA256_HEX_RE } from '../lib/common.mjs';
import { WIN_RELEASE_BUILD_META_REL, fileSha256 } from '../release-integrity.mjs';

export const GATE_ROOT_REL = '.cache/gate';
export const GATE_CACHE_REL = '.cache/gate/cache';
export const VERIFIED_RELEASE_REL = '.cache/gate/verified-release.json';
export const TEST_TIMINGS_REL = '.cache/gate/test-timings.json';
export const LAST_FAILED_REL = '.cache/gate/last-failed.json';
export const GATE_HEALTH_REL = '.cache/gate/health.json';

export function gateRootDir(root) {
  return join(root, '.cache', 'gate');
}

export function gateCacheDir(root) {
  return join(root, '.cache', 'gate', 'cache');
}

export function verifiedReleasePath(root) {
  return join(root, '.cache', 'gate', 'verified-release.json');
}

export function gateReportsDir(root, version) {
  return join(root, '.cache', 'gate', 'reports', String(version));
}

export function testTimingsPath(root) {
  return join(root, '.cache', 'gate', 'test-timings.json');
}

export function lastFailedPath(root) {
  return join(root, '.cache', 'gate', 'last-failed.json');
}

export function gateHealthPath(root) {
  return join(root, '.cache', 'gate', 'health.json');
}

/**
 * Only records Windows release binary hashes into `.cache/gate/verified-release.json` when
 * `.cache/win-release-build.meta.json` matches the current `winDigest` and actual disk files.
 * Prevents stale release binaries from being stamped as verified.
 */
export async function resolveVerifiedWinBinaryHashes(projectRoot, winDigest) {
  const metaPath = join(projectRoot, WIN_RELEASE_BUILD_META_REL);
  const targetDir = 'x86_64-pc-windows-msvc';
  const targetHelperBin = join(
    projectRoot,
    'windows',
    'win-helper',
    'target',
    targetDir,
    'release',
    'gravitybox-win-helper.exe',
  );
  const targetDesktopBin = join(
    projectRoot,
    'windows',
    'app',
    'src-tauri',
    'target',
    targetDir,
    'release',
    'gravitybox-desktop.exe',
  );
  const legacyHelperBin = join(projectRoot, 'windows', 'win-helper', 'target', 'release', 'gravitybox-win-helper.exe');
  const legacyDesktopBin = join(
    projectRoot,
    'windows',
    'app',
    'src-tauri',
    'target',
    'release',
    'gravitybox-desktop.exe',
  );
  const winHelperBin = existsSync(targetHelperBin) ? targetHelperBin : legacyHelperBin;
  const winDesktopBin = existsSync(targetDesktopBin) ? targetDesktopBin : legacyDesktopBin;
  if (!existsSync(metaPath) || !existsSync(winHelperBin) || !existsSync(winDesktopBin)) {
    return { winHelperSha256: null, desktopBinarySha256: null };
  }
  try {
    const meta = JSON.parse(await readFile(metaPath, 'utf8'));
    if (
      meta?.windowsDigest !== winDigest ||
      !SHA256_HEX_RE.test(String(meta.winHelperSha256 ?? '')) ||
      !SHA256_HEX_RE.test(String(meta.desktopBinarySha256 ?? ''))
    ) {
      return { winHelperSha256: null, desktopBinarySha256: null };
    }
    const [actualHelper, actualDesktop] = await Promise.all([fileSha256(winHelperBin), fileSha256(winDesktopBin)]);
    if (actualHelper !== meta.winHelperSha256 || actualDesktop !== meta.desktopBinarySha256) {
      return { winHelperSha256: null, desktopBinarySha256: null };
    }
    return { winHelperSha256: actualHelper, desktopBinarySha256: actualDesktop };
  } catch {
    return { winHelperSha256: null, desktopBinarySha256: null };
  }
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}
