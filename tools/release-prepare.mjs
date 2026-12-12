#!/usr/bin/env node
// 草稿发版辅助：下载 Windows 打包产物 → 校验 SHA-256 sidecar → 无 --clobber 上传到草稿 → 全平台 inspect → 生成双语说明骨架。
// 用法：
//   node tools/release-prepare.mjs prepare vX.Y.Z [--dir <目录>] [--prev vA.B.C] [--dry-run]
//   node tools/release-prepare.mjs lint <notes.md> vX.Y.Z      # 校验说明：占位符、SHA、更新弹窗块、英文受众隔离
// 永不公开 Release，永不使用 --clobber；公开仍须走 publish-release.yml。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG_RE = /^v(\d+\.\d+\.\d+)$/;
const TODO_MARK = 'TODO(release-notes)';
const FORBIDDEN_EN = /汉化|词典|热同步|官中|native_upstream|locali[sz]ation|dictionary|hot[- ]?sync/i;

export function parseTag(tag) {
  const m = TAG_RE.exec(tag || '');
  if (!m) throw new Error(`标签格式应为 vX.Y.Z，收到: ${tag}`);
  return m[1];
}

export function windowsAssetNames(version) {
  const zip = `GravityBox-${version}-win-x64.zip`;
  const exe = `GravityBox-${version}-win-x64-setup.exe`;
  return [zip, `${zip}.sha256`, exe, `${exe}.sha256`, 'release-manifest-win.json'];
}

export function parseSha256Sidecar(text, fileName) {
  const line = String(text).split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  const m = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(line);
  if (!m) throw new Error(`无效的 SHA-256 sidecar: ${fileName}`);
  if (m[2] && basename(m[2]) !== fileName) throw new Error(`sidecar 文件名不匹配: 期望 ${fileName}，实际 ${m[2]}`);
  return m[1].toLowerCase();
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function verifyWindowsAssets(dir, version) {
  const result = {};
  for (const name of windowsAssetNames(version)) {
    if (!existsSync(join(dir, name))) throw new Error(`缺少产物: ${name}`);
  }
  for (const name of windowsAssetNames(version).filter((n) => /\.(zip|exe)$/.test(n))) {
    const expected = parseSha256Sidecar(readFileSync(join(dir, `${name}.sha256`), 'utf8'), name);
    const actual = sha256File(join(dir, name));
    if (expected !== actual) throw new Error(`SHA-256 不一致: ${name}\n  sidecar ${expected}\n  实际    ${actual}`);
    result[name.endsWith('.zip') ? 'zip' : 'exe'] = actual;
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

export function lintReleaseNotes(text, { version, shas }) {
  const problems = [];
  if (text.includes(TODO_MARK)) problems.push(`仍含未填写的 ${TODO_MARK} 占位符`);
  for (const [label, sha] of Object.entries(shas)) {
    if (!sha || !text.includes(sha)) problems.push(`缺少 ${label} 的真实 SHA-256`);
  }
  const enBlock = /<!-- app-update-en\n([\s\S]*?)-->/.exec(text);
  const zhBlock = /<!-- app-update-zh\n([\s\S]*?)-->/.exec(text);
  if (!enBlock || !/^- \S/m.test(enBlock[1])) problems.push('缺少有效的 <!-- app-update-en --> 要点块');
  if (!zhBlock || !/^- \S/m.test(zhBlock[1])) problems.push('缺少有效的 <!-- app-update-zh --> 要点块');
  const englishOnly = text.replace(/<details>[\s\S]*?<\/details>/, '').replace(/<!-- app-update-zh[\s\S]*?-->/, '');
  const hit = FORBIDDEN_EN.exec(englishOnly);
  if (hit) problems.push(`英文部分不得提及汉化/词典/热同步/官中避让（命中: ${hit[0]}）`);
  if (!text.includes(`GravityBox-${version}-arm64.dmg`)) problems.push('缺少 DMG 文件名');
  return problems;
}

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }).trim();

function latestSuccessfulRun(workflow, tag) {
  const out = sh('gh', ['run', 'list', '--workflow', workflow, '--branch', tag, '--status', 'success', '--limit', '1', '--json', 'databaseId,headSha']);
  const run = JSON.parse(out)[0];
  if (!run) throw new Error(`未找到 ${workflow} 在 ${tag} 上的成功运行`);
  return run;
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

async function prepare(tag, opts) {
  const version = parseTag(tag);
  const repo = repoName();
  const dir = resolve(opts.dir || join('成品', `release-${tag}`));
  mkdirSync(dir, { recursive: true });
  const commit = sh('git', ['rev-list', '-n', '1', tag]);
  const winRun = latestSuccessfulRun('package-windows.yml', tag);
  const macRun = latestSuccessfulRun('release.yml', tag);
  for (const [name, run] of [['Package Windows', winRun], ['Release', macRun]]) {
    if (run.headSha !== commit) throw new Error(`${name} 运行的提交 ${run.headSha} 与标签 ${tag} (${commit}) 不一致`);
  }
  console.log(`[prepare] ${tag} @ ${commit.slice(0, 7)}  Windows run ${winRun.databaseId} / Release run ${macRun.databaseId}`);

  if (!readdirSync(dir).some((f) => f.endsWith('-setup.exe'))) {
    sh('gh', ['run', 'download', String(winRun.databaseId), '-n', 'gravitybox-windows-x64', '-D', dir], { stdio: 'inherit' });
  }
  const winShas = verifyWindowsAssets(dir, version);
  console.log(`[prepare] Windows 产物 SHA-256 已校验: zip=${winShas.zip.slice(0, 12)}… exe=${winShas.exe.slice(0, 12)}…`);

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

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [mode, a, b, ...rest] = process.argv.slice(2);
  try {
    if (mode === 'prepare') {
      const args = [b, ...rest].filter(Boolean);
      const opt = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
      await prepare(a, { dir: opt('--dir'), prev: opt('--prev'), dryRun: args.includes('--dry-run') });
    } else if (mode === 'lint') {
      lint(a, b);
    } else {
      console.error('用法: release-prepare.mjs prepare vX.Y.Z [--dir D] [--prev vA.B.C] [--dry-run] | lint <notes.md> vX.Y.Z');
      process.exit(2);
    }
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }
}
