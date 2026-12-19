import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseSha256Sidecar } from './release-integrity.mjs';

const root = resolve(import.meta.dirname, '..');
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export const DEFAULT_CASK_TEMPLATE_REL = 'tools/homebrew/Casks/gravitybox.rb.tmpl';
export const DEFAULT_CASK_OUTPUT_REL = 'build/homebrew/Casks/gravitybox.rb';

function normalizeVersion(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^v/, '');
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(`版本号必须为严格的 X.Y.Z 正式版本格式：${String(raw)}`);
  }
  return cleaned;
}

function compareSemver(a, b) {
  const pa = normalizeVersion(a).split('.').map(Number);
  const pb = normalizeVersion(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function extractCaskVersion(content) {
  const m = String(content ?? '').match(/^\s*version\s+"([^"]+)"/m);
  if (!m) return null;
  try { return normalizeVersion(m[1]); } catch { return null; }
}

function normalizeSha256(raw) {
  const cleaned = String(raw ?? '').trim().toLowerCase();
  if (!SHA256_RE.test(cleaned)) {
    throw new Error(`SHA-256 必须为 64 位十六进制摘要：${String(raw)}`);
  }
  return cleaned;
}

function cliFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  const next = argv[idx + 1];
  if (!next || next.startsWith('--')) {
    throw new Error(`参数 ${flag} 缺少值`);
  }
  return next;
}

/** Render a Homebrew Cask `.rb` file from template, version, and arm64 DMG sha256. */
export function renderHomebrewCask({ template, version, sha256 }) {
  const normalizedVersion = normalizeVersion(version);
  const normalizedSha256 = normalizeSha256(sha256);
  const source = String(template ?? '');
  if (!source.includes('{{VERSION}}') || !source.includes('{{SHA256}}')) {
    throw new Error('Homebrew Cask 模板缺少 {{VERSION}} 或 {{SHA256}} 占位符');
  }
  const rendered = source
    .replaceAll('{{VERSION}}', normalizedVersion)
    .replaceAll('{{SHA256}}', normalizedSha256);
  if (/\{\{[A-Z0-9_]+\}\}/.test(rendered)) {
    throw new Error('Homebrew Cask 渲染后仍存在未替换的占位符');
  }
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

/**
 * Resolve version and arm64 DMG SHA-256 from explicit flags, `release-manifest.json`,
 * or `GravityBox-<version>-arm64.dmg.sha256`. Cross-checks when multiple sources are given.
 */
export async function resolveCaskReleaseInputs({
  projectRoot = root,
  version: explicitVersion = null,
  sha256: explicitSha256 = null,
  manifestPath = null,
  sidecarPath = null,
  allowVersionMismatch = false,
} = {}) {
  const pkg = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8'));
  const pkgVersion = normalizeVersion(pkg.version);

  let manifest = null;
  const defaultManifestPath = join(projectRoot, '成品', 'release-manifest.json');
  const resolvedManifestPath = manifestPath
    ? resolve(manifestPath)
    : (!explicitSha256 && !sidecarPath && existsSync(defaultManifestPath) ? defaultManifestPath : null);
  if (resolvedManifestPath) {
    manifest = JSON.parse(await readFile(resolvedManifestPath, 'utf8'));
    if (manifest?.schema !== 1 || typeof manifest?.version !== 'string' || typeof manifest?.dmg?.sha256 !== 'string') {
      throw new Error(`release-manifest.json 格式无效：${resolvedManifestPath}`);
    }
  }

  let version = explicitVersion
    ? normalizeVersion(explicitVersion)
    : manifest
      ? normalizeVersion(manifest.version)
      : pkgVersion;

  if (manifest && normalizeVersion(manifest.version) !== version) {
    throw new Error(`版本号不匹配：传入 ${version}，但 manifest 记录为 ${manifest.version}`);
  }
  if (!allowVersionMismatch && version !== pkgVersion) {
    throw new Error(`版本号 ${version} 与 package.json (${pkgVersion}) 不一致；如需生成历史版本请传入 --allow-version-mismatch`);
  }

  const expectedDmgName = `GravityBox-${version}-arm64.dmg`;
  if (manifest?.dmg?.name && manifest.dmg.name !== expectedDmgName) {
    throw new Error(`release-manifest.json 记录的 DMG 文件名不符：期望 ${expectedDmgName}，实际 ${manifest.dmg.name}`);
  }

  const defaultSidecarPath = join(projectRoot, '成品', `${expectedDmgName}.sha256`);
  const resolvedSidecarPath = sidecarPath
    ? resolve(sidecarPath)
    : (!explicitSha256 && existsSync(defaultSidecarPath) ? defaultSidecarPath : null);

  let sidecarHash = null;
  if (resolvedSidecarPath) {
    const parsed = parseSha256Sidecar(await readFile(resolvedSidecarPath, 'utf8'), expectedDmgName);
    sidecarHash = normalizeSha256(parsed.hash);
  }

  const manifestHash = manifest ? normalizeSha256(manifest.dmg.sha256) : null;
  const flagHash = explicitSha256 ? normalizeSha256(explicitSha256) : null;

  const candidates = [
    ['--sha256', flagHash],
    ['release-manifest.json', manifestHash],
    [`${expectedDmgName}.sha256`, sidecarHash],
  ].filter(([, value]) => Boolean(value));

  if (candidates.length === 0) {
    throw new Error(
      `未能解析 ${expectedDmgName} 的 SHA-256：请先打包生成 成品/${expectedDmgName}.sha256 / 成品/release-manifest.json，或显式传入 --sidecar / --manifest / --sha256`
    );
  }

  const [, canonicalHash] = candidates[0];
  for (const [label, hash] of candidates.slice(1)) {
    if (hash !== canonicalHash) {
      throw new Error(`SHA-256 交叉校验不一致：${candidates[0][0]}=${canonicalHash}，但 ${label}=${hash}`);
    }
  }

  return {
    version,
    sha256: canonicalHash,
    dmgName: expectedDmgName,
    sources: candidates.map(([label]) => label),
  };
}

/** Generate (or verify with `check: true`) a rendered Homebrew Cask file. */
export async function updateHomebrewCask({
  projectRoot = root,
  templatePath = join(projectRoot, DEFAULT_CASK_TEMPLATE_REL),
  outPath = join(projectRoot, DEFAULT_CASK_OUTPUT_REL),
  version = null,
  sha256 = null,
  manifestPath = null,
  sidecarPath = null,
  allowVersionMismatch = false,
  allowDowngrade = false,
  check = false,
} = {}) {
  const inputs = await resolveCaskReleaseInputs({
    projectRoot,
    version,
    sha256,
    manifestPath,
    sidecarPath,
    allowVersionMismatch,
  });
  const template = await readFile(resolve(templatePath), 'utf8');
  const content = renderHomebrewCask({
    template,
    version: inputs.version,
    sha256: inputs.sha256,
  });
  const resolvedOut = resolve(outPath);

  if (check) {
    if (!existsSync(resolvedOut)) {
      throw new Error(`--check 失败：目标 Cask 文件不存在：${resolvedOut}`);
    }
    const existing = await readFile(resolvedOut, 'utf8');
    if (existing !== content) {
      throw new Error(`--check 失败：${resolvedOut} 内容与 v${inputs.version} (${inputs.sha256.slice(0, 12)}…) 不一致`);
    }
    return { ...inputs, outPath: resolvedOut, changed: false, content };
  }

  await mkdir(dirname(resolvedOut), { recursive: true });
  const existing = existsSync(resolvedOut) ? await readFile(resolvedOut, 'utf8') : null;
  if (existing !== null && !allowDowngrade) {
    const existingVersion = extractCaskVersion(existing);
    if (existingVersion && compareSemver(inputs.version, existingVersion) < 0) {
      throw new Error(`拒绝将 Homebrew Cask 从 v${existingVersion} 降级至 v${inputs.version}（如需强制回退请显式传入 --allow-downgrade）`);
    }
  }
  const changed = existing !== content;
  if (changed) {
    const tmpPath = `${resolvedOut}.tmp-${process.pid}-${Date.now()}`;
    try {
      await writeFile(tmpPath, content, 'utf8');
      await rename(tmpPath, resolvedOut);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
  }
  return { ...inputs, outPath: resolvedOut, changed, content };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      [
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
      ].join('\n')
    );
    return;
  }

  const result = await updateHomebrewCask({
    projectRoot: root,
    version: cliFlagValue(argv, '--version'),
    sha256: cliFlagValue(argv, '--sha256'),
    manifestPath: cliFlagValue(argv, '--manifest'),
    sidecarPath: cliFlagValue(argv, '--sidecar'),
    templatePath: cliFlagValue(argv, '--template') ?? join(root, DEFAULT_CASK_TEMPLATE_REL),
    outPath: cliFlagValue(argv, '--out') ?? join(root, DEFAULT_CASK_OUTPUT_REL),
    allowVersionMismatch: argv.includes('--allow-version-mismatch'),
    allowDowngrade: argv.includes('--allow-downgrade'),
    check: argv.includes('--check'),
  });

  process.stdout.write(
    `[homebrew-cask] v${result.version} (${result.sha256.slice(0, 12)}…) -> ${result.outPath} (${result.changed ? 'updated' : 'up-to-date'}, sources=${result.sources.join('+')})\n`
  );
}

const isMain =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]).toLowerCase() === resolve(import.meta.filename).toLowerCase();

if (isMain) {
  main().catch(error => {
    process.stderr.write(`[homebrew-cask] 失败：${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
