import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import {
  ALLOWED_EMAIL_DOMAINS,
  ALLOWED_HOME_USERS,
  ALLOWED_MACOS_HOME_USERS,
  BANNED_CJK_BIGRAM_HASHES,
  BANNED_QUOTED_ALIAS_HASHES,
  BANNED_TOKEN_HASHES,
  isExcludedPrivacyPath,
  shannonEntropy,
} from './privacy/rules.mjs';
import { createPrivacyContentScanner } from './privacy/scanner.mjs';

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

export const scanContentForPrivacy = createPrivacyContentScanner(sha256Hex);

export {
  ALLOWED_EMAIL_DOMAINS,
  ALLOWED_HOME_USERS,
  ALLOWED_MACOS_HOME_USERS,
  BANNED_CJK_BIGRAM_HASHES,
  BANNED_QUOTED_ALIAS_HASHES,
  BANNED_TOKEN_HASHES,
  isExcludedPrivacyPath,
  shannonEntropy,
};

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

async function listGitFiles(repoRoot, args) {
  const { stdout } = await execFileAsync('git', args, { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 });
  return stdout.split('\0').filter(Boolean);
}

async function walkDirectory(dir, baseRoot, options = {}) {
  const collected = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    const rel = relative(baseRoot, fullPath).replaceAll('\\', '/');
    if (isExcludedPrivacyPath(rel, options)) continue;
    if (entry.isDirectory()) {
      collected.push(...await walkDirectory(fullPath, baseRoot, options));
    } else if (entry.isFile()) {
      collected.push(rel);
    }
  }
  return collected;
}

function readStagedGitObjectText(repoRoot, rel) {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn('git', ['show', `:${rel}`], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let stderr = '';
    child.stdout.on('data', chunk => {
      chunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 4096) stderr += String(chunk);
    });
    child.on('error', rejectDone);
    child.on('close', code => {
      if (code !== 0) {
        rejectDone(new Error(stderr.trim() || `git show exited with code ${code}`));
        return;
      }
      const buf = Buffer.concat(chunks);
      resolveDone(buf.toString('utf8'));
    });
  });
}

async function scanWorkspaceFileBatch(repoRoot, files) {
  const issues = [];
  let scannedCount = 0;
  const BATCH_SIZE = 24;
  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const batch = files.slice(i, i + BATCH_SIZE);
    const loaded = await Promise.all(
      batch.map(async rel => {
        try {
          return { rel, content: await readFile(join(repoRoot, rel), 'utf8'), err: null };
        } catch (err) {
          return { rel, content: null, err };
        }
      }),
    );
    for (const { rel, content, err } of loaded) {
      if (err) {
        if (err.code === 'ENOENT') continue;
        issues.push({
          code: 'UNREADABLE_WORKSPACE_FILE',
          file: rel,
          line: 1,
          detail: `无法读取工作区文本文件（门禁拒绝静默跳过）：${err?.message ?? err}`,
        });
        continue;
      }
      scannedCount++;
      issues.push(...scanContentForPrivacy(content, rel));
    }
  }
  return { scannedCount, issues };
}

function runWorkerScan(repoRoot, files) {
  return new Promise((resolveDone, rejectDone) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { repoRoot, files },
    });
    let settled = false;
    worker.once('message', (payload) => {
      settled = true;
      resolveDone(payload);
    });
    worker.once('error', (err) => {
      if (!settled) {
        settled = true;
        rejectDone(err);
      }
    });
    worker.once('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        rejectDone(new Error(`privacy worker exited with code ${code}`));
      }
    });
  });
}

if (!isMainThread && parentPort && workerData?.files) {
  scanWorkspaceFileBatch(workerData.repoRoot, workerData.files)
    .then((result) => parentPort.postMessage(result))
    .catch((err) => {
      setImmediate(() => { throw err; });
    });
}

export async function runPrivacyCheck({ repoRoot = root, staged = false, range = '' } = {}) {
  const issues = [];
  let scannedCount = 0;

  if (range) {
    const execGitText = (args) =>
      new Promise((res, rej) => execFile('git', args, { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 }, (e, out) => (e ? rej(e) : res(out))));
    const commits = (await execGitText(['rev-list', range])).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const rangeIssues = [];
    let rangeScanned = 0;
    const seenBlobs = new Set();
    for (const commit of commits) {
      const changed = (await listGitFiles(repoRoot, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '--diff-filter=ACMR', commit, '-z']))
        .filter(file => !isExcludedPrivacyPath(file));
      for (const rel of changed) {
        const oid = (await execGitText(['rev-parse', `${commit}:${rel}`]).catch(() => '')).trim();
        if (!oid || seenBlobs.has(oid)) continue;
        seenBlobs.add(oid);
        const sizeRaw = (await execGitText(['cat-file', '-s', oid]).catch(() => '')).trim();
        const blobSize = Number(sizeRaw);
        if (Number.isFinite(blobSize) && blobSize > 8 * 1024 * 1024) continue;
        const content = await execGitText(['cat-file', '-p', oid]);
        if (content.includes('\0')) continue;
        rangeScanned++;
        rangeIssues.push(...scanContentForPrivacy(content, `${rel}@${commit.slice(0, 8)}`));
      }
    }
    return { scannedCount: rangeScanned, issues: rangeIssues };
  }

  if (staged) {
    const stagedFiles = (await listGitFiles(repoRoot, ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']))
      .filter(file => !isExcludedPrivacyPath(file));
    for (const rel of stagedFiles) {
      let content = '';
      try {
        content = await readStagedGitObjectText(repoRoot, rel);
      } catch (err) {
        issues.push({
          code: 'UNREADABLE_STAGED_FILE',
          file: rel,
          line: 1,
          detail: `无法读取暂存文本文件（门禁拒绝静默跳过）：${err?.message ?? err}`,
        });
        continue;
      }
      scannedCount++;
      issues.push(...scanContentForPrivacy(content, rel));
    }
    return { scannedCount, issues };
  }

  let files;
  if (existsSync(join(repoRoot, '.git'))) {
    const tracked = await listGitFiles(repoRoot, ['ls-files', '-z']);
    const untracked = await listGitFiles(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
    files = [...new Set([...tracked, ...untracked])].filter(file => !isExcludedPrivacyPath(file));
  } else {
    files = await walkDirectory(repoRoot, repoRoot);
  }

  const cpuCount = cpus().length || 2;
  const workerCount = isMainThread && files.length >= 120 && cpuCount >= 2
    ? Math.max(2, Math.min(6, Math.floor(cpuCount / 2)))
    : 1;

  if (workerCount <= 1) {
    return scanWorkspaceFileBatch(repoRoot, files);
  }

  const buckets = Array.from({ length: workerCount }, () => []);
  for (let i = 0; i < files.length; i++) {
    buckets[i % workerCount].push(files[i]);
  }
  const partials = await Promise.all(buckets.map((bucket) => runWorkerScan(repoRoot, bucket)));
  for (const part of partials) {
    scannedCount += part.scannedCount;
    issues.push(...part.issues);
  }

  return { scannedCount, issues };
}

/**
 * 扫描指定目录（如已打包的 GravityBox.app/Contents）内的非二进制文件是否存在隐私或凭据泄露。
 */
export async function scanDirectoryForPrivacy(targetDir, { excludePrefixes = [], options = {} } = {}) {
  const issues = [];
  let scannedCount = 0;
  const files = await walkDirectory(targetDir, targetDir, { includeBuildOutputs: true });
  for (const rel of files) {
    if (excludePrefixes.some(prefix => rel.startsWith(prefix))) continue;
    let content;
    try {
      content = await readFile(join(targetDir, rel), 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      issues.push({
        code: 'UNREADABLE_PACKAGE_FILE',
        file: rel,
        line: 1,
        detail: `无法读取产物文本文件（门禁拒绝静默跳过）：${err?.message ?? err}`,
      });
      continue;
    }
    scannedCount++;
    issues.push(...scanContentForPrivacy(content, rel, { ...options, includeBuildOutputs: true }));
  }
  return { scannedCount, issues };
}

async function main() {
  const argv = process.argv.slice(2);
  const staged = argv.includes('--staged');
  const jsonMode = argv.includes('--json');
  const rangeIdx = argv.indexOf('--range');
  const range = rangeIdx >= 0 ? String(argv[rangeIdx + 1] ?? '').trim() : '';
  const result = await runPrivacyCheck({ repoRoot: root, staged, range });
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify({ ok: result.issues.length === 0, ...result }, null, 2)}\n`);
    if (result.issues.length > 0) process.exitCode = 1;
    return;
  }
  if (result.issues.length > 0) {
    process.stderr.write(`❌ [privacy-gate] 检测到 ${result.issues.length} 处疑似真实邮箱或个人敏感标识（已扫描 ${result.scannedCount} 个文件）：\n`);
    for (const issue of result.issues) {
      process.stderr.write(`  - ${issue.file}:${issue.line} [${issue.code}] ${issue.detail}\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`✅ [privacy-gate] 隐私检查通过（已扫描 ${result.scannedCount} 个${staged ? '暂存' : range ? `区间(${range})` : '仓库'}文件，未发现真实邮箱或敏感标识）\n`);
}

const isDirectPrivacyEntry =
  typeof process.argv[1] === 'string' &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()
    : import.meta.url === pathToFileURL(process.argv[1]).href);

if (isMainThread && isDirectPrivacyEntry) {
  main().catch(error => {
    process.stderr.write(`[privacy-gate] 检查异常: ${error?.message || String(error)}\n`);
    process.exitCode = 1;
  });
}
