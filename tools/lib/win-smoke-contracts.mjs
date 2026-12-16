import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WINDOWS_TARGET_ARCH } from '../package-win.mjs';
import { SHA256_HEX_RE } from './common.mjs';

const WINDOWS_ABS_NO_SPACE_RE = /^[A-Za-z]:\\[^\s]+$/;
const FATAL_LOG_RE = /ERR_MODULE_NOT_FOUND|SyntaxError|ReferenceError|UnhandledPromiseRejection|TypeError:/;

export const REQUIRED_WIN_PORTABLE_FILES = [
  'GravityBox.exe',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'resources/gravitybox-win-helper.exe',
  'resources/runtime/node.exe',
  'resources/runtime/LICENSE',
  'resources/core/dist/main.js',
  'resources/core/package.json',
  'resources/core/dict/base.json',
  'resources/model-catalog.json',
  'resources/i18n/zh-Hans.json',
  'resources/i18n/en.json',
  'resources/build-info.json',
];

/**
 * Resolve the actual GravityBox portable app root inside an extracted ZIP directory.
 * `tools/package-win.mjs` archives `build/win-stage/GravityBox` with `includeBaseDirectory = true`,
 * so extracted ZIPs contain a top-level `GravityBox/` folder.
 */
export function resolveWinPortableAppDir(extractDir) {
  if (!extractDir || typeof extractDir !== 'string') {
    throw new Error('便携包解压目录无效');
  }
  const nested = join(extractDir, 'GravityBox');
  if (existsSync(join(nested, 'GravityBox.exe'))) {
    return nested;
  }
  if (existsSync(join(extractDir, 'GravityBox.exe'))) {
    return extractDir;
  }
  throw new Error(`便携包解压目录缺少顶层 GravityBox/GravityBox.exe：${extractDir}`);
}

/** Validate that an extracted portable Windows package contains every required runtime asset. */
export function validateWinPortableLayout(extractDir) {
  if (!extractDir || typeof extractDir !== 'string') {
    return { ok: false, missing: [...REQUIRED_WIN_PORTABLE_FILES] };
  }
  const candidateRoot =
    existsSync(join(extractDir, 'GravityBox', 'GravityBox.exe')) && !existsSync(join(extractDir, 'GravityBox.exe'))
      ? join(extractDir, 'GravityBox')
      : extractDir;
  const missing = [];
  for (const rel of REQUIRED_WIN_PORTABLE_FILES) {
    if (!existsSync(join(candidateRoot, ...rel.split('/')))) {
      missing.push(rel);
    }
  }
  return { ok: missing.length === 0, missing };
}

/** Validate packaged Windows build-info.json fields and executable SHA-256 checksums. */
export function validateWinBuildInfo(
  buildInfo,
  {
    expectedVersion,
    expectedArch = WINDOWS_TARGET_ARCH,
    expectedSourceDigest = null,
    expectedWindowsSourceDigest = null,
    actualHashes,
  } = {},
) {
  const errors = [];
  if (!buildInfo || typeof buildInfo !== 'object' || Array.isArray(buildInfo)) {
    return { ok: false, errors: ['build-info.json 不是有效的 JSON 对象'] };
  }
  if (expectedVersion && buildInfo.version !== expectedVersion) {
    errors.push(`version 不匹配：期望 ${expectedVersion}，实际 ${String(buildInfo.version)}`);
  }
  if (buildInfo.platform !== 'win32') {
    errors.push(`platform 不匹配：期望 win32，实际 ${String(buildInfo.platform)}`);
  }
  if (expectedArch && buildInfo.arch !== expectedArch) {
    errors.push(`arch 不匹配：期望 ${expectedArch}，实际 ${String(buildInfo.arch)}`);
  }
  if (buildInfo.verified !== true) {
    errors.push(`verified 必须为 true，实际 ${String(buildInfo.verified)}`);
  }
  const actualSourceDigest = String(buildInfo.sourceDigest ?? '');
  if (!SHA256_HEX_RE.test(actualSourceDigest)) {
    errors.push('缺少有效的 64 位 sourceDigest');
  } else if (expectedSourceDigest && actualSourceDigest !== expectedSourceDigest) {
    errors.push(
      `sourceDigest 与当前提交不一致：${actualSourceDigest.slice(0, 12)} ≠ ${expectedSourceDigest.slice(0, 12)}`,
    );
  }
  const actualWinDigest = String(buildInfo.windowsSourceDigest ?? '');
  if (!SHA256_HEX_RE.test(actualWinDigest)) {
    errors.push('缺少有效的 64 位 windowsSourceDigest');
  } else if (expectedWindowsSourceDigest && actualWinDigest !== expectedWindowsSourceDigest) {
    errors.push(
      `windowsSourceDigest 与当前提交不一致：${actualWinDigest.slice(0, 12)} ≠ ${expectedWindowsSourceDigest.slice(0, 12)}`,
    );
  }
  for (const key of ['desktopBinarySha256', 'winHelperSha256', 'nodeSha256']) {
    const expected = actualHashes?.[key];
    const recorded = buildInfo[key];
    if (!SHA256_HEX_RE.test(String(recorded ?? ''))) {
      errors.push(`build-info.json 缺少有效的 ${key}`);
      continue;
    }
    if (expected && String(recorded).toLowerCase() !== String(expected).toLowerCase()) {
      errors.push(`${key} 与实测文件不一致：${String(recorded).slice(0, 12)} ≠ ${String(expected).slice(0, 12)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Parse the first non-empty JSON line emitted by gravitybox-win-helper.exe. */
export function parseHelperJsonLine(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    throw new Error('win-helper 未返回 JSON 输出');
  }
  try {
    return JSON.parse(lines[0]);
  } catch (error) {
    throw new Error(`win-helper JSON 解析失败：${error?.message ?? error}`);
  }
}

/** Build `/S /D=<dir>` args for NSIS silent install, rejecting empty/relative/whitespace paths. */
export function buildNsisSilentInstallArgs(installDir, { isolated = false } = {}) {
  const value = String(installDir ?? '');
  if (!WINDOWS_ABS_NO_SPACE_RE.test(value) || /\s/.test(value)) {
    throw new Error(`NSIS 静默安装目录必须为不含空白字符的 Windows 绝对路径：${value}`);
  }
  return isolated ? ['/S', '/SMOKE_ISOLATED', `/D=${value}`] : ['/S', `/D=${value}`];
}

/** Build `/S /WAITPID=<pid> /D=<dir>` raw args for NSIS silent in-app upgrade (supports spaces in path). */
export function buildNsisSilentUpgradeArgs(waitPid, installDir, { autoLaunch = false, isolated = false } = {}) {
  const pid = Number(waitPid);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`NSIS 静默升级 waitPid 必须为正整数：${waitPid}`);
  }
  const value = String(installDir ?? '').replace(/[\\/]+$/, '');
  if (!/^[A-Za-z]:\\/.test(value) || value.length <= 3 || /["%&|<>^\r\n\0]/.test(value)) {
    throw new Error(`NSIS 静默升级安装目录不合法：${value}`);
  }
  const args = ['/S', `/WAITPID=${pid}`];
  if (autoLaunch) args.push('/LAUNCH');
  if (isolated) args.push('/SMOKE_ISOLATED');
  args.push(`/D=${value}`);
  return args;
}

/** Build `/S _?=<dir>` args for synchronous NSIS silent uninstall without self-copy race. */
export function buildNsisSilentUninstallArgs(installDir, { isolated = false } = {}) {
  const value = String(installDir ?? '');
  if (!WINDOWS_ABS_NO_SPACE_RE.test(value) || /\s/.test(value)) {
    throw new Error(`NSIS 静默卸载目录必须为不含空白字符的 Windows 绝对路径：${value}`);
  }
  return isolated ? ['/S', '/SMOKE_ISOLATED', `_?=${value}`] : ['/S', `_?=${value}`];
}

/** Validate core 1.3.0 Windows Named Pipe IPC replies collected during packaged smoke testing. */
export function validateWinSmokeIpcReplies(replies, options = {}) {
  const errors = [];
  if (!replies || typeof replies !== 'object') {
    return { ok: false, errors: ['缺少 IPC 响应集合'] };
  }
  const expectedCustomRange = options?.expectedCustomRange ?? {
    startDate: '2026-11-01',
    endDate: '2026-11-07',
    dayCount: 7,
  };
  if (replies.accountList?.ok !== true || !Array.isArray(replies.accountList?.accounts)) {
    errors.push('account_list 未返回有效账号数组');
  }
  if (
    replies.usageToday?.ok !== true ||
    !replies.usageToday?.summary ||
    typeof replies.usageToday.summary !== 'object'
  ) {
    errors.push('usage_summary (today) 未返回有效汇总对象');
  }
  const customRange = replies.usageCustom?.customRange ?? replies.usageCustom?.custom_range;
  if (
    replies.usageCustom?.ok !== true ||
    !customRange ||
    customRange.startDate !== expectedCustomRange.startDate ||
    customRange.endDate !== expectedCustomRange.endDate ||
    Number(customRange.dayCount) !== Number(expectedCustomRange.dayCount)
  ) {
    errors.push(
      `usage_summary (custom) 未返回有效的 ${expectedCustomRange.dayCount} 天自定义日期区间 (${expectedCustomRange.startDate}..${expectedCustomRange.endDate})`,
    );
  }
  if (replies.proxyGet?.ok !== true || !replies.proxyGet?.proxy || typeof replies.proxyGet.proxy !== 'object') {
    errors.push('proxy_get 未返回有效代理状态对象');
  }
  if (
    replies.dictionarySyncStatus?.ok !== true ||
    !replies.dictionarySyncStatus?.status ||
    typeof replies.dictionarySyncStatus.status !== 'object'
  ) {
    errors.push('dictionary_sync_status 未返回有效词典同步状态对象');
  }
  if (
    replies.maintenanceScan?.ok !== true ||
    !Array.isArray(replies.maintenanceScan?.entries) ||
    !replies.maintenanceScan?.buckets
  ) {
    errors.push('maintenance_scan 未返回有效缓存扫描结果');
  }
  if (
    replies.apiPricingGet?.ok !== true ||
    !replies.apiPricingGet?.prices ||
    typeof replies.apiPricingGet.prices !== 'object' ||
    Object.keys(replies.apiPricingGet.prices).length === 0
  ) {
    errors.push('api_pricing_get 未返回有效模型价格表');
  }
  return { ok: errors.length === 0, errors };
}

/** Scan backend log lines for fatal Node startup/runtime errors (capped at 20 lines). */
export function detectFatalBackendLogLines(logText) {
  const hits = [];
  for (const rawLine of String(logText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (FATAL_LOG_RE.test(line)) {
      hits.push(line);
      if (hits.length >= 20) break;
    }
  }
  return hits;
}

/** Render a concise Markdown table summarizing Windows packaged smoke results for Step Summary. */
export function renderWinSmokeSummaryMarkdown(report) {
  const steps = Array.isArray(report?.steps) ? report.steps : [];
  const statusBadge = report?.ok ? '✅ 通过' : '❌ 失败';
  const escapeCell = (value) =>
    String(value ?? '')
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\|');
  const lines = [
    `## ${report?.ok ? '✅' : '❌'} Windows 打包产物实运行冒烟测试 (v${report?.version ?? 'unknown'})`,
    '',
    `- **总体状态**：${statusBadge}`,
    `- **测试作用域**：${report?.includeInstaller ? '便携 ZIP + GravityBox.exe + Named Pipe + NSIS 静默装卸' : '便携 ZIP + GravityBox.exe + Named Pipe'}`,
    '',
    '| 检查阶段 | 状态 | 耗时 (ms) | 详情 |',
    '| --- | --- | ---: | --- |',
    ...steps.map(
      (step) =>
        `| ${escapeCell(step.name)} | ${step.ok ? '✅ 通过' : '❌ 失败'} | ${Math.round(step.durationMs ?? 0)} | ${escapeCell(step.detail)} |`,
    ),
    '',
  ];
  return lines.join('\n');
}
