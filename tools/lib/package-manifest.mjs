import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseSha256Sidecar } from '../release-integrity.mjs';
import { isDirectEntry, SHA256_HEX_RE } from './common.mjs';

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function normalizeVersion(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^v/, '');
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(`版本号必须为严格的 X.Y.Z 正式版本格式：${String(raw)}`);
  }
  return cleaned;
}

export function compareSemver(a, b) {
  const pa = normalizeVersion(a).split('.').map(Number);
  const pb = normalizeVersion(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function normalizeSha256(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!SHA256_HEX_RE.test(cleaned)) {
    throw new Error(`SHA-256 必须为 64 位十六进制摘要：${String(raw)}`);
  }
  return cleaned;
}

export function cliFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  const next = argv[idx + 1];
  if (!next || next.startsWith('--')) {
    throw new Error(`参数 ${flag} 缺少值`);
  }
  return next;
}

function extractNormalizedVersion(extractExistingVersion, content) {
  try {
    const raw = extractExistingVersion(content);
    return typeof raw === 'string' ? normalizeVersion(raw) : null;
  } catch {
    return null;
  }
}

/** Render a package manifest from template, version, and SHA-256, running an optional format validator. */
export function renderPackageManifest({ template, version, sha256, manifestLabel, validateRendered = null }) {
  const normalizedVersion = normalizeVersion(version);
  const normalizedSha256 = normalizeSha256(sha256);
  const source = String(template ?? '');
  if (!source.includes('{{VERSION}}') || !source.includes('{{SHA256}}')) {
    throw new Error(`${manifestLabel} 模板缺少 {{VERSION}} 或 {{SHA256}} 占位符`);
  }
  const rendered = source.replaceAll('{{VERSION}}', normalizedVersion).replaceAll('{{SHA256}}', normalizedSha256);
  if (/\{\{[A-Z0-9_]+\}\}/.test(rendered)) {
    throw new Error(`${manifestLabel} 渲染后仍存在未替换的占位符`);
  }
  if (validateRendered) {
    validateRendered(rendered, { version: normalizedVersion, sha256: normalizedSha256 });
  }
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

/**
 * Resolve release version and asset SHA-256 from explicit flags, release manifest JSON,
 * and `.sha256` sidecar files, cross-checking all provided sources.
 */
export async function resolvePackageReleaseInputs(
  config,
  {
    projectRoot = config.defaultProjectRoot,
    version: explicitVersion = null,
    sha256: explicitSha256 = null,
    manifestPath = null,
    sidecarPath = null,
    allowVersionMismatch = false,
  } = {},
) {
  const pkg = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8'));
  const pkgVersion = normalizeVersion(pkg.version);

  let manifest = null;
  let manifestAsset = null;
  const defaultManifestPath = join(projectRoot, '成品', config.manifestFileName);
  const resolvedManifestPath = manifestPath
    ? resolve(manifestPath)
    : !explicitSha256 && !sidecarPath && existsSync(defaultManifestPath)
      ? defaultManifestPath
      : null;
  if (resolvedManifestPath) {
    manifest = JSON.parse(await readFile(resolvedManifestPath, 'utf8'));
    manifestAsset = config.getManifestAsset(manifest);
    if (manifest?.schema !== 1 || typeof manifest?.version !== 'string' || typeof manifestAsset?.sha256 !== 'string') {
      throw new Error(`${config.manifestFileName} 格式无效：${resolvedManifestPath}`);
    }
  }

  const version = explicitVersion
    ? normalizeVersion(explicitVersion)
    : manifest
      ? normalizeVersion(manifest.version)
      : pkgVersion;

  if (manifest && normalizeVersion(manifest.version) !== version) {
    throw new Error(`版本号不匹配：传入 ${version}，但 manifest 记录为 ${manifest.version}`);
  }
  if (!allowVersionMismatch && version !== pkgVersion) {
    throw new Error(
      `版本号 ${version} 与 package.json (${pkgVersion}) 不一致；如需生成历史版本请传入 --allow-version-mismatch`,
    );
  }

  const expectedAssetName = config.formatAssetName(version);
  if (manifestAsset?.name && manifestAsset.name !== expectedAssetName) {
    throw new Error(
      `${config.manifestFileName} 记录的 ${config.assetLabel} 文件名不符：期望 ${expectedAssetName}，实际 ${manifestAsset.name}`,
    );
  }

  const defaultSidecarPath = join(projectRoot, '成品', `${expectedAssetName}.sha256`);
  const resolvedSidecarPath = sidecarPath
    ? resolve(sidecarPath)
    : !explicitSha256 && existsSync(defaultSidecarPath)
      ? defaultSidecarPath
      : null;

  let sidecarHash = null;
  if (resolvedSidecarPath) {
    const parsed = parseSha256Sidecar(await readFile(resolvedSidecarPath, 'utf8'), expectedAssetName);
    sidecarHash = normalizeSha256(parsed.hash);
  }

  const manifestHash = manifest ? normalizeSha256(manifestAsset.sha256) : null;
  const flagHash = explicitSha256 ? normalizeSha256(explicitSha256) : null;

  const candidates = [
    ['--sha256', flagHash],
    [config.manifestFileName, manifestHash],
    [`${expectedAssetName}.sha256`, sidecarHash],
  ].filter(([, value]) => Boolean(value));

  if (candidates.length === 0) {
    throw new Error(config.formatMissingHashError(expectedAssetName));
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
    [config.assetNameKey]: expectedAssetName,
    sources: candidates.map(([label]) => label),
  };
}

/** Generate (or verify with `check: true`) a rendered package manifest file with downgrade guard and atomic write. */
export async function updatePackageManifest(
  config,
  {
    projectRoot = config.defaultProjectRoot,
    templatePath = join(projectRoot, config.defaultTemplateRel),
    outPath = join(projectRoot, config.defaultOutputRel),
    version = null,
    sha256 = null,
    manifestPath = null,
    sidecarPath = null,
    allowVersionMismatch = false,
    allowDowngrade = false,
    check = false,
  } = {},
) {
  const inputs = await resolvePackageReleaseInputs(config, {
    projectRoot,
    version,
    sha256,
    manifestPath,
    sidecarPath,
    allowVersionMismatch,
  });
  const template = await readFile(resolve(templatePath), 'utf8');
  const content = renderPackageManifest({
    template,
    version: inputs.version,
    sha256: inputs.sha256,
    manifestLabel: config.manifestLabel,
    validateRendered: config.validateRendered,
  });
  const resolvedOut = resolve(outPath);

  if (check) {
    if (!existsSync(resolvedOut)) {
      throw new Error(`--check 失败：${config.missingTargetLabel}不存在：${resolvedOut}`);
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
    const existingVersion = extractNormalizedVersion(config.extractExistingVersion, existing);
    if (existingVersion && compareSemver(inputs.version, existingVersion) < 0) {
      throw new Error(
        `拒绝将 ${config.manifestLabel} 从 v${existingVersion} 降级至 v${inputs.version}（如需强制回退请显式传入 --allow-downgrade）`,
      );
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

/** Run the CLI entrypoint for a package manifest updater configuration. */
export async function runPackageManifestCli(config, argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(config.helpLines.join('\n'));
    return;
  }

  const result = await updatePackageManifest(config, {
    projectRoot: config.defaultProjectRoot,
    version: cliFlagValue(argv, '--version'),
    sha256: cliFlagValue(argv, '--sha256'),
    manifestPath: cliFlagValue(argv, '--manifest'),
    sidecarPath: cliFlagValue(argv, '--sidecar'),
    templatePath: cliFlagValue(argv, '--template') ?? join(config.defaultProjectRoot, config.defaultTemplateRel),
    outPath: cliFlagValue(argv, '--out') ?? join(config.defaultProjectRoot, config.defaultOutputRel),
    allowVersionMismatch: argv.includes('--allow-version-mismatch'),
    allowDowngrade: argv.includes('--allow-downgrade'),
    check: argv.includes('--check'),
  });

  process.stdout.write(
    `${config.logPrefix} v${result.version} (${result.sha256.slice(0, 12)}…) -> ${result.outPath} (${result.changed ? 'updated' : 'up-to-date'}, sources=${result.sources.join('+')})\n`,
  );
}

/** Execute the package manifest CLI when invoked directly as the main module. */
export function runPackageManifestCliIfDirect(moduleUrl, config, argv = process.argv.slice(2)) {
  if (!isDirectEntry(moduleUrl)) return;
  runPackageManifestCli(config, argv).catch((error) => {
    process.stderr.write(`${config.logPrefix} 失败：${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
