import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const runExec = promisify(execFile);

const JSON_CHECK_RE =
  /^(?:assets\/i18n\/.*\.json|package\.json|biome\.json|tsconfig(?:\.runtime)?\.json|tools\/(?:arch-ratchet|coverage-ratchet)\.json|tools\/gate\/tool-versions\.json|\.github\/security-allowlist\.json)$/;

export function npmCommand(args) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && existsSync(npmExecPath)) {
    return { binary: process.execPath, args: [npmExecPath, ...args] };
  }
  if (process.platform === 'win32') {
    return { binary: 'cmd.exe', args: ['/d', '/s', '/c', 'npm', ...args] };
  }
  return { binary: 'npm', args };
}

export function biomeBinary(root) {
  if (process.platform === 'win32') {
    const nativeExe = join(root, 'node_modules', '@biomejs', `cli-win32-${process.arch}`, 'biome.exe');
    if (existsSync(nativeExe)) return nativeExe;
    const jsEntry = join(root, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
    if (existsSync(jsEntry)) return jsEntry;
  }
  return join(root, 'node_modules', '.bin', 'biome');
}

export function biomeCommand(root, args) {
  const jsEntry = join(root, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
  if (process.platform === 'win32') {
    const nativeExe = join(root, 'node_modules', '@biomejs', `cli-win32-${process.arch}`, 'biome.exe');
    if (existsSync(nativeExe)) return { binary: nativeExe, args };
    if (existsSync(jsEntry)) return { binary: process.execPath, args: [jsEntry, ...args] };
  }
  const bin = join(root, 'node_modules', '.bin', 'biome');
  if (existsSync(bin)) return { binary: bin, args };
  return { binary: process.execPath, args: [jsEntry, ...args] };
}

export async function runProcessStep(root, reportDir, logName, binary, args, { env, cwd } = {}) {
  try {
    const result = await runExec(binary, args, {
      cwd: cwd ?? root,
      maxBuffer: 24e6,
      windowsHide: true,
      ...(env ? { env } : {}),
    });
    const combined = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    if (reportDir && logName) {
      await mkdir(reportDir, { recursive: true });
      await writeFile(join(reportDir, `${logName}.log`), combined, 'utf8');
    }
    return combined;
  } catch (error) {
    const detail = `${error?.stdout ?? ''}${error?.stderr ?? ''}`;
    if (reportDir && logName) {
      await mkdir(reportDir, { recursive: true });
      await writeFile(join(reportDir, `${logName}.log`), detail, 'utf8');
    }
    const wrapped = new Error(error?.message || `${logName || binary} 执行失败`);
    wrapped.detail = detail;
    wrapped.code = error?.code ?? 1;
    throw wrapped;
  }
}

export async function verifyMarkdownMediaLinks(root) {
  const missing = [];
  for (const doc of ['README.md', 'README_ZH.md', 'README.zh-CN.md', 'README_EN.md']) {
    const absDoc = join(root, doc);
    if (!existsSync(absDoc)) continue;
    const text = await readFile(absDoc, 'utf8');
    for (const m of text.matchAll(/(?:src=|srcset=|!\[[^\]]*\]\()(["']?)(?:\.\/)?(assets\/[^"')\s>#]+)/g)) {
      const target = m[2];
      if (!existsSync(resolve(root, target))) {
        missing.push(`${doc}: 缺少引用资源 ${target}`);
      }
    }
  }
  if (missing.length > 0) {
    const err = new Error(`Markdown 本地媒体链接缺失（${missing.length} 处）`);
    err.detail = missing.join('\n');
    throw err;
  }
}

export async function verifyChangedJsonFiles(root, files) {
  const errors = [];
  for (const rel of files) {
    if (!JSON_CHECK_RE.test(rel)) continue;
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    try {
      JSON.parse(await readFile(abs, 'utf8'));
    } catch (e) {
      errors.push(`${rel}: ${e.message}`);
    }
  }
  if (errors.length > 0) {
    const err = new Error(`JSON 语法校验失败（${errors.length} 个文件）`);
    err.detail = errors.join('\n');
    throw err;
  }
}

export function probeCliVersionTag(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return 'missing';
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/)[0] || 'present';
}

export function listRepoPrivacyFiles(root) {
  if (!root || !existsSync(join(root, '.git'))) return null;
  try {
    const tracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean);
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean);
    return [...new Set([...tracked, ...untracked])];
  } catch {
    return null;
  }
}
