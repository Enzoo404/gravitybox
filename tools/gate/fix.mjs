import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pruneGateCache } from './cache.mjs';
import { biomeBinary, biomeCommand } from './runners.mjs';
import { detectAddedManagedFiles, detectLocalChangedFiles } from './scope.mjs';

const MANAGED_JS_RE =
  /^(?:src|runtime|tools|test|windows\/app\/src|windows\/app\/scripts|windows\/tools)\/.*\.(?:ts|tsx|js|mjs)$/;

/**
 * `gate --fix` 自动修复可机械解决的问题：
 * 1) 仅对当前变更的受管 TS/JS 文件执行 Biome format（严守不做全仓重排）；
 * 2) 对变更的 Rust crate 执行 cargo fmt；
 * 3) 自动尝试收紧 arch-ratchet；
 * 4) 清理超过 14 天的过期门禁缓存。
 */
export async function runGateAutoFix(root) {
  const changed = detectLocalChangedFiles(root);
  const added = detectAddedManagedFiles(root);
  const actions = [];

  const formatTargets = [...new Set([...changed, ...added])].filter(
    (f) => MANAGED_JS_RE.test(f) && existsSync(join(root, f)),
  );
  if (formatTargets.length > 0 && existsSync(biomeBinary(root))) {
    process.stdout.write(`🔧 [gate --fix] 格式化 ${formatTargets.length} 个变更 TS/JS 文件...\n`);
    const cmd = biomeCommand(root, ['format', '--write', '--no-errors-on-unmatched', ...formatTargets]);
    const res = spawnSync(cmd.binary, cmd.args, {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (res.status !== 0) {
      throw new Error(`biome format --write 失败（exit ${res.status}）`);
    }
    actions.push(`formatted ${formatTargets.length} changed TS/JS files`);
  }

  const changedWinHelper = changed.some((f) => f.startsWith('windows/win-helper/src/') && f.endsWith('.rs'));
  const changedWinTauri = changed.some((f) => f.startsWith('windows/app/src-tauri/src/') && f.endsWith('.rs'));
  for (const [label, manifestRel, active] of [
    ['win-helper', 'windows/win-helper/Cargo.toml', changedWinHelper],
    ['src-tauri', 'windows/app/src-tauri/Cargo.toml', changedWinTauri],
  ]) {
    if (!active || !existsSync(join(root, manifestRel))) continue;
    process.stdout.write(`🔧 [gate --fix] cargo fmt (${label})...\n`);
    const res = spawnSync('cargo', ['fmt', '--manifest-path', join(root, manifestRel)], {
      cwd: root,
      stdio: 'inherit',
    });
    if (res.status === 0) actions.push(`cargo fmt ${label}`);
  }

  process.stdout.write('🔧 [gate --fix] 检查并收紧架构棘轮...\n');
  const archRes = spawnSync(process.execPath, [join(root, 'tools/check-arch.mjs'), '--tighten-ratchet'], {
    cwd: root,
    stdio: 'inherit',
  });
  if (archRes.status === 0) actions.push('tightened arch-ratchet');

  const pruned = await pruneGateCache(root, { maxAgeDays: 14 });
  if (pruned.removed > 0) {
    process.stdout.write(`🧹 [gate --fix] 已清理 ${pruned.removed} 条过期缓存\n`);
    actions.push(`pruned ${pruned.removed} cache entries`);
  }

  process.stdout.write(`✅ [gate --fix] 完成（${actions.join(' | ') || '无需修改'}）\n`);
  return actions;
}
