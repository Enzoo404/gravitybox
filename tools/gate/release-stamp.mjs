import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  checkReleaseConsistency,
  collectReleaseArtifacts,
  renderReleaseConsistency,
  sourceDigest,
  vendorEvidence,
  windowsSourceDigest,
} from '../release-integrity.mjs';
import { describeValidationScope, recordedScopeFields, VALIDATION_SCOPE_TARGETED } from '../release-scope.mjs';
import { resolveVerifiedWinBinaryHashes, verifiedReleasePath } from './paths.mjs';

/**
 * B05-11 强契约：macOS 必须在写入 `.cache/gate/verified-release.json` 之前先执行一致性校验（尤其是 `--strict`）；
 * strict 失败时立刻抛错中止，绝不写入或刷新旧验证凭证。
 */
export async function finalizeReleaseStamp({
  root,
  version,
  initialDigest,
  initialWinDigest,
  strict,
  scope,
  nativeUiTypechecked = false,
  installedApp = '/Applications/GravityBox.app',
}) {
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';

  const digest = await sourceDigest(root);
  if (digest !== initialDigest) throw new Error('验证期间源码发生变化，请重新检查');
  const winDigest = isWin ? await windowsSourceDigest(root) : null;
  if (isWin && winDigest !== initialWinDigest) throw new Error('验证期间 Windows 源码发生变化，请重新检查');

  const verifiedPath = verifiedReleasePath(root);
  await mkdir(join(root, '.cache', 'gate'), { recursive: true });
  const tempVerifiedPath = join(root, '.cache', 'gate', `verified-release.${process.pid}.tmp`);

  let verifiedPayload;
  if (isWin) {
    const { winHelperSha256, desktopBinarySha256 } = await resolveVerifiedWinBinaryHashes(root, winDigest);
    verifiedPayload = {
      platform: 'win32',
      arch: 'x64',
      digest,
      windowsDigest: winDigest,
      vendorEvidence: await vendorEvidence(root),
      artifacts: await collectReleaseArtifacts(root),
      winHelperSha256,
      desktopBinarySha256,
      stage: 'build_verified',
      manualAcceptanceVerified: false,
      strictConsistency: false,
      at: new Date().toISOString(),
      version,
      ...recordedScopeFields(scope),
    };
  } else if (isMac) {
    verifiedPayload = {
      digest,
      vendorEvidence: await vendorEvidence(root),
      artifacts: await collectReleaseArtifacts(root),
      nativeBinarySha256: createHash('sha256')
        .update(await readFile(join(root, '.cache/GravityBox-native-verified')))
        .digest('hex'),
      stage: strict ? 'final_verified' : 'build_verified',
      manualAcceptanceVerified: Boolean(strict),
      strictConsistency: strict,
      at: new Date().toISOString(),
      version,
      // gate release 仅含 swift-ui-typecheck（静态类型检查），不包含运行时 AppKit UI 套件；需独立运行 npm run test:native-ui
      nativeUi: {
        included: false,
        typechecked: Boolean(nativeUiTypechecked),
        command: 'npm run test:native-ui',
      },
      ...recordedScopeFields(scope),
    };
  } else {
    verifiedPayload = {
      platform: process.platform,
      arch: process.arch,
      digest,
      vendorEvidence: await vendorEvidence(root),
      artifacts: await collectReleaseArtifacts(root),
      stage: 'build_verified',
      manualAcceptanceVerified: false,
      strictConsistency: false,
      at: new Date().toISOString(),
      version,
      ...recordedScopeFields(scope),
    };
  }

  if (isMac) {
    const release = await checkReleaseConsistency({ root, digest, strict, installedApp });
    for (const line of renderReleaseConsistency(release)) process.stdout.write(`${line}\n`);
    if (strict && release.warnings.length) {
      throw new Error(`发布一致性检查未通过（--strict，${release.warnings.length} 项警告），已拒绝写入或刷新验证凭证`);
    }
  } else if (isWin) {
    process.stdout.write('[gate] Windows 平台跳过 macOS DMG 发布一致性检查（manualAcceptanceVerified=false）\n');
  } else {
    process.stdout.write(
      `[gate] ${process.platform} 平台跳过 macOS DMG 发布一致性检查（manualAcceptanceVerified=false）\n`,
    );
  }

  await writeFile(tempVerifiedPath, `${JSON.stringify(verifiedPayload, null, 2)}\n`, 'utf8');
  await rename(tempVerifiedPath, verifiedPath);
  if (scope.mode === VALIDATION_SCOPE_TARGETED) {
    process.stdout.write(
      `[gate] 发布通过仅覆盖 ${scope.targetAppVersions.join('、')}；${scope.historicalUnverified.join('、') || '无历史版本'} 本轮未验证，不得宣称通过。\n`,
    );
  }
  return { digest, winDigest, verifiedPath, scopeDesc: describeValidationScope(scope) };
}
