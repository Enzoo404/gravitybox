import { tmpdir } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fileSha256, parseSha256Sidecar, sourceDigest, verifySha256Sidecar, windowsSourceDigest } from './release-integrity.mjs';
import {
  assetSnapshot,
  REQUIRED_RELEASE_CI_JOBS,
  REQUIRED_RELEASE_CI_WORKFLOWS,
  TRUSTED_RELEASE_CI_EVENTS,
  validateDraftReleaseNotes,
  verifyArtifactProvenanceAttestations,
  verifyDualPlatformCiSuccess,
} from './release-publish-checks.mjs';

export {
  assetSnapshot,
  REQUIRED_RELEASE_CI_JOBS,
  REQUIRED_RELEASE_CI_WORKFLOWS,
  TRUSTED_RELEASE_CI_EVENTS,
  validateDraftReleaseNotes,
  verifyArtifactProvenanceAttestations,
  verifyDualPlatformCiSuccess,
};

const run = promisify(execFile);

async function fileExists(path) {
  try { await access(path); return true; } catch { return false; }
}

export function validateVersion(tag, pkg, lock) {
  if (tag !== tag.trim() || !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) throw Error('需要 vX.Y.Z 正式版本标签');
  const version = tag.slice(1), parts = version.split('.').map(Number);
  if (parts.some(n => !Number.isSafeInteger(n)) || parts[1] > 99 || parts[2] > 99 || !Number.isSafeInteger(parts[0] * 10000 + parts[1] * 100 + parts[2])) throw Error('版本超出当前 macOS build 编号支持范围');
  if (pkg.version !== version || lock.version !== version || lock.packages?.['']?.version !== version) throw Error('标签、package.json 与 package-lock.json 版本不一致');
  return version;
}

export function releaseAssetNames(version) {
  const dmg = `GravityBox-${version}-arm64.dmg`;
  return [dmg, `${dmg}.sha256`, 'release-manifest.json'];
}

const WINDOWS_RELEASE_MANIFEST = 'release-manifest-win.json';

export function optionalReleaseAssetNames(version) {
  const zip = `GravityBox-${version}-win-x64.zip`;
  const installer = `GravityBox-${version}-win-x64-setup.exe`;
  return [zip, `${zip}.sha256`, installer, `${installer}.sha256`, WINDOWS_RELEASE_MANIFEST];
}

export function assertNewRelease(release) {
  if (release) throw Error('该版本已有 Release（含草稿），禁止重复构建或覆盖附件；请先核对已有草稿或使用新版本号');
}

// The tag endpoint only returns published releases. Drafts require the authenticated list API.
export async function findReleaseByTag(api, tag) {
  let found = null;
  for (let page = 1; page <= 100; page++) {
    const releases = await api(`releases?per_page=100&page=${page}`);
    if (!Array.isArray(releases)) throw Error('GitHub Release 列表响应无效');
    for (const release of releases) {
      if (release.tag_name !== tag) continue;
      if (found) throw Error('该标签对应多个 Release，需先人工核对');
      found = release;
    }
    if (releases.length < 100) return found;
  }
  throw Error('Release 列表超出查询上限，已中止而非假定版本不存在');
}

export function validateDraft(release, tag, { requireAllPlatforms = false } = {}) {
  if (!release || release.draft !== true || release.prerelease || release.tag_name !== tag || !Number.isSafeInteger(release.id)) throw Error('只允许发布指定标签的正式版本草稿；已公开版本不可重发');
  const version = tag.slice(1);
  const required = releaseAssetNames(version);
  const optional = optionalReleaseAssetNames(version);
  const allowed = new Set([...required, ...optional]);
  const assets = release.assets ?? [];
  const names = assets.map(a => a.name);
  const nameSet = new Set(names);
  const missingRequired = (requireAllPlatforms ? [...allowed] : required).some(name => !nameSet.has(name));
  const hasDuplicates = nameSet.size !== names.length;
  const hasUnexpected = names.some(name => !allowed.has(name));
  const hasOrphanSidecar = optional.some(name => name.endsWith('.sha256') && nameSet.has(name) && !nameSet.has(name.slice(0, -'.sha256'.length)));
  const winPackages = optional.filter(name => /\.(zip|exe)$/.test(name));
  const hasMissingOptionalSidecar = winPackages.some(name => nameSet.has(name) && !nameSet.has(`${name}.sha256`));
  if (missingRequired || hasDuplicates || hasUnexpected || hasOrphanSidecar || hasMissingOptionalSidecar || assets.some(a => a.state !== 'uploaded' || !(a.size > 0))) throw Error('草稿附件不完整、重复、缺少 sha256 校验文件或包含非预期文件');
  if (requireAllPlatforms && assets.some(a => !/^sha256:[0-9a-f]{64}$/.test(a.digest ?? ''))) {
    throw Error('草稿附件缺少有效的 SHA-256 摘要');
  }
  return release;
}

export function requireAcceptance(
  confirmed,
  expectedHash,
  expectedWinInstallerHash = '',
  { requireWindowsInstaller = false } = {},
) {
  if (confirmed !== 'true' || expectedHash?.length !== 64 || !/^[0-9a-f]{64}$/i.test(expectedHash)) throw Error('需要明确确认实际验收，并提供所验收 DMG 的完整 SHA-256');
  const trimmedWin = String(expectedWinInstallerHash ?? '').trim();
  if (requireWindowsInstaller && !/^[0-9a-f]{64}$/i.test(trimmedWin)) {
    throw Error('需要提供实机验收的 Windows 安装器 (-setup.exe) 完整 SHA-256');
  }
  if (trimmedWin && !/^[0-9a-f]{64}$/i.test(trimmedWin)) {
    throw Error('所提供的 Windows 安装器验收 SHA-256 格式无效（需为 64 位十六进制）');
  }
  return expectedHash.toLowerCase();
}

/**
 * 11-02: Materialize the exact clean git tree of `commit` into a temporary directory and recompute
 * both macOS/core `sourceDigest` and Windows `windowsSourceDigest`.
 */
export async function computeTagSourceDigests(root, commit) {
  const snapshotDir = await mkdtemp(join(tmpdir(), 'gravitybox-tag-tree-'));
  try {
    await new Promise((resolveDone, rejectDone) => {
      const archive = spawn('git', ['archive', '--format=tar', commit], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
      const extract = spawn('tar', ['-xf', '-', '-C', snapshotDir], { stdio: ['pipe', 'ignore', 'pipe'] });
      let archiveErr = '';
      let extractErr = '';
      archive.stderr.on('data', chunk => { archiveErr += String(chunk); });
      extract.stderr.on('data', chunk => { extractErr += String(chunk); });
      archive.stdout.pipe(extract.stdin);
      let archiveCode = null;
      let extractCode = null;
      const finish = () => {
        if (archiveCode === null || extractCode === null) return;
        if (archiveCode !== 0 || extractCode !== 0) {
          rejectDone(Error(`无法导出标签提交 ${commit.slice(0, 12)} 的干净源码快照：${(archiveErr || extractErr).trim() || `git=${archiveCode}, tar=${extractCode}`}`));
        } else {
          resolveDone();
        }
      };
      archive.on('error', rejectDone);
      extract.on('error', rejectDone);
      archive.on('close', code => { archiveCode = code ?? 1; finish(); });
      extract.on('close', code => { extractCode = code ?? 1; finish(); });
    });
    const macSourceDigest = await sourceDigest(snapshotDir);
    const winSourceDigest = await windowsSourceDigest(snapshotDir);
    return { sourceDigest: macSourceDigest, windowsDigest: winSourceDigest };
  } finally {
    await rm(snapshotDir, { recursive: true, force: true });
  }
}

// Only GitHub's API receives the token. HTTP/network/authentication failures never mean "no release".
export function githubClient(repository, token, fetchImpl = fetch) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !token) throw Error('缺少 GitHub 仓库或授权令牌');
  return async (path, { method = 'GET', body, allowMissing = false } = {}) => {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
    });
    if (response.status === 404 && allowMissing) return null;
    if (!response.ok) throw Error(`GitHub API ${method} ${path} 失败 (${response.status})`);
    return response.json();
  };
}

async function git(root, ...args) { return (await run('git', args, { cwd: root })).stdout.trim(); }

export async function releaseContext(root, tag, api, { requireHead = false } = {}) {
  validateVersion(tag, { version: tag.slice(1) }, { version: tag.slice(1), packages: { '': { version: tag.slice(1) } } });
  const commit = await git(root, 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`);
  if (requireHead && commit !== await git(root, 'rev-parse', 'HEAD')) throw Error('当前工作区不是标签对应的提交');
  if (requireHead && await git(root, 'status', '--porcelain')) throw Error('发布工作区存在未提交修改，已中止');
  const remote = await api(`commits/${encodeURIComponent(tag)}`);
  if (remote.sha !== commit) throw Error('远端标签提交发生变化，已中止');
  const pkg = JSON.parse(await git(root, 'show', `${commit}:package.json`));
  const lock = JSON.parse(await git(root, 'show', `${commit}:package-lock.json`));
  const version = validateVersion(tag, pkg, lock);
  if (requireHead) validateVersion(tag, JSON.parse(await readFile(join(root, 'package.json'))), JSON.parse(await readFile(join(root, 'package-lock.json'))));
  return { tag, commit, version };
}

export async function writeReleaseManifest(root, context) {
  const { version, commit, tag } = context;
  const stamp = JSON.parse(await readFile(join(root, '.cache/gate/verified-release.json')));
  const buildInfo = JSON.parse(await readFile(join(root, 'build/dmg-stage/GravityBox.app/Contents/Resources/build-info.json')));
  const digest = await sourceDigest(root);
  if (stamp.version !== version || stamp.digest !== digest || buildInfo.version !== version || buildInfo.sourceDigest !== digest) throw Error('包内版本、验证记录或源码摘要不一致，禁止生成发布清单');
  const dmgName = releaseAssetNames(version)[0];
  const { hash } = await verifySha256Sidecar(join(root, '成品', dmgName));
  const manifest = { schema: 1, tag, version, commit, sourceDigest: digest, dmg: { name: dmgName, sha256: hash }, signing: buildInfo.signing };
  await writeFile(join(root, '成品/release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

export async function verifyAcceptedFiles(
  directory,
  context,
  expectedHash,
  {
    expectedSourceDigests = null,
    requireWindowsSmoke = false,
    expectedWinInstallerHash = '',
    requireWinInstallerHash = false,
  } = {}
) {
  const [dmgName, sidecarName, manifestName] = releaseAssetNames(context.version);
  const manifest = JSON.parse(await readFile(join(directory, manifestName)));
  if (manifest.schema !== 1 || manifest.tag !== context.tag || manifest.version !== context.version || manifest.commit !== context.commit || !/^[0-9a-f]{64}$/.test(manifest.sourceDigest ?? '') || manifest.dmg?.name !== dmgName) throw Error('发布清单与版本标签或提交不一致');
  if (expectedSourceDigests && manifest.sourceDigest !== expectedSourceDigests.sourceDigest) {
    throw Error('发布清单 sourceDigest 与标签干净源码快照摘要不一致');
  }
  const sidecar = parseSha256Sidecar(await readFile(join(directory, sidecarName), 'utf8'), dmgName);
  const actual = await fileSha256(join(directory, dmgName));
  if (actual !== expectedHash || actual !== manifest.dmg.sha256 || actual !== sidecar.hash) throw Error('实际 DMG、校验文件、发布清单或人工验收的 SHA-256 不一致');
  const [zipName, , installerName] = optionalReleaseAssetNames(context.version);
  const present = {};
  for (const [role, name] of [['zip', zipName], ['installer', installerName]]) {
    const pkgPath = join(directory, name);
    const sidecarPath = `${pkgPath}.sha256`;
    const hasPkg = await fileExists(pkgPath);
    const hasSidecar = await fileExists(sidecarPath);
    if (hasSidecar && !hasPkg) throw Error(`缺少 ${name}，无法匹配其 sha256 校验文件`);
    if (hasPkg && !hasSidecar) throw Error(`缺少 ${name}.sha256 校验文件，禁止发布不可校验的 Windows 发行包`);
    if (hasPkg) present[role] = { name, sha256: (await verifySha256Sidecar(pkgPath, { sidecarPath })).hash };
  }
  const winManifestPath = join(directory, WINDOWS_RELEASE_MANIFEST);
  const hasWinManifest = await fileExists(winManifestPath);
  if (present.zip || present.installer || hasWinManifest) {
    if (!hasWinManifest) throw Error(`缺少 Windows 构建来源清单 ${WINDOWS_RELEASE_MANIFEST}`);
    const winManifest = JSON.parse(await readFile(winManifestPath, 'utf8'));
    if (winManifest?.schema !== 1 || winManifest.version !== context.version ||
        !/^[0-9a-f]{64}$/.test(winManifest.windowsDigest ?? '') || !present.zip) {
      throw Error('Windows 构建来源清单或附件格式无效');
    }
    if (winManifest.commit !== context.commit) throw Error('Windows 构建提交与标签提交不一致');
    if (expectedSourceDigests && winManifest.windowsDigest !== expectedSourceDigests.windowsDigest) {
      throw Error('Windows 构建来源清单 windowsDigest 与标签干净源码快照摘要不一致');
    }
    const hasSourceDigest = Object.prototype.hasOwnProperty.call(winManifest, 'sourceDigest');
    if (hasSourceDigest || requireWindowsSmoke) {
      if (!/^[0-9a-f]{64}$/.test(winManifest.sourceDigest ?? '')) {
        throw Error('Windows 构建来源清单缺少有效的 sourceDigest');
      }
      if (expectedSourceDigests && winManifest.sourceDigest !== expectedSourceDigests.sourceDigest) {
        throw Error('Windows 构建来源清单 sourceDigest 与标签干净源码快照摘要不一致');
      }
    }
    const smoke = winManifest.smokeTest;
    if (smoke && smoke.executed === false && (smoke.installerSmokePassed === true || smoke.zipSmokePassed === true || smoke.peArchVerified === true)) {
      throw Error('Windows 构建来源清单 smokeTest 状态自相矛盾（executed=false 却标记冒烟通过）');
    }
    if (requireWindowsSmoke) {
      if (winManifest.arch !== 'x64') {
        throw Error('Windows 构建来源清单架构必须为 x64');
      }
      if (!smoke || smoke.executed !== true || smoke.zipSmokePassed !== true || smoke.installerSmokePassed !== true) {
        throw Error('Windows 构建来源清单未记录完整的双包实运行冒烟通过证据（executed / zipSmokePassed / installerSmokePassed !== true）');
      }
      if (smoke.peArchVerified !== true) {
        throw Error('Windows 构建来源清单未记录 x64 PE 架构校验通过证据');
      }
      if (smoke.zipSha256 !== present.zip.sha256) {
        throw Error('Windows 构建来源清单 smokeTest.zipSha256 与实际 ZIP 附件不一致');
      }
      if (present.installer && smoke.installerSha256 !== present.installer.sha256) {
        throw Error('Windows 构建来源清单 smokeTest.installerSha256 与实际安装器附件不一致');
      }
    }
    for (const role of ['zip', 'installer']) {
      const expected = present[role];
      const recorded = winManifest.assets?.[role];
      if (expected ? recorded?.name !== expected.name || recorded.sha256 !== expected.sha256 : recorded !== undefined) {
        throw Error(`Windows 构建来源清单的 ${role} 与实际附件 SHA-256 不一致`);
      }
    }
  }
  const normalizedWinHash = String(expectedWinInstallerHash ?? '').trim().toLowerCase();
  if (requireWinInstallerHash && (!normalizedWinHash || !/^[0-9a-f]{64}$/.test(normalizedWinHash))) {
    throw Error('缺少实机验收的 Windows 安装器 SHA-256，禁止公开发布');
  }
  if (normalizedWinHash) {
    if (!present.installer || present.installer.sha256 !== normalizedWinHash) {
      throw Error('人工录入的 Windows 安装器 SHA-256 与实际附件不一致');
    }
  }
  return actual;
}

export function extractDraftPackageShas(draft, version) {
  const dmgName = releaseAssetNames(version)[0];
  const [zipName, , exeName] = optionalReleaseAssetNames(version);
  const assets = Array.isArray(draft?.assets) ? draft.assets : [];
  const readSha = (name) => {
    const item = assets.find((a) => a?.name === name);
    const m = /^sha256:([0-9a-f]{64})$/.exec(String(item?.digest ?? ''));
    if (!m) throw Error(`草稿缺少附件或有效 SHA-256 摘要：${name}`);
    return m[1];
  };
  return {
    dmg: readSha(dmgName),
    zip: readSha(zipName),
    exe: readSha(exeName),
  };
}

async function verifyDraftAssetDigests(draft, directory) {
  for (const asset of draft.assets) {
    if (asset.digest !== `sha256:${await fileSha256(join(directory, asset.name))}`) throw Error('GitHub 草稿附件与下载验收文件的摘要不一致或缺失');
  }
}

/**
 * Audit-14 & Audit-15: prepublish 与 publish 共用的公开前草稿校验。
 */
export async function verifyPrepublishReadiness({
  api,
  context,
  repository = '',
  expectedHash = '',
  expectedWinInstallerHash = '',
  requireCiChecks = true,
  requireNotesLint = true,
  requireAttestations = true,
  strictCiMetadata = false,
  allowedCiBranches = null,
}) {
  const draft = validateDraft(await findReleaseByTag(api, context.tag), context.tag, { requireAllPlatforms: true });
  const shas = extractDraftPackageShas(draft, context.version);
  if (expectedHash && shas.dmg !== expectedHash.toLowerCase()) {
    throw Error('人工录入的 DMG 验收 SHA-256 与 GitHub 草稿摘要不一致');
  }
  if (expectedWinInstallerHash && shas.exe !== expectedWinInstallerHash.toLowerCase()) {
    throw Error('人工录入的 Windows 安装器验收 SHA-256 与 GitHub 草稿摘要不一致');
  }
  const notes = requireNotesLint ? validateDraftReleaseNotes(draft, context, shas) : null;
  const attestations = requireAttestations
    ? await verifyArtifactProvenanceAttestations({ api, context, expectedShas: shas, repository })
    : null;
  const ci = requireCiChecks
    ? await verifyDualPlatformCiSuccess(api, context.commit, {
        repository,
        allowedBranches: allowedCiBranches,
        strictMetadata: strictCiMetadata,
      })
    : null;
  return { draft, shas, notes, attestations, ci };
}

export async function publishAcceptedDraft({
  api,
  directory,
  context,
  expectedHash,
  expectedSourceDigests = null,
  requireCiChecks = false,
  requireWindowsSmoke = false,
  expectedWinInstallerHash = '',
  requireWinInstallerHash = false,
  requireNotesLint = false,
  requireAttestations = false,
  repository = '',
  strictCiMetadata = false,
  allowedCiBranches = null,
}) {
  const draft = validateDraft(await findReleaseByTag(api, context.tag), context.tag, { requireAllPlatforms: true });
  const shas = extractDraftPackageShas(draft, context.version);
  if (requireNotesLint) {
    validateDraftReleaseNotes(draft, context, shas);
  }
  let attestations = null;
  if (requireAttestations) {
    attestations = await verifyArtifactProvenanceAttestations({
      api,
      context,
      expectedShas: shas,
      repository,
    });
  }
  let ci = null;
  if (requireCiChecks) {
    ci = await verifyDualPlatformCiSuccess(api, context.commit, {
      repository,
      allowedBranches: allowedCiBranches,
      strictMetadata: strictCiMetadata,
    });
  }
  const hash = await verifyAcceptedFiles(directory, context, expectedHash, {
    expectedSourceDigests,
    requireWindowsSmoke,
    expectedWinInstallerHash,
    requireWinInstallerHash,
  });
  await verifyDraftAssetDigests(draft, directory);
  const current = validateDraft(await api(`releases/${draft.id}`), context.tag, { requireAllPlatforms: true });
  if (assetSnapshot(current) !== assetSnapshot(draft)) throw Error('草稿正文或附件在验收校验期间发生变化，已中止发布');
  const remote = await api(`commits/${encodeURIComponent(context.tag)}`);
  if (remote.sha !== context.commit) throw Error('远端标签提交发生变化，已中止');
  if (requireCiChecks) {
    ci = await verifyDualPlatformCiSuccess(api, context.commit, {
      repository,
      allowedBranches: allowedCiBranches,
      strictMetadata: strictCiMetadata,
    });
  }
  const published = await api(`releases/${draft.id}`, { method: 'PATCH', body: { draft: false, make_latest: 'true' } });
  if (published.draft !== false || published.tag_name !== context.tag) throw Error('发布响应不符合预期，请检查 Release 状态');
  return { url: published.html_url, sha256: hash, attestations, ci };
}

export async function inspectDraftRelease({
  api,
  context,
  repository = '',
  requireAllPlatforms = false,
  root = '',
  downloadDraftAssets = async (tag, repo, directory) => {
    await run('gh', ['release', 'download', tag, '--repo', repo, '--dir', directory]);
  },
  computeSourceDigests = async (repoRoot, commit) => computeTagSourceDigests(repoRoot, commit),
}) {
  const draft = validateDraft(await findReleaseByTag(api, context.tag), context.tag, { requireAllPlatforms });
  let attestations = null;
  if (requireAllPlatforms) {
    const expectedSourceDigests = await computeSourceDigests(root, context.commit);
    const directory = await mkdtemp(join(tmpdir(), 'gravitybox-inspect-'));
    try {
      await downloadDraftAssets(context.tag, repository, directory);
      const [dmgName, sidecarName] = releaseAssetNames(context.version);
      const sidecar = parseSha256Sidecar(await readFile(join(directory, sidecarName), 'utf8'), dmgName);
      await verifyAcceptedFiles(directory, context, sidecar.hash, {
        expectedSourceDigests,
        requireWindowsSmoke: true,
      });
      await verifyDraftAssetDigests(draft, directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    const shas = extractDraftPackageShas(draft, context.version);
    attestations = await verifyArtifactProvenanceAttestations({
      api,
      context,
      expectedShas: shas,
      repository,
    });
  }
  return {
    releaseId: draft.id,
    tag: context.tag,
    commit: context.commit,
    draft: true,
    assets: draft.assets.map((a) => ({ name: a.name, digest: a.digest })),
    ...(attestations ? { attestations } : {}),
  };
}

async function main() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const mode = process.argv[2], tag = process.env.RELEASE_TAG ?? '';
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  const requireAllPlatforms = process.argv.slice(3).includes('--require-all-platforms');
  const api = githubClient(repository, process.env.GH_TOKEN);
  if (!['preflight', 'manifest', 'inspect', 'prepublish', 'publish'].includes(mode)) throw Error('使用 preflight / manifest / inspect / prepublish / publish');
  const expectedWinInstallerHash = (process.env.EXPECTED_WIN_INSTALLER_SHA256 ?? '').trim().toLowerCase();
  const expectedHash = ['prepublish', 'publish'].includes(mode)
    ? requireAcceptance(
        process.env.ACCEPTANCE_CONFIRMED,
        process.env.EXPECTED_DMG_SHA256,
        expectedWinInstallerHash,
        { requireWindowsInstaller: true },
      )
    : undefined;
  const context = await releaseContext(root, tag, api, { requireHead: ['preflight', 'manifest'].includes(mode) });
  if (mode === 'preflight') {
    assertNewRelease(await findReleaseByTag(api, tag));
    console.log(`检查通过：${tag} / ${context.commit}；仅允许创建新的草稿`);
  } else if (mode === 'manifest') {
    console.log(JSON.stringify(await writeReleaseManifest(root, context)));
  } else if (mode === 'inspect') {
    console.log(JSON.stringify(await inspectDraftRelease({
      api,
      context,
      repository,
      requireAllPlatforms,
      root,
    })));
  } else if (mode === 'prepublish') {
    const readiness = await verifyPrepublishReadiness({
      api,
      context,
      repository,
      expectedHash,
      expectedWinInstallerHash,
      requireCiChecks: true,
      requireNotesLint: true,
      requireAttestations: true,
      strictCiMetadata: true,
    });
    console.log(JSON.stringify({
      ok: true,
      tag,
      commit: context.commit,
      ci: readiness.ci?.selectedRuns ?? [],
      attestations: readiness.attestations,
    }));
  } else {
    if (!process.env.RELEASE_DOWNLOAD_DIR) throw Error('缺少草稿附件下载目录');
    const expectedSourceDigests = await computeTagSourceDigests(root, context.commit);
    console.log(JSON.stringify(await publishAcceptedDraft({
      api,
      directory: resolve(process.env.RELEASE_DOWNLOAD_DIR),
      context,
      expectedHash,
      expectedSourceDigests,
      repository,
      requireCiChecks: true,
      requireNotesLint: true,
      requireAttestations: true,
      strictCiMetadata: true,
      requireWindowsSmoke: true,
      requireWinInstallerHash: true,
      expectedWinInstallerHash,
    })));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(`[release-control] ${error.message}`); process.exitCode = 1; });
