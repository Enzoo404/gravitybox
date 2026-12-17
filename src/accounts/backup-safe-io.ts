/**
 * 无跟随单句柄安全文件读取与 Windows 属主校验（消除 lstat -> readFile TOCTOU 与超限读取）。
 */

import { lstat, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isOwnedByCurrentUser, isWindows, safeOpenFlagsNoFollow } from '../platform/index.js';

export type SafeReadErrorCode = 'unsafe_file' | 'file_too_large' | 'unreadable';

export class SafeLocalFileReadError extends Error {
  constructor(public readonly reasonCode: SafeReadErrorCode) {
    super(reasonCode);
  }
}

export type WindowsFileOwnerChecker = (filePath: string) => Promise<boolean>;
let windowsFileOwnerCheckerHook: WindowsFileOwnerChecker | null = null;

/** 仅用于测试或平台注入覆盖 Windows 文件属主校验器。 */
export function setWindowsFileOwnerCheckerForTest(checker: WindowsFileOwnerChecker | null): void {
  windowsFileOwnerCheckerHook = checker;
}

export async function verifyWindowsEntryOwned(entryPath: string): Promise<boolean> {
  if (!isWindows() && !windowsFileOwnerCheckerHook) return true;
  if (windowsFileOwnerCheckerHook) {
    return windowsFileOwnerCheckerHook(entryPath).catch(() => false);
  }
  try {
    const { checkFileOwner } = await import('../platform/win32-helper.js');
    const res = await checkFileOwner(entryPath);
    return res.ownedByCurrentUser && !res.isReparsePoint;
  } catch {
    return false;
  }
}

/**
 * 统一的无跟随单句柄安全读取入口（消除 lstat -> readFile TOCTOU 与超限读取）：
 * 1. 先检查父目录及目标自身非符号链接且归属当前用户；
 * 2. POSIX 使用 O_RDONLY | O_NOFOLLOW 打开句柄，并在同一句柄上 fstat 校验类型、属主、inode 与大小；
 * 3. 从同一句柄按字节上限增量读取（最多 maxBytes + 1 字节），超限立即拒绝。
 */
export async function readSafeLocalFile(
  filePath: string,
  maxBytes: number,
  expectedIdentity?: { dev: number; ino: number },
  options?: { allowFallbackWhenHelperMissing?: boolean }
): Promise<Buffer> {
  // P1-02: Windows production path reads on a single Win32 handle inside win-helper
  // (verifies ancestor reparse points, leaf non-reparse/regular file, Owner SID, and bounded bytes atomically).
  let fallbackToNodeHandle = false;
  if (isWindows() && !windowsFileOwnerCheckerHook) {
    try {
      const { readSafeFile, Win32HelperError } = await import('../platform/win32-helper.js');
      try {
        return await readSafeFile(filePath, maxBytes);
      } catch (err) {
        if (err instanceof Win32HelperError) {
          if (err.code === 'FILE_TOO_LARGE') throw new SafeLocalFileReadError('file_too_large');
          if (err.code === 'UNSAFE_FILE') throw new SafeLocalFileReadError('unsafe_file');
          if (err.code === 'HELPER_NOT_FOUND' && options?.allowFallbackWhenHelperMissing) {
            fallbackToNodeHandle = true;
          } else {
            throw new SafeLocalFileReadError('unreadable');
          }
        } else {
          throw new SafeLocalFileReadError('unreadable');
        }
      }
    } catch (err) {
      if (err instanceof SafeLocalFileReadError) throw err;
      throw new SafeLocalFileReadError('unsafe_file');
    }
    if (!fallbackToNodeHandle) {
      throw new SafeLocalFileReadError('unsafe_file');
    }
  }
  const parentDir = dirname(filePath);
  const parentSt = await lstat(parentDir).catch(() => null);
  if (!parentSt || parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
    throw new SafeLocalFileReadError('unsafe_file');
  }
  const entrySt = await lstat(filePath).catch(() => null);
  if (!entrySt) {
    throw new SafeLocalFileReadError('unreadable');
  }
  if (entrySt.isSymbolicLink() || !entrySt.isFile() || !isOwnedByCurrentUser(entrySt)) {
    throw new SafeLocalFileReadError('unsafe_file');
  }
  if (!fallbackToNodeHandle && !(await verifyWindowsEntryOwned(filePath))) {
    throw new SafeLocalFileReadError('unsafe_file');
  }

  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(filePath, safeOpenFlagsNoFollow());
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EPERM' || code === 'EACCES') {
      throw new SafeLocalFileReadError('unsafe_file');
    }
    throw new SafeLocalFileReadError('unreadable');
  }

  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile() || !isOwnedByCurrentUser(fdStat)) {
      throw new SafeLocalFileReadError('unsafe_file');
    }
    if (
      !isWindows() &&
      expectedIdentity &&
      expectedIdentity.ino > 0 &&
      (fdStat.dev !== expectedIdentity.dev || fdStat.ino !== expectedIdentity.ino)
    ) {
      throw new SafeLocalFileReadError('unsafe_file');
    }
    if (fdStat.size > maxBytes) {
      throw new SafeLocalFileReadError('file_too_large');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(65536, maxBytes + 1);
    const scratch = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const remainingAllowance = maxBytes + 1 - total;
      const toRead = Math.min(chunkSize, remainingAllowance);
      const { bytesRead } = await fh.read(scratch, 0, toRead, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new SafeLocalFileReadError('file_too_large');
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await fh.close().catch(() => {});
  }
}
