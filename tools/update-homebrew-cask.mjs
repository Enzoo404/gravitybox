import { fileURLToPath } from 'node:url';
import {
  renderPackageManifest,
  resolvePackageReleaseInputs,
  runPackageManifestCliIfDirect,
  updatePackageManifest,
} from './lib/package-manifest.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export const DEFAULT_CASK_TEMPLATE_REL = 'tools/homebrew/Casks/gravitybox.rb.tmpl';
export const DEFAULT_CASK_OUTPUT_REL = 'build/homebrew/Casks/gravitybox.rb';

const CASK_CONFIG = {
  defaultProjectRoot: root,
  defaultTemplateRel: DEFAULT_CASK_TEMPLATE_REL,
  defaultOutputRel: DEFAULT_CASK_OUTPUT_REL,
  manifestLabel: 'Homebrew Cask',
  missingTargetLabel: '目标 Cask 文件',
  manifestFileName: 'release-manifest.json',
  assetLabel: 'DMG',
  assetNameKey: 'dmgName',
  logPrefix: '[homebrew-cask]',
  formatAssetName: (version) => `GravityBox-${version}-arm64.dmg`,
  getManifestAsset: (manifest) => manifest?.dmg,
  extractExistingVersion: (content) => String(content ?? '').match(/^\s*version\s+"([^"]+)"/m)?.[1] ?? null,
  formatMissingHashError: (dmgName) =>
    `未能解析 ${dmgName} 的 SHA-256：请先打包生成 成品/${dmgName}.sha256 / 成品/release-manifest.json，或显式传入 --sidecar / --manifest / --sha256`,
  helpLines: [
    '用法：node tools/update-homebrew-cask.mjs [选项]',
    '',
    '选项：',
    '  --version <X.Y.Z>          指定版本号（默认读取 release-manifest.json 或 package.json）',
    '  --sha256 <64-hex>          显式指定 arm64 DMG 的 SHA-256',
    '  --manifest <path>          指定 release-manifest.json 路径',
    '  --sidecar <path>           指定 GravityBox-<ver>-arm64.dmg.sha256 路径',
    '  --template <path>          自定义模板路径（默认 tools/homebrew/Casks/gravitybox.rb.tmpl）',
    '  --out <path>               输出路径（默认 build/homebrew/Casks/gravitybox.rb）',
    '  --check                    仅校验目标文件是否与当前版本/哈希一致，不写入',
    '  --allow-version-mismatch   允许与当前 package.json 版本不同（供历史/CI 同步）',
    '',
  ],
};

/** Render a Homebrew Cask `.rb` file from template, version, and arm64 DMG sha256. */
export function renderHomebrewCask({ template, version, sha256 }) {
  return renderPackageManifest({
    template,
    version,
    sha256,
    manifestLabel: CASK_CONFIG.manifestLabel,
  });
}

/**
 * Resolve version and arm64 DMG SHA-256 from explicit flags, `release-manifest.json`,
 * or `GravityBox-<version>-arm64.dmg.sha256`. Cross-checks when multiple sources are given.
 */
export async function resolveCaskReleaseInputs(options = {}) {
  return resolvePackageReleaseInputs(CASK_CONFIG, options);
}

/** Generate (or verify with `check: true`) a rendered Homebrew Cask file. */
export async function updateHomebrewCask(options = {}) {
  return updatePackageManifest(CASK_CONFIG, options);
}

runPackageManifestCliIfDirect(import.meta.url, CASK_CONFIG);
