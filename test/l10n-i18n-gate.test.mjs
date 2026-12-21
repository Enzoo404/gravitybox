import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildUpstreamI18nDictionary,
  extractUiStrings,
  extractUiStringsFromI18nCatalog,
  hasChromeI18nCatalog,
  isEnglishSource,
  mergeExtractedUiStrings,
  SUPPORTED_BUNDLES,
} from '../dist/bundle.js';
import { syncManifestDictionaryBaseSha256, validateTranslations } from '../tools/merge-translations.mjs';
import { evaluateGate, reconcileExtraction, verifyBundleSource } from '../tools/coverage-report.mjs';
import { createSandbox } from './helpers/sandbox.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const pinned = SUPPORTED_BUNDLES.get('2.24.0');
const SHA_ZERO = '0'.repeat(64);
assert.ok(/^[0-9a-f]{64}$/.test(pinned), '2.24.0 官方指纹应存在，否则门禁无法绑定来源');

async function runTool(script, args) {
  try {
    const result = await exec(process.execPath, [join(root, 'tools', script), ...args], {
      cwd: root,
      maxBuffer: 4e6,
      env: { ...process.env, GRAVITYBOX_NO_VENDOR: '0' },
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? ''),
    };
  }
}

describe('i18n 门禁与翻译合并校验', { concurrency: false }, () => {
  async function writeExtraction(dir, { appVersion = '2.24.0', bundleSha256 = pinned, strings = [{ text: 'Cancel', kinds: [] }], source = 'not-a-bundle', extra = {} } = {}) {
    const path = join(dir, 'ui.json');
    await writeFile(path, JSON.stringify({ schema: 1, appVersion, bundleSha256, extractedAt: new Date().toISOString(), source, counts: { total: strings.length }, strings, ...extra }));
    return path;
  }

  async function writeDict(dir, entries = { Cancel: '取消' }) {
    const dictDir = join(dir, 'dict');
    await mkdir(dictDir, { recursive: true });
    await writeFile(join(dictDir, 'base.json'), JSON.stringify(entries));
    return dictDir;
  }

  test('I01 门禁：界面包来源不可验证时 evaluateGate 必须失败', () => {
    const summary = { uiCoverage: 1, missing: 0, properNounViolations: 0, obsolete: 0, notExtracted: 0, templates: 0, fragments: 0 };
    assert.equal(evaluateGate(summary).pass, false, '未提供来源校验时默认失败');
    assert.equal(evaluateGate(summary, undefined, { verified: false, reason: '无法验证' }).pass, false);
    const verified = evaluateGate(summary, undefined, { verified: true, reason: '已验证' });
    assert.equal(verified.pass, true);
    assert.equal(verified.checks[0].name.includes('界面包来源'), true, '来源校验必须是第一条门禁检查');
  });

  test('I01 门禁：伪造 appVersion/bundleSha256 被 verifyBundleSource 拒绝，官方哈希单独不足以通过', async (t) => {
    const { dir } = await createSandbox(t, 'gb-audit-src-');
    const base = { appVersion: '2.24.0', bundleSha256: pinned, source: 'x' };
    const rejected = [
      [{ ...base, appVersion: '9.9.9' }, {}, /不在受支持/],
      [{ ...base, bundleSha256: SHA_ZERO }, {}, /官方指纹|不一致|无法/],
      [{ appVersion: '2.24.0', source: 'x' }, {}, /bundleSha256/],
      [{ ...base, source: 'not-a-bundle' }, {}],
      [base, { expectSha256: pinned }, /不能替代字节证明|无法证明|无法读取/],
      [base, { expectSha256: SHA_ZERO }],
    ];
    for (const [record, options, reason] of rejected) {
      const result = await verifyBundleSource(record, options);
      assert.equal(result.verified, false, JSON.stringify({ record, options }));
      if (reason) assert.match(result.reason, reason);
    }
    const wrongBundle = await writeExtraction(dir);
    await writeFile(join(dir, 'main.js'), 'not the real bundle');
    const wrongFile = await verifyBundleSource(JSON.parse(await readFile(wrongBundle, 'utf8')), { bundlePath: join(dir, 'main.js') });
    assert.equal(wrongFile.verified, false);
    const emptyBundle = join(dir, 'empty.js');
    await writeFile(emptyBundle, '');
    const empty = await verifyBundleSource(JSON.parse(await readFile(wrongBundle, 'utf8')), { bundlePath: emptyBundle });
    assert.equal(empty.verified, false);
  });

  test('I01 门禁 CLI：伪造 version/bundleSha 的提取文件 gate 必须非零退出', async (t) => {
    const { dir } = await createSandbox(t, 'gb-audit-gate-');
    const dictDir = await writeDict(dir);
    const forgedVersion = await writeExtraction(dir, { appVersion: '9.9.9', bundleSha256: pinned });
    const forgedVersionRun = await runTool('coverage-report.mjs', ['--strings', forgedVersion, '--dict', dictDir, '--out', join(dir, 'r1.json'), '--gate']);
    assert.equal(forgedVersionRun.code, 2, `伪造 appVersion 必须 gate 失败：${forgedVersionRun.stderr}`);
    const forgedVersionReport = JSON.parse(await readFile(join(dir, 'r1.json'), 'utf8'));
    assert.equal(forgedVersionReport.gate.pass, false);
    assert.equal(forgedVersionReport.gate.checks[0].pass, false);
    assert.equal(forgedVersionReport.summary.sourceVerified, false);

    const forgedHash = await writeExtraction(dir, { appVersion: '2.24.0', bundleSha256: SHA_ZERO });
    const forgedHashRun = await runTool('coverage-report.mjs', ['--strings', forgedHash, '--dict', dictDir, '--out', join(dir, 'r2.json'), '--gate']);
    assert.equal(forgedHashRun.code, 2, `伪造 bundleSha256 必须 gate 失败：${forgedHashRun.stderr}`);

    const mismatchVersion = await runTool('coverage-report.mjs', ['--strings', forgedHash, '--version', '2.23.0', '--dict', dictDir, '--out', join(dir, 'r3.json'), '--gate']);
    assert.equal(mismatchVersion.code, 1, '--version 与提取结果 appVersion 不一致必须直接失败');

    /* 反例（本轮 P1）：伪造 strings JSON + 官方哈希 + 不存在的 source 必须拒绝，不能假绿。 */
    const fabricated = await writeExtraction(dir, { appVersion: '2.24.0', bundleSha256: pinned, source: join(dir, 'missing-main.js') });
    const fabricatedRun = await runTool('coverage-report.mjs', ['--strings', fabricated, '--dict', dictDir, '--out', join(dir, 'r4.json'), '--gate', '--expect-bundle-sha256', pinned]);
    assert.equal(fabricatedRun.code, 2, `伪造 strings + 官方哈希 + 缺源必须 fail-closed：${fabricatedRun.stderr}`);
    const fabricatedReport = JSON.parse(await readFile(join(dir, 'r4.json'), 'utf8'));
    assert.equal(fabricatedReport.gate.pass, false);
    assert.equal(fabricatedReport.summary.sourceVerified, false);
    assert.equal(fabricatedReport.gate.checks[0].pass, false);
    assert.match(fabricatedReport.sourceVerification.reason, /无法|不能替代字节证明/);
  });

  test('I02 merge-translations：拒绝英文原文、占位符缺失、空译文，接受真实中文译文', () => {
    const english = validateTranslations([{ key: 'Save changes', zh: 'Save changes' }, { key: 'Delete conversation', zh: 'Delete conversation' }], {});
    assert.equal(english.accepted.length, 0, '英文原文不能当译文');
    assert.equal(english.rejected.length, 2);
    assert.match(english.rejected[0].reason, /英文原文|中文/);

    const placeholder = validateTranslations([{ key: 'Open {name} in {count} steps', zh: '打开' }], {});
    assert.equal(placeholder.accepted.length, 0, '占位符缺失必须拒绝');
    assert.match(placeholder.rejected[0].reason, /占位符/);

    const empty = validateTranslations([{ key: 'Save', zh: '   ' }, { key: 'Save', zh: '' }], {});
    assert.equal(empty.accepted.length, 0, '空译文必须拒绝');

    const proper = validateTranslations([{ key: 'GravityBox settings', zh: '重力盒设置' }], {});
    assert.equal(proper.accepted.length, 0, '运行时专有名词表须生效（GravityBox 不能被译掉）');

    const ok = validateTranslations([{ key: 'Save changes', zh: '保存更改' }], {});
    assert.deepEqual(ok.accepted, [{ key: 'Save changes', zh: '保存更改' }]);
    assert.equal(ok.rejected.length, 0);

    const conflict = validateTranslations([{ key: 'Save changes', zh: '保存更改' }], { 'Save changes': '保存' });
    assert.equal(conflict.accepted.length, 0, '默认拒绝覆盖已有译文');
    const override = validateTranslations([{ key: 'Save changes', zh: '保存更改' }], { 'Save changes': '保存' }, { allowOverride: true });
    assert.equal(override.accepted.length, 1, '--force 才允许覆盖');

    const scopedOk = validateTranslations([{ key: '@ui:git|title|Open', zh: '打开' }], {});
    assert.deepEqual(scopedOk.accepted, [{ key: '@ui:git|title|Open', zh: '打开' }], '场景前缀中的 git 不得误触发 Git 专有名词拦截，且须保留完整 @ui: 键');
    assert.equal(scopedOk.rejected.length, 0);

    const scopedConflict = validateTranslations([{ key: '@ui:git|title|Open', zh: '打开' }], { '@ui:git|title|Open': '开启' });
    assert.equal(scopedConflict.accepted.length, 0, '场景键冲突检查须按完整 @ui: 键匹配');
    assert.match(scopedConflict.rejected[0].reason, /冲突/);

    const urlOk = validateTranslations([{ key: 'Open https://github.com/org/repo', zh: '打开项目仓库' }], {});
    assert.deepEqual(urlOk.accepted, [{ key: 'Open https://github.com/org/repo', zh: '打开项目仓库' }], 'URL 中的 github 不得误触发 GitHub 专有名词拦截');
    assert.equal(urlOk.rejected.length, 0);

    const scopedProperNounDrop = validateTranslations([{ key: '@ui:git|title|Open Git', zh: '打开仓库' }], {});
    assert.equal(scopedProperNounDrop.accepted.length, 0, '剥离场景前缀后的可见原文包含 Git 时仍须拦截译掉专有名词');
    assert.match(scopedProperNounDrop.rejected[0].reason, /Git/);

    const exemptions = validateTranslations([
      { key: 'Ctrl+K', zh: 'Ctrl+K' },
      { key: 'foo/bar.json', zh: 'foo/bar.json' },
    ], {});
    assert.deepEqual(exemptions.accepted, [
      { key: 'Ctrl+K', zh: 'Ctrl+K' },
      { key: 'foo/bar.json', zh: 'foo/bar.json' },
    ], '快捷键与路径代码词元应允许原样保留');
    assert.equal(exemptions.rejected.length, 0);

    const plainEnglish = validateTranslations([
      { key: 'Save', zh: 'Save' },
      { key: 'Save', zh: 'Store' },
    ], {});
    assert.equal(plainEnglish.accepted.length, 0, '纯英文单词 Save 不得命中路径/代码词元豁免');
    assert.equal(plainEnglish.rejected.length, 2);
    assert.match(plainEnglish.rejected[0].reason, /英文原文/);
    assert.match(plainEnglish.rejected[1].reason, /缺少中文/);
  });

  test('I02 merge-translations CLI：英文批次整批拒绝且不写目标词典', async (t) => {
    const { dir } = await createSandbox(t, 'gb-audit-merge-');
    const pending = join(dir, 'pending.json');
    await writeFile(pending, JSON.stringify({ schema: 1, appVersion: '2.24.0', entries: [{ key: 'Save changes' }] }));
    const input = join(dir, 'translated.json');
    await writeFile(input, JSON.stringify({ schema: 1, appVersion: '2.24.0', entries: [{ key: 'Save changes', zh: 'Save changes' }] }));
    const out = join(dir, 'layer.json');
    const result = await runTool('merge-translations.mjs', ['--version', '2.24.0', '--input', input, '--pending', pending, '--out', out]);
    assert.equal(result.code, 1, '有拒绝项且未 --keep-partial 时必须失败');
    await assert.rejects(readFile(out, 'utf8'), { code: 'ENOENT' }, '校验失败不得写入半成品');
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.accepted, 0);
    assert.equal(parsed.rejected, 1);
  });

  test('I02b merge-translations：syncManifestDictionaryBaseSha256 自动同步词典摘要至清单', async (t) => {
    const { dir } = await createSandbox(t, 'gb-audit-merge-manifest-');
    const basePath = join(dir, 'base.json');
    const manifestPath = join(dir, 'ui-extraction-manifest.json');
    const dictBody = JSON.stringify({ Save: '保存' }, null, 2) + '\n';
    const expectedSha = createHash('sha256').update(dictBody, 'utf8').digest('hex');

    await writeFile(basePath, dictBody);
    await writeFile(
      manifestPath,
      JSON.stringify({ schema: 1, dictionaryBaseSha256: SHA_ZERO, versions: {} }, null, 2) + '\n',
    );

    const syncedSha = await syncManifestDictionaryBaseSha256(basePath, manifestPath);
    assert.equal(syncedSha, expectedSha);
    const updatedManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(updatedManifest.dictionaryBaseSha256, expectedSha);
    assert.equal(await syncManifestDictionaryBaseSha256(basePath, join(dir, 'absent.json')), null);
  });

  test('I03 extract-ui-strings：缺失/空/非 UTF-8 明确失败，--bundle 记录绝对 source', async (t) => {
    const { dir } = await createSandbox(t, 'gb-audit-extract-');
    const missing = await runTool('extract-ui-strings.mjs', ['--version', '2.24.0', '--bundle', join(dir, 'absent.js'), '--stdout']);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /无法读取|不存在/);

    const emptyPath = join(dir, 'empty.js');
    await writeFile(emptyPath, '');
    const empty = await runTool('extract-ui-strings.mjs', ['--version', '2.24.0', '--bundle', emptyPath, '--stdout']);
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /为空/);

    const binaryPath = join(dir, 'binary.js');
    await writeFile(binaryPath, Buffer.from([0xff, 0xfe, 0x41, 0x42]));
    const binary = await runTool('extract-ui-strings.mjs', ['--version', '2.24.0', '--bundle', binaryPath, '--stdout']);
    assert.equal(binary.code, 1);
    assert.match(binary.stderr, /UTF-8/);

    const nulPath = join(dir, 'nul.js');
    await writeFile(nulPath, Buffer.from([0x63, 0x00, 0x6f, 0x6e]));
    const nul = await runTool('extract-ui-strings.mjs', ['--version', '2.24.0', '--bundle', nulPath, '--stdout']);
    assert.equal(nul.code, 1);
    assert.match(nul.stderr, /NUL/);

    const validPath = join(dir, 'main-2.24.0.js');
    await writeFile(validPath, 'const x={label:"Open a review",tooltip:"Synthetic tip"};');
    const valid = await runTool('extract-ui-strings.mjs', ['--version', '2.24.0', '--bundle', validPath, '--stdout']);
    assert.equal(valid.code, 0, valid.stderr);
    const value = JSON.parse(valid.stdout);
    assert.equal(value.schema, 1);
    assert.equal(value.appVersion, '2.24.0');
    assert.equal(value.source, resolve(validPath), '--bundle 的 source 必须是可回溯的绝对路径');
    assert.match(value.bundleSha256, /^[0-9a-f]{64}$/);
    assert.equal(value.bundleBytes > 0, true);
    assert.ok(value.strings.some(entry => entry.text === 'Open a review'), '正常提取 schema/内容保持兼容');
  });

  test('I04 免 vendor 模式：verifyBundleSource 与 coverage-report CLI 门禁校验', async (t) => {
    const { dir } = await createSandbox(t, 'gb-audit-novendor-');
    const dictDir = await writeDict(dir);

    // 1. 成功路径：官方支持版本 + 匹配官方指纹 + 有效 strings 数组
    const trusted = JSON.parse(await readFile(new URL('../ui-strings/2.24.0.json', import.meta.url), 'utf8'));
    const valid = await verifyBundleSource({ ...trusted, source: 'virtual-no-vendor' }, { noVendor: true });
    assert.equal(valid.verified, true);
    assert.equal(valid.byteVerified, false);
    assert.equal(valid.noVendor, true);
    assert.match(valid.reason, /免 vendor 校验模式/);

    // 2. 失败路径：伪造 appVersion
    const wrongVersion = await verifyBundleSource({
      appVersion: '9.9.9',
      bundleSha256: pinned,
      strings: [{ text: 'Cancel', kinds: [] }],
      source: 'virtual',
    }, { noVendor: true });
    assert.equal(wrongVersion.verified, false);
    assert.match(wrongVersion.reason, /不在受支持/);

    // 3. 失败路径：哈希不匹配官方指纹
    const wrongHash = await verifyBundleSource({
      appVersion: '2.24.0',
      bundleSha256: SHA_ZERO,
      strings: [{ text: 'Cancel', kinds: [] }],
      source: 'virtual',
    }, { noVendor: true });
    assert.equal(wrongHash.verified, false);
    assert.match(wrongHash.reason, /官方指纹/);

    // 4. 失败路径：strings 为空数组
    const emptyStrings = await verifyBundleSource({
      appVersion: '2.24.0',
      bundleSha256: pinned,
      strings: [],
      source: 'virtual',
    }, { noVendor: true });
    assert.equal(emptyStrings.verified, false);
    assert.match(emptyStrings.reason, /缺少有效的 strings 数组/);

    // 5. CLI 门禁验证：--no-vendor 模式在没有物理 bundle 时能够通过门禁
    const extractionPath = join(dir, 'trusted-extraction.json');
    await writeFile(extractionPath, JSON.stringify({ ...trusted, source: join(dir, 'non-existent-bundle.js') }));
    const runWithoutNoVendor = await runTool('coverage-report.mjs', [
      '--strings', extractionPath,
      '--dict', dictDir,
      '--out', join(dir, 'rep-fail.json'),
      '--gate',
    ]);
    assert.equal(runWithoutNoVendor.code, 2, '无物理 bundle 且未开启 --no-vendor 时必须 fail-closed');

    const runWithNoVendor = await runTool('coverage-report.mjs', [
      '--strings', extractionPath,
      '--dict', join(process.cwd(), 'dict'),
      '--out', join(dir, 'rep-pass.json'),
      '--gate',
      '--no-vendor',
    ]);
    assert.equal(runWithNoVendor.code, 0, `开启 --no-vendor 且指纹匹配时门禁应通过：${runWithNoVendor.stderr}`);
    const report = JSON.parse(await readFile(join(dir, 'rep-pass.json'), 'utf8'));
    assert.equal(report.gate.pass, true);
    assert.equal(report.summary.sourceVerified, true);
    assert.equal(report.sourceVerification.noVendor, true);

    // 6. --no-vendor 即使存在物理 source 也不得做耗时的 advisory 字符串扫描；--skip-advisory-scan 仍严格执行门禁判定
    const fakeBundle = join(dir, 'existing-bundle.js');
    await writeFile(fakeBundle, '"Save"');
    const extractionWithSource = join(dir, 'trusted-with-source.json');
    await writeFile(extractionWithSource, JSON.stringify({ ...trusted, source: fakeBundle }));
    const runNoVendorWithSource = await runTool('coverage-report.mjs', [
      '--strings', extractionWithSource,
      '--dict', dictDir,
      '--out', join(dir, 'rep-novendor-skip-scan.json'),
      '--gate',
      '--no-vendor',
    ]);
    assert.equal(runNoVendorWithSource.code, 2, '词典覆盖不足时即便启用 --no-vendor 仍必须阻断门禁');
    const skipScanReport = JSON.parse(await readFile(join(dir, 'rep-novendor-skip-scan.json'), 'utf8'));
    assert.equal(skipScanReport.summary.notExtracted, 0, '--no-vendor 不应扫描 source 仅为了填充 advisory notExtracted');

    const runExplicitSkipScan = await runTool('coverage-report.mjs', [
      '--strings', extractionPath,
      '--dict', join(process.cwd(), 'dict'),
      '--out', join(dir, 'rep-explicit-skip-scan.json'),
      '--gate',
      '--no-vendor',
      '--skip-advisory-scan',
    ]);
    assert.equal(runExplicitSkipScan.code, 0, '--skip-advisory-scan 在门禁全绿时应通过');
  });
});

describe('i18n 提取溯源与字节对账', { concurrency: false }, () => {
  const sha = text => createHash('sha256').update(text).digest('hex');
  const FIXTURE = 'const a={label:"Open a review",description:"Synthetic tip"};const b={title:"Cancel"};';
  const FIXTURE_SHA = sha(FIXTURE);
  /** 测试注入：把 fixture 哈希当作 2.24.0 的“官方指纹”，用于验证真实字节路径可通过；生产 CLI 不暴露该参数。 */
  const official = new Map([['2.24.0', FIXTURE_SHA]]);
  const extractionOf = (source = FIXTURE) => ({
    schema: 1,
    appVersion: '2.24.0',
    bundleSha256: sha(source),
    source: 'fixture',
    strings: extractUiStrings(source).map(entry => ({ text: entry.text, kinds: entry.kinds, count: entry.count })),
  });
  async function tempFile(dir, name, content) { const path = join(dir, name); await writeFile(path, content); return path; }
  async function runGate(args) {
    return runTool('coverage-report.mjs', args);
  }

  test('I02 provenance：真实界面包字节 + 官方指纹 + 逐条对账才 verified（fixture 注入证明字节路径可通过）', async (t) => {
    const { dir } = await createSandbox(t, 'gb-prov-ok-');
    const bundlePath = await tempFile(dir, 'main.js', FIXTURE);
    const uiStrings = extractionOf();
    const result = await verifyBundleSource(uiStrings, { bundlePath, officialBundles: official });
    assert.equal(result.verified, true);
    assert.equal(result.byteVerified, true);
    assert.equal(result.actualSha256, FIXTURE_SHA);
    assert.equal(result.extractedCount, uiStrings.strings.length);
    assert.equal(result.bundleSource, bundlePath);
    assert.match(result.reason, /重算哈希并逐条对账/);
    /* 只给官方哈希、不给字节：即使 hash 与官方一致也必须 fail-closed。 */
    const hashOnly = await verifyBundleSource(uiStrings, { expectSha256: FIXTURE_SHA, officialBundles: official });
    assert.equal(hashOnly.verified, false);
    assert.match(hashOnly.reason, /不能替代字节证明|不能证明|无法读取/);
    /* expect 约束与字节同时具备时通过，但 expect 不匹配官方时仍拒绝。 */
    const constrained = await verifyBundleSource(uiStrings, { bundlePath, expectSha256: FIXTURE_SHA, officialBundles: official });
    assert.equal(constrained.verified, true);
    const wrongConstraint = await verifyBundleSource(uiStrings, { bundlePath, expectSha256: sha('other'), officialBundles: official });
    assert.equal(wrongConstraint.verified, false);
    assert.match(wrongConstraint.reason, /与官方指纹/);
  });

  test('I02 provenance：伪造/篡改 strings JSON 即使带官方哈希也被逐条对账拒绝', async (t) => {
    const { dir } = await createSandbox(t, 'gb-prov-tamper-');
    const bundlePath = await tempFile(dir, 'main.js', FIXTURE);
    const base = extractionOf();
    const dropped = { ...base, strings: base.strings.slice(0, -1) };
    const droppedResult = await verifyBundleSource(dropped, { bundlePath, officialBundles: official });
    assert.equal(droppedResult.verified, false);
    assert.match(droppedResult.reason, /对账|条数/);

    const injected = { ...base, strings: [...base.strings, { text: 'Fabricated string not in bundle', kinds: [], count: 1 }] };
    const injectedResult = await verifyBundleSource(injected, { bundlePath, officialBundles: official });
    assert.equal(injectedResult.verified, false);
    assert.match(injectedResult.reason, /对账|条数/);

    const replaced = { ...base, strings: base.strings.map((row, index) => index === 0 ? { ...row, text: 'Fabricated replacement' } : row) };
    const replacedResult = await verifyBundleSource(replaced, { bundlePath, officialBundles: official });
    assert.equal(replacedResult.verified, false);
    assert.match(replacedResult.reason, /对账|不一致/);

    assert.equal(reconcileExtraction(base, FIXTURE).ok, true);
    assert.equal(reconcileExtraction(dropped, FIXTURE).ok, false);
    assert.equal(reconcileExtraction(replaced, FIXTURE).ok, false);
  });

  test('I02 provenance：保留全部 text 但篡改 kinds/count/counts 必须拒绝（防 template 跳过绕过）', async (t) => {
    const { dir } = await createSandbox(t, 'gb-prov-adversarial-');
    const bundlePath = await tempFile(dir, 'main.js', FIXTURE);
    const base = extractionOf();
    const checkReduced = async (payload, pattern, label) => {
      const result = await verifyBundleSource(payload, { bundlePath, officialBundles: official });
      assert.equal(result.verified, false, `${label} 必须被拒绝`);
      assert.match(result.reason, pattern, `${label} 拒绝原因应说明字段：${result.reason}`);
      assert.equal(reconcileExtraction(payload, FIXTURE).ok, false, `${label} 对账必须失败`);
    };
    /* 攻击者保留全部原文，仅把所有行 kinds 改成 template/fragment：reconcile() 会跳过这些行从而绕过缺译门禁。 */
    await checkReduced({ ...base, strings: base.strings.map(row => ({ ...row, kinds: ['template'] })) }, /kinds/, '全部行 kinds 改成 template');
    await checkReduced({ ...base, strings: base.strings.map(row => ({ ...row, kinds: [...row.kinds, 'fragment'] })) }, /kinds/, '全部行追加 fragment');
    /* 只改一条 count（权重/缺译排序的依据）也要拒绝。 */
    await checkReduced({ ...base, strings: base.strings.map((row, index) => index === 0 ? { ...row, count: (Number(row.count) || 1) + 1 } : row) }, /count/, '篡改 count');
    /* kinds 与 count 均保留，仅改 counts 汇总（total 或分 kind 分布）。 */
    await checkReduced({ ...base, counts: { total: base.strings.length + 1 } }, /counts\.total/, '篡改 counts.total');
    await checkReduced({ ...base, counts: { total: base.strings.length, template: 1 } }, /counts\.template/, '篡改 counts 分 kind 分布');
    /* 长度不变但出现重复原文：同样拒绝。 */
    await checkReduced({ ...base, strings: [...base.strings.slice(0, -1), base.strings[0]] }, /重复原文/, '重复原文行');
    /* 只打乱 kinds 顺序（集合语义一致）应通过：canonical 比较不能误伤。 */
    const reordered = { ...base, strings: base.strings.map(row => ({ ...row, kinds: [...row.kinds].reverse() })) };
    const reorderedResult = await verifyBundleSource(reordered, { bundlePath, officialBundles: official });
    assert.equal(reorderedResult.verified, true, reorderedResult.reason);
  });

  test('I02 provenance：本地最新已存官方包核对提取，无 vendor 时仅核对最新清单基本结构', async () => {
    const versions = [...SUPPORTED_BUNDLES.keys()];
    const skipVendorAst = process.env.GRAVITYBOX_SKIP_VENDOR_PROVENANCE_TEST === '1';
    const available = skipVendorAst
      ? []
      : versions.filter(version =>
        existsSync(join(root, 'vendor', 'antigravity', version, 'main.js')) &&
        existsSync(join(root, 'ui-strings', `${version}.json`))
      );
    if (available.length > 0) {
      const version = available.at(-1);
      const uiStrings = JSON.parse(await readFile(join(root, 'ui-strings', `${version}.json`), 'utf8'));
      const source = await readFile(join(root, 'vendor', 'antigravity', version, 'main.js'), 'utf8');
      const i18nPath = join(root, 'vendor', 'antigravity', version, 'i18n-en.json');
      const i18nSource = existsSync(i18nPath) ? await readFile(i18nPath, 'utf8') : undefined;
      const i18nZhPath = join(root, 'vendor', 'antigravity', version, 'i18n-zh-CN.json');
      const i18nZhSource = existsSync(i18nZhPath) ? await readFile(i18nZhPath, 'utf8') : undefined;
      const result = reconcileExtraction(uiStrings, source, i18nSource, i18nZhSource);
      assert.equal(result.ok, true, `${version}: ${result.reason}`);
      assert.equal(result.extractedCount, uiStrings.strings.length);
      return;
    }
    // 全版本快照完整性与词典覆盖由 verify 统一检查，单项测试（或在 verify 复用门禁字节对账时）不重复执行 AST 重提。
    const latestVersion = versions.at(-1);
    const uiStrings = JSON.parse(await readFile(join(root, 'ui-strings', `${latestVersion}.json`), 'utf8'));
    assert.equal(uiStrings.appVersion, latestVersion);
    assert.ok(Array.isArray(uiStrings.strings) && uiStrings.strings.length > 0);
    const seen = new Set();
    for (const row of uiStrings.strings) {
      assert.equal(typeof row.text, 'string');
      assert.ok(!seen.has(row.text), `发现重复原文：${row.text}`);
      seen.add(row.text);
    }
  });

  test('I02 provenance：字节不匹配、缺源、空 bundle、不存在的 --bundle 全部 fail-closed', async (t) => {
    const { dir } = await createSandbox(t, 'gb-prov-fail-');
    const real = await tempFile(dir, 'main.js', FIXTURE);
    const other = await tempFile(dir, 'other.js', 'const x={label:"Different bundle"};');
    const empty = await tempFile(dir, 'empty.js', '');
    const missing = join(dir, 'missing.js');
    const uiStrings = extractionOf();
    const mismatch = await verifyBundleSource(uiStrings, { bundlePath: other, officialBundles: official });
    assert.equal(mismatch.verified, false);
    assert.match(mismatch.reason, /不一致/);
    const emptyResult = await verifyBundleSource(uiStrings, { bundlePath: empty, officialBundles: official });
    assert.equal(emptyResult.verified, false);
    assert.match(emptyResult.reason, /空文件/);
    const absent = await verifyBundleSource(uiStrings, { bundlePath: missing, officialBundles: official });
    assert.equal(absent.verified, false);
    assert.match(absent.reason, /无法读取/);
    const missingRecordedSource = await verifyBundleSource({ ...uiStrings, source: missing }, { officialBundles: official });
    assert.equal(missingRecordedSource.verified, false);
    assert.match(missingRecordedSource.reason, /无法读取|没有实际字节/);
    /* 记录 source 可读但不是官方字节：即使声明 hash 与自身一致也不通过官方指纹。 */
    const nonOfficial = await verifyBundleSource({ ...uiStrings, source: other }, { officialBundles: official });
    assert.equal(nonOfficial.verified, false);
    assert.match(nonOfficial.reason, /不一致|不是 2\.24\.0 的官方指纹/);
    const realOk = await verifyBundleSource({ ...uiStrings, source: real }, { officialBundles: official });
    assert.equal(realOk.verified, true, '记录 source 为真实官方字节时可通过（字节路径，而不是声明值）');
  });

  test('I02 provenance CLI：官方哈希 + 缺源/字节不匹配不得假绿（gate exit 2）', async (t) => {
    const { dir } = await createSandbox(t, 'gb-prov-cli-');
    const dictDir = join(dir, 'dict');
    await mkdir(dictDir, { recursive: true });
    await writeFile(join(dictDir, 'base.json'), JSON.stringify({ 'Open a review': '打开审查', 'Synthetic tip': '合成提示', Cancel: '取消' }));
    const ui = { schema: 1, appVersion: '2.24.0', bundleSha256: pinned, source: join(dir, 'missing-main.js'), extractedAt: 'x', counts: { total: 3 }, strings: [{ text: 'Open a review', kinds: [] }, { text: 'Synthetic tip', kinds: [] }, { text: 'Cancel', kinds: [] }] };
    const uiPath = join(dir, 'ui.json');
    await writeFile(uiPath, JSON.stringify(ui));

    const missingSource = await runGate(['--strings', uiPath, '--dict', dictDir, '--out', join(dir, 'r1.json'), '--gate', '--expect-bundle-sha256', pinned]);
    assert.equal(missingSource.code, 2, `伪造 strings + 官方哈希 + 缺源必须 exit 2：${missingSource.stderr}`);
    const report = JSON.parse(await readFile(join(dir, 'r1.json'), 'utf8'));
    assert.equal(report.summary.sourceVerified, false);
    assert.equal(report.gate.pass, false);
    assert.equal(report.gate.checks[0].pass, false);

    /* 提供 --bundle 但字节不是官方包：即使 expect 官方哈希也不能通过。 */
    const fakeBundle = await tempFile(dir, 'fake-main.js', FIXTURE);
    const wrongBytes = await runGate(['--strings', uiPath, '--dict', dictDir, '--out', join(dir, 'r2.json'), '--gate', '--bundle', fakeBundle, '--expect-bundle-sha256', pinned]);
    assert.equal(wrongBytes.code, 2, `字节不匹配必须 exit 2：${wrongBytes.stderr}`);
    const report2 = JSON.parse(await readFile(join(dir, 'r2.json'), 'utf8'));
    assert.equal(report2.summary.sourceVerified, false);
    assert.match(report2.sourceVerification.reason, /不一致|不是 2\.24\.0 的官方指纹/);
  });

  test('2.41.1 i18n-catalog-v1：chrome.i18n 目录提取、合并、字节对账与篡改 fail-closed', async (t) => {
    const { dir } = await createSandbox(t, 'gb-i18n-catalog-');
    const catalogBundle = [
      'const msg1 = chrome.i18n.getMessage("1001");',
      'const msg2 = chrome.i18n.getMessage("1002");',
      'const extra = { label: "Static Fallback Label" };',
    ].join('\n');
    const catalogEnJson = JSON.stringify({
      '1001': { message: 'Background Task' },
      '1002': { message: 'Resets in $DURATION$', placeholders: { duration: { content: '$1' } } },
      '1003': { message: 'Background Task' },
      '1004': { message: 'https://example.invalid/ignore-url' },
    });

    assert.equal(hasChromeI18nCatalog(catalogBundle), true);
    assert.equal(hasChromeI18nCatalog('const plain = { label: "Hello" };'), false);

    const fromCatalog = extractUiStringsFromI18nCatalog(catalogEnJson);
    const bgTask = fromCatalog.find(row => row.text === 'Background Task');
    assert.ok(bgTask, '应提取静态 catalog 词条');
    assert.deepEqual(bgTask.kinds, ['catalog']);
    assert.equal(bgTask.count, 2, '重复消息应聚合 count');
    const tpl = fromCatalog.find(row => row.text === 'Resets in ${DURATION}');
    assert.ok(tpl, '应将 $PLACEHOLDER$ 转换为 ${PLACEHOLDER} 模板词条');
    assert.ok(tpl.kinds.includes('template'));
    assert.equal(fromCatalog.some(row => row.text === 'https://example.invalid/ignore-url'), false, 'URL 噪声应被过滤');

    const bundlePath = await tempFile(dir, 'main.js', catalogBundle);
    const i18nPath = await tempFile(dir, 'i18n-en.json', catalogEnJson);
    const bundleSha = createHash('sha256').update(catalogBundle).digest('hex');
    const i18nSha = createHash('sha256').update(catalogEnJson).digest('hex');
    const { extractUiStringsAst } = await import('../tools/extract-ui-ast.mjs');
    const merged = mergeExtractedUiStrings(extractUiStringsAst(catalogBundle), fromCatalog);
    const counts = { total: merged.length };
    for (const row of merged) {
      for (const kind of row.kinds) counts[kind] = (counts[kind] ?? 0) + 1;
    }

    const uiStrings = {
      schema: 1,
      appVersion: '2.41.1',
      extractor: 'i18n-catalog-v1',
      source: bundlePath,
      i18nSource: i18nPath,
      bundleSha256: bundleSha,
      i18nSha256: i18nSha,
      bundleBytes: Buffer.byteLength(catalogBundle),
      extractedAt: '2026-12-15T00:00:00.000Z',
      counts,
      strings: merged,
    };
    const officialMap = new Map([['2.41.1', bundleSha]]);

    const okRes = await verifyBundleSource(uiStrings, { bundlePath, officialBundles: officialMap });
    assert.equal(okRes.verified, true, okRes.reason);
    assert.equal(reconcileExtraction(uiStrings, catalogBundle, catalogEnJson).ok, true);

    // 缺少 i18n-en.json 字节时必须 fail-closed
    const missingCatalog = reconcileExtraction(uiStrings, catalogBundle, undefined);
    assert.equal(missingCatalog.ok, false);
    assert.match(missingCatalog.reason, /i18n-en\.json/);

    // 篡改 i18n-en.json 字节必须 fail-closed
    await writeFile(i18nPath, JSON.stringify({ '1001': { message: 'Tampered Label' } }));
    const tamperedCatalog = await verifyBundleSource(uiStrings, { bundlePath, officialBundles: officialMap });
    assert.equal(tamperedCatalog.verified, false);
    assert.match(tamperedCatalog.reason, /i18n|哈希|不一致/);

    // 方案 B1：buildUpstreamI18nDictionary + upstreamZh 字节对账与伪造拦截
    await writeFile(i18nPath, catalogEnJson);
    const catalogZhJson = JSON.stringify({
      '1001': { message: '后台任务' },
      '1002': { message: '将在 $DURATION$ 后重置' },
      '1003': { message: '后台任务' },
      '1004': { message: 'https://example.invalid/ignore-url' },
    });
    const upstreamDict = buildUpstreamI18nDictionary(catalogEnJson, catalogZhJson);
    assert.deepEqual(upstreamDict, { 'Background Task': '后台任务' }, '应仅提取静态有效官方中文，过滤模板与 URL');

    // 同英文多译法按频次确定性取最优，未译英文原样跳过
    const multiEn = JSON.stringify({
      '1': { message: 'Open' },
      '2': { message: 'Open' },
      '3': { message: 'Open' },
      '4': { message: 'Untranslated Feature' },
    });
    const multiZh = JSON.stringify({
      '1': { message: '已打开' },
      '2': { message: '打开' },
      '3': { message: '打开' },
      '4': { message: 'Untranslated Feature' },
    });
    const multiDict = buildUpstreamI18nDictionary(multiEn, multiZh);
    assert.equal(multiDict.Open, '打开', '同英文多译法必须按频次降序取最优');
    assert.equal(Object.hasOwn(multiDict, 'Untranslated Feature'), false, '官方未译英文原样必须跳过留给自研兜底');

    const i18nZhPath = await tempFile(dir, 'i18n-zh-CN.json', catalogZhJson);
    const i18nZhSha = createHash('sha256').update(catalogZhJson).digest('hex');
    const markedStrings = merged.map(row => (
      !row.kinds.includes('template') && !row.kinds.includes('fragment') && Object.hasOwn(upstreamDict, row.text)
        ? { ...row, upstreamZh: true }
        : row
    ));
    const b1UiStrings = {
      ...uiStrings,
      i18nZhSource: i18nZhPath,
      i18nZhSha256: i18nZhSha,
      strings: markedStrings,
    };
    const b1Ok = await verifyBundleSource(b1UiStrings, { bundlePath, officialBundles: officialMap });
    assert.equal(b1Ok.verified, true, b1Ok.reason);
    assert.equal(reconcileExtraction(b1UiStrings, catalogBundle, catalogEnJson, catalogZhJson).ok, true);

    // 伪造 upstreamZh: true 到官方未译词条上必须 fail-closed
    const forgedUpstream = {
      ...b1UiStrings,
      strings: markedStrings.map(row => row.text === 'Static Fallback Label' ? { ...row, upstreamZh: true } : row),
    };
    const forgedRes = reconcileExtraction(forgedUpstream, catalogBundle, catalogEnJson, catalogZhJson);
    assert.equal(forgedRes.ok, false);
    assert.match(forgedRes.reason, /upstreamZh/);

    // 篡改 i18n-zh-CN.json 字节必须 fail-closed
    await writeFile(i18nZhPath, JSON.stringify({ '1001': { message: '篡改译文' } }));
    const tamperedZh = await verifyBundleSource(b1UiStrings, { bundlePath, officialBundles: officialMap });
    assert.equal(tamperedZh.verified, false);
    assert.match(tamperedZh.reason, /i18nZhSource|哈希|不一致/);
  });

  test('语义降噪：拦截 2.41.1 非自然语言噪音且保留真实英文界面提示', () => {
    const noises = [
      'gap-1 -my-1',
      'scaleX(0)',
      'max(12px, calc(env(safe-area-inset-top, 0px) + 12px))',
      'clipboard-read; clipboard-write; microphone; fullscreen; bluetooth; autoplay; display-capture; publickey-credentials-get *',
      'Backquote',
      'Backslash',
      'Comma',
      'Equal',
      'Minus',
      'Period',
      'Semicolon',
      'Slash',
      's are',
    ];
    for (const sample of noises) {
      assert.equal(isEnglishSource(sample), false, `应过滤非自然语言噪音：${sample}`);
    }

    const realUi = [
      'Audio transcription connection timed out before session was ready',
      'AudioWorklet and ScriptProcessorNode are unavailable',
      'Settings',
      'Save changes',
      'Keyboard Shortcuts',
    ];
    for (const sample of realUi) {
      assert.equal(isEnglishSource(sample), true, `不得误杀真实界面文案：${sample}`);
    }
  });
});
