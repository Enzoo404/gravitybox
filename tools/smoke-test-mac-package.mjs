import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, lstat, mkdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { sourceDigest, verifySha256Sidecar } from './release-integrity.mjs';
import { releaseDmgName } from './native-target.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const FATAL_LOG_RE = /ERR_MODULE_NOT_FOUND|SyntaxError|ReferenceError|UnhandledPromiseRejection|TypeError:/;

export const REQUIRED_MAC_BUNDLE_FILES = [
  'Contents/Info.plist',
  'Contents/MacOS/GravityBox',
  'Contents/Resources/runtime/node',
  'Contents/Resources/runtime/LICENSE',
  'Contents/Resources/core/dist/main.js',
  'Contents/Resources/core/package.json',
  'Contents/Resources/core/dict/base.json',
  'Contents/Resources/model-catalog.json',
  'Contents/Resources/i18n/zh-Hans.json',
  'Contents/Resources/i18n/en.json',
  'Contents/Resources/build-info.json',
];

/** Validate that staged/installed GravityBox.app contains every required runtime asset. */
export function validateMacBundleLayout(appDir) {
  if (!appDir || typeof appDir !== 'string') {
    return { ok: false, missing: [...REQUIRED_MAC_BUNDLE_FILES] };
  }
  const missing = [];
  for (const rel of REQUIRED_MAC_BUNDLE_FILES) {
    if (!existsSync(join(appDir, ...rel.split('/')))) {
      missing.push(rel);
    }
  }
  return { ok: missing.length === 0, missing };
}

/** Validate Contents/Resources/build-info.json metadata and optional sourceDigest parity. */
export function validateMacBuildInfo(buildInfo, { expectedVersion, expectedSourceDigest = null } = {}) {
  const errors = [];
  if (!buildInfo || typeof buildInfo !== 'object' || Array.isArray(buildInfo)) {
    return { ok: false, errors: ['build-info.json 不是有效的 JSON 对象'] };
  }
  if (expectedVersion && buildInfo.version !== expectedVersion) {
    errors.push(`version 不匹配：期望 ${expectedVersion}，实际 ${String(buildInfo.version)}`);
  }
  const digest = String(buildInfo.sourceDigest ?? '');
  if (!SHA256_HEX_RE.test(digest)) {
    errors.push('缺少有效的 64 位 sourceDigest');
  } else if (String(buildInfo.revision ?? '') !== digest.slice(0, 8)) {
    errors.push(`revision 与 sourceDigest 前 8 位不一致：${String(buildInfo.revision)} ≠ ${digest.slice(0, 8)}`);
  }
  if (expectedSourceDigest && digest !== expectedSourceDigest) {
    errors.push(`sourceDigest 与当前工作区不一致：${digest.slice(0, 12)} ≠ ${expectedSourceDigest.slice(0, 12)}`);
  }
  return { ok: errors.length === 0, errors };
}

/** Render a concise Markdown summary table for GitHub Step Summary. */
export function renderMacSmokeSummaryMarkdown(report) {
  const steps = Array.isArray(report?.steps) ? report.steps : [];
  const escapeCell = value => String(value ?? '').replace(/\|/g, '\\|');
  const lines = [
    `## ${report?.ok ? '✅' : '❌'} macOS 打包产物实运行冒烟测试 (v${report?.version ?? 'unknown'})`,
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

function sendNdjsonUnixRequest(sockPath, payload, timeoutMs = 10_000) {
  return new Promise((resolveReq, rejectReq) => {
    const client = createConnection(sockPath);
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
    const timer = setTimeout(() => finish(new Error(`Unix Socket 请求超时 (${timeoutMs}ms): ${payload?.command}`)), timeoutMs);
    client.once('error', err => finish(err));
    client.once('connect', () => {
      client.write(JSON.stringify(payload) + '\n');
    });
    client.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl < 0) return;
      try {
        finish(null, JSON.parse(buffer.slice(0, nl).trim()));
      } catch (err) {
        finish(new Error(`Unix Socket 返回非 JSON 响应：${err?.message ?? err}`));
      }
    });
    client.once('end', () => {
      if (!settled) finish(new Error(`Unix Socket 连接提前关闭 (${payload?.command})`));
    });
  });
}

async function main() {
  if (process.platform !== 'darwin') {
    throw new Error('tools/smoke-test-mac-package.mjs 仅支持在 macOS (darwin) 环境运行');
  }
  const argv = process.argv.slice(2);
  const stageOnly = argv.includes('--stage-only');
  const skipDigestMatch = argv.includes('--skip-digest-match');
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const explicitAppFlag = cliFlagValue(argv, '--app');
  let appDir = resolve(explicitAppFlag ?? join(root, 'build', 'dmg-stage', 'GravityBox.app'));
  const dmgPath = resolve(cliFlagValue(argv, '--dmg') ?? join(root, '成品', releaseDmgName(version)));
  const reportDir = join(root, '.cache', 'gate', 'reports', version);
  await mkdir(reportDir, { recursive: true });

  const smokeTag = `gb-mac-smoke-${randomBytes(4).toString('hex')}`;
  const candidateSock = join(tmpdir(), smokeTag, 'state', 'control.sock');
  const workBase = Buffer.byteLength(candidateSock, 'utf8') >= 96 ? '/tmp' : tmpdir();
  const workRoot = join(workBase, smokeTag);
  const mountDir = join(workRoot, 'dmg-mount');
  const stateDir = join(workRoot, 'state');
  const fakeHome = join(workRoot, 'home');
  const fakeGemini = join(workRoot, 'gemini');
  const fakeSupport = join(workRoot, 'support');
  const fakeOfficialApp = join(workRoot, 'Antigravity.app');
  const fakeOfficialProfile = join(workRoot, 'antigravity-profile');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(fakeHome, { recursive: true });

  const steps = [];
  let dmgMounted = false;
  let nodeChild = null;
  let exitPromise = null;
  let nodeStderr = '';
  let overallOk = false;

  async function runStage(name, fn) {
    process.stdout.write(`[smoke-mac] 开始：${name}\n`);
    const started = performance.now();
    try {
      const detail = (await fn()) ?? '通过';
      const durationMs = performance.now() - started;
      steps.push({ name, ok: true, durationMs, detail });
      process.stdout.write(`[smoke-mac] 通过：${name} (${(durationMs / 1000).toFixed(2)}s) - ${detail}\n`);
    } catch (error) {
      const durationMs = performance.now() - started;
      steps.push({ name, ok: false, durationMs, detail: error?.message ?? String(error) });
      throw error;
    }
  }

  try {
    if (!stageOnly) {
      await runStage('DMG 与 SHA-256 校验文件复核', async () => {
        if (!existsSync(dmgPath)) throw new Error(`未找到 DMG 产物：${dmgPath}`);
        const verified = await verifySha256Sidecar(dmgPath);
        await mkdir(mountDir, { recursive: true });
        await run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mountDir, dmgPath], {
          timeout: 60_000,
          maxBuffer: 8e6,
        });
        dmgMounted = true;
        const mountedApp = join(mountDir, 'GravityBox.app');
        if (!existsSync(mountedApp)) {
          throw new Error(`DMG 内缺少 GravityBox.app：${mountedApp}`);
        }
        const appsLinkPath = join(mountDir, 'Applications');
        const appsLinkTarget = await readlink(appsLinkPath).catch(() => null);
        if (appsLinkTarget !== '/Applications') {
          throw new Error(`DMG 内 Applications 软链接异常：期望 /Applications，实际 ${String(appsLinkTarget)}`);
        }
        if (!explicitAppFlag) {
          appDir = mountedApp;
        }
        return `sha256=${verified.hash.slice(0, 12)}…, mountedApp=ok, ApplicationsLink=ok`;
      });
    }

    await runStage('App 包布局、签名与 build-info 核验', async () => {
      if (!existsSync(appDir)) throw new Error(`未找到 GravityBox.app：${appDir}`);
      const layout = validateMacBundleLayout(appDir);
      if (!layout.ok) throw new Error(`App 包缺少必需文件：${layout.missing.join(', ')}`);
      await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appDir], { timeout: 30_000 });
      const buildInfo = JSON.parse(await readFile(join(appDir, 'Contents', 'Resources', 'build-info.json'), 'utf8'));
      const expectedSourceDigest = skipDigestMatch ? null : await sourceDigest(root);
      const infoCheck = validateMacBuildInfo(buildInfo, { expectedVersion: version, expectedSourceDigest });
      if (!infoCheck.ok) throw new Error(`build-info.json 校验失败：${infoCheck.errors.join('; ')}`);

      const bundledNode = join(appDir, 'Contents', 'Resources', 'runtime', 'node');
      const nodeVerRes = await run(bundledNode, ['-v'], { timeout: 10_000 });
      const nodeVer = nodeVerRes.stdout.trim();
      if (!nodeVer.startsWith('v22.')) throw new Error(`内置 Node 版本异常：${nodeVer}`);

      // 实际启动被 strip -x 与 codesign 处理后的 Swift 主程序做无 GUI 版本探针，验证 dyld 装载与运行态正常。
      const macMainBin = join(appDir, 'Contents', 'MacOS', 'GravityBox');
      const mainProbeRes = await run(macMainBin, ['--print-version'], { timeout: 10_000 });
      const mainProbeOut = mainProbeRes.stdout.trim();
      if (mainProbeOut !== `GravityBox ${version}`) {
        throw new Error(`Swift 主程序探针输出异常：期望 "GravityBox ${version}"，实际 "${mainProbeOut}"`);
      }
      return `codesign=ok, swift=${mainProbeOut}, node=${nodeVer}, files=${REQUIRED_MAC_BUNDLE_FILES.length}`;
    });

    await runStage('内置 Node 22 启动与 Unix Socket IPC 闭环', async () => {
      const bundledNode = join(appDir, 'Contents', 'Resources', 'runtime', 'node');
      const mainJs = join(appDir, 'Contents', 'Resources', 'core', 'dist', 'main.js');
      const coreDir = join(appDir, 'Contents', 'Resources', 'core');
      nodeChild = spawn(
        bundledNode,
        [
          '--max-old-space-size=256',
          mainJs,
          '--state-dir', stateDir,
          '--home-dir', fakeHome,
          '--gemini-dir', fakeGemini,
          '--app-support-dir', fakeSupport,
          '--app', fakeOfficialApp,
          '--profile', fakeOfficialProfile,
        ],
        {
          cwd: coreDir,
          env: {
            ...process.env,
            HOME: fakeHome,
            GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK: '1',
            GRAVITYBOX_DISABLE_AUTO_DICTIONARY_NETWORK: '1',
            GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      nodeChild.stderr?.on('data', chunk => { nodeStderr += chunk.toString('utf8'); });
      let childExitState = null;
      exitPromise = new Promise(resolveExit => {
        let settled = false;
        const finish = (state) => {
          if (settled) return;
          settled = true;
          childExitState = state;
          resolveExit(state);
        };
        nodeChild.once('error', err => {
          finish({ code: null, signal: null, error: err?.message ?? String(err) });
        });
        nodeChild.once('exit', (code, signal) => {
          finish({ code, signal });
        });
      });

      const sockPath = join(stateDir, 'control.sock');
      const deadline = Date.now() + 15_000;
      let sockStat = null;
      while (Date.now() < deadline) {
        if (childExitState) {
          throw new Error(`包内 Node 后端提前退出 (code=${childExitState.code}, signal=${childExitState.signal}) stderr=${nodeStderr.slice(-500)}`);
        }
        try {
          const st = await lstat(sockPath);
          if (st.isSocket()) {
            sockStat = st;
            break;
          }
        } catch {}
        await new Promise(r => setTimeout(r, 80));
      }
      if (!sockStat) throw new Error(`15 秒内未就绪控制套接字：${sockPath}`);
      const perm = sockStat.mode & 0o777;
      if (perm !== 0o600) {
        throw new Error(`控制套接字权限不安全：期望 0600，实际 0${perm.toString(8)}`);
      }

      const pingReply = await sendNdjsonUnixRequest(sockPath, { command: 'ping' });
      if (pingReply?.ok !== true || Number(pingReply?.pid) !== nodeChild.pid) {
        throw new Error(`ping 返回异常：${JSON.stringify(pingReply)}`);
      }
      const statusReply = await sendNdjsonUnixRequest(sockPath, { command: 'status' });
      if (statusReply?.ok !== true) {
        throw new Error(`status 返回异常：${JSON.stringify(statusReply)}`);
      }
      const dashReply = await sendNdjsonUnixRequest(sockPath, { command: 'dashboard_summary' }, 20_000);
      if (dashReply?.ok !== true) {
        throw new Error(`dashboard_summary 返回异常：${JSON.stringify(dashReply)}`);
      }
      const stopReply = await sendNdjsonUnixRequest(sockPath, { command: 'stop' });
      if (stopReply?.ok !== true) {
        throw new Error(`stop 返回异常：${JSON.stringify(stopReply)}`);
      }

      const exited = await Promise.race([
        exitPromise,
        new Promise(resolveTimeout => setTimeout(() => resolveTimeout(null), 8_000)),
      ]);
      if (!exited || exited.code !== 0) {
        throw new Error(`stop 后 8 秒内后端未正常退出：${JSON.stringify(exited)}`);
      }
      if (existsSync(sockPath)) {
        throw new Error(`后端退出后未清理控制套接字：${sockPath}`);
      }
      if (FATAL_LOG_RE.test(nodeStderr)) {
        throw new Error(`Node 后端 stderr 出现异常关键字：\n${nodeStderr.slice(-1000)}`);
      }
      return `pid=${nodeChild.pid}, socket=0600, ipc=ok`;
    });

    overallOk = true;
  } finally {
    if (nodeChild && nodeChild.exitCode === null && nodeChild.signalCode === null) {
      try { nodeChild.kill('SIGKILL'); } catch {}
      if (exitPromise) {
        await Promise.race([
          exitPromise,
          new Promise(resolveTimeout => setTimeout(resolveTimeout, 3_000)),
        ]);
      }
    }
    if (dmgMounted) {
      await run('/usr/bin/hdiutil', ['detach', mountDir, '-force'], { timeout: 30_000 }).catch(() => {});
    }
    const report = {
      ok: overallOk,
      version,
      arch: process.arch,
      stageOnly,
      appDir,
      dmgPath: stageOnly ? null : dmgPath,
      at: new Date().toISOString(),
      steps,
    };
    await writeFile(join(reportDir, 'mac-package-smoke.json'), JSON.stringify(report, null, 2) + '\n', 'utf8').catch(() => {});
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
      await appendFile(summaryPath, renderMacSmokeSummaryMarkdown(report) + '\n', 'utf8').catch(() => {});
    }
    await rm(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

const isMain = typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch(error => {
    console.error(`[smoke-mac] ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
