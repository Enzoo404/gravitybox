import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from './lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));

const ARTIFACT_TARGETS = [
  { rel: 'build', kind: 'mac-build', desc: 'macOS 构建与 DMG 暂存目录' },
  { rel: '成品', kind: 'release-dmg', desc: '本地打包输出的 DMG 与校验文件' },
  { rel: 'windows/app/src-tauri/target', kind: 'rust-target', desc: 'Windows Tauri Rust 构建缓存' },
  { rel: 'windows/win-helper/target', kind: 'rust-target', desc: 'Windows Win32 Helper Rust 构建缓存' },
];

function measurePath(targetPath) {
  let bytes = 0;
  let files = 0;
  const stack = [targetPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || st.isFile()) {
      bytes += st.size;
      files += 1;
    } else if (st.isDirectory()) {
      try {
        for (const entry of readdirSync(cur)) {
          stack.push(join(cur, entry));
        }
      } catch {
        // ignore unreadable subdirectory
      }
    }
  }
  return { bytes, files };
}

function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / (1024 ** 2)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function inspectCleanableArtifacts(rootDir = DEFAULT_ROOT, options = {}) {
  const keepRust = Boolean(options.keepRust);
  const items = [];
  for (const target of ARTIFACT_TARGETS) {
    if (keepRust && target.kind === 'rust-target') continue;
    const absPath = resolve(rootDir, target.rel);
    if (!existsSync(absPath)) continue;
    const { bytes, files } = measurePath(absPath);
    items.push({ ...target, absPath, bytes, files });
  }
  const totalBytes = items.reduce((s, item) => s + item.bytes, 0);
  const totalFiles = items.reduce((s, item) => s + item.files, 0);
  return { items, totalBytes, totalFiles };
}

export function cleanArtifacts(rootDir = DEFAULT_ROOT, options = {}) {
  const apply = Boolean(options.apply);
  const report = inspectCleanableArtifacts(rootDir, options);
  const removed = [];
  if (apply) {
    for (const item of report.items) {
      rmSync(item.absPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      removed.push(item.rel);
    }
  }
  return { ...report, apply, removed };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  const keepRust = args.has('--keep-rust');
  const res = cleanArtifacts(DEFAULT_ROOT, { apply, keepRust });
  if (res.items.length === 0) {
    process.stdout.write('✨ 当前没有可清理的本地构建产物。\n');
    return;
  }
  const modeLabel = apply ? '已清理' : 'Dry-Run 预览（追加 --apply 执行清理）';
  process.stdout.write(`🧹 [clean:artifacts] ${modeLabel}：\n`);
  for (const item of res.items) {
    process.stdout.write(`  - ${item.rel.padEnd(32)} ${formatBytes(item.bytes).padStart(10)}  (${item.files} 文件)  ${item.desc}\n`);
  }
  process.stdout.write(`合计：${formatBytes(res.totalBytes)}，${res.totalFiles} 个文件${keepRust ? '（已保留 Rust target/）' : ''}。\n`);
}

if (isDirectEntry(import.meta.url)) {
  main();
}
