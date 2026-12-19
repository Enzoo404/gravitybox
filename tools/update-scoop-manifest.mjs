import { fileURLToPath } from 'node:url';
import {
  renderPackageManifest,
  resolvePackageReleaseInputs,
  runPackageManifestCliIfDirect,
  updatePackageManifest,
} from './lib/package-manifest.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export const DEFAULT_SCOOP_TEMPLATE_REL = 'tools/scoop/gravitybox.json.tmpl';
export const DEFAULT_SCOOP_OUTPUT_REL = 'build/scoop/gravitybox.json';

const SCOOP_CONFIG = {
  defaultProjectRoot: root,
  defaultTemplateRel: DEFAULT_SCOOP_TEMPLATE_REL,
  defaultOutputRel: DEFAULT_SCOOP_OUTPUT_REL,
  manifestLabel: 'Scoop manifest',
  missingTargetLabel: '目标 Scoop manifest',
  manifestFileName: 'release-manifest-win.json',
  assetLabel: 'ZIP',
  assetNameKey: 'zipName',
  logPrefix: '[scoop-manifest]',
  formatAssetName: (version) => `GravityBox-${version}-win-x64.zip`,
  getManifestAsset: (manifest) => manifest?.assets?.zip,
  validateRendered(rendered, { version, sha256 }) {
    const parsed = JSON.parse(rendered);
    if (parsed?.version !== version || parsed?.architecture?.['64bit']?.hash !== sha256) {
      throw new Error('Scoop manifest JSON 结构校验失败');
    }
  },
  extractExistingVersion(content) {
    try {
      const parsed = JSON.parse(String(content ?? ''));
      return typeof parsed?.version === 'string' ? parsed.version : null;
    } catch {
      return null;
    }
  },
  formatMissingHashError: (zipName) =>
    `未能解析 ${zipName} 的 SHA-256：请先打包生成 成品/${zipName}.sha256 / release-manifest-win.json，或显式传入 --manifest / --sidecar / --sha256`,
  helpLines: [
    '用法：node tools/update-scoop-manifest.mjs [选项]',
    '',
    '选项：',
    '  --version <X.Y.Z>          指定版本号（默认读取 release-manifest-win.json 或 package.json）',
    '  --sha256 <64-hex>          显式指定 win-x64 便携 ZIP 的 SHA-256',
    '  --manifest <path>          指定 release-manifest-win.json 路径（参与交叉校验）',
    '  --sidecar <path>           指定 GravityBox-<ver>-win-x64.zip.sha256 路径',
    '  --template <path>          自定义模板路径（默认 tools/scoop/gravitybox.json.tmpl）',
    '  --out <path>               输出路径（默认 build/scoop/gravitybox.json）',
    '  --check                    仅校验目标文件是否与当前版本/哈希一致，不写入',
    '  --allow-version-mismatch   允许与当前 package.json 版本不同',
    '',
  ],
};

/** Render and JSON-validate a Scoop manifest from template, version, and win-x64 portable ZIP sha256. */
export function renderScoopManifest({ template, version, sha256 }) {
  return renderPackageManifest({
    template,
    version,
    sha256,
    manifestLabel: SCOOP_CONFIG.manifestLabel,
    validateRendered: SCOOP_CONFIG.validateRendered,
  });
}

/** Resolve version and portable ZIP SHA-256 from explicit flags, `release-manifest-win.json`, or `GravityBox-<ver>-win-x64.zip.sha256`. */
export async function resolveScoopReleaseInputs(options = {}) {
  return resolvePackageReleaseInputs(SCOOP_CONFIG, options);
}

/** Generate (or verify with `check: true`) a rendered Scoop manifest JSON file. */
export async function updateScoopManifest(options = {}) {
  return updatePackageManifest(SCOOP_CONFIG, options);
}

runPackageManifestCliIfDirect(import.meta.url, SCOOP_CONFIG);
