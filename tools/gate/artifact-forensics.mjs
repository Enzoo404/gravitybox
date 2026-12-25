import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { scanDirectoryForPrivacy } from '../check-privacy.mjs';
import { isDirectEntry } from '../lib/common.mjs';
import { assertPeX64 } from '../release-integrity.mjs';

const FORBIDDEN_PACKAGED_RE = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|.*\.map|.*\.pdb|vendor|screenshots|__tests__)(?:\/|$)/i;

const REQUIRED_MACOS_FILES = [
  'Contents/Info.plist',
  'Contents/MacOS/GravityBox',
  'Contents/Resources/build-info.json',
  'Contents/Resources/runtime/node',
  'Contents/Resources/core/dist/main.js',
];

const REQUIRED_WINDOWS_FILES = [
  'GravityBox.exe',
  'resources/gravitybox-win-helper.exe',
  'resources/runtime/node.exe',
  'resources/build-info.json',
  'resources/core/dist/main.js',
];

async function walkPackagedTree(rootDir) {
  const files = [];
  const symlinks = [];
  let totalBytes = 0;

  async function walk(rel) {
    const abs = rel ? join(rootDir, rel) : rootDir;
    const entries = await readdir(abs, { withFileTypes: true });
    for (const entry of entries) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const nextAbs = join(rootDir, nextRel);
      if (entry.isSymbolicLink()) {
        symlinks.push(nextRel.replaceAll('\\', '/'));
      } else if (entry.isDirectory()) {
        await walk(nextRel);
      } else if (entry.isFile()) {
        const st = await stat(nextAbs);
        totalBytes += st.size;
        files.push({ rel: nextRel.replaceAll('\\', '/'), bytes: st.size });
      }
    }
  }

  await walk('');
  return { files, symlinks, totalBytes };
}

function inferArtifactPlatform(absDir, fileMap, { expectedPlatform, expectedArch }) {
  if (expectedPlatform === 'darwin' || expectedPlatform === 'win32') return expectedPlatform;
  if (absDir.endsWith('.app') || fileMap.has('Contents/Info.plist') || fileMap.has('Contents/MacOS/GravityBox')) {
    return 'darwin';
  }
  if (fileMap.has('GravityBox.exe') || fileMap.has('resources/gravitybox-win-helper.exe')) {
    return 'win32';
  }
  if (expectedArch === 'arm64') return 'darwin';
  if (expectedArch === 'x64') return 'win32';
  return null;
}

/**
 * 打包产物深度取证门禁：
 * 1) 阻断空目录、缺失必需核心文件或空文件；
 * 2) 递归审计解包目录树，阻断 .DS_Store / Thumbs.db / *.map / *.pdb / vendor / screenshots 污染；
 * 3) 对成品内部文本执行隐私复检；
 * 4) 强制核验 build-info.json（版本、核心源码摘要、Windows 源码摘要、脚本清单完整性）与原生架构；
 * 5) 包体体积软预算提醒（对比基准增长 >15% 给出告警提示）。
 */
export async function auditPackagedArtifact(
  targetDir,
  {
    expectedVersion = null,
    expectedSourceDigest = null,
    expectedWindowsSourceDigest = null,
    expectedPlatform = null,
    baselineBytes = null,
    expectedArch = null,
  } = {},
) {
  const absDir = resolve(targetDir);
  if (!existsSync(absDir)) {
    throw new Error(`产物取证目录不存在：${absDir}`);
  }

  const errors = [];
  const warnings = [];
  const { files, symlinks, totalBytes } = await walkPackagedTree(absDir);
  const fileMap = new Map(files.map((f) => [f.rel, f.bytes]));

  for (const linkRel of symlinks) {
    errors.push(`产物包含未授权符号链接：${linkRel}`);
  }

  if (files.length === 0) {
    errors.push(`产物取证目录为空（0 个文件）：${absDir}`);
  }

  for (const f of files) {
    if (FORBIDDEN_PACKAGED_RE.test(f.rel)) {
      errors.push(`产物包含禁止随包分发的污染文件：${f.rel}`);
    }
  }

  const strictArtifactRequested = Boolean(
    expectedVersion || expectedSourceDigest || expectedWindowsSourceDigest || expectedArch || expectedPlatform,
  );
  const inferredPlatform = inferArtifactPlatform(absDir, fileMap, { expectedPlatform, expectedArch });

  if (strictArtifactRequested || inferredPlatform === 'darwin' || inferredPlatform === 'win32') {
    const requiredFiles =
      inferredPlatform === 'darwin' ? REQUIRED_MACOS_FILES : inferredPlatform === 'win32' ? REQUIRED_WINDOWS_FILES : [];
    for (const rel of requiredFiles) {
      const size = fileMap.get(rel);
      if (size === undefined) {
        errors.push(`缺少必需产物文件：${rel}`);
      } else if (size <= 0) {
        errors.push(`必需产物文件为空（0 字节）：${rel}`);
      }
    }
  }

  const privacy = await scanDirectoryForPrivacy(absDir, {
    excludePrefixes: [
      'Contents/Resources/runtime/LICENSE',
      'Contents/Resources/licenses/',
      'resources/runtime/LICENSE',
      'resources/licenses/',
      'NODE-LICENSE',
      'licenses/',
    ],
  });
  for (const issue of privacy.issues) {
    errors.push(`成品隐私复检失败 ${issue.file}:${issue.line} [${issue.code}] ${issue.detail}`);
  }

  // 核验 build-info.json 版本、源码摘要与脚本清单完整性（要求严格取证时缺失即报错）
  const buildInfoCandidates = [
    join(absDir, 'Contents', 'Resources', 'build-info.json'),
    join(absDir, 'resources', 'build-info.json'),
    join(absDir, 'build-info.json'),
  ];
  const buildInfoPath = buildInfoCandidates.find((p) => existsSync(p));
  if (!buildInfoPath) {
    if (strictArtifactRequested) {
      errors.push('缺少强制构建元数据 build-info.json');
    }
  } else {
    let info = null;
    try {
      info = JSON.parse(await readFile(buildInfoPath, 'utf8'));
    } catch (err) {
      errors.push(`build-info.json 解析失败：${err?.message ?? err}`);
    }
    if (info && typeof info === 'object') {
      if (expectedVersion && info.version !== expectedVersion) {
        errors.push(`build-info.json 版本不匹配：期望 ${expectedVersion}，实际 ${info.version}`);
      }
      if (expectedSourceDigest && info.sourceDigest !== expectedSourceDigest) {
        errors.push('build-info.json sourceDigest 与当前核心源码不一致');
      }
      if (expectedWindowsSourceDigest && info.windowsSourceDigest !== expectedWindowsSourceDigest) {
        errors.push('build-info.json windowsSourceDigest 与当前 Windows 源码不一致');
      }
      if (expectedArch) {
        if (typeof info.arch !== 'string' || !info.arch.trim()) {
          errors.push(`build-info.json 缺少必需架构字段 arch（期望 ${expectedArch}）`);
        } else if (info.arch !== expectedArch) {
          errors.push(`build-info.json 架构不匹配：期望 ${expectedArch}，实际 ${info.arch}`);
        }
      }
      if (info.scriptManifest && typeof info.scriptManifest === 'object' && !Array.isArray(info.scriptManifest)) {
        const distPrefix =
          inferredPlatform === 'darwin'
            ? 'Contents/Resources/core/dist/'
            : inferredPlatform === 'win32'
              ? 'resources/core/dist/'
              : null;
        if (distPrefix) {
          const expectedDistFiles = new Set();
          for (const [relScript, expectedSha] of Object.entries(info.scriptManifest)) {
            const fullRel = `${distPrefix}${relScript.replaceAll('\\', '/')}`;
            expectedDistFiles.add(fullRel);
            const size = fileMap.get(fullRel);
            if (size === undefined || size <= 0) {
              errors.push(`脚本清单缺失或为空：${fullRel}`);
            } else if (typeof expectedSha !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha)) {
              errors.push(`脚本清单摘要格式无效：${fullRel}`);
            } else {
              const actualSha = createHash('sha256')
                .update(await readFile(join(absDir, fullRel)))
                .digest('hex');
              if (actualSha !== expectedSha.toLowerCase()) {
                errors.push(`脚本清单 SHA-256 不匹配：${fullRel}`);
              }
            }
          }
          for (const f of files) {
            if (f.rel.startsWith(distPrefix) && !expectedDistFiles.has(f.rel)) {
              errors.push(`产物 dist 存在未登记于 scriptManifest 的多余文件：${f.rel}`);
            }
          }
        }
      } else if (strictArtifactRequested && inferredPlatform) {
        errors.push('build-info.json 缺少有效的 scriptManifest');
      }
    }
  }

  if (inferredPlatform === 'darwin' && expectedArch) {
    const macMachoTargets = [
      { rel: 'Contents/MacOS/GravityBox', label: 'macOS 主程序二进制' },
      { rel: 'Contents/Resources/runtime/node', label: 'macOS 内置 Node 运行时' },
    ];
    for (const target of macMachoTargets) {
      const binAbs = join(absDir, target.rel);
      if (!existsSync(binAbs)) {
        errors.push(`缺少 ${target.label}（${target.rel}），无法核验架构 ${expectedArch}`);
      } else if (process.platform === 'darwin') {
        try {
          const lipoOut = execFileSync('/usr/bin/lipo', ['-archs', binAbs], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          const archs = lipoOut.trim().split(/\s+/).filter(Boolean);
          if (archs.length !== 1 || archs[0] !== expectedArch) {
            errors.push(
              `${target.label}（${target.rel}）架构不匹配：期望单一 ${expectedArch}，实际 ${archs.join(', ') || '<empty>'}`,
            );
          }
        } catch (e) {
          errors.push(`${target.label}（${target.rel}）lipo 架构检查失败：${e.message}`);
        }
      }
    }
  } else if (inferredPlatform === 'win32' && expectedArch === 'x64') {
    for (const peRel of ['GravityBox.exe', 'resources/gravitybox-win-helper.exe', 'resources/runtime/node.exe']) {
      const peAbs = join(absDir, peRel);
      if (!existsSync(peAbs)) continue;
      try {
        await assertPeX64(peAbs, peRel);
      } catch (err) {
        errors.push(err?.message ?? String(err));
      }
    }
  }

  if (Number.isFinite(baselineBytes) && baselineBytes > 0) {
    const ratio = (totalBytes - baselineBytes) / baselineBytes;
    if (ratio > 0.15) {
      warnings.push(
        `包体体积较基准增长 ${(ratio * 100).toFixed(1)}%（${(totalBytes / 1048576).toFixed(1)} MiB vs ${(baselineBytes / 1048576).toFixed(1)} MiB），请核对是否误打入大体积资产`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    fileCount: files.length,
    totalBytes,
    privacyScanned: privacy.scannedCount,
    errors,
    warnings,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const target = argv.find((a) => !a.startsWith('-'));
  if (!target) {
    console.error(
      '用法：node tools/gate/artifact-forensics.mjs <unpacked-app-or-dir> [--platform darwin|win32] [--arch arm64|x64] [--version X.Y.Z] [--source-digest <hex>] [--windows-source-digest <hex>]',
    );
    process.exit(1);
  }
  const flagValue = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null;
  };
  const expectedPlatform = flagValue('--platform');
  const expectedArch = flagValue('--arch');
  const expectedVersion = flagValue('--version');
  const expectedSourceDigest = flagValue('--source-digest');
  const expectedWindowsSourceDigest = flagValue('--windows-source-digest');
  const res = await auditPackagedArtifact(target, {
    expectedPlatform,
    expectedArch,
    expectedVersion,
    expectedSourceDigest,
    expectedWindowsSourceDigest,
  });
  for (const w of res.warnings) process.stdout.write(`⚠️  [forensics] ${w}\n`);
  if (!res.ok) {
    process.stderr.write(`❌ [forensics] 分发产物取证未通过（${res.errors.length} 项）：\n`);
    for (const e of res.errors) process.stderr.write(`  • ${e}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `✅ [forensics] 产物取证通过（files=${res.fileCount}, size=${(res.totalBytes / 1048576).toFixed(2)} MiB, privacyScanned=${res.privacyScanned}）\n`,
  );
}

if (isDirectEntry(import.meta.url)) {
  main().catch((err) => {
    console.error(`[forensics] ${err?.message ?? err}`);
    process.exitCode = 1;
  });
}
