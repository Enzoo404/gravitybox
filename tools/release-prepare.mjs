#!/usr/bin/env node
// 草稿发版说明辅助：基于 release.yml 已汇聚的双端 8 附件草稿生成双语说明骨架，或校验说明文本。
// 用法：
//   node tools/release-prepare.mjs prepare vX.Y.Z [--dir <目录>] [--prev vA.B.C]
//   node tools/release-prepare.mjs lint <notes.md> vX.Y.Z      # 校验说明：占位符、SHA、更新弹窗块、英文受众隔离
// 永不上传或覆盖附件，永不公开 Release；公开仍须走 publish-release.yml。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG_RE = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const TODO_MARK = 'TODO(release-notes)';
const FORBIDDEN_EN = /汉化|词典|热同步|官中|native_upstream|locali[sz]ation|dictionary|hot[- ]?sync/i;
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;

export function parseTag(tag) {
  const m = TAG_RE.exec(tag || '');
  if (!m) throw new Error(`标签格式应为 vX.Y.Z（不含前导零），收到: ${tag}`);
  return m[1];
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

function repoName() {
  return process.env.GITHUB_REPOSITORY || sh('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
}

function releaseAssets(tag) {
  return JSON.parse(sh('gh', ['release', 'view', tag, '--json', 'isDraft,assets']));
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

function prepare(tag, opts) {
  const version = parseTag(tag);
  const repo = repoName();
  const dir = resolve(opts.dir || join('成品', `release-${tag}`));
  const rel = releaseAssets(tag);
  if (!rel.isDraft) throw new Error(`${tag} 已公开，仅支持为草稿生成发布说明骨架`);

  const assets = rel.assets ?? [];
  const dmgSha = digestOf(assets, `GravityBox-${version}-arm64.dmg`);
  const zipSha = digestOf(assets, `GravityBox-${version}-win-x64.zip`);
  const exeSha = digestOf(assets, `GravityBox-${version}-win-x64-setup.exe`);
  mkdirSync(dir, { recursive: true });
  const notes = renderReleaseNotes({ version, repo, prevTag: opts.prev || prevTagOf(tag), dmgSha, zipSha, exeSha });
  const notesPath = join(dir, 'release-notes.md');
  writeFileSync(notesPath, notes);
  console.log(`[prepare] 说明骨架已生成: ${notesPath}\n  填写所有 ${TODO_MARK} 后运行: node tools/release-prepare.mjs lint "${notesPath}" ${tag}\n  再应用: gh release edit ${tag} --draft --notes-file "${notesPath}"`);
}

function lint(file, tag) {
  const version = parseTag(tag);
  const assets = releaseAssets(tag).assets ?? [];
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
  const opts = { dir: undefined, prev: undefined };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dir' || a === '--prev') {
      const val = args[i + 1];
      if (!val || val.startsWith('--')) {
        throw new Error(`选项 ${a} 缺少参数值`);
      }
      if (a === '--dir') opts.dir = val;
      else {
        parseTag(val);
        opts.prev = val;
      }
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
      prepare(a, parsePrepareCliOptions(args));
    } else if (mode === 'lint') {
      if (!a || !b || rest.length > 0) throw new Error('用法: release-prepare.mjs lint <notes.md> vX.Y.Z');
      lint(a, b);
    } else {
      console.error('用法: release-prepare.mjs prepare vX.Y.Z [--dir D] [--prev vA.B.C] | lint <notes.md> vX.Y.Z');
      process.exit(2);
    }
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }
}
