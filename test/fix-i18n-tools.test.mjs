import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  WINDOWS_ONLY_PATHS,
  fileSha256,
  sourceDigest,
  windowsSourceDigest,
  writeSha256Sidecar,
} from '../tools/release-integrity.mjs';
import {
  applyStagedNewModels,
  evaluateNewModelStagingCandidate,
} from '../tools/auto-update-pricing.mjs';
import {
  optionalReleaseAssetNames,
  releaseAssetNames,
  validateDraft,
  verifyAcceptedFiles,
} from '../tools/release-control.mjs';
import { generateIcons, resolveChromeBin } from '../tools/generate-icons.mjs';
import {
  verifyWinSkipBuildBinaries,
  writeWinReleaseBuildMeta,
} from '../tools/package-win.mjs';
import { resolveVerifiedWinBinaryHashes } from '../tools/gate/paths.mjs';
import { scanContentForPrivacy, scanDirectoryForPrivacy } from '../tools/check-privacy.mjs';
import { copyExecutableFile } from '../tools/package-mac.mjs';
import { RAW_RESPONSE_MODEL_VARIANTS, validateCatalogMetadata } from '../tools/sync-pricing-feed.mjs';
import { checkDocs } from '../tools/check-docs.mjs';
import { parseBenchmarkArgs } from '../tools/benchmark-usage.mjs';
import { extractFromRunningApp } from '../tools/extract-ui-strings.mjs';
import { HUD_I18N } from '../runtime/hud-i18n.js';
import {
  clearObservedIdeModelsForTest,
  registerObservedIdeModels,
  resetAndRegisterRemoteModelMetadata,
} from '../dist/model-catalog.js';
import { resolveModelCapacity } from '../dist/hud/model-catalog.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function extractPlaceholders(value) {
  const names = new Set();
  for (const match of String(value).matchAll(/\{([a-zA-Z0-9_.-]+)\}/g)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

test('IT-01: windowsSourceDigest 纳入 WINDOWS_ONLY_PATHS，同时 macOS sourceDigest 绝对隔离', async (t) => {
  const expectedWinOnly = [
    'tools/package-win.mjs',
    'tools/gravitybox-win.nsi',
    'tools/dev-win.mjs',
    'tools/smoke-test-win-package.mjs',
    'test/windows-platform.test.mjs',
    '.github/workflows/ci-windows.yml',
    '.github/workflows/package-windows.yml',
  ];
  for (const rel of expectedWinOnly) {
    assert.equal(WINDOWS_ONLY_PATHS.has(rel), true, `WINDOWS_ONLY_PATHS 必须包含 ${rel}`);
  }

  const fakeRoot = await mkdtemp(join(tmpdir(), 'gb-it01-digest-'));
  t.after(() => rm(fakeRoot, { recursive: true, force: true }));

  for (const dir of [
    'src', 'runtime', 'native', 'tools', 'test', 'dict', 'ui-strings', 'assets', 'licenses',
    '.github/workflows', 'windows/win-helper/src',
  ]) {
    await mkdir(join(fakeRoot, dir), { recursive: true });
  }
  for (const rootFile of ['package.json', 'package-lock.json', 'tsconfig.json', 'THIRD_PARTY_NOTICES.md', 'LICENSE']) {
    await writeFile(join(fakeRoot, rootFile), `${rootFile}-v1\n`);
  }
  await writeFile(join(fakeRoot, 'src/main.ts'), 'export const v = 1;\n');
  await writeFile(join(fakeRoot, 'windows/win-helper/src/main.rs'), 'fn main() {}\n');
  for (const rel of expectedWinOnly) {
    await writeFile(join(fakeRoot, ...rel.split('/')), `${rel}-v1\n`);
  }

  const macBase = await sourceDigest(fakeRoot);
  let prevWin = await windowsSourceDigest(fakeRoot);

  // 修改全部 6 个 WINDOWS_ONLY_PATHS 以及 windows/ 源码：macOS sourceDigest 绝对不变，windowsSourceDigest 必须每次变化
  for (const rel of [...expectedWinOnly, 'windows/win-helper/src/main.rs']) {
    await writeFile(join(fakeRoot, ...rel.split('/')), `${rel}-v2-mutated\n`);
    assert.equal(await sourceDigest(fakeRoot), macBase, `修改 ${rel} 绝对不得影响 macOS sourceDigest`);
    const nextWin = await windowsSourceDigest(fakeRoot);
    assert.notEqual(nextWin, prevWin, `修改 ${rel} 必须使 windowsSourceDigest 失效`);
    prevWin = nextWin;
  }

  // 修改核心源码：双端指纹同步变化
  await writeFile(join(fakeRoot, 'src/main.ts'), 'export const v = 2;\n');
  assert.notEqual(await sourceDigest(fakeRoot), macBase);
  assert.notEqual(await windowsSourceDigest(fakeRoot), prevWin);
});

test('IT-03 & CE-01: auto-update-pricing 预入库封顶宿主上下文上限（200K/128K），且既有模型 HUD 200K 基准不被 1M observed 击穿', (t) => {
  t.after(() => {
    clearObservedIdeModelsForTest();
    resetAndRegisterRemoteModelMetadata({});
  });

  const nowMs = Date.parse('2026-11-26T00:00:00Z');
  const geminiCandidate = evaluateNewModelStagingCandidate({
    id: 'gemini-6-titan',
    vendor: 'Google',
    url: 'https://cloud.google.com/vertex-ai/generative-ai/pricing',
    official: {
      officialModelName: 'Gemini 6 Titan',
      inputPer1M: 2.0,
      outputPer1M: 10.0,
      cachedPer1M: 0.2,
      confidence: 'high',
      evidenceVerified: true,
    },
    litellm: { input: 2.0, output: 10.0, cached: 0.2, contextWindow: 2_000_000 },
    nowMs,
  });
  const gptCandidate = evaluateNewModelStagingCandidate({
    id: 'gpt-6-mini',
    vendor: 'OpenAI',
    url: 'https://openai.com/api/pricing/',
    official: {
      officialModelName: 'GPT-6 Mini',
      inputPer1M: 1.0,
      outputPer1M: 4.0,
      cachedPer1M: 0.1,
      confidence: 'high',
      evidenceVerified: true,
    },
    litellm: { input: 1.0, output: 4.0, cached: 0.1, contextWindow: 1_048_576 },
    nowMs,
  });
  const smallCandidate = evaluateNewModelStagingCandidate({
    id: 'claude-small-64k',
    vendor: 'Anthropic',
    url: 'https://platform.claude.com/docs/en/about-claude/pricing',
    official: {
      officialModelName: 'Claude Small 64K',
      inputPer1M: 0.5,
      outputPer1M: 2.0,
      cachedPer1M: 0.05,
      confidence: 'high',
      evidenceVerified: true,
    },
    litellm: { input: 0.5, output: 2.0, cached: 0.05, contextWindow: 64_000 },
    nowMs,
  });

  assert.equal(geminiCandidate.stageable, true);
  assert.equal(gptCandidate.stageable, true);
  assert.equal(smallCandidate.stageable, true);

  const catalog = { names: {}, capacities: {}, prices: {}, aliases: {}, feedModels: [] };
  applyStagedNewModels(catalog, [geminiCandidate, gptCandidate, smallCandidate], nowMs);
  assert.equal(catalog.capacities['gemini-6-titan'], 200_000);
  assert.equal(catalog.capacities['gpt-6-mini'], 128_000);
  assert.equal(catalog.capacities['claude-small-64k'], 64_000);

  // CE-01 守卫：即使 Google API 上报 observed maxTokens=1_048_576，内置模型仍保持官方宿主基准（Neon 512K / Hydrogen 200K），不得被 API 1M 击穿
  clearObservedIdeModelsForTest();
  resetAndRegisterRemoteModelMetadata({});
  registerObservedIdeModels([
    {
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      maxTokens: 1_048_576,
    },
    {
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      maxTokens: 1_048_576,
    },
  ]);
  const resolvedNeon = resolveModelCapacity('gemini-4-neon');
  assert.equal(resolvedNeon.capacityTokens, 512_000, 'CE-01: Gemini 4 Neon 必须坚持官方 512K 宿主基准，不得被 API 1M 击穿');
  const resolvedHydrogen = resolveModelCapacity('gemini-4-hydrogen');
  assert.equal(resolvedHydrogen.capacityTokens, 200_000, 'CE-01: 其余内置模型必须坚持 200K 上下文基准，不得被 API 1M 击穿');
});

test('IT-04: release-control 双向拦截缺失 .sha256 的 Windows 发行包', async (t) => {
  const version = '1.3.0';
  const tag = `v${version}`;
  const commit = 'a'.repeat(40);
  const context = { version, tag, commit };
  const dir = await mkdtemp(join(tmpdir(), 'gb-it04-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const [dmgName, dmgSidecarName, manifestName] = releaseAssetNames(version);
  await writeFile(join(dir, dmgName), 'synthetic dmg');
  const dmgSidecar = await writeSha256Sidecar(join(dir, dmgName));
  const manifest = {
    schema: 1,
    tag,
    version,
    commit,
    sourceDigest: 'b'.repeat(64),
    dmg: { name: dmgName, sha256: dmgSidecar.hash },
  };
  await writeFile(join(dir, manifestName), JSON.stringify(manifest));

  const requiredAssets = await Promise.all(
    [dmgName, dmgSidecarName, manifestName].map(async (name, i) => ({
      id: i + 1,
      name,
      state: 'uploaded',
      size: (await readFile(join(dir, name))).length,
      digest: `sha256:${await fileSha256(join(dir, name))}`,
      updated_at: '2026-11-26T00:00:00Z',
    }))
  );
  const baseDraft = { id: 42, tag_name: tag, draft: true, prerelease: false, assets: requiredAssets };

  const [winZip, winZipSha, winExe, winExeSha] = optionalReleaseAssetNames(version);
  const makeAsset = (id, name) => ({
    id,
    name,
    state: 'uploaded',
    size: 128,
    digest: `sha256:${'1'.repeat(64)}`,
    updated_at: '2026-11-26T00:00:00Z',
  });

  // 缺失 .sha256 的 .zip 与 -setup.exe 草稿均必须被 validateDraft 拦截
  assert.throws(
    () => validateDraft({ ...baseDraft, assets: [...requiredAssets, makeAsset(10, winZip)] }, tag),
    /sha256/
  );
  assert.throws(
    () => validateDraft({ ...baseDraft, assets: [...requiredAssets, makeAsset(11, winExe)] }, tag),
    /sha256/
  );
  // 孤立 .sha256 仍被拦截
  assert.throws(
    () => validateDraft({ ...baseDraft, assets: [...requiredAssets, makeAsset(12, winZipSha)] }, tag),
    /草稿附件/
  );
  // 双向配对齐全放行
  assert.doesNotThrow(() =>
    validateDraft(
      { ...baseDraft, assets: [...requiredAssets, makeAsset(10, winZip), makeAsset(12, winZipSha)] },
      tag
    )
  );
  assert.doesNotThrow(() =>
    validateDraft(
      { ...baseDraft, assets: [...requiredAssets, makeAsset(11, winExe), makeAsset(13, winExeSha)] },
      tag
    )
  );

  // 下载目录含 Windows 包但缺 .sha256：verifyAcceptedFiles 必须阻断
  await writeFile(join(dir, winZip), 'windows zip without sidecar');
  await assert.rejects(
    verifyAcceptedFiles(dir, context, dmgSidecar.hash),
    new RegExp(`缺少 ${winZip.replaceAll('.', '\\.')}\\.sha256`)
  );
  const { hash: windowsHash } = await writeSha256Sidecar(join(dir, winZip));
  await assert.rejects(verifyAcceptedFiles(dir, context, dmgSidecar.hash), /缺少 Windows 构建来源清单/);
  await writeFile(join(dir, 'release-manifest-win.json'), JSON.stringify({
    schema: 1, version, commit: context.commit, windowsDigest: 'f'.repeat(64),
    assets: { zip: { name: winZip, sha256: windowsHash } },
  }));
  assert.equal(await verifyAcceptedFiles(dir, context, dmgSidecar.hash), dmgSidecar.hash);

  await writeFile(join(dir, winExe), 'windows installer without sidecar');
  await assert.rejects(
    verifyAcceptedFiles(dir, context, dmgSidecar.hash),
    new RegExp(`缺少 ${winExe.replaceAll('.', '\\.')}\\.sha256`)
  );
});

test('IT-02: generate-icons.mjs 无 execSync、支持空格/特殊字符路径且临时 .svg 全在 tmpdir 中并自动清理', async (t) => {
  const source = await readFile(join(repoRoot, 'tools/generate-icons.mjs'), 'utf8');
  assert.equal(/\bexecSync\b/.test(source), false, 'generate-icons.mjs 不得残留 execSync');
  assert.equal(/\bexecFileSync\b/.test(source), true);

  const spaceParent = await mkdtemp(join(tmpdir(), 'gb icons $test (1) '));
  t.after(() => rm(spaceParent, { recursive: true, force: true }));
  const fakeAssetsDir = join(spaceParent, 'assets');

  const calls = [];
  const observedWorkDirs = new Set();
  generateIcons({
    assetsDir: fakeAssetsDir,
    chromeBin: '/fake/Google Chrome',
    execFileSyncImpl(bin, args) {
      calls.push({ bin, args });
      for (const arg of args) {
        if (typeof arg === 'string' && arg.startsWith('file://')) {
          const svgPath = fileURLToPath(arg);
          assert.equal(svgPath.startsWith(fakeAssetsDir), false, '临时 .svg 绝对不得写入 assets 目录');
          assert.equal(existsSync(svgPath), true, '调用 Chrome 时临时 .svg 必须存在');
          observedWorkDirs.add(join(svgPath, '..'));
        }
      }
    },
  });

  assert.equal(calls.length, 1 + 10 + 1 + 4, '应执行 1 次 master + 10 次 sips + 1 次 iconutil + 4 次 tray');
  assert.equal(observedWorkDirs.size, 1);
  for (const workDir of observedWorkDirs) {
    assert.equal(existsSync(workDir), false, 'finally 必须清理 tmpdir 临时工作目录');
  }
  const assetsEntries = readdirSync(fakeAssetsDir);
  const iconsEntries = readdirSync(join(fakeAssetsDir, 'icons'));
  assert.equal(assetsEntries.some((f) => f.endsWith('.svg') || f.endsWith('.iconset')), false);
  assert.equal(iconsEntries.some((f) => f.endsWith('.svg')), false);

  assert.equal(
    resolveChromeBin({ CHROME_BIN: '/custom/chrome' }, (p) => p === '/custom/chrome'),
    '/custom/chrome'
  );
  assert.throws(() => resolveChromeBin({}, () => false), /CHROME_BIN/);
});

test('IT-05 & IT-12 & IT-13: en.json / zh-Hans.json 100% 键与占位符对称、11 个 .win 词条完整、37 死 Key 已清（10 个 Windows 1.3.0 复用 Key 保留）、中文术语统一', async () => {
  const [en, zh] = await Promise.all([
    readFile(join(repoRoot, 'assets/i18n/en.json'), 'utf8').then(JSON.parse),
    readFile(join(repoRoot, 'assets/i18n/zh-Hans.json'), 'utf8').then(JSON.parse),
  ]);

  // 1) 100% 键对称、占位符对称、en 无中文、无空串
  for (const ns of ['app', 'backend', 'hud']) {
    const enKeys = Object.keys(en[ns]).sort();
    const zhKeys = Object.keys(zh[ns]).sort();
    assert.deepEqual(enKeys, zhKeys, `${ns} 命名空间 en/zh-Hans 必须 100% 键对称`);
    for (const k of enKeys) {
      assert.equal(typeof en[ns][k], 'string');
      assert.equal(typeof zh[ns][k], 'string');
      assert.ok(en[ns][k].length > 0 && zh[ns][k].length > 0, `${ns}.${k} 不得为空串`);
      assert.equal(/[\u4e00-\u9fff]/.test(en[ns][k]), false, `en.json [${ns}.${k}] 不得包含中文字符`);
      assert.deepEqual(
        extractPlaceholders(zh[ns][k]),
        extractPlaceholders(en[ns][k]),
        `${ns}.${k} 占位符必须 100% 对称`
      );
    }
  }

  // 2) IT-05: 11 个后端 .win 词条存在、占位符与基础键一致、零 macOS 术语/路径泄露
  const winBackendKeys = [
    'oauth.err.missing_client',
    'keychain.err.read',
    'keychain.err.write_timeout',
    'keychain.err.write',
    'keychain.err.delete',
    'switch.err.keychain_external',
    'switch.err.keychain_updated',
    'accounts.err.no_active_login',
    'maintenance.clear.success',
    'maintenance.err.snapshot_not_found',
    'maintenance.journal.err.reconcile_blocked',
  ];
  const macLeakRe = /~\/Library|\/Applications|\bKeychain\b|钥匙串|\bTrash\b|废纸篓/;
  for (const baseKey of winBackendKeys) {
    const wk = `${baseKey}.win`;
    assert.equal(typeof en.backend[wk], 'string', `en.json 缺少 backend.${wk}`);
    assert.equal(typeof zh.backend[wk], 'string', `zh-Hans.json 缺少 backend.${wk}`);
    assert.equal(macLeakRe.test(en.backend[wk]), false, `en backend.${wk} 泄露 macOS 术语: ${en.backend[wk]}`);
    assert.equal(macLeakRe.test(zh.backend[wk]), false, `zh backend.${wk} 泄露 macOS 术语: ${zh.backend[wk]}`);
    assert.deepEqual(
      extractPlaceholders(en.backend[wk]),
      extractPlaceholders(en.backend[baseKey]),
      `en backend.${wk} 占位符必须与基础键一致`
    );
    assert.deepEqual(
      extractPlaceholders(zh.backend[wk]),
      extractPlaceholders(zh.backend[baseKey]),
      `zh backend.${wk} 占位符必须与基础键一致`
    );
  }
  assert.match(en.backend['oauth.err.missing_client.win'], /%APPDATA%\\GravityBox\\\.env/);
  assert.match(zh.backend['oauth.err.missing_client.win'], /%APPDATA%\\GravityBox\\\.env/);
  assert.match(en.backend['maintenance.clear.success.win'], /Recycle Bin/);
  assert.match(zh.backend['maintenance.clear.success.win'], /回收站/);

  // 3) IT-12: 37 个已核验 0 引用死 Key 全部移除（集成收口：10 个被 windows/app 1.3.0 对齐复用的 Key 已恢复，由 integration-convergence 引用完整性门禁守护）
  const removedAppKeys = [
    'menu_panel.usage.partial_prefix',
    'component.chart.recent_distribution',
    'quota.standalone.no_permission',
    'quota.standalone.acquired',
    'quota.standalone.available_no_value',
    'backend.error.old_connection_alive',
    'overview.metric.today_partial_cost',
    'accounts.export_btn',
    'add_account.save_current_only_sub',
    'maintenance.protected.uncertain_sessions',
    'ssh.context.env_share_note',
    'usage.account.unattributed_hint',
    'usage.account.switch_unattributed_btn',
    'usage_log.env.scope_prefix',
    'usage_event.env.ssh',
    'ssh.presence.local_active',
    'ssh.presence.host_online',
    'ssh.presence.host_windows',
    'ssh.presence.host_auth_expired',
    'ssh.presence.host_offline',
    'ssh.presence.host_historical',
    'ssh.presence.following_focus',
    'accounts.ssh.used_on_hosts',
    'overview.ssh.companion_with_hosts',
    'overview.ssh.back_to_overview',
    'menu_panel.ssh.following_focus_pill',
    'menu_panel.ssh.pinned_pill',
    'menu_panel.ssh.follow_focus_tooltip',
    'menu_panel.ssh.unfollow_reset_hint',
    'menu_panel.ssh.scope_all',
    'usage.env.historical_hint',
    'usage.env.offline_recent_hint',
    'usage.env.offline_hosts_note',
    'menu_panel.usage.scope_all_summary',
    'menu_panel.usage.scope_local_summary',
    'menu_panel.usage.scope_remote_summary',
  ];
  for (const k of removedAppKeys) {
    assert.equal(Object.hasOwn(en.app, k), false, `en.app.${k} 应已清理`);
    assert.equal(Object.hasOwn(zh.app, k), false, `zh.app.${k} 应已清理`);
  }
  assert.equal(Object.hasOwn(en.backend, 'usage.unattributed_accounts'), false);
  assert.equal(Object.hasOwn(zh.backend, 'usage.unattributed_accounts'), false);

  // 4) IT-13: HUD Token 大小写与提示一致性对齐
  assert.equal(Object.hasOwn(en.app, 'weekly_attribution.card.title'), false);
  assert.equal(Object.hasOwn(zh.app, 'weekly_attribution.card.title'), false);
  assert.equal(zh.hud.lblTtft, '首 Token 平均（TTFT）');
  assert.equal(HUD_I18N['zh-Hans'].lblTtft, '首 Token 平均（TTFT）');
  assert.deepEqual(HUD_I18N['zh-Hans'], zh.hud);
  assert.deepEqual(HUD_I18N.en, en.hud);
});

test('IT-08: package-win --skip-build 严格校验二进制哈希与 windowsSourceDigest，拒绝复用陈旧二进制标 verified', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-it08-win-meta-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const helperBin = join(dir, 'windows', 'win-helper', 'target', 'release', 'gravitybox-win-helper.exe');
  const desktopBin = join(dir, 'windows', 'app', 'src-tauri', 'target', 'release', 'gravitybox-desktop.exe');
  await mkdir(join(helperBin, '..'), { recursive: true });
  await mkdir(join(desktopBin, '..'), { recursive: true });
  await writeFile(helperBin, 'helper-binary-v1');
  await writeFile(desktopBin, 'desktop-binary-v1');

  const digestA = 'a'.repeat(64);
  const digestB = 'b'.repeat(64);

  // 缺 meta 时：拒绝 --skip-build，verify.mjs 亦不得记录未验证的陈旧哈希
  await assert.rejects(
    verifyWinSkipBuildBinaries({
      projectRoot: dir,
      currentWindowsDigest: digestA,
      winHelperBin: helperBin,
      winDesktopBin: desktopBin,
    }),
    /win-release-build\.meta\.json/
  );
  assert.deepEqual(await resolveVerifiedWinBinaryHashes(dir, digestA), {
    winHelperSha256: null,
    desktopBinarySha256: null,
  });

  // 正常编译写入 meta 后：与 digestA 匹配通过
  const meta = await writeWinReleaseBuildMeta({
    projectRoot: dir,
    windowsDigest: digestA,
    winHelperBin: helperBin,
    winDesktopBin: desktopBin,
  });
  const okRes = await verifyWinSkipBuildBinaries({
    projectRoot: dir,
    currentWindowsDigest: digestA,
    winHelperBin: helperBin,
    winDesktopBin: desktopBin,
    verification: { winHelperSha256: meta.winHelperSha256, desktopBinarySha256: meta.desktopBinarySha256 },
  });
  assert.equal(okRes.winHelperSha256, meta.winHelperSha256);
  assert.equal(okRes.desktopBinarySha256, meta.desktopBinarySha256);
  assert.deepEqual(await resolveVerifiedWinBinaryHashes(dir, digestA), {
    winHelperSha256: meta.winHelperSha256,
    desktopBinarySha256: meta.desktopBinarySha256,
  });

  // 源码变更后（digestB != digestA）：必须拒绝 --skip-build 且 verify 返回 null
  await assert.rejects(
    verifyWinSkipBuildBinaries({
      projectRoot: dir,
      currentWindowsDigest: digestB,
      winHelperBin: helperBin,
      winDesktopBin: desktopBin,
    }),
    /windowsDigest|陈旧/
  );
  assert.deepEqual(await resolveVerifiedWinBinaryHashes(dir, digestB), {
    winHelperSha256: null,
    desktopBinarySha256: null,
  });

  // 二进制被篡改后：即使 digestA 一致也必须拒绝
  await writeFile(desktopBin, 'desktop-binary-tampered');
  await assert.rejects(
    verifyWinSkipBuildBinaries({
      projectRoot: dir,
      currentWindowsDigest: digestA,
      winHelperBin: helperBin,
      winDesktopBin: desktopBin,
    }),
    /哈希/
  );
  assert.deepEqual(await resolveVerifiedWinBinaryHashes(dir, digestA), {
    winHelperSha256: null,
    desktopBinarySha256: null,
  });
});

test('IT-09: check-privacy 兼容打包产物 Resources/core/dict/ 豁免并保持非白名单路径严检', async (t) => {
  const alias = '示例受检别名';
  const opts = {
    tokenHashes: new Set(),
    cjkBigramHashes: new Set(),
    quotedAliasHashes: new Set([sha256(alias)]),
    includeBuildOutputs: true,
  };
  const payload = JSON.stringify({ Sample: alias });

  for (const allowedDictPath of [
    'dict/base.json',
    'ui-strings/2.34.0.json',
    'Resources/core/dict/base.json',
    'Contents/Resources/core/dict/base.json',
    'resources/core/dict/base.json',
  ]) {
    assert.deepEqual(scanContentForPrivacy(payload, allowedDictPath, opts), [], `${allowedDictPath} 应豁免词典别名误报`);
  }

  // 非白名单路径（含伪造 core/dict 子目录及打包 dist）必须严检
  for (const nonWhitelistedPath of [
    'src/core/dict/leak.ts',
    'test/fixtures/core/dict/leak.json',
    'Resources/core/dist/main.js',
    'resources/core/dist/main.js',
  ]) {
    const issues = scanContentForPrivacy(payload, nonWhitelistedPath, opts);
    assert.equal(issues.length, 1, `${nonWhitelistedPath} 不得绕过隐私扫描`);
    assert.equal(issues[0].code, 'SENSITIVE_ALIAS_MATCH');
  }

  // 端到端目录扫描：模拟 GravityBox.app/Contents 结构
  const bundleDir = await mkdtemp(join(tmpdir(), 'gb-it09-bundle-'));
  t.after(() => rm(bundleDir, { recursive: true, force: true }));
  await mkdir(join(bundleDir, 'Resources', 'core', 'dict'), { recursive: true });
  await mkdir(join(bundleDir, 'Resources', 'core', 'dist'), { recursive: true });
  await writeFile(join(bundleDir, 'Resources', 'core', 'dict', 'base.json'), payload);
  await writeFile(join(bundleDir, 'Resources', 'core', 'dist', 'main.js'), `const x = ${JSON.stringify(alias)};\n`);
  const dirScan = await scanDirectoryForPrivacy(bundleDir, { options: opts });
  assert.equal(dirScan.issues.length, 1);
  assert.equal(dirScan.issues[0].file, 'Resources/core/dist/main.js');
  assert.equal(dirScan.issues[0].code, 'SENSITIVE_ALIAS_MATCH');

  // 即使在 Resources/core/dict/base.json 内，真实私人邮箱与凭据仍必须严格拦截
  const leakedEmail = ['someone', 'gmail.com'].join('@');
  const emailIssues = scanContentForPrivacy(
    JSON.stringify({ email: leakedEmail }),
    'Resources/core/dict/base.json',
    opts
  );
  assert.equal(emailIssues.length, 1);
  assert.equal(emailIssues[0].code, 'DISALLOWED_EMAIL_DOMAIN');
});

test('IT-10: package-mac copyExecutableFile 复制 0o555 只读二进制后显式 chmod 为 0o755', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-it10-chmod-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const src = join(dir, 'node-ro');
  const dest = join(dir, 'node-dest');
  await writeFile(src, '#!/bin/sh\necho ok\n');
  await chmod(src, 0o555);
  await copyExecutableFile(src, dest);
  const st = await stat(dest);
  // Windows NTFS ignores POSIX +x bits; clearing read-only from 0o555 yields 0o666 instead of 0o755.
  assert.equal(st.mode & 0o777, process.platform === 'win32' ? 0o666 : 0o755);
});

test('IT-11: assets/model-catalog.json 元数据完整（白名单 raw 变体原样自映射、非白名单 0 原始 ID 名称、0 缺名、0 缺容量、无 1M/2M 虚假容量）', async () => {
  const catalog = JSON.parse(await readFile(join(repoRoot, 'assets/model-catalog.json'), 'utf8'));
  assert.doesNotThrow(() => validateCatalogMetadata(catalog));

  // 刻意保留原样自映射的 raw response_model 变体（8e89394 / ModelDisplayName 契约）
  for (const rawKey of [
    'gemini-3.8-flash-control',
    'gemini-3.8-flash-n',
    'gemini-3.8-flash-exp-a',
    'gemini-4-argon-trial',
    'gemini-4-carbon-trial',
    'gemini-3.8-flash-tiered',
    'gemini-3.7-flash-tiered',
    'gemini-3.7-flash-safety-le',
    'gemini-3.6-flash-tiered',
    'gemini-3.6-flash-exp-a',
    'gemini-3-flash-a',
  ]) {
    assert.equal(RAW_RESPONSE_MODEL_VARIANTS.has(rawKey), true, `${rawKey} 应在 RAW_RESPONSE_MODEL_VARIANTS 白名单内`);
    assert.equal(catalog.names[rawKey], rawKey, `raw response_model 变体 ${rawKey} 必须保留自映射`);
  }
  assert.equal(catalog.names['gemini-3-flash'], 'Gemini 3 Flash');
  assert.equal(catalog.names['gemini-pro-default'], 'Gemini Pro');

  for (const key of Object.keys(catalog.prices)) {
    assert.equal(typeof catalog.names[key], 'string', `缺少 names[${key}]`);
    if (RAW_RESPONSE_MODEL_VARIANTS.has(key)) {
      assert.equal(catalog.names[key], key, `白名单 raw 变体 names[${key}] 应保持原样自映射`);
    } else {
      assert.notEqual(catalog.names[key], key, `非白名单模型 names[${key}] 不得退化为原始 ID`);
    }
    const cap = catalog.capacities[key];
    const ceiling = /^(?:gpt-|o(?:[1-9]|[1-9]\d+)(?:$|[-_]))/i.test(key)
      ? 128_000
      : (key === 'gemini-4-neon' ? 512_000 : 200_000);
    assert.ok(Number.isSafeInteger(cap) && cap >= 4_096 && cap <= ceiling, `capacities[${key}]=${cap} 超出宿主基准`);
  }

  assert.throws(
    () => validateCatalogMetadata({
      names: { 'gemini-test': 'gemini-test' },
      capacities: { 'gemini-test': 200_000 },
      prices: { 'gemini-test': { model: 'gemini-test', input: 1, output: 2, cached: 0.1 } },
    }),
    /退化为原始 ID/
  );
  assert.throws(
    () => validateCatalogMetadata({
      names: { 'gemini-3.8-flash-n': 'Gemini 3.8 Flash' },
      capacities: { 'gemini-3.8-flash-n': 200_000 },
      prices: { 'gemini-3.8-flash-n': { model: 'gemini-3.8-flash-n', input: 1, output: 2, cached: 0.1 } },
    }),
    /白名单 raw response_model 变体不得折叠为基座名/
  );
  assert.throws(
    () => validateCatalogMetadata({
      names: { 'gemini-test': 'Gemini Test' },
      capacities: { 'gemini-test': 1_000_000 },
      prices: { 'gemini-test': { model: 'gemini-test', input: 1, output: 2, cached: 0.1 } },
    }),
    /容量缺失或越界/
  );
});

test('IT-14: check-docs.mjs 校验 README_ZH.md 与 README_EN.md 受支持版本范围及双语切换互指', async (t) => {
  const src = await readFile(join(repoRoot, 'tools/check-docs.mjs'), 'utf8');
  assert.equal(src.includes('const buildInfo ='), false, 'check-docs.mjs 应已移除未使用的 buildInfo 死代码');

  const dir = await mkdtemp(join(tmpdir(), 'gb-it14-docs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const sub of ['src', 'runtime', 'native', 'tools', 'test', 'dict', 'ui-strings', 'assets', 'licenses']) {
    await mkdir(join(dir, sub), { recursive: true });
  }
  for (const f of ['package-lock.json', 'tsconfig.json', 'THIRD_PARTY_NOTICES.md']) {
    await writeFile(join(dir, f), 'fixture');
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '1.3.0' }));
  await writeFile(
    join(dir, 'src/bundle.ts'),
    `export const SUPPORTED_BUNDLES = new Map([\n  ['2.23.0', '${'a'.repeat(64)}'],\n  ['2.34.0', '${'b'.repeat(64)}'],\n]);\n`
  );
  await writeFile(join(dir, 'README.md'), '# GravityBox 1.3.0\n<a href="./README_ZH.md">简体中文</a>\nSupported: `2.23.0`–`2.34.0`\n');
  await writeFile(join(dir, 'README_ZH.md'), '# GravityBox 1.3.0\n范围 `2.23.0`–`2.33.0`\n');

  const staleRes = await checkDocs({ root: dir, sourceOnly: true });
  assert.equal(staleRes.ok, false);
  assert.ok(
    staleRes.issues.some((i) => i.code === 'DOC_SUPPORTED_BUNDLE_STALE' && i.file === 'README_ZH.md'),
    `应检出 README_ZH.md 过期版本上限，实际 issues=${JSON.stringify(staleRes.issues)}`
  );
  assert.ok(
    staleRes.issues.some((i) => i.code === 'DOC_BILINGUAL_SWITCH_MISSING' && i.file === 'README_ZH.md'),
    `应检出 README_ZH.md 缺少返回 README.md 的切换链接，实际 issues=${JSON.stringify(staleRes.issues)}`
  );

  await writeFile(join(dir, 'README_ZH.md'), '# GravityBox 1.3.0\n<a href="./README.md">English</a>\n范围 `2.23.0`–`2.34.0`\n');
  const okRes = await checkDocs({ root: dir, sourceOnly: true });
  assert.equal(okRes.ok, true);
});

test('IT-15 & IT-17: dev watcher 监听 metric-format、verify 跨平台提示、辅助脚本 CLI 参数校验与清理', async (t) => {
  const [devBackendSrc, devWinSrc, stampSrc, screenshotsSwiftSrc] = await Promise.all([
    readFile(join(repoRoot, 'tools/dev-backend.mjs'), 'utf8'),
    readFile(join(repoRoot, 'tools/dev-win.mjs'), 'utf8'),
    readFile(join(repoRoot, 'tools/gate/release-stamp.mjs'), 'utf8'),
    readFile(join(repoRoot, 'tools/generate-screenshots.swift'), 'utf8'),
  ]);
  assert.equal(devBackendSrc.includes('metric-format.ts') && devBackendSrc.includes('metric-format.js'), true);
  assert.equal(devBackendSrc.includes('regex-safety.ts') && devBackendSrc.includes('regex-safety.js'), true);
  assert.equal(devWinSrc.includes('metric-format.ts') && devWinSrc.includes('metric-format.js'), true);
  assert.equal(devWinSrc.includes('regex-safety.ts') && devWinSrc.includes('regex-safety.js'), true);
  assert.equal(stampSrc.includes('else if (isMac)'), true);
  const pkgVersion = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8')).version;
  assert.equal(screenshotsSwiftSrc.includes(`return "${pkgVersion}"`), true);
  assert.equal(screenshotsSwiftSrc.includes('try! savePNG'), false);

  // benchmark-usage 参数校验：拒绝缺失 --out 路径，避免 --out 后的纯数字文件名被误判为压测条数
  assert.throws(() => parseBenchmarkArgs(['--out']), /--out/);
  assert.throws(() => parseBenchmarkArgs(['--out', '--other']), /--out/);
  assert.deepEqual(parseBenchmarkArgs(['--out', '12345', '500']), { counts: [500], outPath: '12345' });

  // coverage-report / check-docs / update-acceptance 缺少标志值时立即报错且不写出 --flag 脏文件
  const workDir = await mkdtemp(join(tmpdir(), 'gb-it17-cli-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  await assert.rejects(
    execFileAsync(process.execPath, [join(repoRoot, 'tools/coverage-report.mjs'), '--out', '--gate'], { cwd: workDir }),
    (err) => {
      assert.notEqual(err.code, 0);
      assert.match(String(err.stderr), /缺少有效值/);
      return true;
    }
  );
  assert.equal(existsSync(join(workDir, '--gate')), false, '不得在工作目录写出名为 --gate 的脏文件');

  await assert.rejects(
    execFileAsync(process.execPath, [join(repoRoot, 'tools/check-docs.mjs'), '--root', '--source-only'], { cwd: workDir }),
    (err) => {
      assert.notEqual(err.code, 0);
      assert.match(String(err.stderr), /缺少有效值/);
      return true;
    }
  );

  await assert.rejects(
    execFileAsync(process.execPath, [join(repoRoot, 'tools/update-acceptance.mjs'), '--out', '--dry-run'], { cwd: workDir }),
    (err) => {
      assert.notEqual(err.code, 0);
      assert.match(String(err.stderr), /缺少有效值/);
      return true;
    }
  );

  // extract-ui-strings.mjs：缺省调用 extractFromRunningApp() 不得抛出 ReferenceError，且 CLI 拒绝缺值参数
  await assert.rejects(
    extractFromRunningApp({ app: join(workDir, 'missing.app') }),
    (err) => {
      assert.equal(err instanceof ReferenceError, false, '默认 profile=DEFAULT_PROFILE 不得抛 ReferenceError');
      assert.match(String(err.message), /无法读取本机 Antigravity 版本号/);
      return true;
    }
  );
  await assert.rejects(
    extractFromRunningApp({ profile: join(workDir, 'missing-profile') }),
    (err) => {
      assert.equal(err instanceof ReferenceError, false, '默认 app=DEFAULT_APP 不得抛 ReferenceError');
      return true;
    }
  );
  await assert.rejects(
    execFileAsync(process.execPath, [join(repoRoot, 'tools/extract-ui-strings.mjs'), '--bundle', '--version', '2.34.0'], { cwd: workDir }),
    (err) => {
      assert.notEqual(err.code, 0);
      assert.match(String(err.stderr), /缺少有效值/);
      return true;
    }
  );
});
