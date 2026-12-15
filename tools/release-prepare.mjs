#!/usr/bin/env node
// 草稿发版辅助：下载 Windows 打包产物 → 校验 SHA-256 sidecar → 无 --clobber 上传到草稿 → 全平台 inspect → 生成双语说明骨架。
// 用法：
//   node tools/release-prepare.mjs prepare vX.Y.Z [--dir <目录>] [--prev vA.B.C] [--win-run-id <runId>] [--dry-run]
//   node tools/release-prepare.mjs lint <notes.md> vX.Y.Z      # 校验说明：占位符、SHA、更新弹窗块、英文受众隔离
// 永不公开 Release，永不使用 --clobber；公开仍须走 publish-release.yml。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSha256Sidecar as parseStrictSha256Sidecar } from './release-integrity.mjs';

const TAG_RE = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const TODO_MARK = 'TODO(release-notes)';
const FORBIDDEN_EN = /汉化|词典|热同步|官中|native_upstream|locali[sz]ation|dictionary|hot[- ]?sync/i;
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;

export function parseTag(tag) {
  const m = TAG_RE.exec(tag || '');
  if (!m) throw new Error(`标签格式应为 vX.Y.Z（不含前导零），收到: ${tag}`);
  return m[1];
}

export function windowsAssetNames(version) {
  const zip = `GravityBox-${version}-win-x64.zip`;
  const exe = `GravityBox-${version}-win-x64-setup.exe`;
  return [zip, `${zip}.sha256`, exe, `${exe}.sha256`, 'release-manifest-win.json'];
}

export function parseSha256Sidecar(text, fileName) {
  if (!fileName || String(fileName).includes('/') || String(fileName).includes('\\')) {
    throw new Error(`无效的目标文件名: ${fileName}`);
  }
  const parsed = parseStrictSha256Sidecar(text, fileName);
  if (parsed.fileName.includes('/') || parsed.fileName.includes('\\')) {
    throw new Error(`sidecar 文件名不得包含路径: ${parsed.fileName}`);
  }
  return parsed.hash;
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function verifyWindowsAssets(dir, version, opts = {}) {
  const result = {};
  const [zipName, , exeName, , manifestName] = windowsAssetNames(version);
  for (const name of windowsAssetNames(version)) {
    if (!existsSync(join(dir, name))) throw new Error(`缺少产物: ${name}`);
  }
  for (const name of [zipName, exeName]) {
    const expected = parseSha256Sidecar(readFileSync(join(dir, `${name}.sha256`), 'utf8'), name);
    const actual = sha256File(join(dir, name));
    if (expected !== actual) throw new Error(`SHA-256 不一致: ${name}\n  sidecar ${expected}\n  实际    ${actual}`);
    result[name.endsWith('.zip') ? 'zip' : 'exe'] = actual;
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(dir, manifestName), 'utf8'));
  } catch (err) {
    throw new Error(`${manifestName} 无法解析为 JSON: ${err.message}`);
  }
  if (!manifest || typeof manifest !== 'object') {
    throw new Error(`${manifestName} 内容无效`);
  }
  if (manifest.schema !== 1 || manifest.version !== version) {
    throw new Error(`${manifestName} schema 或 version 不匹配（期望 schema=1, version=${version}）`);
  }
  if (manifest.arch !== 'x64') {
    throw new Error(`${manifestName} 架构必须为 x64（收到 ${manifest.arch ?? '<empty>'}）`);
  }
  if (opts.expectedCommit && manifest.commit !== opts.expectedCommit) {
    throw new Error(`${manifestName} 构建提交 ${manifest.commit ?? '<empty>'} 与标签提交 ${opts.expectedCommit} 不一致`);
  }
  if (!/^[0-9a-f]{40}$/i.test(String(manifest.commit ?? ''))) {
    throw new Error(`${manifestName} 缺少有效的 40 位构建 commit`);
  }
  if (!/^[0-9a-f]{64}$/.test(String(manifest.windowsDigest ?? ''))) {
    throw new Error(`${manifestName} 缺少有效的 windowsDigest`);
  }
  if (!/^[0-9a-f]{64}$/.test(String(manifest.sourceDigest ?? ''))) {
    throw new Error(`${manifestName} 缺少有效的 sourceDigest`);
  }
  if (manifest.smokeTest?.executed !== true || manifest.smokeTest?.installerSmokePassed !== true || manifest.smokeTest?.zipSmokePassed !== true) {
    throw new Error(`${manifestName} 未记录完整的双包冒烟通过证据（executed / zipSmokePassed / installerSmokePassed !== true）`);
  }
  if (manifest.smokeTest?.peArchVerified !== true) {
    throw new Error(`${manifestName} 未记录 x64 PE 架构校验通过证据（peArchVerified !== true）`);
  }
  if (manifest.smokeTest?.zipSha256 !== result.zip) {
    throw new Error(`${manifestName} 记录的 smokeTest.zipSha256 与实际 ZIP 附件不一致`);
  }
  if (manifest.smokeTest?.installerSha256 !== result.exe) {
    throw new Error(`${manifestName} 记录的 smokeTest.installerSha256 与实际安装器附件不一致`);
  }
  if (manifest.assets?.zip?.name !== zipName || manifest.assets?.zip?.sha256 !== result.zip) {
    throw new Error(`${manifestName} 记录的 zip 文件名或 SHA-256 与实际附件不一致`);
  }
  if (manifest.assets?.installer?.name !== exeName || manifest.assets?.installer?.sha256 !== result.exe) {
    throw new Error(`${manifestName} 记录的 installer 文件名或 SHA-256 与实际附件不一致`);
  }
  return result;
}

export function renderReleaseNotes({ version, repo, prevTag, dmgSha, zipSha, exeSha }) {
  const tag = `v${version}`;
  const raw = `https://raw.githubusercontent.com/${repo}/${tag}/assets/screenshots/macos`;
  const todo = (what) => `<!-- ${TODO_MARK}: ${what} -->`;
  const installEn = [
    '## Installation & Checksums',
    '',
    '**macOS (Primary · Apple Silicon `arm64`)** — requires **macOS 14.0+** and official stable **Google Antigravity**.',
    '',
    '- **Homebrew Cask**:',
    '  ```bash',
    '  brew install --cask enzoo404/tap/gravitybox',
    '  xattr -cr /Applications/GravityBox.app',
    '  ```',
    `- **Manual DMG**: Download \`GravityBox-${version}-arm64.dmg\` below, drag **GravityBox.app** into **Applications**, and run \`xattr -cr /Applications/GravityBox.app\` once if blocked by Gatekeeper (open-source builds are ad-hoc signed, not notarized). Upgrading preserves all local accounts, settings, and usage history.`,
    `  - **SHA-256**: \`${dmgSha}\``,
    `- **Intel (\`x86_64\`) Macs**: Official prebuilt DMGs target Apple Silicon (\`arm64\`) only. To build locally on Intel (requires Node 22 and Xcode CLT; run \`node tools/setup-test-browser.mjs\` if Chrome is not installed), check out \`${tag}\` and run \`npm ci && npm run package:mac\`.`,
    '',
    '**Windows x64 (Preview)** — requires **Windows 10/11 x64**, WebView2 runtime, and official stable **Google Antigravity**.',
    '',
    '> Self-contained builds (Node 22 and the native Win32 helper bundled) passed Windows CI and automated installer/runtime smoke tests. For unsigned open-source binaries, click **More info → Run anyway** if Windows Defender SmartScreen prompts on first launch. Feedback is welcome via [Issues](https://github.com/' + repo + '/issues).',
    '',
    '- **Scoop**:',
    '  ```powershell',
    '  scoop bucket add enzoo404 https://github.com/Enzoo404/scoop-bucket',
    '  scoop install gravitybox',
    '  ```',
    '- **PowerShell One-Line Installer**:',
    '  ```powershell',
    `  irm https://raw.githubusercontent.com/${repo}/main/tools/install-win.ps1 | iex`,
    '  ```',
    `- **Installer (User-level, no admin required)**: \`GravityBox-${version}-win-x64-setup.exe\``,
    `  - **SHA-256**: \`${exeSha}\``,
    `- **Portable (Extract & run)**: \`GravityBox-${version}-win-x64.zip\``,
    `  - **SHA-256**: \`${zipSha}\``,
  ];
  const installZh = [
    '**安装与校验**',
    '',
    '- **macOS（Apple Silicon `arm64` 原生主线）**：需 macOS 14.0+ 与官方正式版 Antigravity。',
    '  - **Homebrew Cask**：',
    '    ```bash',
    '    brew install --cask enzoo404/tap/gravitybox',
    '    xattr -cr /Applications/GravityBox.app',
    '    ```',
    `  - **手动安装**：下载下方 \`GravityBox-${version}-arm64.dmg\` 拖入「应用程序」覆盖即可（开源版采用本地签名，首次运行若遇拦截执行一次 \`xattr -cr /Applications/GravityBox.app\`），本地账号与账本数据自动保留。`,
    `    - **SHA-256**：\`${dmgSha}\``,
    `  - **Intel (\`x86_64\`) 用户**：请准备 Node 22 与 Xcode CLT（未装 Chrome 时先运行 \`node tools/setup-test-browser.mjs\`），检出 \`${tag}\` 源码后运行 \`npm ci && npm run package:mac\` 本地打包。`,
    '- **Windows x64（社区预览版）**：需 Windows 10/11 x64、系统 WebView2 运行时与官方正式版 Antigravity（内置 Node 22 与原生助手，免编译；未签名产物首次若遇 SmartScreen 提示，点击 **更多信息 → 仍要运行** 即可）。欢迎在 [Issues](https://github.com/' + repo + '/issues) 反馈实机体验。',
    '  - **Scoop**：',
    '    ```powershell',
    '    scoop bucket add enzoo404 https://github.com/Enzoo404/scoop-bucket',
    '    scoop install gravitybox',
    '    ```',
    '  - **PowerShell 一键安装**：',
    '    ```powershell',
    `    irm https://raw.githubusercontent.com/${repo}/main/tools/install-win.ps1 | iex`,
    '    ```',
    `  - **安装版（无需管理员权限）**：\`GravityBox-${version}-win-x64-setup.exe\``,
    `    - **SHA-256**：\`${exeSha}\``,
    `  - **便携版（解压即用）**：\`GravityBox-${version}-win-x64.zip\``,
    `    - **SHA-256**：\`${zipSha}\``,
  ];
  return [
    '## What\'s New',
    '',
    todo('English bullets only; do not mention localization, dictionaries, hot sync, or native_upstream'),
    '',
    ...installEn,
    '',
    '#### Visual Highlights',
    '',
    '<table>',
    '  <tr>',
    '    <td width="58%" align="center">',
    '      <b>Console &amp; Menu Bar (Light &amp; Dark)</b><br /><br />',
    '      <picture>',
    `        <source media="(prefers-color-scheme: dark)" srcset="${raw}/en-hero-dark.png" />`,
    `        <img src="${raw}/en-hero.png" alt="GravityBox ${tag} Console and Menu Bar" width="100%" />`,
    '      </picture>',
    '    </td>',
    '    <td width="42%" align="center">',
    '      <b>Local Coding Insights</b><br /><br />',
    '      <picture>',
    `        <source media="(prefers-color-scheme: dark)" srcset="${raw}/en-dark-insights.png" />`,
    `        <img src="${raw}/en-insights.png" alt="GravityBox ${tag} Local Coding Insights" width="100%" />`,
    '      </picture>',
    '    </td>',
    '  </tr>',
    '</table>',
    '',
    `> **100% local · Zero telemetry · Zero \`app.asar\` patches · No cloud quota polling** · **[Homepage](https://github.com/${repo})** · **[简体中文文档](https://github.com/${repo}/blob/main/README_ZH.md)**`,
    '',
    '---',
    '',
    '<details>',
    '<summary>简体中文版本说明</summary>',
    '',
    todo('中文亮点与加固要点'),
    '',
    ...installZh,
    '',
    '</details>',
    '',
    `**Full Changelog**: [${prevTag}...${tag}](https://github.com/${repo}/compare/${prevTag}...${tag}) · **Feedback**: [Issues](https://github.com/${repo}/issues)`,
    '',
    '<!-- app-update-en',
    `- ${todo('short English bullet')}`,
    '-->',
    '<!-- app-update-zh',
    `- ${todo('简短中文要点')}`,
    '-->',
    '',
  ].join('\n');
}

const MAX_UPDATE_BULLETS = 12;
const MAX_RELEASE_NOTES_CHARS = 32_768;

/** 平衡标签栈剥离包含中文摘要的最外层 `<details>...</details>`，避免嵌套 `<details>` 早截断。 */
function stripChineseDetailsBlocks(text) {
  const tokenRe = /<details\b[^>]*>|<\/details>/gi;
  let out = '';
  let cursor = 0;
  let depth = 0;
  let blockStart = -1;
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    const isClose = m[0].toLowerCase().startsWith('</');
    if (!isClose) {
      if (depth === 0) {
        out += text.slice(cursor, m.index);
        blockStart = m.index;
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0 && blockStart >= 0) {
        const block = text.slice(blockStart, tokenRe.lastIndex);
        const summaryMatch = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(block);
        if (!summaryMatch || !CJK_RE.test(summaryMatch[1])) {
          out += block;
        }
        cursor = tokenRe.lastIndex;
        blockStart = -1;
      }
    }
  }
  out += text.slice(depth > 0 && blockStart >= 0 ? blockStart : cursor);
  return out;
}

export function lintReleaseNotes(text, { version, shas }) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const problems = [];
  if (normalized.includes(TODO_MARK)) problems.push(`仍含未填写的 ${TODO_MARK} 占位符`);
  for (const [label, sha] of Object.entries(shas)) {
    if (!sha || !normalized.includes(sha)) problems.push(`缺少 ${label} 的真实 SHA-256`);
  }
  const enBlock = /<!-- app-update-en\n([\s\S]*?)-->/.exec(normalized);
  const zhBlock = /<!-- app-update-zh\n([\s\S]*?)-->/.exec(normalized);
  const enBullets = enBlock ? (enBlock[1].match(/^- \S.*$/gm) ?? []) : [];
  const zhBullets = zhBlock ? (zhBlock[1].match(/^- \S.*$/gm) ?? []) : [];
  if (!enBlock || enBullets.length === 0) problems.push('缺少有效的 <!-- app-update-en --> 要点块');
  if (!zhBlock || zhBullets.length === 0) problems.push('缺少有效的 <!-- app-update-zh --> 要点块');
  if (enBullets.length > MAX_UPDATE_BULLETS) {
    problems.push(`<!-- app-update-en --> 要点超过上限（${enBullets.length}/${MAX_UPDATE_BULLETS} 条）`);
  }
  if (zhBullets.length > MAX_UPDATE_BULLETS) {
    problems.push(`<!-- app-update-zh --> 要点超过上限（${zhBullets.length}/${MAX_UPDATE_BULLETS} 条）`);
  }
  if (enBlock) {
    if (CJK_RE.test(enBlock[1])) problems.push('<!-- app-update-en --> 要点块不得包含中文/CJK 字符');
    const enBlockHit = FORBIDDEN_EN.exec(enBlock[1]);
    if (enBlockHit) problems.push(`<!-- app-update-en --> 要点块不得提及汉化/词典/热同步/官中避让（命中: ${enBlockHit[0]}）`);
  }
  const englishOnly = stripChineseDetailsBlocks(normalized).replace(/<!-- app-update-zh\n[\s\S]*?-->/g, '');
  const hit = FORBIDDEN_EN.exec(englishOnly);
  if (hit) problems.push(`英文部分不得提及汉化/词典/热同步/官中避让（命中: ${hit[0]}）`);
  if (!normalized.includes(`GravityBox-${version}-arm64.dmg`)) problems.push('缺少 DMG 文件名');
  if (!normalized.includes(`GravityBox-${version}-win-x64.zip`)) problems.push('缺少 Windows ZIP 文件名');
  if (!normalized.includes(`GravityBox-${version}-win-x64-setup.exe`)) problems.push('缺少 Windows 安装器文件名');
  if (normalized.length > MAX_RELEASE_NOTES_CHARS) {
    problems.push(`发布说明总长度超过上限（${normalized.length}/${MAX_RELEASE_NOTES_CHARS} 字符），请精简正文以避免触发更新说明截断`);
  }
  return problems;
}

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }).trim();

function latestSuccessfulRun(workflow, tag) {
  const out = sh('gh', ['run', 'list', '--workflow', workflow, '--branch', tag, '--status', 'success', '--limit', '1', '--json', 'databaseId,headSha']);
  const run = JSON.parse(out)[0];
  if (!run) throw new Error(`未找到 ${workflow} 在 ${tag} 上的成功运行`);
  return run;
}

function listCandidateWindowsRuns(tag, explicitRunId) {
  if (explicitRunId) {
    const id = Number(explicitRunId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`无效的 --win-run-id: ${explicitRunId}`);
    return [{ databaseId: id }];
  }
  const seen = new Set();
  const candidates = [];
  // 兼容直接从 tag 派发与从 main 派发（-f ref=vX.Y.Z 时 GitHub 记录 headBranch=main）
  for (const args of [
    ['run', 'list', '--workflow', 'package-windows.yml', '--branch', tag, '--status', 'success', '--limit', '5', '--json', 'databaseId,headSha,headBranch'],
    ['run', 'list', '--workflow', 'package-windows.yml', '--status', 'success', '--limit', '10', '--json', 'databaseId,headSha,headBranch'],
  ]) {
    const list = JSON.parse(sh('gh', args));
    for (const r of list) {
      if (r?.databaseId && !seen.has(r.databaseId)) {
        seen.add(r.databaseId);
        candidates.push(r);
      }
    }
  }
  if (!candidates.length) throw new Error(`未找到 package-windows.yml 的成功运行`);
  return candidates;
}

function repoName() {
  return process.env.GITHUB_REPOSITORY || sh('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
}

function releaseAssets(tag) {
  const r = JSON.parse(sh('gh', ['release', 'view', tag, '--json', 'isDraft,assets']));
  return r;
}

function digestOf(assets, name) {
  const a = assets.find((x) => x.name === name);
  const d = a?.digest?.replace(/^sha256:/, '');
  if (!d) throw new Error(`草稿中缺少附件或无 digest: ${name}`);
  return d;
}

function prevTagOf(tag) {
  const tags = sh('git', ['tag', '--list', 'v*.*.*', '--sort=-v:refname']).split('\n').filter((t) => TAG_RE.test(t));
  const i = tags.indexOf(tag);
  return (i >= 0 ? tags[i + 1] : tags[0]) || tag;
}

function downloadMatchingWindowsRun(dir, version, commit, tag, explicitRunId) {
  const candidates = listCandidateWindowsRuns(tag, explicitRunId);
  let lastError = null;
  for (const run of candidates) {
    // 每次下载前清除当前版本可能残留的旧 Windows 产物，严禁复用陈旧文件污染草稿
    for (const name of windowsAssetNames(version)) {
      rmSync(join(dir, name), { force: true });
    }
    try {
      sh('gh', ['run', 'download', String(run.databaseId), '-n', 'gravitybox-windows-x64', '-D', dir], { stdio: 'inherit' });
      const winShas = verifyWindowsAssets(dir, version, { expectedCommit: commit });
      return { winRun: run, winShas };
    } catch (err) {
      lastError = err;
      if (explicitRunId) throw err;
    }
  }
  throw new Error(`在最近的 package-windows.yml 成功运行中未找到匹配 ${tag} (${commit.slice(0, 7)}) 的有效 Windows 产物：${lastError?.message ?? 'unknown'}`);
}

async function prepare(tag, opts) {
  const version = parseTag(tag);
  const repo = repoName();
  const dir = resolve(opts.dir || join('成品', `release-${tag}`));
  mkdirSync(dir, { recursive: true });
  const commit = sh('git', ['rev-list', '-n', '1', tag]);
  const macRun = latestSuccessfulRun('release.yml', tag);
  if (macRun.headSha !== commit) {
    throw new Error(`Release 运行的提交 ${macRun.headSha} 与标签 ${tag} (${commit}) 不一致`);
  }
  const { winRun, winShas } = downloadMatchingWindowsRun(dir, version, commit, tag, opts.winRunId);
  console.log(`[prepare] ${tag} @ ${commit.slice(0, 7)}  Windows run ${winRun.databaseId} / Release run ${macRun.databaseId}`);
  console.log(`[prepare] Windows 产物 SHA-256 与清单已校验: zip=${winShas.zip.slice(0, 12)}… exe=${winShas.exe.slice(0, 12)}…`);

  const rel = releaseAssets(tag);
  if (!rel.isDraft) throw new Error(`${tag} 已公开，拒绝上传（草稿发版流程仅限草稿）`);
  const have = new Set(rel.assets.map((a) => a.name));
  const missing = windowsAssetNames(version).filter((n) => !have.has(n));
  if (!opts.dryRun && missing.length) {
    sh('gh', ['release', 'upload', tag, ...missing.map((n) => join(dir, n))], { stdio: 'inherit' });
    console.log(`[prepare] 已上传 ${missing.length} 个附件（未使用 --clobber）`);
  } else {
    console.log(opts.dryRun ? `[prepare] --dry-run: 跳过上传（待传 ${missing.length} 个）` : '[prepare] 草稿已包含全部 Windows 附件');
  }

  if (!opts.dryRun) {
    const env = { ...process.env, GH_TOKEN: process.env.GH_TOKEN || sh('gh', ['auth', 'token']), GITHUB_REPOSITORY: repo, RELEASE_TAG: tag };
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('./release-control.mjs', import.meta.url)), 'inspect', '--require-all-platforms'], { env, stdio: 'inherit' });
    if (r.status !== 0) throw new Error('release-control inspect 失败');
  }

  const assets = releaseAssets(tag).assets;
  const dmgSha = assets.some((a) => a.name === `GravityBox-${version}-arm64.dmg`) ? digestOf(assets, `GravityBox-${version}-arm64.dmg`) : null;
  if (!dmgSha) throw new Error('草稿缺少 macOS DMG');
  const notes = renderReleaseNotes({ version, repo, prevTag: opts.prev || prevTagOf(tag), dmgSha, zipSha: winShas.zip, exeSha: winShas.exe });
  const notesPath = join(dir, 'release-notes.md');
  writeFileSync(notesPath, notes);
  console.log(`[prepare] 说明骨架已生成: ${notesPath}\n  填写所有 ${TODO_MARK} 后运行: node tools/release-prepare.mjs lint "${notesPath}" ${tag}\n  再应用: gh release edit ${tag} --draft --notes-file "${notesPath}"`);
}

function lint(file, tag) {
  const version = parseTag(tag);
  const assets = releaseAssets(tag).assets;
  const shas = {
    dmg: digestOf(assets, `GravityBox-${version}-arm64.dmg`),
    zip: digestOf(assets, `GravityBox-${version}-win-x64.zip`),
    exe: digestOf(assets, `GravityBox-${version}-win-x64-setup.exe`),
  };
  const problems = lintReleaseNotes(readFileSync(file, 'utf8'), { version, shas });
  if (problems.length) {
    console.error(problems.map((p) => `✗ ${p}`).join('\n'));
    process.exit(1);
  }
  console.log('✓ 版本说明通过检查');
}

export function parsePrepareCliOptions(args) {
  const opts = { dir: undefined, prev: undefined, winRunId: undefined, dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--dir' || a === '--prev' || a === '--win-run-id') {
      const val = args[i + 1];
      if (!val || val.startsWith('--')) {
        throw new Error(`选项 ${a} 缺少参数值`);
      }
      if (a === '--dir') opts.dir = val;
      else if (a === '--prev') {
        parseTag(val);
        opts.prev = val;
      } else if (a === '--win-run-id') opts.winRunId = val;
      i += 1;
    } else {
      throw new Error(`未知选项: ${a}`);
    }
  }
  return opts;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [mode, a, b, ...rest] = process.argv.slice(2);
  try {
    if (mode === 'prepare') {
      if (!a) throw new Error('缺少版本标签（例如 v1.4.1）');
      const args = [b, ...rest].filter((v) => v !== undefined);
      await prepare(a, parsePrepareCliOptions(args));
    } else if (mode === 'lint') {
      if (!a || !b || rest.length > 0) throw new Error('用法: release-prepare.mjs lint <notes.md> vX.Y.Z');
      lint(a, b);
    } else {
      console.error('用法: release-prepare.mjs prepare vX.Y.Z [--dir D] [--prev vA.B.C] [--win-run-id ID] [--dry-run] | lint <notes.md> vX.Y.Z');
      process.exit(2);
    }
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }
}
