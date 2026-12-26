import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from './lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function parseStrictSemver(version) {
  const m = SEMVER_RE.exec(String(version ?? '').trim());
  if (!m) throw new Error(`版本号必须为严格的 X.Y.Z 格式，收到：${String(version)}`);
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (minor > 99 || patch > 99) {
    throw new Error(`版本号超出 macOS CFBundleVersion 两位数限制（minor/patch <= 99）：${version}`);
  }
  return { major, minor, patch, text: `${major}.${minor}.${patch}` };
}

/** 仅替换 Cargo.toml 中 [package] 段的 version = "..."，绝不触碰依赖项。 */
export function updateCargoTomlPackageVersion(text, nextVersion) {
  const lines = text.split(/\r?\n/);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let inPackage = false;
  let replaced = false;
  const out = lines.map((line) => {
    const stripped = line.replace(/#.*$/, '').trim();
    const sec = /^\[([^\]]+)\]$/.exec(stripped);
    if (sec) {
      inPackage = sec[1].trim() === 'package';
      return line;
    }
    if (inPackage && !replaced && /^version\s*=\s*"[^"]+"/.test(stripped)) {
      replaced = true;
      return line.replace(/^(version\s*=\s*)"[^"]+"/, `$1"${nextVersion}"`);
    }
    return line;
  });
  if (!replaced) throw new Error('未能在 Cargo.toml 的 [package] 段找到 version 字段');
  return out.join(eol);
}

/** 仅替换 Cargo.lock 中指定自有 crate 名称对应 [[package]] 块的 version，绝不修改第三方依赖。 */
export function updateCargoLockOwnCrateVersion(text, crateName, nextVersion) {
  const escaped = escapeRegExp(crateName);
  const blockRe = new RegExp(`(\\[\\[package\\]\\]\\r?\\nname\\s*=\\s*"${escaped}"\\r?\\nversion\\s*=\\s*)"[^"]+"`, 'g');
  let count = 0;
  const updated = text.replace(blockRe, (_, prefix) => {
    count += 1;
    return `${prefix}"${nextVersion}"`;
  });
  if (count !== 1) {
    throw new Error(`Cargo.lock 中应精确命中 1 个自有 crate "${crateName}"，实际命中 ${count} 个`);
  }
  return updated;
}

function updateJsonFileText(raw, mutator) {
  const obj = JSON.parse(raw);
  mutator(obj);
  return JSON.stringify(obj, null, 2) + '\n';
}

function updateChangelogText(raw, prevVersion, nextVersion, dateIso, seal) {
  let text = raw;
  const escapedNext = escapeRegExp(nextVersion);
  if (seal && !new RegExp(`^##\\s+\\[${escapedNext}\\]`, 'm').test(text)) {
    if (/^##\s+\[Unreleased\]/m.test(text)) {
      text = text.replace(/^##\s+\[Unreleased\]\s*$/m, `## [Unreleased]\n\n## [${nextVersion}] - ${dateIso}`);
    } else {
      text = text.replace(/^##\s+\[/m, `## [${nextVersion}] - ${dateIso}\n\n### Changed\n- 待补充版本变更要点。\n\n## [`);
    }
  }
  if (/^\[Unreleased\]:\s*.+$/m.test(text)) {
    text = text.replace(
      /^(\[Unreleased\]:\s*https?:\/\/[^\s]+\/compare\/)v[^.\s]+\.[^.\s]+\.[^.\s]+\.\.\.HEAD[^\r\n]*$/m,
      `$1v${nextVersion}...HEAD`,
    );
  }
  if (seal && !new RegExp(`^\\[${escapedNext}\\]:\\s*`, 'm').test(text)) {
    const compareBaseMatch = /^\[Unreleased\]:\s*(https?:\/\/[^\s]+\/compare\/)/m.exec(text);
    const compareBase = compareBaseMatch?.[1] ?? 'https://github.com/Enzoo404/gravitybox/compare/';
    if (prevVersion && /^\[Unreleased\]:/m.test(text)) {
      text = text.replace(
        /^(\[Unreleased\]:[^\r\n]*)/m,
        `$1\n[${nextVersion}]: ${compareBase}v${prevVersion}...v${nextVersion}`,
      );
    }
  }
  return text;
}

function updateSecurityMinorSeries(raw, nextSemver) {
  const minorSeries = `${nextSemver.major}.${nextSemver.minor}.x`;
  const rowRe = new RegExp(`^\\|\\s*\`?${escapeRegExp(minorSeries)}\`?\\s*\\|`, 'm');
  if (rowRe.test(raw)) return raw;
  return raw.replace(
    /^(\|\s*Version\s*\|\s*Supported\s*\|\r?\n\|\s*:---[^\n]*\r?\n)/m,
    `$1| \`${minorSeries}\` | :white_check_mark: Supported (current public stable release series) |\n`,
  );
}

/**
 * 一次性同步全仓 macOS + Windows + 文档版本号清单，严守不改动第三方 Cargo.lock 依赖。
 */
export async function bumpProjectVersion({
  root = DEFAULT_ROOT,
  nextVersion,
  dryRun = false,
  sealChangelog = false,
  dateIso = new Date().toISOString().slice(0, 10),
} = {}) {
  const parsed = parseStrictSemver(nextVersion);
  const pkgPath = join(root, 'package.json');
  const prevVersion = JSON.parse(await readFile(pkgPath, 'utf8')).version;
  const escapedPrev = escapeRegExp(prevVersion);

  const updates = [];
  const sameVersion = prevVersion === parsed.text;
  const planEdit = async (rel, transform, { requireChange = false } = {}) => {
    const abs = join(root, ...rel.split('/'));
    if (!existsSync(abs)) return;
    const before = await readFile(abs, 'utf8');
    const after = transform(before);
    if (requireChange && !sameVersion && after === before) {
      throw new Error(`release-bump 未在 ${rel} 命中预期的旧版本 ${prevVersion}，请检查文件格式是否已变更`);
    }
    if (after !== before) {
      updates.push({ rel, abs, after });
    }
  };

  await planEdit('package.json', (raw) => updateJsonFileText(raw, (j) => { j.version = parsed.text; }));
  await planEdit('package-lock.json', (raw) => updateJsonFileText(raw, (j) => {
    j.version = parsed.text;
    if (j.packages?.['']) j.packages[''].version = parsed.text;
  }));
  await planEdit('windows/app/package.json', (raw) => updateJsonFileText(raw, (j) => { j.version = parsed.text; }));
  await planEdit('windows/app/package-lock.json', (raw) => updateJsonFileText(raw, (j) => {
    j.version = parsed.text;
    if (j.packages?.['']) j.packages[''].version = parsed.text;
  }));
  await planEdit('windows/app/src-tauri/tauri.conf.json', (raw) => updateJsonFileText(raw, (j) => { j.version = parsed.text; }));

  await planEdit('windows/app/src-tauri/Cargo.toml', (raw) => updateCargoTomlPackageVersion(raw, parsed.text));
  await planEdit('windows/win-helper/Cargo.toml', (raw) => updateCargoTomlPackageVersion(raw, parsed.text));
  await planEdit('windows/app/src-tauri/Cargo.lock', (raw) => updateCargoLockOwnCrateVersion(raw, 'gravitybox-desktop', parsed.text));
  await planEdit('windows/win-helper/Cargo.lock', (raw) => updateCargoLockOwnCrateVersion(raw, 'gravitybox-win-helper', parsed.text));

  const nextBuildNumber = String(parsed.major * 10000 + parsed.minor * 100 + parsed.patch);
  const prevParsed = parseStrictSemver(prevVersion);
  const prevBuildNumber = String(prevParsed.major * 10000 + prevParsed.minor * 100 + prevParsed.patch);

  await planEdit('native/AppUpdateManager.swift', (raw) => {
    const verRe = new RegExp(`(return\\s+)"${escapedPrev}"`);
    const buildRe = new RegExp(`(return\\s+buildStr\\.isEmpty\\s*\\?\\s*)"${escapeRegExp(prevBuildNumber)}"(\\s*:\\s*buildStr)`);
    if (!sameVersion && (!verRe.test(raw) || !buildRe.test(raw))) {
      throw new Error(`release-bump 未在 native/AppUpdateManager.swift 同时命中版本号 ${prevVersion} 与构建号 ${prevBuildNumber}`);
    }
    return raw
      .replace(verRe, `$1"${parsed.text}"`)
      .replace(buildRe, `$1"${nextBuildNumber}"$2`);
  }, { requireChange: true });
  await planEdit('windows/app/src/pages/AboutPage.tsx', (raw) =>
    raw.replace(new RegExp(`(__APP_VERSION__\\s*:\\s*)'${escapedPrev}'`), `$1'${parsed.text}'`),
  { requireChange: true });
  await planEdit('windows/app/src/lib/tauri.ts', (raw) =>
    raw.replace(new RegExp(`(__APP_VERSION__\\s*:\\s*)'${escapedPrev}'`), `$1'${parsed.text}'`),
  { requireChange: true });
  await planEdit('tools/generate-screenshots.swift', (raw) =>
    raw.replace(new RegExp(`(return\\s+)"${escapedPrev}"`), `$1"${parsed.text}"`),
  { requireChange: true });
  await planEdit('windows/app/scripts/capture-screenshots.mjs', (raw) =>
    raw.replace(new RegExp(`(pkg\\.version\\s*\\|\\|\\s*)'${escapedPrev}'`), `$1'${parsed.text}'`),
  { requireChange: true });
  await planEdit('windows/app/scripts/smoke-ui.mjs', (raw) =>
    raw.replace(new RegExp(`(version\\s*=\\s*|pkg\\.version\\s*\\|\\|\\s*)'${escapedPrev}'`, 'g'), `$1'${parsed.text}'`),
  { requireChange: true });
  await planEdit('windows/app/scripts/lib/mock-ipc.mjs', (raw) =>
    raw.replace(new RegExp(`(version\\s*=\\s*)'${escapedPrev}'`), `$1'${parsed.text}'`),
  { requireChange: true });

  await planEdit('PROJECT.md', (raw) =>
    raw.replace(new RegExp(`(GravityBox\\s*\\(\`?)${escapedPrev}(\`?\\))`), `$1${parsed.text}$2`),
  { requireChange: true });
  await planEdit('AGENTS.md', (raw) =>
    raw.replace(new RegExp(`(GravityBox\\s*\\(\`?v?)${escapedPrev}(\`?\\))`), `$1${parsed.text}$2`),
  { requireChange: true });
  await planEdit('SECURITY.md', (raw) => updateSecurityMinorSeries(raw, parsed));
  await planEdit('assets/screenshots/README.md', (raw) =>
    raw.replace(new RegExp(`(about\\.png\`,\\s*\`v|Main · About\\*\\* \\(\`v)${escapedPrev}(\`)`, 'g'), `$1${parsed.text}$2`),
  { requireChange: true });
  await planEdit('.github/ISSUE_TEMPLATE/bug_report.yml', (raw) =>
    raw.replace(new RegExp(`(placeholder:\\s*"e\\.g\\.\\s*)${escapedPrev}(")`), `$1${parsed.text}$2`),
  { requireChange: true });
  await planEdit('CHANGELOG.md', (raw) => updateChangelogText(raw, prevVersion, parsed.text, dateIso, sealChangelog));

  if (!dryRun) {
    for (const item of updates) {
      await writeFile(item.abs, item.after, 'utf8');
    }
  }

  return { prevVersion, nextVersion: parsed.text, dryRun, changedFiles: updates.map((u) => u.rel) };
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const sealChangelog = args.includes('--seal');
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 && args[rootIdx + 1] ? resolve(args[rootIdx + 1]) : DEFAULT_ROOT;
  const positional = args.filter((a, i) => !a.startsWith('--') && (rootIdx < 0 || i !== rootIdx + 1));
  const nextVersion = positional[0];
  if (!nextVersion) {
    console.error('用法: node tools/release-bump.mjs <X.Y.Z> [--seal] [--dry-run] [--root <dir>]');
    process.exit(1);
  }
  const result = await bumpProjectVersion({ root, nextVersion, dryRun, sealChangelog });
  const prefix = dryRun ? '[release-bump dry-run]' : '[release-bump]';
  console.log(`${prefix} ${result.prevVersion} -> ${result.nextVersion}（共 ${result.changedFiles.length} 个文件）：`);
  for (const rel of result.changedFiles) {
    console.log(`  - ${rel}`);
  }
}

if (isDirectEntry(import.meta.url)) {
  main().catch((err) => {
    console.error(`[release-bump] ${err?.message ?? err}`);
    process.exitCode = 1;
  });
}
