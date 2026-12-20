import { readdir, readFile, writeFile, stat, open } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { releaseDmgName } from './native-target.mjs';
import { normalizeRecordedValidationScope } from './release-scope.mjs';
import { GENERATED_DIST_FILES } from './copy-runtime.mjs';

/** Dictionary maintenance files are neither release inputs nor packaged resources. */
export function includeDictionaryPath(path) {
  const parts = path.split('/');
  return parts[0] !== 'dict' || !parts.slice(1).some(part => part.startsWith('.'));
}

export const WIN_RELEASE_BUILD_META_REL = '.cache/win-release-build.meta.json';

export const WINDOWS_ONLY_PATHS = new Set([
  'tools/package-win.mjs',
  'tools/gravitybox-win.nsi',
  'tools/dev-win.mjs',
  'tools/smoke-test-win-package.mjs',
  'tools/lib/win-smoke-contracts.mjs',
  'tools/install-win.ps1',
  'tools/scoop/gravitybox.json.tmpl',
  'tools/scoop/README.md',
  'tools/scoop/sync-scoop-bucket.yml.example',
  'tools/update-scoop-manifest.mjs',
  'test/windows-platform.test.mjs',
  '.github/workflows/ci-windows.yml',
  '.github/workflows/package-windows.yml',
  '.github/workflows/sync-scoop-bucket.yml',
]);

/** Excludes Finder/Explorer metadata, Windows-only tooling/workflows, and README screenshot previews from the macOS/core code release digest. */
export function includeSourceDigestPath(relativePath) {
  const normalized = relativePath.replaceAll('\\', '/');
  if (WINDOWS_ONLY_PATHS.has(normalized)) return false;
  const parts = normalized.split('/');
  if (parts[0] === 'windows') return false;
  if (parts.includes('.DS_Store') || parts.includes('Thumbs.db')) return false;
  if (normalized === 'assets/screenshots' || normalized.startsWith('assets/screenshots/')) return false;
  return includeDictionaryPath(normalized);
}

/** Filters Windows-specific source files for the decoupled Windows release digest, excluding regenerable caches. */
export function includeWindowsSourceDigestPath(relativePath) {
  const normalized = relativePath.replaceAll('\\', '/');
  const parts = normalized.split('/');
  if (parts[0] !== 'windows') return false;
  if (parts.includes('.DS_Store') || parts.includes('Thumbs.db')) return false;
  if (parts.includes('target') || parts.includes('node_modules') || parts.includes('.vite')) return false;
  if (normalized === 'windows/app/dist' || normalized.startsWith('windows/app/dist/')) return false;
  if (normalized === 'windows/app/src-tauri/gen' || normalized.startsWith('windows/app/src-tauri/gen/')) return false;
  return true;
}

/**
 * 源码摘要：macOS 与跨平台核心发布门禁的唯一真源（严格排除 `windows/`，与 Windows 发行指纹解耦）。
 * 排除不进入安装包的纯仓库文档（`README*.md`、`CHANGELOG.md`、`PROJECT.md`、`SECURITY.md`），
 * 仅保留实际随包分发的 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`。
 * 注意：tools/ 与 test/ 也计入，修改发布脚本本身同样会让旧 .cache/gate/verified-release.json 失效，
 * 必须重新执行 `npm run gate -- release` 才能再次打包（失败关闭，而不是静默放行）。
 */
export async function sourceDigest(root) {
  const files = [];
  async function walk(relative) {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = join(relative, entry.name).replaceAll('\\', '/');
      if (!includeSourceDigestPath(path)) continue;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  for (const directory of ['src','runtime','native','tools','test','dict','ui-strings','assets','licenses']) await walk(directory);
  files.push('package.json','package-lock.json','tsconfig.json','THIRD_PARTY_NOTICES.md');
  if (await exists(join(root, 'tsconfig.runtime.json'))) files.push('tsconfig.runtime.json');
  if (await exists(join(root, 'biome.json'))) files.push('biome.json');
  if (await exists(join(root, 'LICENSE'))) files.push('LICENSE');
  if (await exists(join(root, '.github/workflows'))) {
    await walk('.github/workflows');
  }
  if (await exists(join(root, '.github/security-allowlist.json'))) files.push('.github/security-allowlist.json');
  if (await exists(join(root, '.github/dependabot.yml'))) files.push('.github/dependabot.yml');
  const uniqueFiles = [...new Set(files)].sort();
  const hash = createHash('sha256'); for (const file of uniqueFiles) hash.update(file).update('\0').update(await readFile(join(root,file))).update('\0'); return hash.digest('hex');
}

/**
 * Windows 发行源码摘要（与 macOS `sourceDigest` 解耦）：
 * 绑定核心 `sourceDigest(root)`、`WINDOWS_ONLY_PATHS` 以及 `windows/` 原生源码树（存在时），
 * 确保修改 `windows/` 或 Windows 专属打包/NSIS/工作流脚本均会使 Windows 验证记录失效，
 * 同时绝不影响 macOS 的 `sourceDigest(root)` 与发布一致性。
 */
export async function windowsSourceDigest(root) {
  const coreDigest = await sourceDigest(root);
  const hash = createHash('sha256');
  hash.update('core\0').update(coreDigest).update('\0');
  const winFiles = [];
  for (const rel of WINDOWS_ONLY_PATHS) {
    if (await isRegularFile(join(root, ...rel.split('/')))) {
      winFiles.push(rel);
    }
  }
  if (await exists(join(root, 'windows'))) {
    async function walkWindows(relative) {
      for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
        const path = join(relative, entry.name);
        if (!includeWindowsSourceDigestPath(path)) continue;
        if (entry.isDirectory()) await walkWindows(path);
        else if (entry.isFile()) winFiles.push(path.replaceAll('\\', '/'));
      }
    }
    await walkWindows('windows');
  }
  for (const file of [...new Set(winFiles)].sort()) {
    hash.update(file).update('\0').update(await readFile(join(root, ...file.split('/')))).update('\0');
  }
  return hash.digest('hex');
}

/**
 * 本地官方包证据指纹（与源码发布摘要 sourceDigest 解耦）：
 * 仅在本地存在 `vendor/` 时汇总其确定性 SHA-256 与分版本文件校验和，记录到 `.cache/gate/verified-release.json`。
 */
export async function vendorEvidence(root) {
  if (!(await exists(join(root, 'vendor')))) {
    return { present: false, digest: null, versions: {} };
  }
  const files = [];
  async function walkVendor(relative) {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = join(relative, entry.name);
      if (entry.name === '.DS_Store') continue;
      if (entry.isDirectory()) await walkVendor(path);
      else if (entry.isFile()) files.push(path.replaceAll('\\', '/'));
    }
  }
  await walkVendor('vendor');
  const uniqueFiles = [...new Set(files)].sort();
  if (uniqueFiles.length === 0) {
    return { present: false, digest: null, versions: {} };
  }
  const overallHash = createHash('sha256');
  const perVersion = new Map();
  for (const file of uniqueFiles) {
    const content = await readFile(join(root, file));
    overallHash.update(file).update('\0').update(content).update('\0');
    const verMatch = /^vendor\/antigravity\/([^/]+)\//.exec(file);
    if (verMatch) {
      const ver = verMatch[1];
      let bucket = perVersion.get(ver);
      if (!bucket) {
        bucket = { count: 0, hash: createHash('sha256') };
        perVersion.set(ver, bucket);
      }
      bucket.count += 1;
      bucket.hash.update(file).update('\0').update(content).update('\0');
    }
  }
  const versions = {};
  for (const ver of [...perVersion.keys()].sort()) {
    const bucket = perVersion.get(ver);
    versions[ver] = { files: bucket.count, sha256: bucket.hash.digest('hex') };
  }
  return { present: true, digest: overallHash.digest('hex'), versions };
}

async function exists(path) { try { await stat(path); return true; } catch (error) { if (error?.code === 'ENOENT') return false; throw error; } }
async function isRegularFile(path) { try { return (await stat(path)).isFile(); } catch (error) { if (error?.code === 'ENOENT') return false; throw error; } }

/** 流式计算文件 sha256，避免把 35MB DMG 整体读进内存。 */
export async function fileSha256(path) {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 与 `shasum -a 256 <file>` 输出完全一致的 sidecar 文本（两个空格 + basename + 换行）。 */
export function formatSha256Sidecar(hash, fileName) {
  if (!/^[0-9a-f]{64}$/.test(String(hash))) throw new Error(`sha256 必须为 64 位小写十六进制：${hash}`);
  if (!fileName || String(fileName).includes('/')) throw new Error(`sha256 校验文件只记录文件名（不含路径）：${fileName}`);
  return `${hash}  ${fileName}\n`;
}

/** 解析 `shasum -a 256` 风格 sidecar；容忍 `*` 二进制标记，拒绝多行/坏格式/文件名不符。 */
export function parseSha256Sidecar(text, expectedFileName) {
  const lines = String(text).split(/\r?\n/).filter(line => line.trim());
  if (lines.length !== 1) throw new Error(`sha256 校验文件应只有一行，实际 ${lines.length} 行`);
  const match = lines[0].match(/^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/);
  if (!match) throw new Error('sha256 校验文件格式无效：应为 "<64位 sha256>  <文件名>"');
  const hash = match[1].toLowerCase(), fileName = match[2];
  if (expectedFileName && fileName !== expectedFileName) throw new Error(`sha256 校验文件记录的文件名不符：${fileName} ≠ ${expectedFileName}`);
  return { hash, fileName };
}

/** 计算并覆盖写入 `<file>.sha256`。用于打包后发布，旧 sidecar 必须被替换而不是追加。 */
export async function writeSha256Sidecar(filePath, { sidecarPath = `${filePath}.sha256` } = {}) {
  const hash = await fileSha256(filePath);
  const text = formatSha256Sidecar(hash, basename(filePath));
  await writeFile(sidecarPath, text, 'utf8');
  return { hash, sidecarPath, text };
}

/** 复核 sidecar 与实际文件：格式、文件名、哈希三项都必须一致，否则抛错中止。 */
export async function verifySha256Sidecar(filePath, { sidecarPath = `${filePath}.sha256` } = {}) {
  const parsed = parseSha256Sidecar(await readFile(sidecarPath, 'utf8'), basename(filePath));
  const actual = await fileSha256(filePath);
  if (parsed.hash !== actual) throw new Error(`sha256 校验失败：${basename(sidecarPath)} 记录 ${parsed.hash}，实际 ${actual}`);
  return { ok: true, hash: actual, sidecarPath, text: formatSha256Sidecar(actual, basename(filePath)) };
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const MANUAL_EVIDENCE_SLOTS = ['liveAcceptance', 'preservation', 'rollback'];
const MANUAL_FAILING_STATUSES = new Set([
  'failed',
  'fail',
  'rejected',
  'error',
  'pending',
  'skipped',
  'skip',
  'unverified',
  'incomplete',
  'blocked',
  'cancelled',
  'canceled',
  'stale',
  'unknown',
  'todo',
]);
const MANUAL_PASSING_STATUSES = new Set(['passed', 'pass', 'verified', 'ok', 'completed', 'succeeded', 'accepted']);
const MANUAL_PASS_BOOL_KEYS = ['passed', 'ok', 'verified', 'accepted', 'success'];
const MANUAL_STATUS_KEYS = ['status', 'result', 'outcome'];

function isNonEmptyEvidenceValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return false;
}

function collectManualEvidenceContradictions(node, path, out, seen, depth = 0) {
  if (depth > 16 || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    if (seen.has(node)) return;
    seen.add(node);
    for (let i = 0; i < node.length; i += 1) {
      collectManualEvidenceContradictions(node[i], `${path}[${i}]`, out, seen, depth + 1);
    }
    return;
  }
  if (!isPlainRecord(node)) return;
  if (seen.has(node)) return;
  seen.add(node);

  for (const key of MANUAL_PASS_BOOL_KEYS) {
    if (node[key] === false) {
      out.push(`${path}.${key}=false`);
    }
  }
  for (const key of MANUAL_STATUS_KEYS) {
    if (typeof node[key] !== 'string') continue;
    const normalized = node[key].trim().toLowerCase();
    if (!normalized) continue;
    if (MANUAL_FAILING_STATUSES.has(normalized)) {
      out.push(`${path}.${key}=${normalized}`);
    } else if (depth === 0 && !MANUAL_PASSING_STATUSES.has(normalized)) {
      out.push(`${path}.${key}=${normalized}`);
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (MANUAL_PASS_BOOL_KEYS.includes(k) || MANUAL_STATUS_KEYS.includes(k)) continue;
    if (v && typeof v === 'object') {
      collectManualEvidenceContradictions(v, `${path}.${k}`, out, seen, depth + 1);
    }
  }
}

/**
 * 校验人工实机验收证据块（liveAcceptance / preservation / rollback）：
 * - 空对象 `{}` 或仅含 `notes` 不计为有效证据；
 * - 顶层或任意嵌套对象/步骤数组中出现 `passed/ok/verified/accepted/success: false`，
 *   或 `status/result/outcome` 为未通过/待定/跳过/未知值（顶层须属明确通过集合），即判失败，绝不得提升或通过。
 */
export function evaluateManualAcceptanceEvidence(record) {
  if (!isPlainRecord(record)) {
    return { hasEvidence: false, failed: false, validSlots: [], failedReasons: [] };
  }
  const validSlots = [];
  const failedReasons = [];
  for (const slot of MANUAL_EVIDENCE_SLOTS) {
    const block = record[slot];
    if (block === undefined || block === null) continue;
    if (!isPlainRecord(block)) {
      failedReasons.push(`${slot} 必须为非空对象`);
      continue;
    }
    const entries = Object.entries(block);
    if (entries.length === 0) {
      continue;
    }
    const contradictions = [];
    collectManualEvidenceContradictions(block, slot, contradictions, new WeakSet(), 0);
    if (contradictions.length > 0) {
      failedReasons.push(...contradictions);
      continue;
    }
    const hasSubstantiveField = entries.some(([k, v]) => k !== 'notes' && isNonEmptyEvidenceValue(v));
    if (hasSubstantiveField) {
      validSlots.push(slot);
    }
  }
  return {
    hasEvidence: validSlots.length > 0,
    failed: failedReasons.length > 0,
    validSlots,
    failedReasons,
  };
}

/**
 * 强校验验收摘要对象与当前候选的一致性（拒绝非对象、空对象、缺必填字段、类型错误、陈旧/缺失人工证据与范围漂移）。
 */
export function validateAcceptanceSummary(summary, { version, currentDigest, dmgHash, verified } = {}) {
  const warnings = [];
  const warn = (code, message) => warnings.push({ code, message });

  if (!isPlainRecord(summary)) {
    warn('SUMMARY_INVALID', '验收摘要必须是有效的 JSON 对象（不得为 null、数组或原始值）');
    return warnings;
  }
  if (Object.keys(summary).length === 0) {
    warn('SUMMARY_EMPTY', '验收摘要为空对象 {}，缺少版本、源码摘要、安装包哈希与验收证据');
    return warnings;
  }

  if (typeof summary.version !== 'string' || !summary.version.trim()) {
    warn('SUMMARY_VERSION_MISSING', '验收摘要缺少有效的 version 字符串字段');
  } else if (version && summary.version !== version) {
    warn('SUMMARY_VERSION_MISMATCH', `验收摘要版本 ${summary.version} 与当前 package.json ${version} 不一致`);
  }

  if (typeof summary.sourceDigest !== 'string' || !SHA256_HEX_RE.test(summary.sourceDigest)) {
    warn('SUMMARY_SOURCE_MISSING', '验收摘要缺少有效的 64 位 sourceDigest 字段');
  } else if (currentDigest && summary.sourceDigest.toLowerCase() !== currentDigest.toLowerCase()) {
    warn('SUMMARY_SOURCE_STALE', `验收摘要 sourceDigest ${summary.sourceDigest.slice(0, 12)}… 与当前源码 digest ${currentDigest.slice(0, 12)}… 不一致（摘要为历史产物）`);
  }

  if (typeof summary.revision !== 'string' || !summary.revision.trim()) {
    warn('SUMMARY_REVISION_MISSING', '验收摘要缺少有效的 revision 字段');
  } else {
    if (typeof summary.sourceDigest === 'string' && SHA256_HEX_RE.test(summary.sourceDigest)) {
      if (summary.revision !== summary.sourceDigest.slice(0, 8)) {
        warn('SUMMARY_REVISION_MISMATCH', `验收摘要 revision ${summary.revision} 与其 sourceDigest 前缀 ${summary.sourceDigest.slice(0, 8)} 不一致`);
      }
    }
    if (currentDigest && summary.revision !== currentDigest.slice(0, 8)) {
      warn('SUMMARY_REVISION_STALE', `验收摘要 revision ${summary.revision} 与当前源码 revision ${currentDigest.slice(0, 8)} 不一致（摘要为历史产物）`);
    }
  }

  if (typeof summary.dmgSHA256 !== 'string' || !SHA256_HEX_RE.test(summary.dmgSHA256)) {
    warn('SUMMARY_DMG_MISSING', '验收摘要缺少有效的 64 位 dmgSHA256 字段');
  } else if (dmgHash && summary.dmgSHA256.toLowerCase() !== dmgHash.toLowerCase()) {
    warn('SUMMARY_DMG_MISMATCH', `验收摘要 dmgSHA256 ${summary.dmgSHA256.slice(0, 12)}… 与成品 DMG 实际 ${dmgHash.slice(0, 12)}… 不一致（摘要为历史产物，最终发版前需更新）`);
  }

  if (!isPlainRecord(summary.buildInfo)) {
    warn('SUMMARY_BUILD_INFO_MISSING', '验收摘要缺少有效的 buildInfo 对象');
  } else {
    const entries = [
      ['installed', summary.buildInfo.installed],
      ['staging', summary.buildInfo.staging],
    ].filter(([, v]) => v !== null && v !== undefined);
    if (entries.length === 0) {
      warn('SUMMARY_BUILD_INFO_MISSING', '验收摘要 buildInfo 未包含 installed 或 staging 构建信息');
    } else {
      for (const [slot, bi] of entries) {
        if (!isPlainRecord(bi)) {
          warn('SUMMARY_BUILD_INFO_INVALID', `验收摘要 buildInfo.${slot} 必须为对象`);
          continue;
        }
        if (version && bi.version !== version) {
          warn('SUMMARY_BUILD_INFO_MISMATCH', `验收摘要 buildInfo.${slot}.version (${bi.version}) 与当前版本 ${version} 不一致`);
        }
        if (currentDigest && bi.sourceDigest !== currentDigest) {
          warn('SUMMARY_BUILD_INFO_MISMATCH', `验收摘要 buildInfo.${slot}.sourceDigest 与当前源码 digest 不一致`);
        }
        if (currentDigest && bi.revision !== currentDigest.slice(0, 8)) {
          warn('SUMMARY_BUILD_INFO_MISMATCH', `验收摘要 buildInfo.${slot}.revision 与当前源码 revision 不一致`);
        }
      }
    }
  }

  const parsedSummaryScope = normalizeRecordedValidationScope(summary, { allowLegacyOmitted: false });
  if (!parsedSummaryScope.valid) {
    warn('SUMMARY_SCOPE_MISSING', `验收摘要缺少有效的 validationScope：${parsedSummaryScope.reason}`);
  } else if (isPlainRecord(verified)) {
    const parsedVerifiedScope = normalizeRecordedValidationScope(verified, { allowLegacyOmitted: true });
    if (!parsedVerifiedScope.valid) {
      warn('SUMMARY_SCOPE_MISMATCH', `已验证凭证中的 validationScope 无效：${parsedVerifiedScope.reason}`);
    } else {
      if (parsedSummaryScope.mode !== parsedVerifiedScope.mode) {
        warn(
          'SUMMARY_SCOPE_MISMATCH',
          `验收摘要验收范围 (${parsedSummaryScope.mode}) 与已验证凭证范围 (${parsedVerifiedScope.mode}) 不一致`,
        );
      }
      if (parsedSummaryScope.mode === 'targeted' || parsedVerifiedScope.mode === 'targeted') {
        if (
          JSON.stringify(parsedSummaryScope.targetAppVersions) !==
          JSON.stringify(parsedVerifiedScope.targetAppVersions)
        ) {
          warn(
            'SUMMARY_SCOPE_MISMATCH',
            `验收摘要定向目标版本 (${parsedSummaryScope.targetAppVersions.join(',')}) 与已验证凭证 (${parsedVerifiedScope.targetAppVersions.join(',')}) 不一致`,
          );
        }
        if (
          JSON.stringify(parsedSummaryScope.historicalUnverified) !==
          JSON.stringify(parsedVerifiedScope.historicalUnverified)
        ) {
          warn(
            'SUMMARY_SCOPE_MISMATCH',
            `验收摘要未验证历史版本 (${parsedSummaryScope.historicalUnverified.join(',')}) 与已验证凭证 (${parsedVerifiedScope.historicalUnverified.join(',')}) 不一致`,
          );
        }
      }
    }
  }

  const manualEvidence = evaluateManualAcceptanceEvidence(summary);
  const manualStatus = summary.manualAcceptanceStatus;
  const manualDmg = summary.manualAcceptanceDmgSHA256;
  if (manualEvidence.failed || manualStatus === 'failed') {
    warn(
      'SUMMARY_MANUAL_ACCEPTANCE_FAILED',
      `验收摘要人工实机验收存在失败项（${manualEvidence.failedReasons.join('；') || 'manualAcceptanceStatus=failed'}），禁止放行`,
    );
  } else if (!manualEvidence.hasEvidence) {
    warn('SUMMARY_MANUAL_ACCEPTANCE_MISSING', '验收摘要缺少有效的人工实机验收证据（liveAcceptance/preservation/rollback 非空且未失败），构建摘要不得替代人工验收');
  } else if (manualStatus === 'stale') {
    warn('SUMMARY_MANUAL_ACCEPTANCE_STALE', '验收摘要中人工验收记录已标记为 stale（对应旧安装包），须对当前候选包重新完成人工验收');
  } else if (typeof manualDmg !== 'string' || !SHA256_HEX_RE.test(manualDmg)) {
    warn('SUMMARY_MANUAL_ACCEPTANCE_UNBOUND', '验收摘要人工验收记录未绑定有效的 64 位 manualAcceptanceDmgSHA256');
  } else if (dmgHash && manualDmg.toLowerCase() !== dmgHash.toLowerCase()) {
    warn('SUMMARY_MANUAL_ACCEPTANCE_STALE', `人工验收记录绑定的安装包哈希 ${manualDmg.slice(0, 12)}… 与当前 DMG ${dmgHash.slice(0, 12)}… 不一致`);
  } else if (manualStatus !== 'verified') {
    warn('SUMMARY_MANUAL_ACCEPTANCE_PENDING', `人工验收状态为 ${String(manualStatus ?? 'unset')}，尚未确认 verified`);
  }

  return warnings;
}

/**
 * 发布一致性检查（只读）：把“当前源码 / 已验证记录 / 成品 sidecar / 成品实际哈希 / 验收摘要 / 已安装 build-info”
 * 串起来核对。开发阶段默认只警告（避免历史产物阻断日常验证）；调用方传 strict=true（CLI --strict）时任何警告即失败。
 */
export async function checkReleaseConsistency({
  root,
  digest,
  strict = false,
  installedApp = '/Applications/GravityBox.app',
  stagingApp = join(root, 'build/dmg-stage/GravityBox.app'),
  summaryPath = join(root, '文档/当前版本验收摘要.json'),
  outputDir = join(root, '成品'),
} = {}) {
  if (!root) throw new Error('checkReleaseConsistency 需要 root');
  const warnings = [];
  const warn = (code, message) => warnings.push({ code, message });
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
  const currentDigest = digest ?? await sourceDigest(root);
  const dmg = join(outputDir, releaseDmgName(version));
  const sidecar = `${dmg}.sha256`;
  let dmgHash = null;
  if (await exists(dmg)) dmgHash = await fileSha256(dmg);
  else warn('DMG_MISSING', `未找到成品 DMG：${dmg.replace(root, '<root>/')}；开发阶段可忽略，发布前必须存在`);

  if (dmgHash) {
    if (await exists(sidecar)) {
      try {
        const parsed = parseSha256Sidecar(await readFile(sidecar, 'utf8'), basename(dmg));
        if (parsed.hash !== dmgHash) warn('SIDECAR_HASH_MISMATCH', `成品 sidecar 哈希与 DMG 实际哈希不一致：sidecar ${parsed.hash.slice(0, 12)}… ≠ 实际 ${dmgHash.slice(0, 12)}…（历史 sidecar 未更新？重新打包会自动覆盖）`);
      } catch (error) { warn('SIDECAR_INVALID', `成品 sidecar 不可用：${error.message}`); }
    } else warn('SIDECAR_MISSING', `缺少 ${basename(sidecar)}，用户无法校验发布包（打包时 package-mac 会自动生成）`);
  }

  const verifiedPath = join(root, '.cache/gate/verified-release.json');
  let verified = null;
  let verifiedParseFailed = false;
  try {
    verified = JSON.parse(await readFile(verifiedPath, 'utf8'));
  } catch {
    verifiedParseFailed = true;
    warn('VERIFIED_MISSING', '缺少 .cache/gate/verified-release.json：请先执行 npm run gate -- release 再打包');
  }
  if (!verifiedParseFailed) {
    if (!isPlainRecord(verified)) {
      warn('VERIFIED_INVALID', '.cache/gate/verified-release.json 必须是有效的 JSON 对象');
      verified = null;
    } else {
      if (typeof verified.version !== 'string' || !verified.version.trim()) {
        warn('VERIFIED_VERSION_MISSING', '已验证记录缺少有效的 version 字段');
      } else if (verified.version !== version) {
        warn('VERIFIED_VERSION_MISMATCH', `已验证记录版本 ${verified.version} 与当前 package.json ${version} 不一致`);
      }
      if (typeof verified.digest !== 'string' || !SHA256_HEX_RE.test(verified.digest)) {
        warn('VERIFIED_DIGEST_MISSING', '已验证记录缺少有效的 64 位 digest 字段');
      } else if (verified.digest !== currentDigest) {
        warn('VERIFIED_STALE', `已验证记录 digest ${String(verified.digest).slice(0, 12)}… 与当前源码 digest ${currentDigest.slice(0, 12)}… 不一致：源码在验证后发生变化，需重新 npm run gate -- release`);
      }
    }
  }

  let summaryLoaded = false;
  let summary = null;
  try {
    summary = JSON.parse(await readFile(summaryPath, 'utf8'));
    summaryLoaded = true;
  } catch {
    warn('SUMMARY_MISSING', '未找到 文档/当前版本验收摘要.json，跳过摘要一致性检查');
  }
  if (summaryLoaded) {
    warnings.push(...validateAcceptanceSummary(summary, { version, currentDigest, dmgHash, verified }));
  }

  const expectedDigest = (verified && typeof verified.digest === 'string' && SHA256_HEX_RE.test(verified.digest)) ? verified.digest : currentDigest;
  const expectedVersion = (verified && typeof verified.version === 'string' && verified.version.trim()) ? verified.version : version;
  for (const [label, app] of [['已安装应用', installedApp], ['暂存应用', stagingApp]]) {
    const buildInfoPath = join(app, 'Contents/Resources/build-info.json');
    if (!await exists(buildInfoPath)) { warn('BUILD_INFO_MISSING', `未找到${label} build-info.json：${buildInfoPath}；跳过 revision/sourceDigest 比对`); continue; }
    let info = null;
    try { info = JSON.parse(await readFile(buildInfoPath, 'utf8')); } catch (error) { warn('BUILD_INFO_INVALID', `${label} build-info.json 无法解析：${error.message}`); continue; }
    if (!isPlainRecord(info)) { warn('BUILD_INFO_INVALID', `${label} build-info.json 必须是有效 JSON 对象`); continue; }
    if (info.sourceDigest !== expectedDigest) warn('BUILD_INFO_DIGEST_MISMATCH', `${label} build-info.sourceDigest ${String(info.sourceDigest).slice(0, 12)}… 与预期 digest ${String(expectedDigest).slice(0, 12)}… 不一致`);
    if (info.revision !== String(expectedDigest).slice(0, 8)) warn('BUILD_INFO_REVISION_MISMATCH', `${label} build-info.revision ${info.revision} 与预期 revision ${String(expectedDigest).slice(0, 8)} 不一致`);
    if (info.version !== expectedVersion) warn('BUILD_INFO_VERSION_MISMATCH', `${label} build-info.version ${info.version} 与预期版本 ${expectedVersion} 不一致`);
  }

  return { ok: strict ? warnings.length === 0 : true, strict, version, dmg, dmgHash, sidecar, warnings };
}

/** 把 checkReleaseConsistency 的结果渲染成可打印行；CLI 与测试共用同一份文案。 */
export function renderReleaseConsistency(result) {
  const lines = result.warnings.map(warning => `发布一致性警告：[${warning.code}] ${warning.message}`);
  if (!lines.length) lines.push('发布一致性检查通过：sidecar / DMG 实际哈希 / 验收摘要 / build-info / 已验证记录一致');
  else if (result.strict) lines.push(`发布一致性检查未通过（--strict，${result.warnings.length} 项警告）`);
  else lines.push(`发布一致性警告 ${result.warnings.length} 项（开发阶段不阻断；最终发版前修复后以 --strict 复核）`);
  return lines;
}

/** Bind every packaged script and the build runtime to the verified source snapshot. */
export async function listCompiledScripts(root) {
  const results = [];
  async function walk(relative = '') {
    for (const entry of await readdir(join(root, 'src', relative), { withFileTypes: true })) {
      const next = relative ? join(relative, entry.name) : entry.name;
      if (entry.isDirectory()) await walk(next);
      else if (entry.isFile() && entry.name.endsWith('.ts')) results.push(next.replace(/\.ts$/, '.js').split('\\').join('/'));
    }
  }
  await walk();
  return results.concat(GENERATED_DIST_FILES).sort();
}

export const PE_MACHINE_AMD64 = 0x8664;
export const PE_MACHINE_I386 = 0x014c;
export const PE_MACHINE_ARM64 = 0xaa64;

/** Reads the COFF Machine field from a Windows PE executable without launching external tools. */
export async function readPeMachine(filePath) {
  const fh = await open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    if (size < 128) {
      throw new Error(`PE 文件过小，不是有效的 Windows 可执行文件：${filePath}`);
    }
    const dos = Buffer.alloc(64);
    await fh.read(dos, 0, 64, 0);
    if (dos[0] !== 0x4d || dos[1] !== 0x5a) {
      throw new Error(`缺少有效的 DOS MZ 头：${filePath}`);
    }
    const peOffset = dos.readUInt32LE(60);
    if (peOffset < 64 || peOffset + 6 > size) {
      throw new Error(`无效的 PE 头偏移 (${peOffset})：${filePath}`);
    }
    const pePrefix = Buffer.alloc(6);
    await fh.read(pePrefix, 0, 6, peOffset);
    if (pePrefix[0] !== 0x50 || pePrefix[1] !== 0x45 || pePrefix[2] !== 0x00 || pePrefix[3] !== 0x00) {
      throw new Error(`缺少有效的 PE\\0\\0 签名：${filePath}`);
    }
    return pePrefix.readUInt16LE(4);
  } finally {
    await fh.close();
  }
}

function formatPeMachineLabel(machine) {
  if (machine === PE_MACHINE_AMD64) return 'x64 (AMD64, 0x8664)';
  if (machine === PE_MACHINE_I386) return 'x86 (I386, 0x014c)';
  if (machine === PE_MACHINE_ARM64) return 'arm64 (0xaa64)';
  return `0x${machine.toString(16)}`;
}

/** Asserts that a Windows PE executable targets x64 (COFF Machine 0x8664). */
export async function assertPeX64(filePath, label = basename(filePath)) {
  const machine = await readPeMachine(filePath);
  if (machine !== PE_MACHINE_AMD64) {
    throw new Error(`${label} PE 架构不匹配：期望 x64 (0x8664)，实际 ${formatPeMachineLabel(machine)}`);
  }
  return machine;
}

export async function collectReleaseArtifacts(root) {
  const names = await listCompiledScripts(root);
  const scripts={};for(const name of names)scripts[name]=await fileSha256(join(root,'dist',name));
  return {scripts,nodeSha256:await fileSha256(process.execPath)};
}
export async function assertReleaseArtifacts(root,expected) {
  if(!expected?.scripts||!expected.nodeSha256)throw Error('缺少发行脚本清单，请重新验证');
  const actual=await collectReleaseArtifacts(root);
  if(JSON.stringify(actual)!==JSON.stringify(expected))throw Error('发行脚本或运行时已变化，请重新验证');
}
