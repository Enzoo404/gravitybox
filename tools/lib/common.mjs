import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * 比较两个点分数字版本号（如 "2.34.0" vs "2.43.1"），按主/次/修订数值升序比较。
 */
export function compareSemver(left, right) {
  const a = String(left).trim().replace(/^v/i, '').split('.').map(Number);
  const b = String(right).trim().replace(/^v/i, '').split('.').map(Number);
  const len = Math.max(a.length, b.length, 3);
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 从命令行参数数组中解析 `--flag value` 或 `--flag=value`，缺值时抛出清晰错误。
 */
export function cliFlagValue(args, flag) {
  for (let i = 0; i < args.length; i += 1) {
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

/**
 * 跨平台判断当前 ESM 模块是否为命令行直接入口（兼容 Windows 大小写不敏感路径）。
 */
export function isDirectEntry(moduleUrl, argv1 = process.argv[1], platform = process.platform) {
  if (typeof argv1 !== 'string' || !argv1) return false;
  if (platform === 'win32') {
    return resolve(argv1).toLowerCase() === resolve(fileURLToPath(moduleUrl)).toLowerCase();
  }
  return moduleUrl === pathToFileURL(argv1).href;
}

/**
 * 原子写入 JSON 文件（同目录临时文件 + rename），避免并发读或中途信号中断留下半截 JSON。
 */
export async function writeJsonAtomic(filePath, payload) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    await writeFile(tmpPath, text, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}
