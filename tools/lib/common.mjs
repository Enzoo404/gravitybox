import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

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
 * 读取空格分隔的 CLI 选项值（如 `--out path`），拒绝缺失、空字符串或紧跟的 `--` 参数。
 */
export function readCliOption(args, name, fallback) {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const val = args[index + 1];
  if (val === undefined || val === '' || val.startsWith('--')) {
    throw new Error(`参数 ${name} 缺少有效值`);
  }
  return val;
}
