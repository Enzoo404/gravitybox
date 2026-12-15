import test from "node:test";
import { describe as describeContractGroup } from "node:test";
import assert from "node:assert/strict";
import {
  dictionaryFromEntries,
  loadDictionaryLayers,
  migrateLegacyIncrementalDictionaries,
  DictionaryStore,
  validateTemplateRules,
  readIncrementalEntries,
  removeIncrementalEntries,
  removeIncrementalBatch,
  restoreIncrementalSnapshot,
} from "../dist/dictionary.js";
import { coverageMetricSnapshot, coverageScopes, coverageTranslationLookup, createCoverage, extractCoverageStrings, isCoverageNoise, recordCoverageVisit, recountCoverage, resolveCoverageTranslation, shouldHideCoverageRow, filterCoverageEntries } from "../dist/coverage.js";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeRoute, scopedKey, decodeScopedKey, describeContext, previewItemId, selectedPreviewItems } from "../dist/candidates.js";
import { Controller } from "../dist/controller.js";
import { fileURLToPath } from "node:url";
import { validateTranslations } from "../tools/merge-translations.mjs";
import { loadDictLayers } from "../tools/coverage-report.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { extractUiStrings, extractedKind, looksLikeNoise, foldDictionaryKey } from "../dist/bundle.js";
import { extractUiStringsAst } from "../tools/extract-ui-ast.mjs";
import { extractInlineGroupsAst, inlineSlotViolations, resolveInlineGroupCoverage, validateInlineSlotLayout } from "../tools/extract-inline-groups-ast.mjs";

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("词典与抽取 · audit-p3-coverage", { concurrency: false }, async () => {
const scoped = (route, kind, text) => `@ui:${route}|${kind}|${text}`;
const dictOf = entries => dictionaryFromEntries(entries);
const sum = counts => Object.values(counts ?? {}).reduce((total, count) => total + count, 0);

/* ------------------------------------------------------------------ B16：@ui: 场景键参与资源扫描/补译判断 */

test('B16 资源扫描：只有 @ui: 场景译文的串判 translated，不再判 missing', () => {
  const dictionary = dictOf({ [scoped('/settings', 'button', 'Strong')]: '强', Open: '打开' });
  const report = createCoverage([{ id: '/main.js', scope: 'renderer', source: 'a({label:"Strong",description:"Open"});' }], dictionary, '2.24.0', 'sha');
  const strong = report.entries.find(e => e.key === 'Strong');
  assert.equal(strong.status, 'translated', '场景译文必须参与资源扫描查表');
  assert.equal(strong.translation, '强');
  assert.equal(strong.scoped, true);
  assert.equal(report.entries.some(e => e.key === 'Strong' && ['missing', 'review'].includes(e.status)), false);
  assert.equal(report.entries.find(e => e.key === 'Open').status, 'translated');
});

test('B16 场景解析：已知 route/kind 精确命中优先，未知场景退回普通键，多场景冲突判 review', () => {
  const lookup = coverageTranslationLookup(dictOf({
    [scoped('/settings', 'button', 'Open')]: '设置打开',
    [scoped('/', 'heading', 'Open')]: '主页打开',
    Open: '通用打开',
  }));
  assert.equal(resolveCoverageTranslation('Open', lookup, [{ route: '/settings', kind: 'button' }]).translation, '设置打开');
  assert.equal(resolveCoverageTranslation('Open', lookup, [{ route: '/history', kind: 'button' }]).translation, '通用打开');
  const ambiguousDictionary = dictOf({ [scoped('/settings', 'button', 'Dup')]: '甲', [scoped('/', 'button', 'Dup')]: '乙' });
  const report = createCoverage([{ id: '/main.js', scope: 'renderer', source: 'a({label:"Dup"});' }], ambiguousDictionary, '2.24.0', 'sha');
  const dup = report.entries.find(e => e.key === 'Dup');
  assert.equal(dup.status, 'review', '多个场景译文冲突时人工核对，不能算 missing');
  assert.equal(dup.translation, undefined);
});

test('B16 覆盖率场景解析只接受“可见界面 <route> <kind>”来源', () => {
  assert.deepEqual(coverageScopes({ sources: ['可见界面 /settings button', '/main.js'] }), [{ route: '/settings', kind: 'button' }]);
  assert.deepEqual(coverageScopes({ sources: ['/main.js'] }), []);
});

/* ------------------------------------------------------------------ B14/B15：counts 双计与总览口径 */

test('B14 counts 不再 status/observed 双计：每个词条恰好一个终态，sum === entries.length', () => {
  const dictionary = dictOf({ Translated: '已翻译' });
  const report = createCoverage([{ id: '/main.js', scope: 'renderer', source: 'a({label:"Translated",description:"Missing"});' }], dictionary, '2.24.0', 'sha');
  recordCoverageVisit(report, '/settings', { observations: [{ key: '  Translated  ', state: 'verified' }, { key: 'Missing', state: 'untranslated' }] });
  assert.equal(sum(report.counts), report.entries.length, '互斥终态计数合计必须等于词条数');
  assert.equal(sum(report.statusCounts), report.entries.length, '扫描状态轴同样覆盖全部词条');
  assert.equal(report.counts.verified, 1, 'observed=verified 单独成桶');
  assert.equal(report.counts.untranslated, 1, 'observed=untranslated 单独成桶');
  assert.equal(report.counts.translated ?? 0, 0, '被实机观察的词条不再重复计入 translated');
  assert.equal(report.statusCounts.translated, 1, '扫描状态轴仍保留原 translated');
  assert.equal(report.statusCounts.missing >= 1, true);
  assert.equal(report.observedCounts.verified, 1);
  assert.equal(report.observedCounts.untranslated, 1);
});

test('B14 旧报告（无 statusCounts/observedCounts）重算后可解释，不产生双计', () => {
  const report = createCoverage([{ id: '/main.js', scope: 'renderer', source: 'a({label:"Translated"});' }], dictOf({ Translated: '已翻译' }), '2.24.0', 'sha');
  report.entries[0].observed = 'verified';
  const legacy = { ...report, counts: { translated: 1, verified: 1 }, statusCounts: undefined, observedCounts: undefined };
  recountCoverage(legacy);
  assert.equal(sum(legacy.counts), legacy.entries.length);
  assert.equal(legacy.counts.verified, 1);
  assert.equal(legacy.observedCounts.verified, 1);
});

test('B15 总览口径与覆盖页同源：translated/extracted 且带应用版本、生成时间、词典版本', () => {
  const dictionary = dictOf({ Translated: '已翻译' });
  const report = createCoverage([{ id: '/main.js', scope: 'renderer', source: 'a({label:"Translated",description:"Missing"});' }], dictionary, '2.24.0', 'sha');
  const metric = coverageMetricSnapshot(report);
  assert.equal(metric.available, true);
  assert.equal(metric.extracted, report.entries.length, '分母是已抽取词条数');
  assert.equal(metric.translated, report.counts.translated ?? 0, '与覆盖页 counts.translated 同源');
  assert.equal(metric.covered, (report.counts.translated ?? 0) + (report.counts.verified ?? 0));
  assert.equal(metric.appVersion, '2.24.0');
  assert.equal(metric.generatedAt, report.generatedAt);
  assert.equal(metric.bundleSha256, 'sha');
  assert.equal(metric.dictionaryVersion, dictionary.version);
  assert.equal(metric.review, report.counts.review ?? 0);
  const empty = coverageMetricSnapshot(undefined);
  assert.equal(empty.available, false);
  assert.equal(empty.translated, 0);
  assert.equal(empty.extracted, 0);
});

/* ------------------------------------------------------------------ I07：覆盖率诊断噪声过滤 */

test('I07 噪声判定：先规范化，堆栈/日志/压缩 JS/纯标识符不算待译，正常文案不误伤', () => {
  const noise = [
    '\n\n  Error generating stack: boom',
    ';break;case -2:Wf=Xa?',
    '  at Object.<anonymous> (/app/main.js:1:2)',
    '[AutoUpdater] Checking for update…',
    '--wsl-distro=${distro}',
    'node_modules/react/index.js',
    'application/json',
    'data-testid',
    '!p-0 overflow-hidden',
    '!text-clip',
    '\u001b[33mConnection lost\u001b[0m',
    '[...long stack...]',
    'Local:       ${url}',
    '(display-mode: standalone)',
    'getFile()',
    '\\\\b(?:import|module)',
    '?csrfToken',
    "' here.",
  ];
  for (const key of noise) assert.equal(isCoverageNoise(key), true, `应判为噪声：${key}`);
  const legit = [
    '\n\n  Open a review  ',
    'Save changes',
    'Settings',
    'Resets in {duration}',
    'Open {name} in {count} steps',
    'Gemini 2.5 Flash Image',
    '(no file changes detected)',
    '(Optional)',
    'Show (2)',
    'git pull',
  ];
  for (const key of legit) assert.equal(isCoverageNoise(key), false, `不应判为噪声：${key}`);
});

test('I07 覆盖页行隐藏：只隐藏待译/待确认类噪声行，分类行保留以解释计数', () => {
  assert.equal(shouldHideCoverageRow({ key: 'Error generating stack: x', status: 'review' }), true);
  assert.equal(shouldHideCoverageRow({ key: ';break;case -2:Wf=Xa?', status: 'missing' }), true);
  assert.equal(shouldHideCoverageRow({ key: 'Open a review', status: 'missing' }), false);
  assert.equal(shouldHideCoverageRow({ key: 'Error generating stack: x', status: 'dynamic' }), false);
  assert.equal(shouldHideCoverageRow({ key: 'Error generating stack: x', status: 'translated' }), false);
});

test('I07 抽取：结构化与 literal 候选都先规范化并过滤噪声，键不再带前导空白', () => {
  const source = [
    'const a={label:"Open a review",description:"  Save changes  "};',
    'const b="Error generating stack: boom";',
    'const c=";break;case -2:Wf=Xa?";',
    'const d="  at Object.<anonymous> (/app/main.js:1:2)";',
    'const e="node_modules/react/index.js";',
    'const f="!p-0 overflow-hidden";',
    'const g="  Cancel  ";',
  ].join('');
  const keys = extractCoverageStrings(source).map(entry => entry.key);
  assert.deepEqual([...new Set(keys)].sort(), ['Cancel', 'Open a review', 'Save changes']);
  for (const key of keys) assert.equal(key, key.trim(), '键必须已规范化');
  const report = createCoverage([{ id: '/main.js', scope: 'renderer', source }], dictOf({}), '2.24.0', 'sha');
  const reportKeys = report.entries.map(entry => entry.key);
  for (const noisy of ['Error generating stack: boom', ';break;case -2:Wf=Xa?', 'node_modules/react/index.js', '!p-0 overflow-hidden']) {
    assert.equal(reportKeys.includes(noisy), false, `噪声不得进入覆盖率清单：${noisy}`);
  }
  assert.equal(sum(report.counts), report.entries.length);
});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("词典与抽取 · evolution", { concurrency: false }, async () => {
test('场景键保留占位符、隔离角色和页面，并隐藏私有路径',()=>{
  assert.notEqual(scopedKey('Open {name}','button','/settings'),scopedKey('Open {name}','heading','/'));
  assert.deepEqual(decodeScopedKey(scopedKey('Open {name}','button','/settings')),{key:'Open {name}',kind:'button',route:'/settings'});
  assert.equal(safeRoute('/c/private-id?token=secret'),'/other');assert.equal(decodeScopedKey('@ui:/c/private|button|Open'),undefined);
});

test('版本词典选择最近可用层，不将未来版本覆盖带回旧版；个人覆盖仍最高',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'gravity-dict-version-'));const base=join(dir,'base'),user=join(dir,'user');try{await mkdir(base);await mkdir(user);await writeFile(join(base,'base.json'),'{"Version label":"基础"}');await writeFile(join(base,'2.23.0.json'),'{"Version label":"旧版"}');await writeFile(join(base,'2.24.0.json'),'{"Version label":"未来"}');assert.equal((await loadDictionaryLayers(base,user,'2.23.1')).dictionary.entries['Version label'],'旧版');assert.equal((await loadDictionaryLayers(base,user,'2.25.0')).dictionary.entries['Version label'],'未来');await writeFile(join(user,'个人覆盖.json'),'{"Version label":"个人"}');assert.equal((await loadDictionaryLayers(base,user,'2.23.1')).dictionary.entries['Version label'],'个人');}finally{await rm(dir,{recursive:true,force:true});}
});

test('个人全局覆盖高于 AI 场景补全；移除后恢复已有场景译文',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'gravity-context-personal-'));const base=join(dir,'base'),user=join(dir,'user');try{await mkdir(base);await mkdir(user);await writeFile(join(base,'base.json'),'{}');const context=scopedKey('Open','button','/settings');await writeFile(join(user,'增量补全-2.23.1.json'),JSON.stringify({[context]:'打开资源'}));await writeFile(join(user,'个人覆盖.json'),'{"Open":"我的译文"}');let layers=await loadDictionaryLayers(base,user);assert.equal(layers.dictionary.entries[context],undefined);assert.equal(layers.dictionary.entries.Open,'我的译文');await writeFile(join(user,'个人覆盖.json'),'{}');layers=await loadDictionaryLayers(base,user);assert.equal(layers.dictionary.entries[context],'打开资源');}finally{await rm(dir,{recursive:true,force:true});}
});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("词典与抽取 · phase1-audit-verification", { concurrency: false }, async () => {
test('阶段1验证 - B01: 损坏旧词典不被删除，损坏统一词典不被覆盖', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gb-test-b01-'));
  const brokenContent = '{ broken json content';
  await writeFile(join(root, '增量补全-2.23.1.json'), brokenContent);
  await migrateLegacyIncrementalDictionaries(root);
  const filesAfter = await readdir(root);
  assert.ok(filesAfter.includes('增量补全-2.23.1.json'), '损坏的旧词典必须完整保留在原处');
  const content = await readFile(join(root, '增量补全-2.23.1.json'), 'utf8');
  assert.equal(content, brokenContent, '损坏的旧词典内容不能被修改');
});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("词典与抽取 · polish", { concurrency: false }, async () => {
const dictionary=dictionaryFromEntries({});
const controller=()=>new Controller({appPath:'/unused',profile:'/unused',dictionary,onStatus(){}});
test('预览子集严格限定为批次成员，区别同词的场景，拒绝空/重复/注入 ID',()=>{
 const entries=[{key:'Open',translationKey:scopedKey('Open','button','/settings')},{key:'Open',translationKey:scopedKey('Open','heading','/')}];const ids=entries.map(previewItemId);assert.notEqual(ids[0],ids[1]);assert.deepEqual(selectedPreviewItems(entries,[ids[1]]),[entries[1]]);
 for(const selection of [[],[ids[0],ids[0]],['injected'],null,'all'])assert.throws(()=>selectedPreviewItems(entries,selection));
});
test('来源计数跟随合并后优先级及版本切换，错误重载保留上一份有效数据',async()=>{
 const root=await mkdtemp(join(tmpdir(),'gb-counts-'));const base=join(root,'base'),user=join(root,'user');await mkdir(base);await mkdir(user);const store=new DictionaryStore(base,user);
 try{await writeFile(join(base,'base.json'),JSON.stringify({Save:'保存',Open:'打开'}));await writeFile(join(base,'2.23.2.json'),JSON.stringify({New:'新增'}));await writeFile(join(user,'增量补全-2.23.1.json'),JSON.stringify({Open:'开启'}));await writeFile(join(user,'个人覆盖.json'),JSON.stringify({Save:'存储'}));await store.start();assert.deepEqual(store.layerCounts,{builtin:1,incremental:1,personal:1});await store.selectVersion('2.23.1');assert.deepEqual(store.layerCounts,{builtin:0,incremental:1,personal:1});const version=store.current.version;
  await writeFile(join(user,'个人覆盖.json'),'{broken');await store.reload();assert.equal(store.current.version,version);assert.deepEqual(store.layerCounts,{builtin:0,incremental:1,personal:1});assert.ok(store.lastError);
 }finally{store.close();await rm(root,{recursive:true,force:true});}
});
test('巡检编辑仅允许明确 UI，保留场景，修改后失效旧实机验证且不虚构新验证',async()=>{
 const c=controller();c.coverage={schema:1,dictionaryVersion:dictionary.version,entries:[{key:'Inspect view',status:'missing',confidence:'ui',sources:['可见界面 /settings button'],observed:'untranslated'},{key:'File',status:'native',confidence:'ui',sources:['native']},{key:'Updated {time}',status:'dynamic',confidence:'ui',sources:['内置动态规则']},{key:'Ambiguous label',status:'missing',confidence:'ui',sources:['可见界面 /settings button','可见界面 /history heading']}],counts:{}};
 const edit=await c.prepareCoverageEdit('Inspect view');assert.equal(edit.key,scopedKey('Inspect view','button','/settings'));assert.equal(edit.context,'设置 · 按钮');
 for(const key of ['File','Updated {time}','Ambiguous label','Unknown text'])await assert.rejects(c.prepareCoverageEdit(key));
 c.options.dictionary=dictionaryFromEntries({[edit.key]:'检查视图'});const report=await c.coverageReport();assert.equal(report.entries[0].translation,'检查视图');assert.equal(report.entries[0].status,'translated');assert.equal(report.entries[0].observed,undefined);assert.equal(report.counts.verified,undefined);
});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("词典与抽取 · refactor", { concurrency: false }, async () => {
const root = new URL('../', import.meta.url);
async function state() { const directory = await mkdtemp(join(tmpdir(), 'gb-test-')); await mkdir(join(directory, '词典')); return directory; }

test('运行时与发布门禁采用相同词典优先级', async () => {
  const runtime = await loadDictionaryLayers(fileURLToPath(new URL('dict/', root))); const gate = await loadDictLayers(fileURLToPath(new URL('dict/', root)));
  for (const [key, value] of Object.entries(runtime.dictionary.entries)) assert.equal(gate.entries.get(key).value, value, key);
});
test('个人覆盖优先于增量文件；来源可见', async () => {
  const directory = await state(); const base = join(directory, 'base'); await mkdir(base);
  try { await writeFile(join(base, 'base.json'), '{"Save":"保存"}'); await writeFile(join(directory, '词典', '增量补全-2.23.1.json'), '{"Save":"增量译文"}'); await writeFile(join(directory, '词典', '个人覆盖.json'), '{"Save":"个人译文"}'); const result = await loadDictionaryLayers(base, join(directory, '词典')); assert.equal(result.dictionary.entries.Save, '个人译文'); assert.match(result.sources.Save, /个人覆盖/); }
  finally { await rm(directory, { recursive: true, force: true }); }
});
test('占位符错误不进入 accepted，不能经部分合并绕过', () => { const result = validateTranslations([{ key: 'Save {name}', zh: '保存' }], {}); assert.equal(result.accepted.length, 0); assert.equal(result.rejected.length, 1); });
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("词典与抽取 · repair-20261023", { concurrency: false }, async () => {
const run=promisify(execFile);async function fixture(t){const d=await mkdtemp(join(tmpdir(),'gb-repair-'));t.after(async()=>{try{await rm(d,{recursive:true,force:true,maxRetries:10,retryDelay:50});}catch{}});return d;}
test('迁移旧词典只补缺，不回退统一层新译文；合并拒绝损坏及冲突层',async t=>{const d=await fixture(t);await writeFile(join(d,'增量补全.json'),JSON.stringify({Conflict:'新版'}));await writeFile(join(d,'增量补全-2.23.1.json'),JSON.stringify({Conflict:'旧版'}));await migrateLegacyIncrementalDictionaries(d);assert.equal(JSON.parse(await readFile(join(d,'增量补全.json'))).Conflict,'新版');const base=join(d,'base'),pending=join(d,'pending'),input=join(d,'input'),out=join(d,'output');await writeFile(base,'{}');await writeFile(pending,JSON.stringify({entries:[{key:'Synthetic action'}]}));await writeFile(input,JSON.stringify({'Synthetic action':'合成操作'}));for(const original of ['{bad',JSON.stringify({'Synthetic action':'旧译文'})]){await writeFile(out,original);await assert.rejects(run(process.execPath,['tools/merge-translations.mjs','--base',base,'--pending',pending,'--input',input,'--out',out]));assert.equal(await readFile(out,'utf8'),original);}});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("词典与抽取 · ui-evolution", { concurrency: false }, async () => {
test('静态提取保留首个有效组件语义，不把通用文字全部硬编码成 ui',()=>{
 const entries=extractUiStrings('({placeholder:"Find hidden settings",tooltip:"Inspect public status",confirmLabel:"Apply changes",heading:"Connection status"});React.createElement("button",{},"Review changes");');
 for(const [key,kind]of[['Find hidden settings','placeholder'],['Inspect public status','tooltip'],['Apply changes','button'],['Connection status','heading'],['Review changes','button']])assert.equal(extractedKind(entries.find(e=>e.text===key)?.kinds),kind,key);
 assert.equal(extractedKind(['template','prop']),undefined);
});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("词典与抽取 · visual-audit-optimization", { concurrency: false }, async () => {
test('扫描类型与译文状态独立过滤，观察未生效仍计入待译且分页前筛选',()=>{const rows=[{key:'Save changes',status:'missing'},{key:'Cancel',translation:'取消',status:'translated',observed:'verified'},{key:'Existing translation',translation:'已有译文',status:'translated',observed:'untranslated'},{key:'${count} items',status:'dynamic'},{key:'Quit application',status:'native'},{key:'Main settings',translation:'界面设置',status:'visited',viewType:'route'}];const original=JSON.stringify(rows);assert.deepEqual(filterCoverageEntries(rows,'','missing','ui').map(r=>r.key),['Save changes','Existing translation']);assert.deepEqual(filterCoverageEntries(rows,'','all','dynamic').map(r=>r.key),['${count} items']);assert.deepEqual(filterCoverageEntries(rows,'','verified','ui').map(r=>r.key),['Cancel']);assert.deepEqual(filterCoverageEntries(rows,'界面','all','route').map(r=>r.key),['Main settings']);assert.deepEqual(filterCoverageEntries(rows,'','missing','native'),[]);assert.equal(JSON.stringify(rows),original);});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("词典与抽取 · ui-localization-supplement", { concurrency: false }, async () => {
test('版本登记幂等且术语校验共用同一策略源', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { registerSupportedBundle } = await import('../tools/extract-ui-strings.mjs');
  const { PROPER_NOUNS: coverageNouns, GLOSSARY_RULES: coverageGlossary } = await import('../dist/coverage.js');
  const { PROPER_NOUNS: reportNouns } = await import('../tools/coverage-report.mjs');
  const { PROPER_NOUNS: mergeNouns, GLOSSARY_RULES: mergeGlossary } = await import('../tools/merge-translations.mjs');

  // 1. 验证 PROPER_NOUNS 与 GLOSSARY_RULES 在 src/coverage.ts、coverage-report.mjs 与 merge-translations.mjs 指向同一事实源
  assert.strictEqual(reportNouns, coverageNouns);
  assert.strictEqual(mergeNouns, coverageNouns);
  assert.strictEqual(mergeGlossary, coverageGlossary);
  assert.ok(coverageNouns.includes('Aoede') && coverageNouns.includes('Project 4K'));

  // 2. 验证 registerSupportedBundle 能自动登记 2.29.0 等新版本指纹并保持版本升序且幂等
  const dir = await mkdtemp(join(tmpdir(), 'gb-reg-bundle-'));
  try {
    await mkdir(join(dir, 'src'), { recursive: true });
    const mockBundleTs = join(dir, 'src', 'bundle.ts');
    await writeFile(mockBundleTs, "export const SUPPORTED_BUNDLES = new Map([\n  ['2.28.0', '" + "a".repeat(64) + "'],\n]);\n", 'utf8');
    const sha229 = "b".repeat(64);
    const added = await registerSupportedBundle('2.29.0', sha229, dir);
    assert.equal(added, true, '首次登记 2.29.0 应返回 true');
    const duplicate = await registerSupportedBundle('2.29.0', sha229, dir);
    assert.equal(duplicate, false, '重复登记相同指纹应幂等返回 false');
    const updatedContent = await readFile(mockBundleTs, 'utf8');
    assert.ok(updatedContent.includes("['2.29.0', '" + sha229 + "']"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

});

test('基础词典零大小写异译冲突、零术语表违规且无控制台代码脏键', async () => {
  const { GLOSSARY_RULES } = await import('../dist/coverage.js');
  const raw = JSON.parse(await readFile(fileURLToPath(new URL('../dict/base.json', import.meta.url)), 'utf8'));
  const byLower = new Map();
  const glossaryViolations = [];
  const consoleDirty = [];

  for (const [key, value] of Object.entries(raw)) {
    if (!key.startsWith('@ui:')) {
      const lower = key.toLowerCase();
      const list = byLower.get(lower) ?? [];
      list.push([key, value]);
      byLower.set(lower, list);
    }
    const plainKey = key.startsWith('@ui:') ? key.split('|').slice(2).join('|') : key;
    if (!/google chat|chatgpt|wechat/i.test(plainKey)) {
      for (const rule of GLOSSARY_RULES) {
        if (rule.en.test(plainKey) && rule.forbid.some(f => value.includes(f))) {
          glossaryViolations.push({ key, value, rule: rule.note });
        }
      }
    }
    if (/addToBrowserAllowlist|document\.execCommand|ContextScopeItem/.test(key)) {
      consoleDirty.push(key);
    }
  }

  const caseConflicts = [];
  for (const [lower, items] of byLower) {
    if (items.length > 1 && new Set(items.map(([, v]) => v)).size > 1) {
      caseConflicts.push({ lower, items });
    }
  }

  assert.deepEqual(caseConflicts, [], '不应存在大小写不同但译文冲突的词条');
  assert.deepEqual(glossaryViolations, [], '不应存在违反 GLOSSARY_RULES 的译文');
  assert.deepEqual(consoleDirty, [], '不应包含无界面引用的控制台/JS 调试脏键');
});

test('P1-37/P1-39：dict/base.json 无首尾空格，HUD 与 engine.js 术语和 2.32.1 模板防回归', async () => {
  const rootDir = join(fileURLToPath(new URL('.', import.meta.url)), '..');
  const [baseRaw, zhPackRaw, engineSrc, hudMod] = await Promise.all([
    readFile(join(rootDir, 'dict', 'base.json'), 'utf8'),
    readFile(join(rootDir, 'assets', 'i18n', 'zh-Hans.json'), 'utf8'),
    readFile(join(rootDir, 'dist', 'engine.js'), 'utf8'),
    import('../runtime/hud-i18n.js'),
  ]);
  const baseDict = JSON.parse(baseRaw);
  const zhPack = JSON.parse(zhPackRaw);

  assert.equal(baseDict['Enter'], 'Enter');
  assert.equal(baseDict['Cmd+Enter'], 'Cmd+Enter');
  assert.equal(baseDict['Command+Enter'], 'Command+Enter');
  assert.equal(baseDict['Low'], 'Low');
  assert.equal(baseDict['Medium'], 'Medium');
  assert.equal(baseDict['High'], 'High');
  assert.equal(baseDict['Extra'], 'Extra');
  assert.equal(baseDict['Extra High'], 'Extra High');
  assert.equal(baseDict['Max'], 'Max');
  assert.equal(baseDict['Orchestrator Settings'], 'Orchestrator 设置');
  assert.equal(baseDict['Orchestrator Model'], 'Orchestrator 模型');
  assert.equal(baseDict['Executor Model'], 'Executor 模型');
  assert.equal(baseDict['Input Box'], '对话输入框');
  assert.equal(baseDict['Choose which key sends a message in the chat composer.'], '选择在对话输入框中发送消息的按键。');
  const { classifyCoverage } = await import('../dist/coverage.js');
  assert.equal(classifyCoverage('Enter', 'Enter'), 'preserved');
  assert.equal(classifyCoverage('Cmd+Enter', 'Cmd+Enter'), 'preserved');
  assert.equal(classifyCoverage('Command+Enter', 'Command+Enter'), 'preserved');
  assert.equal(classifyCoverage('Low', 'Low'), 'preserved');
  assert.equal(classifyCoverage('Medium', 'Medium'), 'preserved');
  assert.equal(classifyCoverage('High', 'High'), 'preserved');
  assert.equal(classifyCoverage('Extra', 'Extra'), 'preserved');
  assert.equal(classifyCoverage('Extra High', 'Extra High'), 'preserved');
  assert.equal(classifyCoverage('Max', 'Max'), 'preserved');

  const untrimmed = [];
  for (const [k, v] of Object.entries(baseDict)) {
    if (k !== k.trim() || (typeof v === 'string' && v !== v.trim())) {
      untrimmed.push({ key: k, value: v });
    }
  }
  assert.deepEqual(untrimmed, [], 'dict/base.json 键与译文均不应包含首尾空白字符');

  for (const [k, v] of Object.entries(hudMod.HUD_I18N['zh-Hans'])) {
    assert.equal(String(v).includes('会话'), false, `HUD_I18N["zh-Hans"].${k} 不应出现旧术语“会话”`);
    assert.equal(zhPack.hud[k], v);
  }
  assert.equal(hudMod.HUD_I18N['zh-Hans'].tpsMeasuring, '计算中…');
  assert.equal(hudMod.HUD_I18N.en.tpsMeasuring, 'Measuring…');

  assert.match(engineSrc, /'sessions':\s*'会话'/);
  assert.match(engineSrc, /dialogLabel === '设置'/);
  assert.match(engineSrc, /'gravitybox'/);
  assert.match(engineSrc, /function syncElementLocFlag/);
  assert.match(engineSrc, /⚠️ Failed to render LaTeX: \{reason\}/);
  assert.match(engineSrc, /Working directory: \{path\}/);
  assert.match(engineSrc, /function isElapsedDurationNode/);
  assert.match(engineSrc, /key:\s*"\{count\}\{timeUnit\}",\s*pattern:\s*\/\^\(\\d\+\)\(m\|h\|d\|w\|mo\|y\)\$\//);
});

test('P2-3：loadDictionaryLayers 支持声明式 template-rules.json 热编译且拦截非锚定或嵌套量词风险正则', async () => {
  const { validateTemplateRules } = await import('../dist/dictionary.js');
  const dir = await mkdtemp(join(tmpdir(), 'gb-decl-rules-'));
  try {
    const base = join(dir, 'base');
    const user = join(dir, 'user');
    await mkdir(base, { recursive: true });
    await mkdir(user, { recursive: true });
    await writeFile(join(base, 'base.json'), JSON.stringify({ Save: '保存' }), 'utf8');
    await writeFile(
      join(user, 'template-rules.json'),
      JSON.stringify({
        rules: [
          {
            key: 'Synced {count} workspaces',
            pattern: '^Synced\\s+(\\d+)\\s+workspaces?$',
            flags: 'i',
            replacement: '已同步 $1 个工作区',
          },
          // 未以 ^ 锚定的模式必须拒绝
          {
            key: 'Unanchored {x}',
            pattern: 'Unanchored\\s+(.+)',
            flags: 'i',
            replacement: '未锚定 $1',
          },
          // 嵌套量词 ReDoS 风险模式必须拒绝
          {
            key: 'Unsafe {x}',
            pattern: '^([a-z]+)+$',
            flags: 'i',
            replacement: '危险 $1',
          },
        ],
      }),
      'utf8'
    );

    const validated = validateTemplateRules(JSON.parse(await readFile(join(user, 'template-rules.json'), 'utf8')));
    assert.equal(validated.length, 1);
    assert.equal(validated[0].key, 'Synced {count} workspaces');

    const layered = await loadDictionaryLayers(base, user);
    assert.equal(layered.dictionary.entries.Save, '保存');
    assert.equal(layered.dictionary.templateRules?.length, 1);
    assert.equal(layered.dictionary.templateRules?.[0]?.replacement, '已同步 $1 个工作区');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-15: 栈扫描拦截多层嵌套括号量词 ReDoS 绕过，且 DictionaryStore 降级缓存保留 templateRules', async () => {
  const { hasNestedQuantifiedGroup, validateTemplateRules } = await import('../dist/dictionary.js');

  // 经典多层嵌套分组 ReDoS 绕过必须被精准拦截
  assert.equal(hasNestedQuantifiedGroup('^((?:a+)+)+$'), true);
  assert.equal(hasNestedQuantifiedGroup('^([a-z]+(\\s+[a-z]+)+)+$'), true);
  assert.equal(hasNestedQuantifiedGroup('^((a*)*)$'), true);
  assert.equal(hasNestedQuantifiedGroup('^(a{1,3}){2,}$'), true);
  // 合法平面分组与字符类内的 +/* 不误伤
  assert.equal(hasNestedQuantifiedGroup('^Synced\\s+(\\d+)\\s+workspaces?$'), false);
  assert.equal(hasNestedQuantifiedGroup('^([a-z+]+)\\s+(\\d+)$'), false);

  const filtered = validateTemplateRules({
    rules: [
      { key: 'Nested 1 {x}', pattern: '^((?:a+)+)+$', flags: 'i', replacement: '$1' },
      { key: 'Nested 2 {x}', pattern: '^([a-z]+(\\s+[a-z]+)+)+$', flags: 'i', replacement: '$1' },
      { key: 'Safe {n}', pattern: '^Processed\\s+(\\d+)\\s+items?$', flags: 'i', replacement: '已处理 $1 项' },
    ],
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].key, 'Safe {n}');

  // 个人词典损坏触发 DictionaryStore.start(fallback) 降级时，fallback.templateRules 必须完整保留
  const dir = await mkdtemp(join(tmpdir(), 'gb-fallback-rules-'));
  try {
    const base = join(dir, 'base');
    const user = join(dir, 'user');
    await mkdir(base, { recursive: true });
    await mkdir(user, { recursive: true });
    await writeFile(join(base, 'base.json'), '{ broken base json', 'utf8');
    const fallbackDict = dictionaryFromEntries(
      { Save: '保存' },
      [{ key: 'Processed {n} items', pattern: '^Processed\\s+(\\d+)\\s+items?$', flags: 'i', replacement: '已处理 $1 项' }]
    );
    const store = new DictionaryStore(base, user);
    try {
      await store.start(fallbackDict);
      assert.equal(store.current.entries.Save, '保存');
      assert.equal(store.current.templateRules?.length, 1);
      assert.equal(store.current.templateRules?.[0]?.replacement, '已处理 $1 项');
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0-3: looksLikeNoise 拦截带斜杠/数字 Tailwind 变体串，且不误伤正常小写英文短语', () => {
  const tailwindNoise = [
    'group-hover/plugin-row:pr-8 group-focus-within/plugin-row:pr-8',
    'pr-2 group-hover/header:pr-16 group-focus-within/header:pr-16',
  ];
  for (const s of tailwindNoise) {
    assert.equal(looksLikeNoise(s), true, `应判为 Tailwind 噪声：${s}`);
  }
  const normalPhrases = ['any time', 'add note', 'Add note', 'Any time', 'git pull'];
  for (const s of normalPhrases) {
    assert.equal(looksLikeNoise(s), false, `不应误杀正常英文短语：${s}`);
  }
});

test('P2-3: runtime/engine-template-rules.js 与 dist/dictionary.js 的 hasNestedQuantifiedGroup 跨端行为 100% 一致', async () => {
  const { hasNestedQuantifiedGroup: distHasNested } = await import('../dist/dictionary.js');
  const { hasNestedQuantifiedGroup: runtimeHasNested } = await import('../runtime/engine-template-rules.js');
  assert.equal(typeof runtimeHasNested, 'function');

  const cases = [
    // 正例（存在嵌套量词 ReDoS 风险，预期 true）
    ['^((?:a+)+)+$', true],
    ['^([a-z]+(\\s+[a-z]+)+)+$', true],
    ['^((a*)*)$', true],
    ['^(a{1,3}){2,}$', true],
    ['^(a+){2}$', true],
    ['^(a+){1,}$', true],
    ['^(a+)?$', true],
    ['^(?:[a-z]+\\s*)+$', true],
    ['^((a{2})+)$', true],
    ['^(?:\\d+)+$', true],
    ['^([\\(\\)a]+)+$', true],
    // 反例（安全正则与边界转义/字符类，预期 false）
    ['^Synced\\s+(\\d+)\\s+workspaces?$', false],
    ['^([a-z+]+)\\s+(\\d+)$', false],
    ['^([a-z*]+)\\s+(a\\+)+$', false],
    ['^(a){1}$', false],
    ['^(a{0,1})+$', false],
    ['^\\((a+)\\)+$', false],
    ['^([\\(\\)a]+)\\s+(\\d+)$', false],
    ['^Processed\\s+(\\d+)\\s+items?$', false],
    ['^(\\d+)(m|h|d|w|mo|y)$', false],
    ['^([a-z]{1,1})$', false],
  ];

  for (const [pattern, expected] of cases) {
    const distResult = distHasNested(pattern);
    const runtimeResult = runtimeHasNested(pattern);
    assert.equal(distResult, expected, `dist hasNestedQuantifiedGroup("${pattern}") 预期 ${expected}`);
    assert.equal(runtimeResult, expected, `runtime hasNestedQuantifiedGroup("${pattern}") 预期 ${expected}`);
    assert.equal(runtimeResult, distResult, `跨端结果不一致：${pattern}`);
  }
});

test('P1-34 & P1-36: 2.34.0 新增词条与模板规则有效，且 proxy.err.* 中英文键与占位符完全对齐', async () => {
  const dict = JSON.parse(await readFile(fileURLToPath(new URL('../dict/base.json', import.meta.url)), 'utf8'));
  const required234Keys = [
    'Enable Word Wrap',
    'Disable Word Wrap',
    'In System Settings, click {0}, choose {1}, then turn it on.',
    'In System Settings, click {0}, choose {1}, then turn it on. Already on? Select {2}, click {3}, then click {4} and add it again.',
    "In System Settings, turn on {0}. If it isn't in the list, drag it in from the small window next to System Settings.",
    "In System Settings, turn on {0}. If it isn't in the list, drag it in from the small window next to System Settings. Already on? Select {1}, click {2}, then drag it back in from the small window.",
  ];
  for (const key of required234Keys) {
    assert.equal(typeof dict[key], 'string', `dict/base.json 应包含 2.34.0 词条：${key}`);
    assert.match(dict[key], /[\u4e00-\u9fff]/, `2.34.0 词条译文应含中文：${key}`);
  }

  const engineSrc = await readFile(fileURLToPath(new URL('../dist/engine.js', import.meta.url)), 'utf8');
  for (const ruleKey of [
    'Relaunch {app} to finish Screen Recording.',
    'Show {count} more subagents',
    'Enable Word Wrap ({shortcut})',
    'Disable Word Wrap ({shortcut})',
    'Toggle Word Wrap ({shortcut})',
    'Failed to save settings: {reason}',
    'Failed to save project settings: {reason}',
    'Configure {server}',
  ]) {
    assert.ok(engineSrc.includes(ruleKey), `runtime/engine.js 应包含 2.34.0 规则：${ruleKey}`);
  }

  const zh = JSON.parse(await readFile(fileURLToPath(new URL('../assets/i18n/zh-Hans.json', import.meta.url)), 'utf8'));
  const en = JSON.parse(await readFile(fileURLToPath(new URL('../assets/i18n/en.json', import.meta.url)), 'utf8'));
  const proxyKeys = [
    'proxy.err.url_must_be_string',
    'proxy.err.url_empty',
    'proxy.err.url_invalid_chars',
    'proxy.err.url_invalid',
    'proxy.err.unsupported_scheme_named',
    'proxy.err.unsupported_scheme',
    'proxy.err.missing_host',
    'proxy.err.disallowed_path_query_fragment',
    'proxy.err.missing_port',
    'proxy.err.invalid_host_port',
    'proxy.err.invalid_port',
    'proxy.err.invalid_mode',
    'proxy.err.manual_url_must_be_string',
  ];
  const ph = (s) => (s.match(/\{[a-zA-Z0-9_.-]+\}/g) ?? []).sort().join('|');
  for (const k of proxyKeys) {
    assert.equal(typeof zh.backend[k], 'string', `zh-Hans.json 缺少 ${k}`);
    assert.equal(typeof en.backend[k], 'string', `en.json 缺少 ${k}`);
    assert.match(zh.backend[k], /[\u4e00-\u9fff]/, `zh-Hans.json.${k} 应为中文`);
    assert.equal(ph(zh.backend[k]), ph(en.backend[k]), `${k} 占位符应完全一致`);
  }
});

test('P2-17 ~ P2-22: 语言包补齐、HUD 三方同步、template 上下文、setBaseDir 重建监听与 engine.js 更新防交错', async () => {
  const [zhRaw, enRaw, engineSrc, hudMod] = await Promise.all([
    readFile(fileURLToPath(new URL('../assets/i18n/zh-Hans.json', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../assets/i18n/en.json', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../dist/engine.js', import.meta.url)), 'utf8'),
    import('../runtime/hud-i18n.js'),
  ]);
  const zh = JSON.parse(zhRaw);
  const en = JSON.parse(enRaw);

  // P2-17: quota.standalone.daily_known
  assert.equal(zh.backend['quota.standalone.daily_known'], '{shortLabel} 每日配额已取得（剩余 {pct}%）');
  assert.equal(en.backend['quota.standalone.daily_known'], '{shortLabel} daily quota retrieved ({pct}% remaining)');

  // P2-18: snapshot(s) 单复数修复
  assert.equal(en.app['overview.ssh.companion_offline_suffix'], ' ({count} offline snapshot(s))');

  // P2-20: candidate.kind.template 映射与双语词条
  assert.equal(zh.backend['candidate.kind.template'], '模板');
  assert.equal(en.backend['candidate.kind.template'], 'Template');
  assert.match(describeContext({ route: '/settings', kind: 'template' }), /模板|Template/);

  // P2-21: engine.js updateGeneration 与大小写不敏感匹配
  assert.ok(engineSrc.includes('let updateGeneration = 0;'), 'engine.js 应维护 updateGeneration 令牌');
  assert.ok(engineSrc.includes("brand.toLowerCase() === 'claude and gpt'"), 'engine.js 应使用大小写不敏感的 Claude and GPT 判断');

  // P2-22: HUD_I18N 与语言包三方 100% 对齐，且确认废弃的 7 个 hud key 与 10 个 OAuth key 已清理
  assert.deepEqual(hudMod.HUD_I18N['zh-Hans'], zh.hud);
  assert.deepEqual(hudMod.HUD_I18N.en, en.hud);
  for (const deadHud of ['lblStageSectionOrchestrator', 'stageRolePlanner', 'stageCompactionBadge', 'ariaContextSessionCompNote']) {
    assert.equal(deadHud in zh.hud, false);
    assert.equal(deadHud in en.hud, false);
  }
  assert.equal('add_account.google_title' in zh.app, false);
  assert.equal('add_account.google_title' in en.app, false);

  // P2-19: DictionaryStore.setBaseDir 切换目录后重建 watcher 并能响应新目录热更新
  const dir = await mkdtemp(join(tmpdir(), 'gb-p2-19-'));
  try {
    const baseA = join(dir, 'base-a');
    const baseB = join(dir, 'base-b');
    await mkdir(baseA, { recursive: true });
    await mkdir(baseB, { recursive: true });
    await writeFile(join(baseA, 'base.json'), JSON.stringify({ Open: '打开' }));
    await writeFile(join(baseB, 'base.json'), JSON.stringify({ Open: '开启' }));
    const store = new DictionaryStore(baseA);
    await store.start();
    try {
      assert.equal(store.current?.entries.Open, '打开');
      await store.setBaseDir(baseB);
      assert.equal(store.current?.entries.Open, '开启');
      const updated = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('setBaseDir 后新目录变更未触发 watcher 热更新')), 2500);
        store.once('updated', (next) => {
          clearTimeout(timer);
          resolve(next);
        });
      });
      await writeFile(join(baseB, 'base.json'), JSON.stringify({ Open: '立即开启' }));
      const nextDict = await updated;
      assert.equal(nextDict.entries.Open, '立即开启');
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('模板规则双向隔离、实体槽位收紧、全量语料碰撞门禁与 JSX 内联组提取校验', async () => {
  const [_engineSrc, ui234Raw, ui235Raw, ui236Raw, ui238Raw, dictRaw] = await Promise.all([
    readFile(fileURLToPath(new URL('../dist/engine.js', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../ui-strings/2.34.0.json', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../ui-strings/2.35.2.json', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../ui-strings/2.36.0.json', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../ui-strings/2.38.0.json', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../dict/base.json', import.meta.url)), 'utf8'),
  ]);
  const ui234 = JSON.parse(ui234Raw);
  const ui235 = JSON.parse(ui235Raw);
  const ui236 = JSON.parse(ui236Raw);
  const ui238 = JSON.parse(ui238Raw);
  const dict = JSON.parse(dictRaw);

  // 1. validateTemplateRules 拒绝非内联规则在 replacement 中注入 {0} 占位符
  const filteredRules = validateTemplateRules([
    { key: 'Configure {server}', pattern: '^Configure\\s+(.+)$', replacement: '配置 {0}' },
    { key: 'Safe {0} rule', pattern: '^Safe\\s+\\{0\\}\\s+rule$', replacement: '安全 {0} 规则' },
  ]);
  assert.equal(filteredRules.length, 1);
  assert.equal(filteredRules[0].key, 'Safe {0} rule');

  // 2. 直接导入 runtime/engine-template-rules.js 中的 createEngineTemplateRules 校验全量语料防碰撞
  const { createEngineTemplateRules } = await import('../runtime/engine-template-rules.js');
  const rules = createEngineTemplateRules({
    MODEL_GROUP_LABEL: /^Models within this group:\s*(.*)$/i,
    nestedLabel: s => s,
    entryFor: () => undefined,
    normalize: s => String(s || '').replace(/\s+/g, ' ').trim(),
  });

  const matchWithRules = (text) => {
    const hasInlineSlot = /\{\d+\}/.test(text);
    for (const rule of rules) {
      if (Boolean(rule.inlineOnly) !== hasInlineSlot) continue;
      const m = text.match(rule.pattern);
      if (!m) continue;
      if (rule.guard && !rule.guard(null, m)) continue;
      const replaced = text.replace(rule.pattern, rule.replace);
      if (!hasInlineSlot && /\{\d+\}/.test(replaced)) continue;
      return { key: rule.key, replaced };
    }
    return null;
  };

  // 2a. Configure {server} 必须匹配短实体名，但绝不匹配完整英文长句或含 {0} 的内联组
  assert.equal(matchWithRules('Configure chrome-devtools')?.replaced, '配置 chrome-devtools');
  assert.equal(matchWithRules('Configure what the agent can do in local and remote conversations.'), null);
  assert.equal(matchWithRules('Configure what the agent can do in local and remote conversations. {0}.'), null);
  assert.equal(matchWithRules('Configure global allowed and denied resource permissions. {0}.'), null);
  assert.equal(matchWithRules('Configure default behaviors, skills, and MCP servers. {0}.'), null);

  const folded = new Map();
  for (const [k, v] of Object.entries(dict)) {
    const f = foldDictionaryKey(k);
    if (!folded.has(f)) folded.set(f, v);
  }

  // 2b. 全量 2.34.0 / 2.35.2 / 2.36.0 / 2.38.0 非 template/fragment 句子及其合成 {0}. 变体：任何非 inlineOnly 规则都不得命中 {0} 串，也不得吞噬完整英文长句或未收录词条
  for (const [ver, ui] of [['2.34.0', ui234], ['2.35.2', ui235], ['2.36.0', ui236], ['2.38.0', ui238]]) {
    for (const row of ui.strings) {
      if (row.kinds?.includes('template') || row.kinds?.includes('fragment')) continue;
      const syntheticInline = `${row.text} {0}.`;
      const inlineHit = matchWithRules(syntheticInline);
      if (inlineHit) {
        const matchedRule = rules.find(r => r.key === inlineHit.key);
        assert.equal(matchedRule?.inlineOnly, true, `[${ver}] 非 inlineOnly 规则 ${inlineHit.key} 不得匹配内联串：${syntheticInline}`);
      }
      const plainHit = matchWithRules(row.text);
      if (plainHit && plainHit.key === 'Configure {server}') {
        assert.equal(folded.has(foldDictionaryKey(row.text)), true, `[${ver}] Configure {server} 不应命中未收录静态句：${row.text}`);
        assert.equal(/[.?!]/.test(row.text), false, `[${ver}] Configure {server} 不应吞噬带标点完整句：${row.text}`);
      }
    }
  }

  // 2c. 2.35.2 新增动态模板规则命中预期且不回归已有文案
  assert.equal(matchWithRules('All 3 will be revoked. The plugin will ask before doing this again.')?.replaced, '全部 3 项都将被撤销。插件再次执行此类操作前会先询问您。');
  assert.equal(matchWithRules('Move this conversation to "GravityBox"?')?.replaced, '要将此对话移动到“GravityBox”吗？');
  assert.equal(matchWithRules('Remove this conversation from its workspace?')?.replaced, '要从此工作区中移除此对话吗？');
  assert.equal(matchWithRules('Remove this conversation from its project?')?.replaced, '要从此项目中移除此对话吗？');
  assert.equal(matchWithRules('Can’t create this path — “/tmp/foo” is a file, not a folder.')?.replaced, '无法创建此路径 — “/tmp/foo”是文件，而非文件夹。');
  assert.equal(matchWithRules('2 folders in this project could not be loaded because their locations are invalid.')?.replaced, '此项目中有 2 个文件夹因其位置无效而无法加载。');
  assert.equal(matchWithRules('Revoke all: Filesystem')?.replaced, '全部撤销：Filesystem');
  assert.equal(matchWithRules('Revoke: Edit files')?.replaced, '撤销：Edit files');
  assert.equal(matchWithRules('Stop 4 selected')?.replaced, '停止已选中的 4 项');
  assert.equal(matchWithRules('Resolved "Fix issue"')?.replaced, '已解决“Fix issue”');
  assert.equal(matchWithRules('Plugin A (excluded by current filter)')?.replaced, 'Plugin A（已被当前筛选条件排除）');
  assert.equal(matchWithRules('Plugin B (incompatible with current filter)')?.replaced, 'Plugin B（与当前筛选条件不兼容）');

  // 3. extract-inline-groups-ast.mjs 提取与槽位布局校验
  const sampleJsx = `
    const A = E.createElement("span", null, ua ? "Configure what the agent can do in local and remote conversations." : "Configure global allowed and denied resource permissions.", " ", E.createElement("a", { href: "#" }, "Learn more"), ".");
    const B = _jsx("p", { children: ["Visit ", _jsx("a", { href: "#", children: "Legal Help" }), " for info."] });
    const C = E.createElement("div", null, "Plain text ", cond && E.createElement(E.Fragment, null, E.createElement("a", { href: "#" }, "Learn more"), "."));
  `;
  const extracted = extractInlineGroupsAst(sampleJsx).map(x => x.text);
  assert.ok(extracted.includes('Configure what the agent can do in local and remote conversations. {0}.'));
  assert.ok(extracted.includes('Configure global allowed and denied resource permissions. {0}.'));
  assert.ok(extracted.includes('Visit {0} for info.'));
  assert.ok(extracted.includes('Plain text {0}.'));

  assert.equal(validateInlineSlotLayout('Gronk {0}', '{0}，请阅读').ok, false);
  assert.equal(validateInlineSlotLayout('Blorp {0} zib {1}.', '先 {1}，再 {0}。').ok, false);
  assert.equal(validateInlineSlotLayout('Configure {0}.', '配置 {0}。').ok, true);
  assert.equal(inlineSlotViolations(dict).length, 0, 'dict/base.json 不应存在内联槽位布局违规');

  assert.equal(resolveInlineGroupCoverage('Configure what the agent can do in local and remote conversations. {0}.', folded).mode, 'compositional');
  assert.equal(resolveInlineGroupCoverage('This Google Cloud project is not supported. Input a different project, or sign in with another account. {0}', folded).mode, 'compositional');
  assert.equal(resolveInlineGroupCoverage('Are you sure you want to delete {0}? This action cannot be undone.', folded).mode, 'compositional');
  for (const inline235 of ['{0}Required', 'Command: {0}', 'Target{0}', 'When{0}']) {
    assert.equal(typeof dict[inline235], 'string', `dict/base.json 应收录 2.35.2 内联组 ${inline235}`);
    assert.equal(validateInlineSlotLayout(inline235, dict[inline235]).ok, true);
    assert.equal(resolveInlineGroupCoverage(inline235, folded).mode, 'direct');
  }
  for (const inline236 of [
    'Are you sure you want to delete {0}? Deleted environment variables cannot be recovered.',
    'Are you sure you want to delete {0}? Deleted secrets cannot be recovered.',
  ]) {
    assert.equal(typeof dict[inline236], 'string', `dict/base.json 应收录 2.36.0 内联组 ${inline236}`);
    assert.equal(validateInlineSlotLayout(inline236, dict[inline236]).ok, true);
    assert.equal(resolveInlineGroupCoverage(inline236, folded).mode, 'direct');
  }
  for (const inline238 of [
    '{0} Re-upload the folder if you want it back.',
    'A personal skill named {0} already exists. Replace it with the selected folder?',
    'Chrome blocked cookie access while running. Open {0} in Chrome, turn on remote debugging, then try again.',
    'Confirm before the agent continues{0}',
    'Delete {0}? This removes it from your remote personal skills.',
    'Opened from {0} — edits here update the single shared list.',
    'This will restore your {0} back to 100% using your banked reset ({1}). You will have {2} remaining afterwards.',
    'This will restore your {0} back to 100% using your soonest-expiring banked reset ({1}). You will have {2} remaining afterwards.',
    'Uploading {0}...',
    'You have {0} — use it now to restore 100%.',
    'Add {0} to use Gemini models at API pricing for chats on this computer.',
    'Hold {0} to add to Agent',
    'Hold {0} to upload',
    'Runs {0} in {1} with {2} on this computer, {3}.',
  ]) {
    assert.equal(typeof dict[inline238], 'string', `dict/base.json 应收录 2.38.0 内联组 ${inline238}`);
    assert.equal(validateInlineSlotLayout(inline238, dict[inline238]).ok, true);
    assert.equal(resolveInlineGroupCoverage(inline238, folded).mode, 'direct');
  }
});

test('Antigravity 2.38.0 新增词条、专名保留与动态模板规则完整登记', async () => {
  const [dictRaw, _engineSrc, bundleSrc] = await Promise.all([
    readFile(fileURLToPath(new URL('../dict/base.json', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../dist/engine.js', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../src/bundle.ts', import.meta.url)), 'utf8'),
  ]);
  const dict = JSON.parse(dictRaw);

  assert.match(bundleSrc, /\['2\.38\.0',\s*'5c455c02c5337713c3985d452f9b6bf7a476c07af6baf57f826097d41ea4dbd3'\]/, 'src/bundle.ts 应登记 2.38.0 官方指纹');

  for (const key of [
    'This project is in Restricted Mode because it contains an untrusted folder. Customizations from this project (MCP servers, hooks, agents, plugins, environment variables) are blocked until all of its folders are trusted.',
    'Stay restricted',
    'Banked Resets',
    'Covered by Banked Resets',
    'Use 1 banked reset?',
    'Add your Google AI Studio key to use Gemini models at API pricing for chats on this computer.',
    'Gemini API Key',
    'Live browser',
    'Take control',
    'Computer use: app permissions',
    'Import from Chrome',
    'Copy OAuth redirect URI',
    'Electron (Gemini App, Browser Enabled)',
    'Falcon MCP server URL',
    'Good voice call',
    'Upload to Remote',
    'Seasonal touches',
    'Hide Seasonal Touches',
    '{0} Re-upload the folder if you want it back.',
    'A personal skill named {0} already exists. Replace it with the selected folder?',
    'Chrome blocked cookie access while running. Open {0} in Chrome, turn on remote debugging, then try again.',
    'Confirm before the agent continues{0}',
    'Delete {0}? This removes it from your remote personal skills.',
    'Opened from {0} — edits here update the single shared list.',
    'This will restore your {0} back to 100% using your banked reset ({1}). You will have {2} remaining afterwards.',
    'This will restore your {0} back to 100% using your soonest-expiring banked reset ({1}). You will have {2} remaining afterwards.',
    'Uploading {0}...',
    'You have {0} — use it now to restore 100%.',
    'Configure what the agent can do in local and cloud conversations.',
    'Controls permissions for cloud conversations.',
    'Configure global network secrets and environment variables for your cloud environments.',
    '+ Add secret',
    '+ Add variable',
    'No global network secrets saved yet.',
    'No global environment variables saved yet.',
    'Add {0} to use Gemini models at API pricing for chats on this computer.',
    'Cloud Agents',
    'Cloud Conversations',
    'Cloud Permissions',
    'Cloud Project',
    'The cloud workspace is not running',
    'Permanently delete your cloud conversations, projects, scheduled tasks, connected plugins and settings. Data in the desktop app and your Google account are not affected.',
  ]) {
    assert.equal(typeof dict[key], 'string', `dict/base.json 应包含 2.38.0 词条：${key}`);
    assert.match(dict[key], /[\u4e00-\u9fff]/, `2.38.0 词条译文应含中文：${key}`);
  }
  const restrictedDesc = dict['This project is in Restricted Mode because it contains an untrusted folder. Customizations from this project (MCP servers, hooks, agents, plugins, environment variables) are blocked until all of its folders are trusted.'];
  assert.equal(restrictedDesc.includes('MCP'), true, 'MCP 专名必须原样保留');
  assert.equal(restrictedDesc.includes('自定义') && restrictedDesc.includes('插件'), true, 'customizations/plugins 术语须一致');
  const aiStudioDesc = dict['Add your Google AI Studio key to use Gemini models at API pricing for chats on this computer.'];
  assert.equal(aiStudioDesc.includes('Google') && aiStudioDesc.includes('Gemini'), true, 'Google/Gemini 专名必须原样保留');
  assert.equal(aiStudioDesc.includes('对话'), true, 'chat 术语须译为对话');
  assert.equal(dict['Electron (Gemini App, Browser Enabled)'].includes('Electron') && dict['Electron (Gemini App, Browser Enabled)'].includes('Gemini'), true, 'Electron/Gemini 专名必须原样保留');
  assert.equal(dict['Copy OAuth redirect URI'].includes('OAuth'), true, 'OAuth 专名必须原样保留');

  const { createEngineTemplateRules } = await import('../runtime/engine-template-rules.js');
  const rules = createEngineTemplateRules({
    MODEL_GROUP_LABEL: /^Models within this group:\s*(.*)$/i,
    nestedLabel: s => s,
    entryFor: () => undefined,
    normalize: s => String(s || '').replace(/\s+/g, ' ').trim(),
  });
  const matchRule = (text) => {
    for (const r of rules) {
      if (r.inlineOnly) continue;
      const m = text.match(r.pattern);
      if (!m) continue;
      if (r.guard && !r.guard(null, m)) continue;
      return text.replace(r.pattern, r.replace);
    }
    return null;
  };
  assert.equal(matchRule('42% used'), '已用 42%');
  assert.equal(matchRule('42% of the context window used'), '已使用 42% 的上下文窗口');
  assert.equal(matchRule('Context window 68% full'), '上下文窗口已用 68%');
  assert.equal(matchRule('Context window about 68% full, compacted since the last response'), '上下文窗口约已用 68%，自上次回复后已压缩');
  assert.equal(matchRule('Use banked reset (2 left)'), '使用备用重置（剩余 2 次）');
  assert.equal(matchRule('2 banked resets'), '2 次备用重置');
  assert.equal(matchRule('Saved Gemini API key ending in ab12'), '已保存尾号为 ab12 的 Gemini API 密钥');
  assert.equal(matchRule('Trust folders in GravityBox?'), '是否信任 GravityBox 中的文件夹？');
  assert.equal(matchRule('Always allow Finder (still asks before deleting or sending)'), '始终允许 Finder（删除或发送前仍会询问）');
  assert.equal(matchRule("Always isn't offered for Terminal: it can reach your messages, files or the web."), '不支持对 Terminal 设为“始终”：它可访问您的消息、文件或网络。');
  assert.equal(matchRule("You're in control — the agent has stopped. Finish in Chrome, then message the agent if you want it to continue."), '已由您接管 — 智能体已停止。请在 Chrome 中完成操作，如需智能体继续请再向其发消息。');
  assert.equal(matchRule('· verified by Apple'), '· 已由 Apple 验证');
  assert.equal(matchRule('Verified by Apple'), '已由 Apple 验证');
  assert.equal(matchRule('Upload all local (3)'), '上传全部本地技能 (3)');
  assert.equal(matchRule('Upload my-skill to Remote'), '将 my-skill 上传至远程');
  assert.equal(matchRule('No cookies found for the selected sites in Chrome.'), null, 'No cookies found for {site} 不得吞噬静态整句');
  assert.equal(matchRule('No cookies found for github.com in Chrome.'), '未在 Chrome 中找到 github.com 的 Cookie。');
  assert.equal(matchRule('No sites match “github.com”.'), '没有匹配“github.com”的站点。');
  assert.equal(matchRule('Marked 5 conversations as read'), '已将 5 个对话标记为已读');
  assert.equal(matchRule('Edit my-skill in chat'), '在对话中编辑 my-skill');
  assert.equal(matchRule('Show 10 more (42 remaining)'), '再显示 10 项（剩余 42 项）');
  assert.equal(matchRule('Changes take effect after restarting Antigravity.'), '重启 Antigravity 后更改生效。');
  assert.equal(matchRule('Chrome: Default'), 'Chrome：Default');
  assert.equal(matchRule('BrowserAgent has stopped; other agents keep working. The tab is yours until you select Done.'), 'BrowserAgent 已停止，其他智能体仍在继续工作。在选择“完成”前，此标签页归您控制。');
  assert.equal(matchRule('BrowserAgent waits while you use its tab; other agents keep working. Select Done to hand the tab back.'), '在您操作此标签页期间，BrowserAgent 将暂停等待，其他智能体继续工作。选择“完成”即可交还控制权。');
  assert.equal(matchRule('Keyboard input for Chrome'), 'Chrome 的键盘输入');
  assert.equal(matchRule('Live tab of example.com'), 'example.com 的实时标签页');
  assert.equal(matchRule(', expires 2026-12-31'), '，到期时间 2026-12-31');
  assert.equal(matchRule('Alpha (Cloud)'), 'Alpha（云端）');
  assert.equal(matchRule('Sign in to GitHub (Cloud)'), '登录到 GitHub（云端）');
  assert.equal(matchRule('Sign in to GitHub (Remote)'), '登录到 GitHub（远程）');
  assert.equal(
    matchRule('No server is listening on port 3000 inside the cloud workspace. Start it, or ask the agent to, then retry.'),
    '云端工作区内端口 3000 上没有正在监听的服务。请启动服务，或让智能体启动后再重试。'
  );
  assert.equal(matchRule('No cloud projects'), '暂无云端项目');
  assert.equal(matchRule('No remote workspaces'), '暂无远程工作区');

  // 回归：looksLikeNoise 放行合法 + 开头按钮且继续拦截拼接噪声，v3 局部变量与 Fragment/自定义组件内联组提取生效且不破坏 v2 冻结行为
  assert.equal(looksLikeNoise('+ Add secret'), false);
  assert.equal(looksLikeNoise('+ Add variable'), false);
  assert.equal(looksLikeNoise('+ Add'), false);
  assert.equal(looksLikeNoise('+foo'), true);
  assert.equal(looksLikeNoise('+\nA+'), true);
  assert.equal(looksLikeNoise('.cls'), true);

  const v3Sample = `
    function EnvSec(fa, d) {
      var ha = fa ? (d ? "No environment variables saved for this project yet." : "No global environment variables saved yet.")
                  : (d ? "No network secrets saved for this project yet." : "No global network secrets saved yet.");
      return F.createElement("div", null,
        F.createElement("button", null, fa ? "+ Add variable" : "+ Add secret"),
        F.createElement("div", null, ha)
      );
    }
    function OtherFn() {
      var ha = "Should not leak across functions";
      return ha;
    }
    function LeakConsumer() {
      return F.createElement("div", null, ha);
    }
  `;
  const v3Texts = extractUiStringsAst(v3Sample, { includeJsxRuntime: true, resolveLocalVars: true, allowPlusPrefix: true }).map(r => r.text);
  assert.ok(v3Texts.includes('+ Add secret'));
  assert.ok(v3Texts.includes('+ Add variable'));
  assert.ok(v3Texts.includes('No global network secrets saved yet.'));
  assert.ok(v3Texts.includes('No global environment variables saved yet.'));
  assert.equal(v3Texts.includes('Should not leak across functions'), false, '不同函数同名局部变量不应互相污染');

  const v2Texts = extractUiStringsAst(v3Sample, { includeJsxRuntime: true }).map(r => r.text);
  assert.equal(v2Texts.includes('+ Add secret'), false, 'v2 冻结模式不得引入 + 前缀串');
  assert.equal(v2Texts.includes('No global network secrets saved yet.'), false, 'v2 冻结模式不得追溯局部变量');

  const inlineFragSample = `
    const s1 = { subtitle: F.createElement(F.Fragment, null, "Add ", F.createElement(gkc, null), " to use Gemini models at API pricing for chats on this computer.") };
    const s2 = F.createElement("div", null, F.createElement(Spinner, null), "Loading...");
  `;
  const fragGroups = extractInlineGroupsAst(inlineFragSample).map(x => x.text);
  assert.ok(fragGroups.includes('Add {0} to use Gemini models at API pricing for chats on this computer.'));
  assert.equal(fragGroups.includes('{0}Loading...'), false, '单侧图标自定义组件不应误提为内联组');
});

test('Antigravity 2.36.0 新增词条、专名保留与动态模板规则完整登记', async () => {
  const [dictRaw, _engineSrc, bundleSrc] = await Promise.all([
    readFile(fileURLToPath(new URL('../dict/base.json', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../dist/engine.js', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../src/bundle.ts', import.meta.url)), 'utf8'),
  ]);
  const dict = JSON.parse(dictRaw);

  assert.match(bundleSrc, /\['2\.36\.0',\s*'8308222d320d1fc27088a886e94e10ff5866ac0ecffd3a4cef07c3c2837eeb55'\]/, 'src/bundle.ts 应登记 2.36.0 官方指纹');

  for (const key of [
    'Feeds',
    'Approve & proceed',
    'Approve & run',
    'Mark done',
    'Needs you',
    'Fork in Current Folder',
    'Fork in New Git Worktree',
    'Creates a git worktree of this repository, with a working copy of its own.',
    'Resume it to see its git changes.',
    'Network secrets',
    'Environment variables',
    'Search settings',
    'Settings search results',
    'No settings match “',
    'No messages matching “',
    'Organization prepaid wallet is empty',
    'Your organization has run out of Antigravity funds. Prompt generation is paused until your administrator adds funds.',
    'Dynatrace API token',
    'Platform Token',
    'Open linked conversation',
    'Open parent conversation',
    'Are you sure you want to delete {0}? Deleted environment variables cannot be recovered.',
    'Are you sure you want to delete {0}? Deleted secrets cannot be recovered.',
  ]) {
    assert.equal(typeof dict[key], 'string', `dict/base.json 应包含 2.36.0 词条：${key}`);
    assert.match(dict[key], /[\u4e00-\u9fff]/, `2.36.0 词条译文应含中文：${key}`);
  }
  assert.equal(dict['Creates a git worktree of this repository, with a working copy of its own.'].includes('Git'), true, 'Git 专名必须原样保留');
  assert.equal(dict['Your organization has run out of Antigravity funds. Prompt generation is paused until your administrator adds funds.'].includes('Antigravity'), true, 'Antigravity 专名必须原样保留');
  assert.equal(dict['Dynatrace API token'].includes('Token'), true, 'token 术语须遵循 glossary 规则保留 Token');
  assert.equal(dict['Open linked conversation'].includes('对话'), true, 'conversation 术语须译为对话');

  const { createEngineTemplateRules } = await import('../runtime/engine-template-rules.js');
  const rules = createEngineTemplateRules({
    MODEL_GROUP_LABEL: /^Models within this group:\s*(.*)$/i,
    nestedLabel: s => s,
    entryFor: () => undefined,
    normalize: s => String(s || '').replace(/\s+/g, ' ').trim(),
  });
  const matchRule = (text) => {
    for (const r of rules) {
      if (r.inlineOnly) continue;
      const m = text.match(r.pattern);
      if (!m) continue;
      if (r.guard && !r.guard(null, m)) continue;
      return text.replace(r.pattern, r.replace);
    }
    return null;
  };
  assert.equal(matchRule('3 replies'), '3 条回复');
  assert.equal(matchRule('Working — restore split view'), 'Working — 恢复分栏视图');
  assert.equal(matchRule('MyPlugin (Disabled)'), 'MyPlugin（已禁用）');
  assert.equal(matchRule('3 agents are working quietly in the background. Anything that needs your input will show up here.'), '3 个智能体正在后台静默运行。任何需要您处理的事项都会显示在这里。');
  assert.equal(matchRule('5 plugins. Managed by your organization.'), '5 个插件。由您的组织管理。');
  assert.equal(matchRule('5 plugins. Managed by your organization. Disabling the bundle turns off its plugins.'), '5 个插件。由您的组织管理。禁用此捆绑包将停用其包含的插件。');
  assert.equal(matchRule('Copied link to My Session'), '已复制 My Session 的链接');
  assert.equal(matchRule('Copy link to My Session'), '复制 My Session 的链接');
  assert.equal(matchRule("Couldn't load plugin configuration: timeout"), '无法加载插件配置：timeout');
  assert.equal(matchRule('Show in Sidebar (2/5)'), '在侧边栏中显示 (2/5)');
  assert.equal(matchRule('Retry loading chrome-devtools configuration'), '重试加载 chrome-devtools 配置');
  assert.equal(matchRule('Reply in thread to Alice'), '在话题中回复 Alice');
  assert.equal(matchRule('Retry uploading doc.pdf'), '重试上传 doc.pdf');
  assert.equal(matchRule('Upload failed for doc.pdf'), 'doc.pdf 上传失败');
  assert.equal(matchRule('Uploading doc.pdf…'), '正在上传 doc.pdf…');
  assert.equal(matchRule('Uploading to Drive…'), null, 'Uploading 模板不得吞噬 Uploading to Drive…');
  assert.equal(matchRule('View report.pdf full screen'), '全屏查看 report.pdf');
  assert.equal(matchRule('Permission: Read files'), '权限：Read files');
  assert.equal(matchRule('Plugin: chrome-devtools'), '插件：chrome-devtools');
  assert.equal(matchRule('Project: my-proj'), '项目：my-proj');
  assert.equal(matchRule('Thread: Build Fix'), '话题：Build Fix');
  assert.equal(matchRule('Replace API_KEY'), '替换 API_KEY');
  assert.equal(matchRule('Replace with New'), null, 'Replace 模板不得吞噬 Replace with New');
  assert.equal(matchRule('Preview image.png'), '预览 image.png');
  assert.equal(matchRule('Preview unavailable'), null, 'Preview 模板不得吞噬 Preview unavailable');
  assert.equal(matchRule('Create plugin, MyPlugin'), '创建插件，MyPlugin');
});

test('Antigravity 2.35.2 新增词条、专名保留与动态模板规则完整登记', async () => {
  const [dictRaw, engineSrc, bundleSrc] = await Promise.all([
    readFile(fileURLToPath(new URL('../dict/base.json', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../dist/engine.js', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../src/bundle.ts', import.meta.url)), 'utf8'),
  ]);
  const dict = JSON.parse(dictRaw);

  assert.match(bundleSrc, /\['2\.35\.2',\s*'[0-9a-f]{64}'\]/, 'src/bundle.ts 应登记 2.35.2 官方指纹');

  for (const key of [
    'Dictation languages',
    'Available dictation languages',
    'Auto-detect (browser defaults)',
    'Cloud Conversation',
    'Clone from Remote',
    'Clone from This Computer',
    'Continue as a new conversation',
    'Coordinators Options',
    'Default (Gemini Pro)',
    'Changes plugins can make without asking.',
    'Allowed by you',
    'Application Menu',
    'Auto-Resolve',
    'Inbox Mode',
    'Working Section',
  ]) {
    assert.equal(typeof dict[key], 'string', `dict/base.json 应包含 2.35.2 词条：${key}`);
    assert.match(dict[key], /[\u4e00-\u9fff]/, `2.35.2 词条译文应含中文：${key}`);
  }
  assert.equal(dict['VS Code'], 'VS Code', 'VS Code 专有产品标识应保持原样');
  assert.equal(dict['Default (Gemini Pro)'].includes('Gemini'), true, 'Gemini 专名必须原样保留');

  for (const ruleKey of [
    'All {count} will be revoked. The plugin will ask before doing this again.',
    'Move this conversation to "{target}"?',
    'Remove this conversation from its {target}?',
    'Can’t create this path — “{path}” is a file, not a folder.',
    '{count} folders in this project could not be loaded because their locations are invalid.',
    'Revoke all: {target}',
    'Revoke: {target}',
    'Stop {count} selected',
    'Resolved "{title}"',
    '{name} (excluded by current filter)',
    '{name} (incompatible with current filter)',
  ]) {
    assert.ok(engineSrc.includes(ruleKey), `runtime/engine.js 应包含 2.35.2 动态模板规则：${ruleKey}`);
  }
});

test('D5-4: DictionaryStore.setRemoteLayer / setBaseDir 按链串行且失败回滚状态一致', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-dict-d5-4-'));
  const baseA = join(dir, 'base-a');
  const baseB = join(dir, 'base-b');
  await mkdir(baseA, { recursive: true });
  await mkdir(baseB, { recursive: true });
  await writeFile(join(baseA, 'base.json'), JSON.stringify({ Open: '打开A' }));
  await writeFile(join(baseB, 'base.json'), JSON.stringify({ Open: '打开B' }));

  const store = new DictionaryStore(baseA);
  try {
    await store.start();
    assert.equal(store.current.entries.Open, '打开A');

    await store.setRemoteLayer({ Settings: '远端设置' });
    assert.equal(store.current.entries.Settings, '远端设置');
    assert.equal(store.lastError, undefined);

    // 非法 remoteLayer 必须抛错，同时彻底回滚 remoteLayer 与 lastError 并保留上一份有效层
    await assert.rejects(() => store.setRemoteLayer({ BadKey: 123 }));
    assert.equal(store.lastError, undefined, '回滚重载后 lastError 必须复位为 undefined');
    assert.equal(store.current.entries.Settings, '远端设置', '失败后应保留原 remoteLayer 词条');
    await store.reload();
    assert.equal(store.current.entries.Settings, '远端设置', '再次 reload 不得读出脏 remoteLayer');

    // 并发交错调用 setRemoteLayer 与 setBaseDir 必须按 chain 严格串行生效
    await Promise.all([
      store.setBaseDir(baseB),
      store.setRemoteLayer({ Extra: '并发附加' }),
    ]);
    assert.equal(store.current.entries.Open, '打开B');
    assert.equal(store.current.entries.Extra, '并发附加');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('D5-7: extractUiStringsAst 开启 resolveLocalVars 时内层形参、catch 与局部变量必须遮蔽顶层同名常量', () => {
  const src = `
    const t = "Top String Unused";
    const e = "Top Catch Unused";
    const dyn = "Top Dynamic Unused";
    const KEEP = "Legit Module Constant";
    function ShadowedParam(t) {
      return jsx("button", { children: t });
    }
    function ShadowedCatch() {
      try { run(); } catch (e) { return jsx("span", { title: e }); }
    }
    function ShadowedDynamicInit(props) {
      const dyn = props.label;
      let t;
      return jsx("div", { "aria-label": dyn, title: t });
    }
    function ShadowedThenAssigned() {
      let t;
      t = "Inner Reassigned";
      return jsx("button", { children: t });
    }
    function ParamReassignedInBlock({ openUri: b }) {
      if (probe()) {
        b = title || "Side Question";
        return createElement("span", null, b);
      }
      b = dynamicContent();
      return createElement("div", { tooltip: b }, b);
    }
    function InnerBlockVarShadowsHoistedAssign({ status: f }) {
      if (f) {
        var h = mapState(f);
        chip = { text: h };
      }
      h = f?.title || "Fallback Subject";
      return createElement("div", null, h);
    }
    function UsesModuleConst() {
      return jsx("button", { children: KEEP });
    }
  `;
  const extractedRows = extractUiStringsAst(src, { includeJsxRuntime: true, resolveLocalVars: true });
  const extracted = extractedRows.map(r => r.text);
  const byText = new Map(extractedRows.map(r => [r.text, r]));
  assert.equal(extracted.includes('Top String Unused'), false, '函数形参必须遮蔽模块顶层同名变量');
  assert.equal(extracted.includes('Top Catch Unused'), false, 'catch 绑定必须遮蔽模块顶层同名变量');
  assert.equal(extracted.includes('Top Dynamic Unused'), false, '动态初始化与未初始化局部变量必须遮蔽顶层常量');
  assert.equal(extracted.includes('Inner Reassigned'), true, '局部重赋值仍应正常解析');
  assert.equal(extracted.includes('Legit Module Constant'), true, '未被遮蔽的模块顶层常量仍应正常解析');
  assert.deepEqual(byText.get('Side Question'), { text: 'Side Question', kinds: ['text'], count: 1 }, '块内赋值给外层受遮蔽形参不得外泄至兄弟分支的 tooltip/text');
  assert.deepEqual(byText.get('Fallback Subject'), { text: 'Fallback Subject', kinds: ['text'], count: 1 }, '内层块动态 var 必须遮蔽外层后续赋值的预绑定，不得双倍计数');
});
});

describeContractGroup("词典与抽取 · incremental-and-version-switch", { concurrency: false }, () => {
  const INCREMENTAL = '增量补全.json';
  async function workspace(prefix, base = { Save: '保存', Open: '打开' }) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    const baseDir = join(dir, 'base');
    const userDir = join(dir, 'user');
    await mkdir(baseDir);
    await mkdir(userDir);
    await writeFile(join(baseDir, 'base.json'), JSON.stringify(base));
    return { dir, baseDir, userDir };
  }
  async function cleanup(...dirs) { for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); }
  async function readJson(path) { return JSON.parse(await readFile(path, 'utf8')); }

  test('B19 selectVersion 成功切换：目标版本过滤生效且 lastError 清空', async () => {
    const { dir, baseDir, userDir } = await workspace('gb-p2-select-ok-');
    const store = new DictionaryStore(baseDir, userDir);
    try {
      await writeFile(join(baseDir, '2.24.0.json'), JSON.stringify({ 'Future layer': '未来层' }));
      await store.start();
      assert.equal(store.current.entries['Future layer'], '未来层', 'start 未指定目标版本时会加载全部层');
      const dictionary = await store.selectVersion('2.23.1');
      assert.equal(store.targetVersion, '2.23.1');
      assert.equal(dictionary.entries['Future layer'], undefined, '2.24.0 层不能出现在 2.23.1 的目标词典里');
      assert.equal(store.lastError, undefined);
      const again = await store.selectVersionResult('2.23.1');
      assert.equal(again.ok, true);
      assert.equal(again.dictionary.version, dictionary.version);
    } finally { store.close(); await cleanup(dir); }
  });

  test('B19 selectVersion 重载失败：抛错、回滚目标版本、保留上一份有效词典且状态不出现“已切换”', async () => {
    const { dir, baseDir, userDir } = await workspace('gb-p2-select-fail-');
    const store = new DictionaryStore(baseDir, userDir);
    try {
      await store.start();
      await store.selectVersion('2.23.1');
      const beforeVersion = store.current.version;
      const beforeTarget = store.targetVersion;
      const beforeCounts = store.layerCounts;
      const beforeEntries = Object.keys(store.current.entries).length;

      await writeFile(join(baseDir, 'base.json'), '{ broken json');
      await assert.rejects(store.selectVersion('2.24.0'), /无法加载 2\.24\.0 对应的词典/);
      assert.equal(store.targetVersion, beforeTarget, '失败后目标版本必须回滚，不能停在未加载成功的版本');
      assert.equal(store.current.version, beforeVersion, '必须保留上一份有效词典');
      assert.equal(Object.keys(store.current.entries).length, beforeEntries);
      assert.deepEqual(store.layerCounts, beforeCounts, '计数缓存必须与生效词典同时保持旧值');
      assert.match(store.lastError ?? '', /JSON/);

      const same = await store.selectVersionResult('2.23.1');
      assert.equal(same.ok, true);
      assert.equal(same.dictionary.version, beforeVersion);
      assert.match(same.degraded ?? '', /JSON/, '降级状态必须通过 degraded 原因显式暴露');
      await assert.rejects(store.reloadStrict(), /词典重载失败/);

      const result = await store.selectVersionResult('2.24.0');
      assert.equal(result.ok, false, 'selectVersionResult 必须显式返回失败');
      assert.match(result.error, /无法加载|重载失败/);
      assert.equal(result.dictionary.version, beforeVersion, 'ok:false 同时给出仍可用的上一份有效词典');
      assert.equal(store.targetVersion, beforeTarget);
    } finally { store.close(); await cleanup(dir); }
  });

  test('B19 启动降级（last-valid 词典）不因同一版本选择而抛错，失败状态仍可显式读到', async () => {
    const { dir, baseDir, userDir } = await workspace('gb-p2-select-fallback-');
    const store = new DictionaryStore(baseDir, userDir);
    try {
      await writeFile(join(userDir, '个人覆盖.json'), '{ invalid json');
      const fallback = { schema: 1, version: 'cached-valid-version', entries: { Save: '缓存保存' } };
      await store.start(fallback);
      assert.equal(store.current.entries.Save, '缓存保存', '启动失败时必须使用 last-valid 词典内容');
      assert.match(store.lastError ?? '', /个人覆盖|JSON|格式/, '降级原因必须记录');
      const dictionary = await store.selectVersion('fixture');
      assert.equal(dictionary.entries.Save, '缓存保存');
      const result = await store.selectVersionResult('fixture');
      assert.equal(result.ok, true);
      assert.match(result.degraded ?? '', /个人覆盖|JSON|格式/);
    } finally { store.close(); await cleanup(dir); }
  });

  test('B18 按 key 删除增量词条：原子写、快照、按批次撤销', async () => {
    const { dir, userDir } = await workspace('gb-p2-remove-');
    try {
      await writeFile(join(userDir, INCREMENTAL), JSON.stringify({ A: '甲', B: '乙', C: '丙' }));
      const snapshotPath = join(dir, 'undo-batch-1.json');
      const before = await readIncrementalEntries(userDir);
      assert.equal(before.exists, true);
      const result = await removeIncrementalEntries(userDir, ['A', 'C'], { snapshotPath, batchId: 'batch-1', expectedDigest: before.digest });
      assert.deepEqual(result.removed, ['A', 'C']);
      assert.deepEqual(result.missing, []);
      assert.equal(result.remaining, 1);
      assert.equal(result.snapshot?.batchId, 'batch-1');
      assert.deepEqual(await readJson(join(userDir, INCREMENTAL)), { B: '乙' });
      assert.notEqual((await readIncrementalEntries(userDir)).digest, before.digest);

      const snapshot = await readJson(snapshotPath);
      assert.equal(snapshot.schema, 1);
      assert.equal(snapshot.batchId, 'batch-1');
      assert.deepEqual(snapshot.removed, { A: '甲', C: '丙' });

      const restore = await restoreIncrementalSnapshot(userDir, snapshotPath);
      assert.deepEqual(restore.restored, ['A', 'C']);
      assert.deepEqual(await readJson(join(userDir, INCREMENTAL)), { A: '甲', B: '乙', C: '丙' });
    } finally { await cleanup(dir); }
  });

  test('B18 按批次删除、幂等 miss 与 dryRun 不写盘', async () => {
    const { dir, userDir } = await workspace('gb-p2-batch-');
    try {
      await writeFile(join(userDir, INCREMENTAL), JSON.stringify({ A: '甲', B: '乙' }));
      const dry = await removeIncrementalEntries(userDir, ['B'], { dryRun: true });
      assert.equal(dry.dryRun, true);
      assert.deepEqual(dry.removed, ['B']);
      assert.deepEqual(await readJson(join(userDir, INCREMENTAL)), { A: '甲', B: '乙' }, 'dryRun 不得写盘');

      const snapshotPath = join(dir, 'undo-b2.json');
      const batch = await removeIncrementalBatch(userDir, { id: 'batch-2', keys: ['B'] }, { snapshotPath });
      assert.equal(batch.remaining, 1);
      assert.equal((await readJson(snapshotPath)).batchId, 'batch-2');

      const missing = await removeIncrementalEntries(userDir, ['B', '不存在']);
      assert.deepEqual(missing.removed, []);
      assert.deepEqual(missing.missing, ['B', '不存在']);
      assert.equal(missing.remaining, 1, '删除不存在的键是幂等的，不报错也不改文件');
    } finally { await cleanup(dir); }
  });

  test('B18 并发保护：expectedDigest 过期与损坏增量层都拒绝删除且保留原文件', async () => {
    const { dir, userDir } = await workspace('gb-p2-cas-');
    try {
      await writeFile(join(userDir, INCREMENTAL), JSON.stringify({ A: '甲' }));
      const stale = (await readIncrementalEntries(userDir)).digest;
      await writeFile(join(userDir, INCREMENTAL), JSON.stringify({ A: '甲', B: '乙' }));
      await assert.rejects(removeIncrementalEntries(userDir, ['A'], { expectedDigest: stale }), /增量词典已在其他位置修改/);
      assert.deepEqual(await readJson(join(userDir, INCREMENTAL)), { A: '甲', B: '乙' });

      const broken = '{ broken json';
      await writeFile(join(userDir, INCREMENTAL), broken);
      await assert.rejects(removeIncrementalEntries(userDir, ['A']), /无法解析，已保留原文件/);
      assert.equal(await readFile(join(userDir, INCREMENTAL), 'utf8'), broken, '损坏文件必须原样保留');

      await assert.rejects(removeIncrementalEntries(userDir, []), /至少一个/);
      await assert.rejects(removeIncrementalEntries(userDir, ['   ']), /非空文本/);
    } finally { await cleanup(dir); }
  });

  test('B18 撤销冲突保护与场景键删除', async () => {
    const { dir, userDir } = await workspace('gb-p2-restore-');
    try {
      await writeFile(join(userDir, INCREMENTAL), JSON.stringify({ A: '甲', '@ui:/settings|button|Strong': '强' }));
      const snapshotPath = join(dir, 'undo.json');
      const removed = await removeIncrementalEntries(userDir, ['A', '@ui:/settings|button|Strong'], { snapshotPath });
      assert.deepEqual(removed.removed.sort(), ['@ui:/settings|button|Strong', 'A'], 'scoped 场景键同样可按 key 删除');
      assert.deepEqual(await readJson(join(userDir, INCREMENTAL)), {});

      await writeFile(join(userDir, INCREMENTAL), JSON.stringify({ A: '新甲' }));
      const keep = await restoreIncrementalSnapshot(userDir, snapshotPath, { overwriteExisting: false });
      assert.deepEqual(keep.skipped, ['A']);
      assert.equal(keep.restored.includes('@ui:/settings|button|Strong'), true);
      assert.equal((await readJson(join(userDir, INCREMENTAL))).A, '新甲', 'overwriteExisting:false 不得覆盖现值');

      const overwrite = await restoreIncrementalSnapshot(userDir, snapshotPath);
      assert.equal((await readJson(join(userDir, INCREMENTAL))).A, '甲', '默认撤销可恢复被删除的原文');
      assert.equal(overwrite.remaining, 2);
    } finally { await cleanup(dir); }
  });

  test('B17 迁移只压平受支持版本的碎片层，未来版本文件保留且不生效', async () => {
    const { dir, baseDir, userDir } = await workspace('gb-p2-migrate-');
    try {
      await writeFile(join(userDir, '增量补全-2.23.1.json'), JSON.stringify({ Supported: '支持版译文' }));
      await writeFile(join(userDir, '增量补全-9.9.9.json'), JSON.stringify({ Future: '未来版译文' }));
      await migrateLegacyIncrementalDictionaries(userDir);
      assert.deepEqual(await readJson(join(userDir, INCREMENTAL)), { Supported: '支持版译文' }, '只合并受支持版本');
      const files = await readdir(userDir);
      assert.ok(files.includes('增量补全-2.23.1.json.migrated'), '受支持版本迁移后仍保留可恢复备份');
      assert.ok(files.includes('增量补全-9.9.9.json'), '未知/未来版本必须原样保留，不能被压平');
      assert.equal(files.includes('增量补全-9.9.9.json.migrated'), false);

      const layers = await loadDictionaryLayers(baseDir, userDir, '2.24.0');
      assert.equal(layers.dictionary.entries.Supported, '支持版译文');
      assert.equal(layers.dictionary.entries.Future, undefined, '未来版本层不得在 2.24.0 目标词典中生效');
    } finally { await cleanup(dir); }
  });

  test('B17 supportedVersions 可显式覆盖，用于迁移工具/测试', async () => {
    const { dir, userDir } = await workspace('gb-p2-migrate-opt-');
    try {
      await writeFile(join(userDir, '增量补全-9.9.9.json'), JSON.stringify({ Future: '未来版译文' }));
      await migrateLegacyIncrementalDictionaries(userDir, { supportedVersions: ['9.9.9'] });
      assert.deepEqual(await readJson(join(userDir, INCREMENTAL)), { Future: '未来版译文' });
    } finally { await cleanup(dir); }
  });
});
