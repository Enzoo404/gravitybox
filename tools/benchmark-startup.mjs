import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { resolveIpcEndpoint } from '../dist/platform/ipc.js';
import { sendIpcRequestToEndpoint } from '../dist/ipc/client.js';
import { isDirectEntry } from './lib/common.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MAIN_ENTRY = join(ROOT, 'dist', 'main.js');

function parseArgs(argv) {
  let outPath = null;
  let settleMs = 1500;
  let locales = ['en', 'zh-Hans'];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      outPath = argv[++i];
    } else if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    } else if (arg.startsWith('--settle-ms=')) {
      const parsed = Number(arg.slice('--settle-ms='.length));
      if (Number.isFinite(parsed) && parsed >= 0) settleMs = parsed;
    } else if (arg.startsWith('--locales=')) {
      locales = arg.slice('--locales='.length).split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return { outPath, settleMs, locales };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readOsRssMb(pid) {
  if (!pid || process.platform === 'win32') return null;
  try {
    const raw = execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const kb = Number(raw);
    return Number.isFinite(kb) && kb > 0 ? Math.round((kb / 1024) * 10) / 10 : null;
  } catch {
    return null;
  }
}

async function measureLocaleStartup(locale, settleMs) {
  const sandbox = await mkdtemp(join(tmpdir(), `gb-startup-bench-${locale}-`));
  const stateDir = join(sandbox, 'state');
  const geminiDir = join(sandbox, 'gemini');
  const profileDir = join(sandbox, 'profile');
  const dummyApp = join(sandbox, 'DummyAntigravity.app');
  await Promise.all([
    mkdir(stateDir, { recursive: true }),
    mkdir(join(geminiDir, 'antigravity', 'conversations'), { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(dummyApp, { recursive: true }),
  ]);

  const startMs = performance.now();
  const child = spawn(
    process.execPath,
    [
      MAIN_ENTRY,
      '--state-dir', stateDir,
      '--gemini-dir', geminiDir,
      '--app', dummyApp,
      '--profile', profileDir,
      '--locale', locale,
    ],
    {
      cwd: ROOT,
      env: { ...process.env, GRAVITYBOX_TEST_ISOLATION: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let stderrBuf = '';
  child.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
  });

  const endpoint = resolveIpcEndpoint(stateDir);
  let readyMs = null;
  let firstStatus = null;

  try {
    const deadline = startMs + 15000;
    while (performance.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`backend 提前退出（code=${child.exitCode}）: ${stderrBuf.slice(0, 400)}`);
      }
      try {
        const resp = await sendIpcRequestToEndpoint(endpoint, { command: 'status' }, 1500);
        if (resp?.ok) {
          readyMs = Math.round((performance.now() - startMs) * 10) / 10;
          firstStatus = resp;
          break;
        }
      } catch {
        // 尚在冷启动，短暂等待重试
      }
      await sleep(30);
    }

    if (readyMs === null) {
      throw new Error(`冷启动等待 status 就绪超时（locale=${locale}）`);
    }

    if (settleMs > 0) {
      await sleep(settleMs);
    }
    const settledStatus = await sendIpcRequestToEndpoint(endpoint, { command: 'status' }, 2000).catch(() => firstStatus);
    const osRssMb = readOsRssMb(child.pid);
    const reportedRssMb = typeof settledStatus?.status?.rssMB === 'number'
      ? settledStatus.status.rssMB
      : typeof firstStatus?.status?.rssMB === 'number'
        ? firstStatus.status.rssMB
        : null;

    await sendIpcRequestToEndpoint(endpoint, { command: 'stop' }, 2000).catch(() => {});
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGTERM');
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    return {
      locale,
      coldStartReadyMs: readyMs,
      idleOsRssMb: osRssMb,
      idleReportedRssMb: reportedRssMb,
    };
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

async function main() {
  const { outPath, settleMs, locales } = parseArgs(process.argv.slice(2));
  const results = [];
  for (const locale of locales) {
    results.push(await measureLocaleStartup(locale, settleMs));
  }
  const report = {
    recordedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    settleMs,
    results,
  };
  if (outPath) {
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}

if (isDirectEntry(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[benchmark-startup] 失败: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
