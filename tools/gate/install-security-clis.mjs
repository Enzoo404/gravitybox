import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from '../lib/common.mjs';

const DEFAULT_MANIFEST = fileURLToPath(new URL('./tool-versions.json', import.meta.url));

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function defaultExtractTarGz(archivePath, stagingDir, artifact) {
  const args = ['-xzf', archivePath, '-C', stagingDir];
  if (typeof artifact.stripComponents === 'number' && artifact.stripComponents > 0) {
    args.push(`--strip-components=${artifact.stripComponents}`);
  }
  if (typeof artifact.archiveEntry === 'string' && artifact.archiveEntry.length > 0) {
    args.push(artifact.archiveEntry);
  }
  const res = spawnSync('tar', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.error || res.status !== 0) {
    throw new Error(
      `Failed to extract ${basename(archivePath)}: ${res.error?.message || res.stderr || `exit ${res.status}`}`,
    );
  }
}

function defaultVerifyVersion(binPath, versionArgs, expectedVersion) {
  const res = spawnSync(binPath, versionArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    throw new Error(
      `Failed to execute ${basename(binPath)} ${versionArgs.join(' ')}: ${res.error?.message || res.stderr || `exit ${res.status}`}`,
    );
  }
  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
  if (!output.includes(expectedVersion)) {
    throw new Error(`Version mismatch for ${basename(binPath)}: expected ${expectedVersion}, got "${output}"`);
  }
  return output.split(/\r?\n/)[0] || output;
}

function moveFileAcrossFs(src, dest, renameImpl = renameSync) {
  try {
    renameImpl(src, dest);
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    copyFileSync(src, dest);
    rmSync(src, { force: true });
  }
}

export async function installSecurityClis({
  manifestPath = DEFAULT_MANIFEST,
  destDir,
  platform = process.platform,
  arch = process.arch,
  tools,
  fetchImpl = fetch,
  extractImpl = defaultExtractTarGz,
  verifyVersionImpl = defaultVerifyVersion,
  renameImpl = renameSync,
} = {}) {
  if (!destDir) {
    throw new Error('destDir is required');
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const clis = manifest?.externalSecurityClis;
  if (!clis || typeof clis !== 'object') {
    throw new Error(`Invalid tool-versions manifest: missing externalSecurityClis in ${manifestPath}`);
  }

  const platformKey = `${platform}-${arch}`;
  const selectedNames = Array.isArray(tools) && tools.length > 0 ? tools : Object.keys(clis);
  mkdirSync(destDir, { recursive: true, mode: 0o755 });

  const installed = [];
  for (const name of selectedNames) {
    const spec = clis[name];
    if (!spec || typeof spec !== 'object') {
      throw new Error(`Unknown security CLI "${name}" in ${manifestPath}`);
    }
    const artifact = spec.artifacts?.[platformKey];
    if (!artifact || typeof artifact.url !== 'string' || typeof artifact.sha256 !== 'string') {
      throw new Error(`No verified release artifact configured for ${name}@${spec.version} on ${platformKey}`);
    }
    if (!/^[a-f0-9]{64}$/i.test(artifact.sha256)) {
      throw new Error(`Invalid pinned sha256 for ${name} (${platformKey})`);
    }

    const workDir = mkdtempSync(join(destDir, `.gb-seccli-${name}-`));
    try {
      const resp = await fetchImpl(artifact.url, {
        headers: { 'User-Agent': 'GravityBox-Security-Audit' },
      });
      if (!resp.ok) {
        throw new Error(`Download failed for ${name}@${spec.version} (${artifact.url}): HTTP ${resp.status}`);
      }
      const bytes = Buffer.from(await resp.arrayBuffer());
      const actualSha = sha256Buffer(bytes);
      if (actualSha.toLowerCase() !== artifact.sha256.toLowerCase()) {
        throw new Error(
          `SHA-256 mismatch for ${name}@${spec.version} (${platformKey}): expected ${artifact.sha256}, actual ${actualSha}`,
        );
      }

      const archivePath = join(workDir, `${name}.tar.gz`);
      const extractDir = join(workDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      writeFileSync(archivePath, bytes);
      extractImpl(archivePath, extractDir, artifact);

      const binName = spec.binary || name;
      const extractedBin = join(extractDir, binName);
      if (!existsSync(extractedBin)) {
        throw new Error(`Extracted archive for ${name}@${spec.version} did not contain binary "${binName}"`);
      }

      const finalBin = join(destDir, binName);
      if (existsSync(finalBin)) {
        rmSync(finalBin, { force: true });
      }
      moveFileAcrossFs(extractedBin, finalBin, renameImpl);
      if (process.platform !== 'win32') {
        chmodSync(finalBin, 0o755);
      }

      const versionArgs =
        Array.isArray(spec.versionArgs) && spec.versionArgs.length > 0 ? spec.versionArgs : ['--version'];
      const reportedVersion = verifyVersionImpl(finalBin, versionArgs, spec.version);
      installed.push({
        name,
        binary: finalBin,
        version: spec.version,
        reportedVersion,
        platformKey,
        sha256: actualSha,
      });
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  return { ok: true, platformKey, destDir: resolve(destDir), installed };
}

async function main() {
  const argv = process.argv.slice(2);
  const getFlag = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
  };
  const destDir = getFlag('--dest');
  if (!destDir) {
    process.stderr.write(
      'Usage: node tools/gate/install-security-clis.mjs --dest <dir> [--tools a,b] [--platform linux] [--arch x64]\n',
    );
    process.exitCode = 2;
    return;
  }
  const toolsRaw = getFlag('--tools');
  const tools = toolsRaw
    ? toolsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  try {
    const res = await installSecurityClis({
      manifestPath: getFlag('--manifest') || DEFAULT_MANIFEST,
      destDir: resolve(destDir),
      platform: getFlag('--platform') || process.platform,
      arch: getFlag('--arch') || process.arch,
      tools,
    });
    if (argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      for (const item of res.installed) {
        process.stdout.write(
          `✅ [sec-cli] ${item.name} ${item.version} verified (${item.platformKey}, sha256=${item.sha256.slice(0, 12)}…) -> ${item.reportedVersion}\n`,
        );
      }
    }
  } catch (err) {
    process.stderr.write(`❌ [sec-cli] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

if (isDirectEntry(import.meta.url)) {
  void main();
}
