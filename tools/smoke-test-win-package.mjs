import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { appendFile, copyFile, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  assertPeX64,
  fileSha256,
  sourceDigest,
  verifySha256Sidecar,
  windowsSourceDigest,
} from './release-integrity.mjs';
import { resolveWindowsPackagePaths, WINDOWS_TARGET_ARCH } from './package-win.mjs';
import { SHA256_HEX_RE } from './lib/common.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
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
    errors.push(`sourceDigest 与当前提交不一致：${actualSourceDigest.slice(0, 12)} ≠ ${expectedSourceDigest.slice(0, 12)}`);
  }
  const actualWinDigest = String(buildInfo.windowsSourceDigest ?? '');
  if (!SHA256_HEX_RE.test(actualWinDigest)) {
    errors.push('缺少有效的 64 位 windowsSourceDigest');
  } else if (expectedWindowsSourceDigest && actualWinDigest !== expectedWindowsSourceDigest) {
    errors.push(`windowsSourceDigest 与当前提交不一致：${actualWinDigest.slice(0, 12)} ≠ ${expectedWindowsSourceDigest.slice(0, 12)}`);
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
  const lines = String(stdout ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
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
      `usage_summary (custom) 未返回有效的 ${expectedCustomRange.dayCount} 天自定义日期区间 (${expectedCustomRange.startDate}..${expectedCustomRange.endDate})`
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
  const escapeCell = value => String(value ?? '').replace(/\|/g, '\\|');
  const lines = [
    `## ${report?.ok ? '✅' : '❌'} Windows 打包产物实运行冒烟测试 (v${report?.version ?? 'unknown'})`,
    '',
    `- **总体状态**：${statusBadge}`,
    `- **测试作用域**：${report?.includeInstaller ? '便携 ZIP + GravityBox.exe + Named Pipe + NSIS 静默装卸' : '便携 ZIP + GravityBox.exe + Named Pipe'}`,
    '',
    '| 检查阶段 | 状态 | 耗时 (ms) | 详情 |',
    '| --- | --- | ---: | --- |',
    ...steps.map(step => `| ${escapeCell(step.name)} | ${step.ok ? '✅ 通过' : '❌ 失败'} | ${Math.round(step.durationMs ?? 0)} | ${escapeCell(step.detail)} |`),
    '',
  ];
  return lines.join('\n');
}

function cliFlagValue(args, flag) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`${flag} 缺少有效值`);
      return next;
    }
    if (arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1);
      if (!val) throw new Error(`${flag} 缺少有效值`);
      return val;
    }
  }
  return null;
}

async function resolveSpaceFreeTempBase(projectRoot) {
  const sysTmp = tmpdir();
  if (!/\s/.test(sysTmp) && /^[A-Za-z]:\\/.test(sysTmp)) {
    return sysTmp;
  }
  const fallback = join(projectRoot, '.cache', 'win-smoke-tmp');
  await mkdir(fallback, { recursive: true });
  if (/\s/.test(fallback)) {
    throw new Error(`无法构造不含空白的 Windows 临时目录：${fallback}`);
  }
  return fallback;
}

function normalizeWinHashDir(dirPath) {
  let resolved = resolve(dirPath);
  if (/^\\\\\?\\UNC\\/i.test(resolved)) resolved = '\\\\' + resolved.slice(8);
  else if (/^\\\\\?\\/.test(resolved)) resolved = resolved.slice(4);
  return resolved.toLowerCase();
}

function computeStateHash16(stateDir) {
  return createHash('sha256').update(normalizeWinHashDir(stateDir), 'utf8').digest('hex').slice(0, 16);
}

function validateIpcSessionRecord(raw, stateDir) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schema !== 1) return null;
  const pipeName = typeof raw.pipeName === 'string' ? raw.pipeName.trim() : '';
  const expectedPrefix = `\\\\.\\pipe\\gravitybox-${computeStateHash16(stateDir)}-`;
  if (!/^\\\\\.\\pipe\\gravitybox-[0-9a-f]{16}-[0-9a-f]{16}$/i.test(pipeName)) return null;
  if (!pipeName.toLowerCase().startsWith(expectedPrefix)) return null;
  if (typeof raw.authToken !== 'string' || !SHA256_HEX_RE.test(raw.authToken)) return null;
  if (!Number.isInteger(raw.pid) || raw.pid <= 0) return null;
  return { pipeName, authToken: raw.authToken, pid: raw.pid };
}

function sendNdjsonPipeRequest(endpoint, payload, timeoutMs = 10_000) {
  return new Promise((resolveReq, rejectReq) => {
    const client = createConnection(endpoint);
    let buffer = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      if (err) rejectReq(err);
      else resolveReq(val);
    };
    const timer = setTimeout(() => finish(new Error(`Named Pipe 请求超时 (${timeoutMs}ms): ${payload?.command}`)), timeoutMs);
    client.once('error', error => finish(error));
    client.once('connect', () => {
      client.write(JSON.stringify(payload) + '\n');
    });
    client.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl < 0) return;
      const line = buffer.slice(0, nl).trim();
      try {
        finish(null, JSON.parse(line));
      } catch (err) {
        finish(new Error(`Named Pipe 返回非 JSON 响应: ${err?.message ?? err}`));
      }
    });
    client.once('end', () => {
      if (!settled) {
        finish(new Error(`Named Pipe 连接提前关闭 (${payload?.command})`));
      }
    });
  });
}

function formatLocalIsoDayOffset(offsetDays = 0, baseDate = new Date()) {
  const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function runHelperWithStdin(helperExe, args, stdinText, timeoutMs = 15_000) {
  return new Promise((resolveProc, rejectProc) => {
    const child = spawn(helperExe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectProc(err);
      else resolveProc(val);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new Error(`win-helper 执行超时 (${timeoutMs}ms): ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout?.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.stdin?.on('error', () => {});
    child.once('error', err => finish(err));
    child.once('close', code => {
      if (code === 0) finish(null, { stdout, stderr });
      else finish(new Error(`win-helper 非零退出 (code=${code}): ${stderr || stdout}`));
    });
    child.stdin?.end(stdinText, 'utf8');
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function resolveWindowsSystemRoot() {
  return process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
}

function resolveWindowsPowerShell() {
  const pwsh7 = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  if (existsSync(pwsh7)) return pwsh7;
  return join(resolveWindowsSystemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function resolveWindowsTaskkill() {
  return join(resolveWindowsSystemRoot(), 'System32', 'taskkill.exe');
}

async function killProcessTreeWin(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    await run(resolveWindowsTaskkill(), ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 10_000 });
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('tools/smoke-test-win-package.mjs 仅支持在 Windows (win32) 环境运行');
  }
  const argv = process.argv.slice(2);
  const withInstaller = argv.includes('--installer');
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const currentSourceDigest = await sourceDigest(root);
  const currentWindowsSourceDigest = await windowsSourceDigest(root);
  const currentCommit = await run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, windowsHide: true })
    .then(r => r.stdout.trim())
    .catch(() => '');
  const defaultPaths = resolveWindowsPackagePaths({ projectRoot: root, version, arch: WINDOWS_TARGET_ARCH });
  const zipPath = resolve(cliFlagValue(argv, '--zip') ?? defaultPaths.zipPath);
  const installerPath = resolve(cliFlagValue(argv, '--setup') ?? defaultPaths.installerPath);
  const reportDir = join(root, '质检报告', `${version}-改造验收`);
  await mkdir(reportDir, { recursive: true });

  const spaceFreeBase = await resolveSpaceFreeTempBase(root);
  const workRoot = join(spaceFreeBase, `gb-win-smoke-${randomBytes(4).toString('hex')}`);
  const portableDir = join(workRoot, 'portable');
  const stateDir = join(workRoot, 'state');
  const antigravityDir = join(workRoot, 'fake-antigravity');
  const geminiDir = join(workRoot, 'fake-gemini');
  const appSupportDir = join(workRoot, 'fake-appdata');
  const installDir = join(workRoot, 'installed');
  await mkdir(portableDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const steps = [];
  let desktopChild = null;
  let desktopExit = null;
  let desktopStdout = '';
  let desktopStderr = '';
  let nodePid = null;
  let overallOk = false;

  async function runStage(name, fn) {
    process.stdout.write(`[smoke-win] 开始：${name}\n`);
    const started = performance.now();
    try {
      const detail = (await fn()) ?? '通过';
      const durationMs = performance.now() - started;
      steps.push({ name, ok: true, durationMs, detail });
      process.stdout.write(`[smoke-win] 通过：${name} (${(durationMs / 1000).toFixed(2)}s) - ${detail}\n`);
    } catch (error) {
      const durationMs = performance.now() - started;
      steps.push({ name, ok: false, durationMs, detail: error?.message ?? String(error) });
      throw error;
    }
  }

  let desktopExeSha = null;
  let zipSha256 = null;
  let installerSha256 = null;
  let peArchVerified = false;
  let zipSmokePassed = false;
  let installerSmokePassed = false;
  let portableAppDir = portableDir;

  try {
    await runStage('便携 ZIP 校验、解压与布局核验', async () => {
      if (!existsSync(zipPath)) throw new Error(`未找到便携安装包：${zipPath}`);
      const sidecar = await verifySha256Sidecar(zipPath);
      zipSha256 = sidecar.hash;
      const psScript = 'Expand-Archive -LiteralPath $env:GB_SMOKE_ZIP -DestinationPath $env:GB_SMOKE_DST -Force';
      await run(resolveWindowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        env: {
          ...process.env,
          GB_SMOKE_ZIP: zipPath,
          GB_SMOKE_DST: portableDir,
        },
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 8e6,
      });
      portableAppDir = resolveWinPortableAppDir(portableDir);
      const layout = validateWinPortableLayout(portableAppDir);
      if (!layout.ok) {
        throw new Error(`便携包缺少必需文件：${layout.missing.join(', ')}`);
      }
      const stagedDesktopExe = join(portableAppDir, 'GravityBox.exe');
      const stagedHelperExe = join(portableAppDir, 'resources', 'gravitybox-win-helper.exe');
      const stagedNodeExe = join(portableAppDir, 'resources', 'runtime', 'node.exe');
      await Promise.all([
        assertPeX64(stagedDesktopExe, 'ZIP GravityBox.exe'),
        assertPeX64(stagedHelperExe, 'ZIP gravitybox-win-helper.exe'),
        assertPeX64(stagedNodeExe, 'ZIP resources/runtime/node.exe'),
      ]);
      const buildInfo = JSON.parse(await readFile(join(portableAppDir, 'resources', 'build-info.json'), 'utf8'));
      const [actualDesktopSha, actualHelperSha, actualNodeSha] = await Promise.all([
        fileSha256(stagedDesktopExe),
        fileSha256(stagedHelperExe),
        fileSha256(stagedNodeExe),
      ]);
      desktopExeSha = actualDesktopSha;
      const check = validateWinBuildInfo(buildInfo, {
        expectedVersion: version,
        expectedArch: WINDOWS_TARGET_ARCH,
        expectedSourceDigest: currentSourceDigest,
        expectedWindowsSourceDigest: currentWindowsSourceDigest,
        actualHashes: {
          desktopBinarySha256: actualDesktopSha,
          winHelperSha256: actualHelperSha,
          nodeSha256: actualNodeSha,
        },
      });
      if (!check.ok) {
        throw new Error(`build-info.json 校验失败：${check.errors.join('; ')}`);
      }
      peArchVerified = true;
      zipSmokePassed = true;
      return `sha256=${sidecar.hash.slice(0, 12)}…, pe=x64(3/3), files=${REQUIRED_WIN_PORTABLE_FILES.length}`;
    });

    await runStage('内置 Node 22 与 Win32 Helper 实运行探针', async () => {
      const bundledNode = join(portableAppDir, 'resources', 'runtime', 'node.exe');
      const helperExe = join(portableAppDir, 'resources', 'gravitybox-win-helper.exe');
      const desktopExe = join(portableAppDir, 'GravityBox.exe');

      const nodeVerRes = await run(bundledNode, ['-v'], { windowsHide: true, timeout: 15_000 });
      const nodeVer = nodeVerRes.stdout.trim();
      if (!nodeVer.startsWith('v22.')) {
        throw new Error(`内置 Node 版本异常：${nodeVer}`);
      }

      const peRes = await run(helperExe, ['pe-version', '--path', desktopExe], { windowsHide: true, timeout: 15_000 });
      const peJson = parseHelperJsonLine(peRes.stdout);
      if (peJson?.ok !== true) throw new Error(`pe-version 失败：${JSON.stringify(peJson)}`);

      const treeRes = await run(helperExe, ['process-tree'], { windowsHide: true, timeout: 15_000 });
      const treeJson = parseHelperJsonLine(treeRes.stdout);
      if (treeJson?.ok !== true || !Array.isArray(treeJson.processes)) {
        throw new Error('process-tree 未返回有效进程数组');
      }
      const hasSelf = treeJson.processes.some(p => Number(p?.pid) === process.pid);
      if (!hasSelf) {
        throw new Error(`process-tree 结果未包含当前验证进程 pid=${process.pid}`);
      }

      const missingAppPrefix = join(workRoot, 'nonexistent-antigravity');
      const appProcRes = await run(helperExe, ['app-processes', '--prefix', missingAppPrefix], { windowsHide: true, timeout: 15_000 });
      const appProcJson = parseHelperJsonLine(appProcRes.stdout);
      if (appProcJson?.ok !== true || !Array.isArray(appProcJson.processes) || appProcJson.processes.length !== 0) {
        throw new Error(`隔离目录 app-processes 期望返回空列表，实际：${JSON.stringify(appProcJson)}`);
      }

      // Ephemeral Windows Credential Manager write -> read -> delete roundtrip (always cleaned in finally)
      const smokeCredService = `gravitybox-smoke-${randomBytes(6).toString('hex')}`;
      const smokeCredAccount = 'smoke-probe';
      const smokeCredValue = `fixture-cred-${randomBytes(8).toString('hex')}`;
      try {
        const writeRes = await runHelperWithStdin(
          helperExe,
          ['cred-write'],
          JSON.stringify({ service: smokeCredService, account: smokeCredAccount, value: smokeCredValue }),
        );
        const writeJson = parseHelperJsonLine(writeRes.stdout);
        if (writeJson?.ok !== true) {
          throw new Error(`cred-write 失败：${JSON.stringify(writeJson)}`);
        }
        const readRes = await run(
          helperExe,
          ['cred-read', '--service', smokeCredService, '--account', smokeCredAccount],
          { windowsHide: true, timeout: 15_000 },
        );
        const readJson = parseHelperJsonLine(readRes.stdout);
        if (readJson?.ok !== true || readJson?.found !== true || readJson?.value !== smokeCredValue) {
          throw new Error('cred-read 返回值与写入不一致');
        }
      } finally {
        await run(
          helperExe,
          ['cred-delete', '--service', smokeCredService, '--account', smokeCredAccount],
          { windowsHide: true, timeout: 15_000 },
        ).catch(() => {});
      }
      const afterDeleteRes = await run(
        helperExe,
        ['cred-read', '--service', smokeCredService, '--account', smokeCredAccount],
        { windowsHide: true, timeout: 15_000 },
      );
      const afterDeleteJson = parseHelperJsonLine(afterDeleteRes.stdout);
      if (afterDeleteJson?.ok !== true || afterDeleteJson?.found !== false) {
        throw new Error(`cred-delete 后凭据仍残留：${JSON.stringify(afterDeleteJson)}`);
      }

      return `node=${nodeVer}, processes=${treeJson.processes.length}, credRoundtrip=ok`;
    });

    await runStage('GravityBox.exe 启动与 Named Pipe IPC 闭环', async () => {
      const desktopExe = join(portableAppDir, 'GravityBox.exe');
      const helperExe = join(portableAppDir, 'resources', 'gravitybox-win-helper.exe');
      const childEnv = {
        ...process.env,
        GRAVITYBOX_STATE_DIR: stateDir,
        GRAVITYBOX_HOME_DIR: workRoot,
        GRAVITYBOX_GEMINI_DIR: geminiDir,
        GRAVITYBOX_APP_SUPPORT_DIR: appSupportDir,
        GRAVITYBOX_ANTIGRAVITY_DIR: antigravityDir,
        GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK: '1',
        GRAVITYBOX_DISABLE_AUTO_DICTIONARY_NETWORK: '1',
        GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH: '1',
      };
      desktopChild = spawn(desktopExe, ['--minimized', '--state-dir', stateDir], {
        cwd: portableAppDir,
        env: childEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      desktopChild.stdout?.on('data', chunk => { desktopStdout += chunk.toString('utf8'); });
      desktopChild.stderr?.on('data', chunk => { desktopStderr += chunk.toString('utf8'); });
      desktopChild.once('exit', (code, signal) => { desktopExit = { code, signal }; });

      const sessionPath = join(stateDir, 'ipc-session.json');
      const deadline = Date.now() + 35_000;
      let session = null;
      while (Date.now() < deadline) {
        if (desktopExit) {
          throw new Error(`GravityBox.exe 提前退出 (code=${desktopExit.code}, signal=${desktopExit.signal}) stderr=${desktopStderr.slice(-500)}`);
        }
        try {
          const meta = await lstat(sessionPath);
          if (meta.isFile() && !meta.isSymbolicLink()) {
            const parsed = JSON.parse(await readFile(sessionPath, 'utf8'));
            session = validateIpcSessionRecord(parsed, stateDir);
            if (session) break;
          }
        } catch {}
        await new Promise(r => setTimeout(r, 120));
      }
      if (!session) {
        throw new Error(`35 秒内未就绪有效的 ipc-session.json (${sessionPath})`);
      }
      nodePid = session.pid;

      // 1. Verify Named Pipe server identity via bundled win-helper
      const pipeVerifyRes = await run(
        helperExe,
        ['verify-pipe-server', '--pipe', session.pipeName, '--expected-pid', String(session.pid), '--expected-exe', 'node.exe'],
        { windowsHide: true, timeout: 15_000 },
      );
      const pipeVerifyJson = parseHelperJsonLine(pipeVerifyRes.stdout);
      if (
        pipeVerifyJson?.verified !== true ||
        pipeVerifyJson?.sameUserSid !== true ||
        Number(pipeVerifyJson?.serverPid) !== session.pid
      ) {
        throw new Error(`Named Pipe 服务端身份校验失败：${JSON.stringify(pipeVerifyJson)}`);
      }

      // 2. Reject spoofed authToken
      const wrongToken = '0'.repeat(64) === session.authToken ? '1'.repeat(64) : '0'.repeat(64);
      const unauthReply = await sendNdjsonPipeRequest(session.pipeName, { command: 'ping', authToken: wrongToken });
      if (unauthReply?.ok === true) {
        throw new Error('错误 authToken 必须被 Named Pipe 服务端拒绝');
      }

      // 3. Verify core IPC commands
      const pingReply = await sendNdjsonPipeRequest(session.pipeName, { command: 'ping', authToken: session.authToken });
      if (pingReply?.ok !== true || Number(pingReply?.pid) !== session.pid) {
        throw new Error(`ping 返回异常：${JSON.stringify(pingReply)}`);
      }
      const statusReply = await sendNdjsonPipeRequest(session.pipeName, { command: 'status', authToken: session.authToken });
      if (statusReply?.ok !== true) {
        throw new Error(`status 返回异常：${JSON.stringify(statusReply)}`);
      }
      const dashReply = await sendNdjsonPipeRequest(session.pipeName, { command: 'dashboard_summary', authToken: session.authToken }, 20_000);
      if (dashReply?.ok !== true) {
        throw new Error(`dashboard_summary 返回异常：${JSON.stringify(dashReply)}`);
      }

      // 3b. Verify core 1.3.0 business IPC commands over real Named Pipe
      const customStart = formatLocalIsoDayOffset(-6);
      const customEnd = formatLocalIsoDayOffset(0);
      const accountList = await sendNdjsonPipeRequest(session.pipeName, { command: 'account_list', authToken: session.authToken }, 15_000);
      const usageToday = await sendNdjsonPipeRequest(session.pipeName, { command: 'usage_summary', period: 'today', authToken: session.authToken }, 20_000);
      const usageCustom = await sendNdjsonPipeRequest(
        session.pipeName,
        { command: 'usage_summary', period: 'custom', startDate: customStart, endDate: customEnd, authToken: session.authToken },
        20_000,
      );
      const proxyGet = await sendNdjsonPipeRequest(session.pipeName, { command: 'proxy_get', authToken: session.authToken }, 15_000);
      const dictionarySyncStatus = await sendNdjsonPipeRequest(session.pipeName, { command: 'dictionary_sync_status', authToken: session.authToken }, 15_000);
      const maintenanceScan = await sendNdjsonPipeRequest(session.pipeName, { command: 'maintenance_scan', retentionDays: 7, authToken: session.authToken }, 20_000);
      const apiPricingGet = await sendNdjsonPipeRequest(session.pipeName, { command: 'api_pricing_get', authToken: session.authToken }, 15_000);
      const ipcCheck = validateWinSmokeIpcReplies(
        {
          accountList,
          usageToday,
          usageCustom,
          proxyGet,
          dictionarySyncStatus,
          maintenanceScan,
          apiPricingGet,
        },
        { expectedCustomRange: { startDate: customStart, endDate: customEnd, dayCount: 7 } },
      );
      if (!ipcCheck.ok) {
        throw new Error(`1.3.0 业务 IPC 冒烟校验失败：${ipcCheck.errors.join('; ')}`);
      }

      // 4. Stop Tauri shell cleanly before verifying standalone backend graceful `stop` & ipc-session.json cleanup
      //    (avoids racing the 1.5s Tauri watchdog which would respawn node.exe after an external `stop`).
      if (desktopChild?.pid) {
        await killProcessTreeWin(desktopChild.pid);
        await waitForPidExit(desktopChild.pid, 5_000);
      }
      if (isPidAlive(session.pid)) {
        await killProcessTreeWin(session.pid);
        await waitForPidExit(session.pid, 4_000);
      }

      const backendLogPath = join(stateDir, 'logs', 'backend.log');
      if (existsSync(backendLogPath)) {
        const backendLog = await readFile(backendLogPath, 'utf8');
        const fatal = detectFatalBackendLogLines(backendLog);
        if (fatal.length > 0) {
          throw new Error(`backend.log 检测到致命异常：\n${fatal.join('\n')}`);
        }
      }

      // 5. Verify standalone bundled Node 22 graceful `stop` exits cleanly and removes ipc-session.json (no watchdog race)
      const standaloneStateDir = join(workRoot, 'state-stop-check');
      await mkdir(standaloneStateDir, { recursive: true });
      const bundledNode = join(portableAppDir, 'resources', 'runtime', 'node.exe');
      const mainJs = join(portableAppDir, 'resources', 'core', 'dist', 'main.js');
      const coreDir = join(portableAppDir, 'resources', 'core');
      const standaloneChild = spawn(
        bundledNode,
        [
          '--max-old-space-size=256',
          mainJs,
          '--state-dir', standaloneStateDir,
          '--home-dir', workRoot,
          '--gemini-dir', geminiDir,
          '--app-support-dir', appSupportDir,
          '--app', antigravityDir,
          '--profile', join(workRoot, 'fake-profile'),
        ],
        {
          cwd: coreDir,
          env: {
            ...childEnv,
            GRAVITYBOX_STATE_DIR: standaloneStateDir,
          },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let standaloneStderr = '';
      let standaloneExit = null;
      standaloneChild.stderr?.on('data', chunk => { standaloneStderr += chunk.toString('utf8'); });
      standaloneChild.once('exit', (code, signal) => { standaloneExit = { code, signal }; });
      try {
        const standaloneSessionPath = join(standaloneStateDir, 'ipc-session.json');
        const stopDeadline = Date.now() + 20_000;
        let standaloneSession = null;
        while (Date.now() < stopDeadline) {
          if (standaloneExit) {
            throw new Error(`独立 Node 后端提前退出 (code=${standaloneExit.code}, signal=${standaloneExit.signal}) stderr=${standaloneStderr.slice(-500)}`);
          }
          try {
            const meta = await lstat(standaloneSessionPath);
            if (meta.isFile() && !meta.isSymbolicLink()) {
              const parsed = JSON.parse(await readFile(standaloneSessionPath, 'utf8'));
              standaloneSession = validateIpcSessionRecord(parsed, standaloneStateDir);
              if (standaloneSession) break;
            }
          } catch {}
          await new Promise(r => setTimeout(r, 150));
        }
        if (!standaloneSession) {
          throw new Error(`20 秒内未生成独立验证 ipc-session.json`);
        }
        const stopReply = await sendNdjsonPipeRequest(
          standaloneSession.pipeName,
          { command: 'stop', authToken: standaloneSession.authToken },
          15_000,
        );
        if (stopReply?.ok !== true) {
          throw new Error(`stop 返回异常：${JSON.stringify(stopReply)}`);
        }
        const standaloneExited = await waitForPidExit(standaloneSession.pid, 5_000);
        if (!standaloneExited) {
          throw new Error(`独立 Node 后端 (pid=${standaloneSession.pid}) 在 stop 后 5 秒内未退出`);
        }
        if (existsSync(standaloneSessionPath)) {
          throw new Error(`独立 Node 后端退出后未清理 ${standaloneSessionPath}`);
        }
      } finally {
        if (standaloneChild?.pid && isPidAlive(standaloneChild.pid)) {
          await killProcessTreeWin(standaloneChild.pid);
        }
      }

      return `appPid=${desktopChild?.pid ?? '?'}, nodePid=${session.pid}, pipeVerified=true, businessIpc=7/7, stopCleanup=ok`;
    });

    if (withInstaller) {
      await runStage('NSIS 安装包静默安装与卸载冒烟', async () => {
        if (!existsSync(installerPath)) throw new Error(`未找到 NSIS 安装包：${installerPath}`);
        const setupSidecar = await verifySha256Sidecar(installerPath);
        installerSha256 = setupSidecar.hash;
        await mkdir(installDir, { recursive: true });
        await run(installerPath, buildNsisSilentInstallArgs(installDir, { isolated: true }), {
          windowsHide: true,
          timeout: 120_000,
          maxBuffer: 8e6,
        });
        for (const rel of [
          'GravityBox.exe',
          'Uninstall.exe',
          'resources/runtime/node.exe',
          'resources/gravitybox-win-helper.exe',
          'resources/core/dist/main.js',
          'resources/build-info.json',
        ]) {
          const full = join(installDir, ...rel.split('/'));
          if (!existsSync(full)) {
            throw new Error(`NSIS 静默安装缺少文件：${full}`);
          }
        }
        await Promise.all([
          assertPeX64(join(installDir, 'GravityBox.exe'), 'NSIS GravityBox.exe'),
          assertPeX64(join(installDir, 'resources', 'gravitybox-win-helper.exe'), 'NSIS gravitybox-win-helper.exe'),
          assertPeX64(join(installDir, 'resources', 'runtime', 'node.exe'), 'NSIS resources/runtime/node.exe'),
        ]);
        const installedExeSha = await fileSha256(join(installDir, 'GravityBox.exe'));
        if (desktopExeSha && installedExeSha !== desktopExeSha) {
          throw new Error('NSIS 安装后的 GravityBox.exe 与便携包 SHA-256 不一致');
        }
        await run(join(installDir, 'Uninstall.exe'), buildNsisSilentUninstallArgs(installDir, { isolated: true }), {
          windowsHide: true,
          timeout: 120_000,
          maxBuffer: 8e6,
        });
        if (existsSync(join(installDir, 'GravityBox.exe')) || existsSync(join(installDir, 'resources'))) {
          throw new Error('NSIS 静默卸载未能清除 GravityBox.exe 或 resources 目录');
        }
        return `setupSha=${setupSidecar.hash.slice(0, 12)}…, install+uninstall clean (isolated)`;
      });

      await runStage('NSIS 含空格目录 + 持锁 1.5s 静默覆盖升级冒烟', async () => {
        const spacedDir = join(workRoot, 'GravityBox Smoke Dir');
        await mkdir(spacedDir, { recursive: true });
        await run(installerPath, ['/S', '/SMOKE_ISOLATED', `/D=${spacedDir}`], {
          windowsHide: true,
          windowsVerbatimArguments: true,
          timeout: 120_000,
          maxBuffer: 8e6,
        });
        const targetExe = join(spacedDir, 'GravityBox.exe');
        if (!existsSync(targetExe)) {
          throw new Error(`含空格目录首次静默安装失败：缺少 ${targetExe}`);
        }
        const lockHandle = await open(targetExe, 'r+');
        const releaseTimer = setTimeout(() => {
          void lockHandle.close().catch(() => {});
        }, 1500);
        try {
          await run(installerPath, buildNsisSilentUpgradeArgs(process.pid, spacedDir, { autoLaunch: false, isolated: true }), {
            windowsHide: true,
            windowsVerbatimArguments: true,
            timeout: 120_000,
            maxBuffer: 8e6,
          });
        } finally {
          clearTimeout(releaseTimer);
          await lockHandle.close().catch(() => {});
        }
        const leftoverUpgradeDirs = readdirSync(spacedDir).filter(
          (name) =>
            name === '.gb-upgrade-stage' ||
            name.startsWith('.gb-upgrade-stage-') ||
            name === '.gb-upgrade-backup',
        );
        if (leftoverUpgradeDirs.length > 0) {
          throw new Error(`NSIS 静默覆盖升级完成后存在残留临时/备份目录: ${leftoverUpgradeDirs.join(', ')}`);
        }
        if (!existsSync(targetExe) || !existsSync(join(spacedDir, 'resources', 'core', 'dist', 'main.js'))) {
          throw new Error('NSIS 静默覆盖升级完成后核心文件缺失');
        }
        await run(join(spacedDir, 'Uninstall.exe'), ['/S', '/SMOKE_ISOLATED', `_?=${spacedDir}`], {
          windowsHide: true,
          windowsVerbatimArguments: true,
          timeout: 120_000,
          maxBuffer: 8e6,
        });
        installerSmokePassed = true;
        return 'spacedDir=ok, lockWait1.5s=ok, atomicUpgrade=ok (isolated)';
      });
    }

    overallOk = true;
  } finally {
    if (desktopChild?.pid && isPidAlive(desktopChild.pid)) {
      await killProcessTreeWin(desktopChild.pid);
    }
    if (nodePid && isPidAlive(nodePid)) {
      await killProcessTreeWin(nodePid);
    }
    const backendLogPath = join(stateDir, 'logs', 'backend.log');
    if (!overallOk && existsSync(backendLogPath)) {
      await copyFile(backendLogPath, join(reportDir, 'win-package-smoke-backend.log')).catch(() => {});
    }
    const report = {
      ok: overallOk,
      version,
      commit: currentCommit,
      arch: WINDOWS_TARGET_ARCH,
      sourceDigest: currentSourceDigest,
      windowsSourceDigest: currentWindowsSourceDigest,
      peArchVerified,
      zipSmokePassed: overallOk && zipSmokePassed,
      installerSmokePassed: overallOk && withInstaller && installerSmokePassed,
      includeInstaller: withInstaller,
      zipPath,
      zipSha256,
      installerPath: withInstaller ? installerPath : null,
      installerSha256: withInstaller ? installerSha256 : null,
      at: new Date().toISOString(),
      steps,
    };
    await writeFile(join(reportDir, 'win-package-smoke.json'), JSON.stringify(report, null, 2) + '\n', 'utf8').catch(() => {});
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
      await appendFile(summaryPath, renderWinSmokeSummaryMarkdown(report) + '\n', 'utf8').catch(() => {});
    }
    await rm(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
}

const isMain = typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isMain) {
  main().catch(error => {
    console.error(`[smoke-win] ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
