import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  LATEST_SUPPORTED_APP_VERSION,
  MIN_SUPPORTED_APP_VERSION,
  parseSupportedAppVersionsSource,
  SUPPORTED_APP_VERSIONS,
} from './lib/supported-versions.mjs';
import { releaseArchSuffix, releaseDmgName } from './native-target.mjs';
import { fileSha256, sourceDigest } from './release-integrity.mjs';
import { countFiles, parseBrowserLog, parseTestCounts } from './update-acceptance.mjs';

/**
 * 文档一致性检查（只读，供最终发版前运行）：
 * 对比 文档/当前版本验收摘要.json、AGENTS.md、README*.md、公开英文文档与双端清单版本号，
 * 校验其与当前产物、源码摘要及受支持版本真源是否一致。有差异时 exit 1，无差异 exit 0。
 */
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const readText = (path) => readFile(path, 'utf8').catch(() => null);
const readJson = (path) =>
  readFile(path, 'utf8')
    .then(JSON.parse)
    .catch(() => null);
const shorten = (value) => (String(value).length > 22 ? `${String(value).slice(0, 18)}…` : String(value));
const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

const EN_AUDIENCE_LEAK_RE =
  /(?:汉化|词典热同步|dictionary\s+(?:hot\s+)?sync|native_upstream|localization\s+dictionary|pure-data\s+dictionaries|layered\s+dictionaries|third-party\s+UI\s+localization|(?:^|[\s`(/'"[])(?:dict|ui-strings)\/|tools\/coverage-report\.mjs)/gi;

export function parseCargoPackageVersion(tomlText) {
  if (typeof tomlText !== 'string') return null;
  let inPackage = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, '').trim();
    if (!stripped) continue;
    const section = /^\[([^\]]+)\]$/.exec(stripped);
    if (section) {
      inPackage = section[1].trim() === 'package';
      continue;
    }
    if (!inPackage) continue;
    const match = /^version\s*=\s*(?:"([^"]+)"|'([^']+)')$/.exec(stripped);
    if (match) return (match[1] ?? match[2] ?? '').trim() || null;
  }
  return null;
}

/** 解析 Cargo.lock 中指定自有 crate 的 [[package]] 版本号（精确命中 1 个包，否则返回 null）。 */
export function parseCargoLockOwnCrateVersion(lockText, crateName) {
  if (typeof lockText !== 'string' || !crateName) return null;
  const versions = [];
  for (const block of lockText.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    let name = null;
    let version = null;
    for (const rawLine of block.split(/\r?\n/)) {
      const stripped = rawLine.replace(/#.*$/, '').trim();
      if (!stripped) continue;
      if (/^\[/.test(stripped)) break;
      const nameMatch = /^name\s*=\s*"([^"]+)"$/.exec(stripped);
      if (nameMatch) name = nameMatch[1].trim();
      const verMatch = /^version\s*=\s*"([^"]+)"$/.exec(stripped);
      if (verMatch) version = verMatch[1].trim();
    }
    if (name === crateName && version) versions.push(version);
  }
  return versions.length === 1 ? versions[0] : null;
}

function extractSwiftComputedPropertyBody(swiftText, propertyName) {
  if (typeof swiftText !== 'string' || !propertyName) return null;
  const match = new RegExp(`var\\s+${escapeRegExp(propertyName)}\\s*:\\s*String\\s*\\{`).exec(swiftText);
  if (!match) return null;
  const start = match.index + match[0].length;
  let depth = 1;
  let inString = false;
  let escaped = false;
  for (let i = start; i < swiftText.length; i += 1) {
    const ch = swiftText[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) return swiftText.slice(start, i);
  }
  return null;
}

/** 解析 native/AppUpdateManager.swift 中 currentVersion 的 fallback 版本号。 */
export function parseSwiftFallbackVersion(swiftText) {
  const body = extractSwiftComputedPropertyBody(swiftText, 'currentVersion');
  const matches = body ? [...body.matchAll(/return\s+"(\d+\.\d+\.\d+)"/g)] : [];
  return matches.length > 0 ? matches[matches.length - 1][1] : null;
}

/** 解析 native/AppUpdateManager.swift 中 currentBuildDisplay 的 fallback 构建号。 */
export function parseSwiftFallbackBuildNumber(swiftText) {
  const body = extractSwiftComputedPropertyBody(swiftText, 'currentBuildDisplay');
  const match = body ? /return\s+buildStr\.isEmpty\s*\?\s*"(\d+)"\s*:\s*buildStr/.exec(body) : null;
  return match ? match[1] : null;
}

function computeExpectedBuildNumber(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? '').trim());
  return m ? String(Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3])) : null;
}

function compareSemver(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

/** 判断 docs/*.md 是否为中文文档，避免英文受众隔离检查误伤中文技术文档。 */
export function isChineseMarkdownDoc(fileName, text) {
  if (/(?:_ZH|_CN|\.zh-CN|\.zh-Hans)\.md$/i.test(String(fileName ?? ''))) return true;
  if (typeof text !== 'string' || !text.trim()) return false;
  const prose = text.replace(/```[\s\S]*?```/g, '');
  const cjkCount = (prose.match(/[\u3400-\u9fff]/g) ?? []).length;
  const nonSpaceCount = prose.replace(/\s+/g, '').length;
  return cjkCount >= 30 && nonSpaceCount > 0 && cjkCount / nonSpaceCount >= 0.05;
}

function lastAccountExampleEmail(text) {
  let last = null;
  for (const match of text.matchAll(/[\w.+-]+@(?:[\w-]+\.)+[A-Za-z]{2,}/g)) {
    const email = match[0].toLowerCase();
    const prefix = text.slice(Math.max(0, match.index - 7), match.index).toLowerCase();
    if (email.endsWith('@users.noreply.github.com') || prefix === 'mailto:') continue;
    last = match;
  }
  return last ? { text: last[0], line: lineOf(text, last.index) } : null;
}

export function lastClaim(text, regex) {
  let last = null;
  for (const match of text.matchAll(regex)) last = match;
  return last ? { text: last[0], groups: last.slice(1), index: last.index, line: lineOf(text, last.index) } : null;
}

/** 采集文档检查所需的“当前事实”（只读）。 */
export async function collectDocFacts({
  root = repoRoot,
  installedApp = '/Applications/GravityBox.app',
  accountsPath = join(homedir(), 'Library', 'Application Support', 'GravityBox', 'accounts.json'),
  sourceOnly = false,
} = {}) {
  const pkg = await readJson(join(root, 'package.json'));
  const version = pkg?.version ?? null;
  const verified = sourceOnly ? null : await readJson(join(root, '.cache/gate/verified-release.json'));
  const digest = await sourceDigest(root).catch(() => null);
  const verifiedDigest = verified?.digest ?? null;
  const reportDir = !sourceOnly && version ? join(root, '.cache', 'gate', 'reports', version) : null;
  const unitText = reportDir ? await readText(join(reportDir, '单元与集成.log')) : null;
  const browserText = reportDir ? await readText(join(reportDir, '浏览器回归.log')) : null;
  const unit = unitText === null ? null : parseTestCounts(unitText);
  const browser = browserText === null ? null : parseBrowserLog(browserText);
  const dmg = !sourceOnly && version ? join(root, '成品', releaseDmgName(version)) : null;
  const dmgSHA256 = dmg && existsSync(dmg) ? await fileSha256(dmg) : null;
  const installedFiles = !sourceOnly && existsSync(installedApp) ? await countFiles(installedApp) : null;
  const accountsIndex = sourceOnly ? null : await readJson(accountsPath);
  const currentAccount =
    accountsIndex?.accounts?.find((a) => a.id === accountsIndex.current_account_id) ??
    accountsIndex?.accounts?.[0] ??
    null;
  const accountEmails = (accountsIndex?.accounts ?? []).map((a) => a.email).filter(Boolean);
  return {
    version,
    digest,
    verifiedDigest,
    installedApp,
    dmg,
    dmgSHA256,
    installedFiles,
    unit,
    browser,
    currentAccountEmail: currentAccount?.email ?? null,
    accountEmails,
  };
}

async function resolveSupportedVersionBounds(root, supportedVersionsPath, add, bumpChecked) {
  const defaultLocalPath = join(root, 'tools', 'lib', 'supported-versions.mjs');
  const explicitPath = supportedVersionsPath ? resolve(supportedVersionsPath) : null;
  const mustReadLocal =
    explicitPath !== null ||
    existsSync(defaultLocalPath) ||
    resolve(root) === resolve(repoRoot) ||
    existsSync(join(root, 'tools', 'lib'));
  if (mustReadLocal) {
    const targetPath = explicitPath ?? defaultLocalPath;
    bumpChecked();
    if (!existsSync(targetPath)) {
      add(
        'error',
        'SUPPORTED_VERSIONS_MISSING',
        'tools/lib/supported-versions.mjs',
        null,
        `缺少受支持 Antigravity 版本真源 ${targetPath}，拒绝跳过版本校验`,
      );
      return { minVer: null, maxVer: null };
    }
    const parsed = parseSupportedAppVersionsSource(await readText(targetPath));
    if (!parsed) {
      add(
        'error',
        'SUPPORTED_VERSIONS_INVALID',
        'tools/lib/supported-versions.mjs',
        null,
        '受支持 Antigravity 版本真源解析失败或为空，拒绝跳过版本校验',
      );
      return { minVer: null, maxVer: null };
    }
    return { minVer: parsed.minVersion, maxVer: parsed.latestVersion };
  }
  if (SUPPORTED_APP_VERSIONS.length > 0 && MIN_SUPPORTED_APP_VERSION && LATEST_SUPPORTED_APP_VERSION) {
    return { minVer: MIN_SUPPORTED_APP_VERSION, maxVer: LATEST_SUPPORTED_APP_VERSION };
  }
  add(
    'error',
    'SUPPORTED_VERSIONS_INVALID',
    'tools/lib/supported-versions.mjs',
    null,
    '受支持 Antigravity 版本真源为空，拒绝跳过版本校验',
  );
  return { minVer: null, maxVer: null };
}

async function checkSummaryFile(summaryPath, facts, sourceOnly, add, err) {
  const f = '文档/当前版本验收摘要.json';
  const s = await readJson(summaryPath);
  if (!s) {
    if (!sourceOnly) {
      add(
        'error',
        'SUMMARY_MISSING',
        f,
        null,
        '缺少验收摘要文件（仅检查源码文档可传 --source-only；正式发布前需打包并完成实机验收以生成该摘要）',
      );
    }
    return;
  }
  if (sourceOnly) return;
  const auto = s.automated ?? {};
  const expPass = facts.unit?.pass ?? facts.unit?.tests ?? null;
  const hashTarget = s.dmg && existsSync(s.dmg) ? s.dmg : facts.dmg;
  const actualDmg = hashTarget && existsSync(hashTarget) && s.dmgSHA256 ? await fileSha256(hashTarget) : null;
  const checks = [
    [
      facts.version,
      'SUMMARY_VERSION_MISMATCH',
      `version ${shorten(s.version)} ≠ 实际 ${facts.version}`,
      s.version === facts.version,
    ],
    [
      facts.digest && s.sourceDigest,
      'SUMMARY_SOURCE_STALE',
      `sourceDigest ${shorten(s.sourceDigest)} ≠ 当前 ${shorten(facts.digest)}`,
      s.sourceDigest === facts.digest,
    ],
    [
      facts.digest && s.revision,
      'SUMMARY_REVISION_STALE',
      `revision ${shorten(s.revision)} ≠ 当前 ${facts.digest?.slice(0, 8)}`,
      s.revision === facts.digest?.slice(0, 8),
    ],
    [s.dmg, 'SUMMARY_DMG_PATH_MISSING', `摘要 DMG 路径不存在：${s.dmg}`, existsSync(s.dmg ?? '')],
    [
      actualDmg,
      'SUMMARY_DMG_MISMATCH',
      `dmgSHA256 ${shorten(s.dmgSHA256)} ≠ 实际 ${shorten(actualDmg)}`,
      s.dmgSHA256?.toLowerCase() === actualDmg,
    ],
    [
      facts.installedFiles !== null && typeof s.installedFilesVerified === 'number',
      'SUMMARY_INSTALLED_FILES_MISMATCH',
      `installedFilesVerified ${s.installedFilesVerified} ≠ 实机 ${facts.installedFiles}`,
      s.installedFilesVerified === facts.installedFiles,
    ],
    [
      expPass != null && auto.unitIntegrationPassed != null,
      'SUMMARY_UNIT_COUNT_MISMATCH',
      `automated.unitIntegrationPassed ${auto.unitIntegrationPassed} ≠ 通过数 ${expPass}`,
      auto.unitIntegrationPassed === expPass,
    ],
    [
      facts.unit?.tests != null && auto.unitIntegrationTotal != null,
      'SUMMARY_UNIT_TOTAL_MISMATCH',
      `automated.unitIntegrationTotal ${auto.unitIntegrationTotal} ≠ 总数 ${facts.unit?.tests}`,
      auto.unitIntegrationTotal === facts.unit?.tests,
    ],
    [
      facts.unit?.skipped != null && auto.unitIntegrationSkipped != null,
      'SUMMARY_UNIT_SKIPPED_MISMATCH',
      `automated.unitIntegrationSkipped ${auto.unitIntegrationSkipped} ≠ 跳过数 ${facts.unit?.skipped}`,
      auto.unitIntegrationSkipped === facts.unit?.skipped,
    ],
    [
      (facts.unit?.fail ?? 0) > 0 || (auto.unitIntegrationFailed ?? 0) > 0,
      'SUMMARY_UNIT_FAILED',
      `单元与集成存在失败用例（fail=${facts.unit?.fail ?? auto.unitIntegrationFailed}）`,
      false,
    ],
    [
      s.manualAcceptanceStatus === 'stale' ||
        (s.manualAcceptanceDmgSHA256 &&
          s.dmgSHA256 &&
          String(s.manualAcceptanceDmgSHA256).toLowerCase() !== String(s.dmgSHA256).toLowerCase()),
      'SUMMARY_MANUAL_ACCEPTANCE_STALE',
      `人工验收记录绑定的 DMG 哈希与当前成品不一致（status=${s.manualAcceptanceStatus ?? 'mismatch'}），需重新实机验收`,
      false,
    ],
    [
      facts.browser?.passed != null && auto.browserPassed != null,
      'SUMMARY_BROWSER_COUNT_MISMATCH',
      `automated.browserPassed ${auto.browserPassed} ≠ 日志 ${facts.browser?.passed}`,
      auto.browserPassed === facts.browser?.passed,
    ],
  ];
  for (const [when, code, msg, ok] of checks) {
    if (when) err(code, f, msg, ok);
  }
}

async function checkManifestVersions(root, ver, add, err) {
  const lockVer = (json) => {
    const top = json?.version ?? null;
    const pkg = json?.packages?.['']?.version ?? null;
    return !top || !pkg || top !== pkg ? (top && pkg ? `${top} (packages[""]=${pkg})` : (top ?? pkg)) : top;
  };
  const manifestSpecs = [
    [
      'windows/app/package.json',
      'WIN_MANIFEST_VERSION_MISMATCH',
      async (p) => (await readJson(p))?.version ?? null,
      '版本号',
    ],
    [
      'windows/app/package-lock.json',
      'WIN_MANIFEST_VERSION_MISMATCH',
      async (p) => lockVer(await readJson(p)),
      '版本号',
    ],
    [
      'windows/app/src-tauri/tauri.conf.json',
      'WIN_MANIFEST_VERSION_MISMATCH',
      async (p) => (await readJson(p))?.version ?? null,
      '版本号',
    ],
    [
      'windows/app/src-tauri/Cargo.toml',
      'WIN_MANIFEST_VERSION_MISMATCH',
      async (p) => parseCargoPackageVersion(await readText(p)),
      '[package].version',
    ],
    [
      'windows/win-helper/Cargo.toml',
      'WIN_MANIFEST_VERSION_MISMATCH',
      async (p) => parseCargoPackageVersion(await readText(p)),
      '[package].version',
    ],
    [
      'windows/app/src-tauri/Cargo.lock',
      'WIN_MANIFEST_VERSION_MISMATCH',
      async (p) => parseCargoLockOwnCrateVersion(await readText(p), 'gravitybox-desktop'),
      '自有 crate gravitybox-desktop 版本',
    ],
    [
      'windows/win-helper/Cargo.lock',
      'WIN_MANIFEST_VERSION_MISMATCH',
      async (p) => parseCargoLockOwnCrateVersion(await readText(p), 'gravitybox-win-helper'),
      '自有 crate gravitybox-win-helper 版本',
    ],
  ];
  for (const [rel, code, reader, label] of manifestSpecs) {
    const full = join(root, ...rel.split('/'));
    if (!existsSync(full)) continue;
    const actual = await reader(full);
    err(code, rel, actual ? `${label} ${actual} ≠ 实际 ${ver}` : `无法解析${label}（期望 ${ver}）`, actual === ver);
  }

  const swiftRel = 'native/AppUpdateManager.swift';
  const swiftPath = join(root, ...swiftRel.split('/'));
  if (existsSync(swiftPath)) {
    const swiftText = await readText(swiftPath);
    const fbVer = parseSwiftFallbackVersion(swiftText);
    const fbMsg = fbVer
      ? `Swift currentVersion fallback 版本 ${fbVer} ≠ 实际 ${ver}`
      : `无法解析 Swift currentVersion fallback 版本（期望 ${ver}）`;
    err('MAC_MANIFEST_VERSION_MISMATCH', swiftRel, fbMsg, fbVer === ver);
    const expBuild = computeExpectedBuildNumber(ver);
    const fbBuild = parseSwiftFallbackBuildNumber(swiftText);
    if (expBuild && fbBuild !== null) {
      err(
        'MAC_MANIFEST_VERSION_MISMATCH',
        swiftRel,
        `Swift currentBuildDisplay fallback 构建号 ${fbBuild} ≠ 期望 ${expBuild}`,
        fbBuild === expBuild,
      );
    }
  }

  for (const rel of ['windows/app/src/pages/AboutPage.tsx', 'windows/app/src/lib/tauri.ts']) {
    const full = join(root, ...rel.split('/'));
    if (!existsSync(full)) continue;
    const m = (await readText(full))?.match(/__APP_VERSION__\s*:\s*'(\d+\.\d+\.\d+)'/);
    if (m) err('WIN_MANIFEST_VERSION_MISMATCH', rel, `前端 fallback 版本 ${m[1]} ≠ 实际 ${ver}`, m[1] === ver);
  }

  const pkgScripts = new Set(Object.keys((await readJson(join(root, 'package.json')))?.scripts ?? {}));
  for (const docRel of ['README.md', 'README_ZH.md', 'CONTRIBUTING.md']) {
    const docText = await readText(join(root, docRel));
    if (!docText) continue;
    for (const m of docText.matchAll(/\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g)) {
      if (!pkgScripts.has(m[1])) {
        add(
          'error',
          'DOC_NPM_SCRIPT_MISSING',
          docRel,
          lineOf(docText, m.index),
          `文档引用的脚本 npm run ${m[1]} 在 package.json 中不存在`,
        );
      }
    }
  }
}

export async function checkDocs({
  root = repoRoot,
  summaryPath = join(root, '文档', '当前版本验收摘要.json'),
  agentsPath = join(root, 'AGENTS.md'),
  readmePath = join(root, 'README.md'),
  readmeZhPath = join(root, 'README_ZH.md'),
  readmeZhLegacyPath = join(root, 'README.zh-CN.md'),
  readmeEnPath = join(root, 'README_EN.md'),
  changelogPath = join(root, 'CHANGELOG.md'),
  projectPath = join(root, 'PROJECT.md'),
  securityPath = join(root, 'SECURITY.md'),
  supportedVersionsPath,
  screenshotsReadmePath = join(root, 'assets/screenshots/README.md'),
  installedApp = '/Applications/GravityBox.app',
  accountsPath = join(homedir(), 'Library', 'Application Support', 'GravityBox', 'accounts.json'),
  facts: injectedFacts,
  sourceOnly = false,
} = {}) {
  const facts = injectedFacts ?? (await collectDocFacts({ root, installedApp, accountsPath, sourceOnly }));
  const issues = [];
  let checked = 0;
  const add = (level, code, file, line, message) => issues.push({ level, code, file, line, message });
  const err = (code, file, message, condition, line = null) => {
    checked += 1;
    if (!condition) add('error', code, file, line, message);
  };

  if (!facts.digest) add('error', 'SOURCE_UNAVAILABLE', '源码', null, '当前源码不完整，无法计算摘要，不得继承历史验收');
  if (!sourceOnly && facts.digest && facts.verifiedDigest) {
    err(
      'SOURCE_NOT_VERIFIED',
      '源码',
      '当前源码与验证记录不同，不能继承历史验收',
      facts.digest === facts.verifiedDigest,
    );
  }
  await checkSummaryFile(summaryPath, facts, sourceOnly, add, err);

  const checkDocFile = async (file, path) => {
    const text = await readText(path);
    if (text === null) {
      add('error', 'DOC_MISSING', file, null, '缺少文档文件');
      return;
    }
    if (!sourceOnly) {
      for (const m of text.matchAll(/成品\/(GravityBox-[0-9]+\.[0-9]+\.[0-9]+-(?:arm64|x86_64)\.dmg)/g)) {
        if (!m[1].endsWith(`-${releaseArchSuffix()}.dmg`)) continue;
        const msg = `文档引用的成品 DMG 不存在：成品/${m[1]}`;
        err('DOC_DMG_PATH_MISSING', file, msg, existsSync(join(root, '成品', m[1])), lineOf(text, m.index));
      }
    }
    const ver =
      lastClaim(text, /#\s*GravityBox\s+v?(\d+\.\d+\.\d+)/g) ??
      lastClaim(text, /GravityBox\s+(?:\(\s*)?[`*]?v?(\d+\.\d+\.\d+)[`*]?(?:\s*\))?/gm);
    if (ver && facts.version) {
      const msg = `版本 ${ver.groups[0]} ≠ 实际 ${facts.version}`;
      err('DOC_VERSION_MISMATCH', file, msg, ver.groups[0] === facts.version, ver.line);
    }
    if (sourceOnly) return;
    const unit = lastClaim(text, /(\d+)\/(\d+)\s*单元与集成/g);
    if (unit && (facts.unit?.pass != null || facts.unit?.tests != null)) {
      const expP = facts.unit.pass ?? facts.unit.tests;
      const expT = facts.unit.tests ?? expP;
      const ok = Number(unit.groups[0]) === expP && Number(unit.groups[1]) === expT;
      err('DOC_UNIT_COUNT_STALE', file, `最近声明 ${unit.text.trim()} ≠ 日志 ${expP}/${expT}`, ok, unit.line);
    }
    const br = lastClaim(text, /(\d+)\/(\d+)\s*(?:独立)?浏览器/g);
    if (br && facts.browser?.passed != null) {
      const bp = facts.browser.passed;
      const ok = Number(br.groups[0]) === bp && Number(br.groups[1]) === bp;
      err('DOC_BROWSER_COUNT_STALE', file, `最近声明 ${br.text.trim()} ≠ 日志 ${bp}`, ok, br.line);
    }
    const dg = lastClaim(text, /(?:sourceDigest|源码摘要)[^\n]{0,40}?\b([0-9a-f]{8,64})\b/gi);
    if (dg && facts.digest) {
      const ok = facts.digest.startsWith(dg.groups[0]) || dg.groups[0].startsWith(facts.digest);
      const msg = `sourceDigest ${shorten(dg.groups[0])} ≠ 当前 ${shorten(facts.digest)}`;
      err('DOC_SOURCE_STALE', file, msg, ok, dg.line);
    }
    const rv = lastClaim(text, /revision[^\n]{0,30}?\b([0-9a-f]{8,64})\b/gi);
    if (rv && facts.digest) {
      const rev8 = facts.digest.slice(0, 8);
      const ok = facts.digest.startsWith(rv.groups[0]) || rv.groups[0].startsWith(rev8);
      err('DOC_REVISION_STALE', file, `revision ${shorten(rv.groups[0])} ≠ 当前 ${rev8}`, ok, rv.line);
    }
    const em = lastAccountExampleEmail(text);
    if (em) {
      if (facts.currentAccountEmail) {
        const msg = `账号示例 ${em.text} ≠ 当前激活账号（号池共 ${facts.accountEmails.length} 个账号）`;
        err('DOC_ACCOUNT_STALE', file, msg, em.text.toLowerCase() === facts.currentAccountEmail.toLowerCase(), em.line);
      } else if (facts.accountEmails.length) {
        add('warning', 'DOC_ACCOUNT_UNVERIFIED', file, em.line, `无法确认当前账号，账号示例 ${em.text} 未比对`);
      }
    }
  };

  const { minVer, maxVer } = await resolveSupportedVersionBounds(root, supportedVersionsPath, add, () => {
    checked += 1;
  });

  const checkRange = (file, text) => {
    if (!minVer || !maxVer || !text) return;
    const minRe = new RegExp(`(?:\`?${escapeRegExp(minVer)}\`?)\\s*(?:–|—|~|～|-)\\s*\`?(\\d+\\.\\d+\\.\\d+)\`?`, 'g');
    for (const m of text.matchAll(minRe)) {
      const msg = `受支持 Antigravity 版本上限 ${m[1]} ≠ 受支持版本真源最新版本 ${maxVer}`;
      err('DOC_SUPPORTED_BUNDLE_STALE', file, msg, m[1] === maxVer, lineOf(text, m.index));
    }
    const fullRe =
      /(?:verified|已验证|受支持官方正式版)\s+`?(\d+\.\d+\.\d+)`?\s*(?:–|—|~|～|-)\s*`?(\d+\.\d+\.\d+)`?/gi;
    for (const m of text.matchAll(fullRe)) {
      const msg = `受支持 Antigravity 版本区间 ${m[1]}–${m[2]} ≠ 受支持版本真源 ${minVer}–${maxVer}`;
      err('DOC_SUPPORTED_BUNDLE_STALE', file, msg, m[1] === minVer && m[2] === maxVer, lineOf(text, m.index));
    }
  };

  const checkEnIsolation = (file, text) => {
    if (!text) return;
    checked += 1;
    const leak = lastClaim(text, EN_AUDIENCE_LEAK_RE);
    if (leak) {
      const msg = `公开英文文档 ${file} 不得包含面向中文受众的退役汉化/词典或已删目录引用：${leak.text.trim()}`;
      add('error', 'DOC_EN_AUDIENCE_LEAK', file, leak.line, msg);
    }
  };

  const checkRetiredPdf = (file, text) => {
    const c = text ? lastClaim(text, /(?:PNG\s*\/\s*PDF|PDF\s+card\s+export|离线单卡\s*PNG\s*\/\s*PDF)/gi) : null;
    if (c) add('error', 'DOC_RETIRED_FEATURE_STALE', file, c.line, `文档仍提及已移除的 PDF 导出能力：${c.text}`);
  };

  if (existsSync(agentsPath)) {
    await checkDocFile('AGENTS.md', agentsPath);
    checkRange('AGENTS.md', await readText(agentsPath));
  }
  await checkDocFile('README.md', readmePath);
  const readmeMainText = await readText(readmePath);
  checkRange('README.md', readmeMainText);
  if (readmeMainText !== null) checkEnIsolation('README.md', readmeMainText);
  checkRetiredPdf('README.md', readmeMainText);

  for (const rel of ['CONTRIBUTING.md', 'THIRD_PARTY_NOTICES.md', 'SECURITY.md']) {
    const abs = rel === 'SECURITY.md' ? securityPath : join(root, rel);
    if (!existsSync(abs)) continue;
    const txt = await readText(abs);
    checkEnIsolation(rel, txt);
    checkRange(rel, txt);
  }
  const docsDir = join(root, 'docs');
  if (existsSync(docsDir)) {
    const names = (await readdir(docsDir, { withFileTypes: true }))
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => e.name)
      .sort();
    for (const name of names) {
      const rel = `docs/${name}`;
      const txt = await readText(join(docsDir, name));
      checkRange(rel, txt);
      if (txt !== null && !isChineseMarkdownDoc(name, txt)) checkEnIsolation(rel, txt);
    }
  }

  if (existsSync(readmeZhPath)) {
    await checkDocFile('README_ZH.md', readmeZhPath);
    const zhText = await readText(readmeZhPath);
    checkRange('README_ZH.md', zhText);
    checkRetiredPdf('README_ZH.md', zhText);
    if (readmeMainText && zhText && !existsSync(readmeEnPath)) {
      const zhOk = /href=["'](?:\.\/)?README_ZH\.md["']|\]\((?:\.\/)?README_ZH\.md\)/.test(readmeMainText);
      const enOk = /href=["'](?:\.\/)?README\.md["']|\]\((?:\.\/)?README\.md\)/.test(zhText);
      err('DOC_BILINGUAL_SWITCH_MISSING', 'README.md', 'README.md 缺少指向 ./README_ZH.md 的简体中文切换链接', zhOk);
      err('DOC_BILINGUAL_SWITCH_MISSING', 'README_ZH.md', 'README_ZH.md 缺少指向 ./README.md 的英文切换链接', enOk);
    }
  }
  for (const [rel, p] of [
    ['README.zh-CN.md', readmeZhLegacyPath],
    ['README_EN.md', readmeEnPath],
  ]) {
    if (!existsSync(p)) continue;
    await checkDocFile(rel, p);
    checkRange(rel, await readText(p));
  }

  if (existsSync(changelogPath) && facts.version) {
    const txt = await readText(changelogPath);
    if (txt === null) {
      add('error', 'DOC_MISSING', 'CHANGELOG.md', null, '缺少文档文件');
    } else {
      const ev = escapeRegExp(facts.version);
      const hasSec = new RegExp(`^##\\s+\\[${ev}\\](?:\\s|$)`, 'm').test(txt);
      err('CHANGELOG_VERSION_MISSING', 'CHANGELOG.md', `CHANGELOG.md 缺少 ## [${facts.version}] 条目`, hasSec);
      const u = lastClaim(txt, /^\[Unreleased\]:\s*(.+)$/gm);
      if (u) {
        const cmpOk = new RegExp(`/compare/v${ev}\\.\\.\\.HEAD\\s*$`).test(u.groups[0]);
        const linkOk = new RegExp(`^\\[${ev}\\]:\\s*https?://`, 'm').test(txt);
        err(
          'CHANGELOG_UNRELEASED_LINK_STALE',
          'CHANGELOG.md',
          `[Unreleased] 对比链接未指向 v${facts.version}...HEAD`,
          cmpOk,
          u.line,
        );
        err('CHANGELOG_VERSION_LINK_MISSING', 'CHANGELOG.md', `CHANGELOG.md 缺少 [${facts.version}] 对比链接`, linkOk);
      }
    }
  }

  if (existsSync(projectPath) && facts.version) {
    const txt = await readText(projectPath);
    if (txt !== null) {
      const c = lastClaim(txt, /GravityBox\s*(?:\(\s*)?[`*]?v?(\d+\.\d+\.\d+)[`*]?(?:\s*\))?/gm);
      if (c)
        err(
          'DOC_VERSION_MISMATCH',
          'PROJECT.md',
          `版本 ${c.groups[0]} ≠ 实际 ${facts.version}`,
          c.groups[0] === facts.version,
          c.line,
        );
      else err('DOC_VERSION_MISSING', 'PROJECT.md', `PROJECT.md 未声明当前版本 ${facts.version}`, false);
      checkRange('PROJECT.md', txt);
      checkRetiredPdf('PROJECT.md', txt);
    }
  }

  if (existsSync(securityPath) && facts.version) {
    const txt = await readText(securityPath);
    const mm = /^(\d+)\.(\d+)\.\d+$/.exec(facts.version);
    if (txt !== null && mm) {
      const series = `${mm[1]}.${mm[2]}.x`;
      const row = new RegExp(`^\\|\\s*\`?${escapeRegExp(series)}\`?\\s*\\|([^\\n]+)`, 'mi').exec(txt);
      const cell = row?.[1] ?? '';
      const ok =
        Boolean(row) &&
        !/pre-release|upcoming|construction/i.test(cell) &&
        /(?:white_check_mark|当前维护|\bsupported\b)/i.test(cell);
      err(
        'SECURITY_VERSION_STALE',
        'SECURITY.md',
        `SECURITY.md 受支持版本表缺少当前维护系列 ${series}（不得仍标 Pre-release/upcoming）`,
        ok,
      );
    }
  }

  const bugReportPath = join(root, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml');
  if (existsSync(bugReportPath) && minVer && maxVer) {
    const txt = await readText(bugReportPath);
    const re = /Stable\s*\(\s*(\d+\.\d+\.\d+)\s*(?:–|—|~|～|-)\s*(\d+\.\d+\.\d+)\s*\)/g;
    const ranges = txt
      ? [...txt.matchAll(re)].map((m) => ({ lower: m[1], upper: m[2], line: lineOf(txt, m.index) }))
      : [];
    if (ranges.length > 0) {
      const lo = [...ranges].sort((a, b) => compareSemver(a.lower, b.lower))[0];
      const hi = [...ranges].sort((a, b) => compareSemver(a.upper, b.upper)).at(-1);
      const f = '.github/ISSUE_TEMPLATE/bug_report.yml';
      err(
        'DOC_SUPPORTED_BUNDLE_STALE',
        f,
        `Issue 模板最早 Antigravity 版本下限 ${lo.lower} ≠ 受支持版本真源最低版本 ${minVer}`,
        lo.lower === minVer,
        lo.line,
      );
      err(
        'DOC_SUPPORTED_BUNDLE_STALE',
        f,
        `Issue 模板最新 Antigravity 版本上限 ${hi.upper} ≠ 受支持版本真源最新版本 ${maxVer}`,
        hi.upper === maxVer,
        hi.line,
      );
    }
  }

  if (existsSync(screenshotsReadmePath) && facts.version) {
    const txt = await readText(screenshotsReadmePath);
    const c = txt ? lastClaim(txt, /about\.png[^\n]*?\bv?(\d+\.\d+\.\d+)\b/g) : null;
    if (c)
      err(
        'DOC_VERSION_MISMATCH',
        'assets/screenshots/README.md',
        `about.png 说明版本 ${c.groups[0]} ≠ 实际 ${facts.version}`,
        c.groups[0] === facts.version,
        c.line,
      );
  }

  if (facts.version) await checkManifestVersions(root, facts.version, add, err);

  const errors = issues.filter((issue) => issue.level === 'error').length;
  return { ok: errors === 0, issues, checked, errorCount: errors, warningCount: issues.length - errors, facts };
}

export function formatIssues(issues) {
  return issues.map(
    (issue) =>
      `${issue.level === 'error' ? '[错误]' : '[提示]'} ${issue.code} ${issue.file}${issue.line ? `:${issue.line}` : ''} ${issue.message}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const option = (name) => {
      const index = args.indexOf(name);
      if (index < 0) return undefined;
      const val = args[index + 1];
      if (val === undefined || val === '' || val.startsWith('--')) throw new Error(`参数 ${name} 缺少有效值`);
      return val;
    };
    const result = await checkDocs({
      root: resolve(option('--root') ?? repoRoot),
      sourceOnly: args.includes('--source-only'),
      ...(option('--installed') ? { installedApp: resolve(option('--installed')) } : {}),
      ...(option('--accounts') ? { accountsPath: resolve(option('--accounts')) } : {}),
    });
    if (args.includes('--json')) {
      process.stdout.write(
        `${JSON.stringify({ ok: result.ok, checked: result.checked, errorCount: result.errorCount, warningCount: result.warningCount, issues: result.issues }, null, 2)}\n`,
      );
    } else {
      for (const line of formatIssues(result.issues)) process.stdout.write(`${line}\n`);
      process.stdout.write(
        `检查完成：${result.checked} 项，发现 ${result.errorCount} 处不一致${result.warningCount ? `、${result.warningCount} 处提示` : ''}\n`,
      );
    }
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`[check-docs] ${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}
