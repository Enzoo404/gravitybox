import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { scanDirectoryForPrivacy } from '../check-privacy.mjs';
import { isDirectEntry } from '../lib/common.mjs';

const FORBIDDEN_PACKAGED_RE = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|.*\.map|.*\.pdb|vendor|screenshots|__tests__)(?:\/|$)/i;

async function walkPackagedTree(rootDir) {
  const files = [];
  let totalBytes = 0;

  async function walk(rel) {
    const abs = rel ? join(rootDir, rel) : rootDir;
    const entries = await readdir(abs, { withFileTypes: true });
    for (const entry of entries) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const nextAbs = join(rootDir, nextRel);
      if (entry.isDirectory()) {
        await walk(nextRel);
      } else if (entry.isFile()) {
        const st = await stat(nextAbs);
        totalBytes += st.size;
        files.push({ rel: nextRel.replaceAll('\\', '/'), bytes: st.size });
      }
    }
  }

  await walk('');
  return { files, totalBytes };
}

/**
 * 打包产物深度取证门禁：
 * 1) 递归审计解包目录树，阻断 .DS_Store / Thumbs.db / *.map / *.pdb / vendor / screenshots 污染；
 * 2) 对成品内部文本执行 includeBuildOutputs=true 隐私复检；
 * 3) macOS .app 核验 Mach-O 架构与 build-info.json 一致性；
 * 4) 包体体积软预算提醒（对比基准增长 >15% 给出告警提示）。
 */
export async function auditPackagedArtifact(
  targetDir,
  { expectedVersion = null, expectedSourceDigest = null, baselineBytes = null, expectedArch = null } = {},
) {
  const absDir = resolve(targetDir);
  if (!existsSync(absDir)) {
    throw new Error(`产物取证目录不存在：${absDir}`);
  }

  const errors = [];
  const warnings = [];
  const { files, totalBytes } = await walkPackagedTree(absDir);

  for (const f of files) {
    if (FORBIDDEN_PACKAGED_RE.test(f.rel)) {
      errors.push(`产物包含禁止随包分发的污染文件：${f.rel}`);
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

  // 若为 macOS .app 或 Windows 便携目录，核验 build-info.json 版本与源码摘要一致性
  const buildInfoCandidates = [
    join(absDir, 'Contents', 'Resources', 'build-info.json'),
    join(absDir, 'resources', 'build-info.json'),
    join(absDir, 'build-info.json'),
  ];
  const buildInfoPath = buildInfoCandidates.find((p) => existsSync(p));
  if (buildInfoPath) {
    const info = JSON.parse(await readFile(buildInfoPath, 'utf8'));
    if (expectedVersion && info.version !== expectedVersion) {
      errors.push(`build-info.json 版本不匹配：期望 ${expectedVersion}，实际 ${info.version}`);
    }
    const actualDigest = info.sourceDigest ?? info.windowsSourceDigest;
    if (expectedSourceDigest && actualDigest !== expectedSourceDigest) {
      errors.push('build-info.json sourceDigest 与当前源码不一致');
    }
  }

  const macBin = join(absDir, 'Contents', 'MacOS', 'GravityBox');
  if (process.platform === 'darwin' && expectedArch && existsSync(macBin)) {
    try {
      const lipoOut = execFileSync('/usr/bin/lipo', ['-info', macBin], { encoding: 'utf8' });
      if (!lipoOut.includes(expectedArch)) {
        errors.push(`macOS 原生二进制架构不匹配：期望 ${expectedArch}，实际 ${lipoOut.trim()}`);
      }
    } catch (e) {
      errors.push(`lipo 架构检查失败：${e.message}`);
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
    console.error('用法：node tools/gate/artifact-forensics.mjs <unpacked-app-or-dir> [--arch arm64] [--version X.Y.Z] [--source-digest <hex>]');
    process.exit(1);
  }
  const flagValue = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null;
  };
  const expectedArch = flagValue('--arch');
  const expectedVersion = flagValue('--version');
  const expectedSourceDigest = flagValue('--source-digest');
  const res = await auditPackagedArtifact(target, { expectedArch, expectedVersion, expectedSourceDigest });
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
