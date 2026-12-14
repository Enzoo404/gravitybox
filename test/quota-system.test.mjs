import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountsManager, accountErrorCode, normalizedModelFromStored, accountCredentialReadiness, cloudOriginFromCommand } from '../dist/accounts.js';
import { buildLiveProbeResultFromRpc } from '../dist/account-probe.js';
import { normalizeFraction, normalizeCloudModels, normalizeLiveModels, normalizeCloudGroups, normalizeLiveGroups,
  familyWindowsFromGroups, buildArgonStatus, buildCarbonStatus, buildStandaloneModels, applyFamilyWindows, mergeGroupSets,
  mergeGroupsWithPrevious, mergeModelsWithPrevious, mergeModelCatalogues, familyModelQuotaFromModels } from '../dist/quota.js';
import { projectQuotaContract, buildDashboardAggregate } from '../dist/main.js';
import { mergeLiveQuotaSnapshot } from '../dist/account-quota.js';

const now = Date.now(), stamp = Math.floor(now / 1000);
const future = new Date(now + 3600000).toISOString();
const groups = (family, window, fraction, observed = stamp, reset = future) => normalizeCloudGroups({groups:[{
  displayName:family, buckets:[{bucketId:`${family}-${window}`, window, remainingFraction:fraction, resetTime:reset}],
}]}, observed);
const status = (models, gs = []) => buildArgonStatus(models, gs, familyWindowsFromGroups(gs, now), now);

test('真实FREE响应：周窗口与模型自身额度独立，刷新、IPC和dashboard均保留模型真值', async t => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/free-model-quota.json', import.meta.url)));
  const clock = Date.parse(fixture.observedAt); t.mock.method(Date, 'now', () => clock);
  const directory = await mkdtemp(join(tmpdir(), 'gb-free-model-')); t.after(() => rm(directory, { recursive:true, force:true }));
  const manager = new AccountsManager(directory);
  const account = await manager.upsertAccount({email:'fixture@example.invalid',refreshToken:'synthetic',accessToken:'synthetic',expiresIn:3600});
  const clientModelConfigs = Object.entries(fixture.catalogue.models).map(([id, cfg]) => ({
    ...cfg,
    modelId: id,
    label: cfg.displayName,
    ...(cfg.model ? { modelOrAlias: { model: cfg.model } } : {}),
  }));
  manager.probeLiveLanguageServer = async () => buildLiveProbeResultFromRpc(
    {
      email: account.email,
      userTier: { name: 'Antigravity Starter Quota' },
      cascadeModelConfigData: { clientModelConfigs },
    },
    fixture.summary,
  );
  const refreshed = await manager.refreshQuota(account.id, async () => { throw new Error('unexpected cloud call'); });
  const view = manager.getAccountQuotaOverview(refreshed);
  assert.equal(view.geminiFiveHourRemaining,null); assert.equal(view.claudeFiveHourRemaining,null);
  assert.equal(view.familyModelQuota.gemini.remaining,1); assert.equal(view.familyModelQuota.claude.remaining,1);
  assert.equal(Date.parse(view.familyModelQuota.gemini.resetTime)-clock,5*3600000);
  assert.equal(Date.parse(view.familyModelQuota.claude.resetTime)-clock,7*86400000);
  assert.equal(view.geminiWeeklyRemaining,100); assert.equal(view.claudeWeeklyRemaining,100);
  assert.deepEqual(projectQuotaContract(view).familyModelQuota,view.familyModelQuota);
  const dashboard = await buildDashboardAggregate({
    listAccounts:async()=>({accounts:[refreshed],active_account:refreshed,active_account_id:account.id}),
    getAutoSwitchConfig:async()=>({enabled:false}),probeLiveLanguageServer:async()=>null,getAccount:async()=>refreshed,
    getAccountQuotaOverview:a=>manager.getAccountQuotaOverview(a),getUsageSummary:async()=>{throw Error('isolated')},getPricingTable:async()=>({})});
  assert.deepEqual(dashboard.accounts.familyModelQuota,view.familyModelQuota);
  const missing = manager.getAccountQuotaOverview({quota:manager.fuseQuota({models:{}},fixture.summary)});
  assert.equal(missing.familyModelQuota.gemini,null); assert.equal(missing.familyModelQuota.claude,null);
});

test('模型配额投影不借周值，保留真实0%，忽略禁用与旧模型并确定性选择重置时间', () => {
  const models=normalizeCloudModels({models:{'gemini-weekly':{quotaInfo:{remainingFraction:1,resetTime:new Date(now+7*86400000).toISOString()}},
    'gemini-short':{quotaInfo:{remainingFraction:1,resetTime:future}},'gemini-disabled':{disabled:true,quotaInfo:{remainingFraction:0}},
    'claude-only':{quotaInfo:{remainingFraction:0,resetTime:future}}}},stamp);
  let result=familyModelQuotaFromModels(models);
  assert.equal(result.gemini.resetTime,future);assert.equal(result.claude.remaining,0);
  assert.deepEqual(familyModelQuotaFromModels([...models].reverse()),result);
  models[1].own_stale=true;models[1].own_percentage=0;
  result=familyModelQuotaFromModels(models);assert.equal(result.gemini.remaining,1);
  models[0].own_stale=true;result=familyModelQuotaFromModels(models);
  assert.equal(result.gemini.remaining,0);assert.equal(result.gemini.stale,true);
  assert.deepEqual(familyModelQuotaFromModels([]),{gemini:null,claude:null});
});

test('非法 fraction 不是 0% 或 100%；有效的 0 保持耗尽', () => {
  for (const invalid of [null, undefined, NaN, Infinity, -1, 1.01, '1']) assert.equal(normalizeFraction(invalid), null);
  assert.equal(normalizeFraction(0), 0);
  assert.equal(normalizeFraction(.7), .7);
});

test('识别生产目录顶层模型别名与供应商；没有 Argon 记录不等于无权限', () => {
  const models = normalizeCloudModels({models:{chat_123:{displayName:'New model', model:'MODEL_CLAUDE_SONNET', modelProvider:'ANTHROPIC'},
    'gemini-pro-agent':{displayName:'Gemini Pro', model:'MODEL_GEMINI_PRO'}}}, stamp);
  assert.equal(models[0].family, 'claude'); assert.equal(models[0].model_or_alias, 'MODEL_CLAUDE_SONNET');
  assert.equal(status(models).availability, 'unknown'); assert.equal(status(models).remaining, null);
  assert.match(status(models).message, /不代表无权限/);
});

test('Argon disabled 变体不遮蔽 enabled 变体；禁用模型不继承家族的 100%', () => {
  const models = normalizeLiveModels([{modelId:'gemini-4-argon-disabled', label:'Gemini 4 Argon'},
    {modelId:'gemini-4-argon', disabled:false, quotaInfo:{remainingFraction:.4}}], stamp);
  const gs = groups('Argon','weekly',1), windows = familyWindowsFromGroups(gs, now);
  const applied = applyFamilyWindows(models, windows);
  assert.equal(applied[0].disabled, true); assert.equal(applied[0].effective_percentage, null);
  assert.equal(status(applied,gs).availability, 'available'); assert.equal(status(applied,gs).remaining,.4);
  assert.equal(status(applied,gs).period,'unspecified');
  assert.equal(status([applied[0]]).availability,'disabled');
  assert.equal(normalizedModelFromStored({name:'gemini-4-argon-disabled',percentage:100,percentage_known:false}).disabled,true);
});

test('模型自身额度保持未标明周期；普通 Gemini 不提供 Argon 额度', () => {
  const models = normalizeCloudModels({models:{'gemini-4-argon':{quotaInfo:{remainingFraction:.55}},
    'gemini-pro':{quotaInfo:{remainingFraction:.9}}}}, stamp);
  const gs = groups('Gemini','weekly',.2);
  const applied = applyFamilyWindows(models, familyWindowsFromGroups(gs,now));
  assert.equal(applied[0].percentage,55); assert.equal(applied[1].percentage,20);
  assert.equal(status(applied,gs).period,'unspecified'); assert.equal(status(applied,gs).remaining,.55);
});

test('Argon 两周期按限制窗口取值与重置时间；陈旧周值不盖过新鲜 5h', () => {
  const fresh = groups('Argon','5h',.6), old = groups('Argon','weekly',.1,stamp-1000,new Date(now+7*86400000).toISOString());
  const result = status([], [...old,...fresh]);
  assert.equal(result.period,'5h'); assert.equal(result.remaining,.6); assert.equal(result.quotaState,'known');
  assert.match(result.resetCountdown,/分后重置/);
  const freshWeek = groups('Argon','weekly',.1,stamp,new Date(now+7*86400000).toISOString());
  assert.equal(status([], [...freshWeek,...fresh]).period,'weekly');
});

test('每周值不填 5h；超过采样时限或过重置点的窗口标陈旧', () => {
  const gs = groups('Gemini','weekly',.73);
  const windows = familyWindowsFromGroups(gs,now);
  assert.equal(windows.gemini.fiveHour,null); assert.equal(windows.gemini.weekly.remaining,.73);
  assert.equal(familyWindowsFromGroups(groups('Gemini','5h',.9,stamp-901),now).gemini.fiveHour.stale,true);
  assert.equal(familyWindowsFromGroups(groups('Gemini','5h',.9,stamp,new Date(now-1).toISOString()),now).gemini.fiveHour.stale,true);
});

test('多端点只补缺项，生产端点真值优先；保留同一数值的真实重置时间', () => {
  const prod = groups('Gemini','weekly',.7), lower = groups('Gemini','weekly',.2);
  const merged = mergeGroupSets([prod,[...lower,...groups('Gemini','5h',.6)]]);
  const windows = familyWindowsFromGroups(merged,now);
  assert.equal(windows.gemini.weekly.remaining,.7); assert.equal(windows.gemini.fiveHour.remaining,.6);
  const highModels = normalizeCloudModels({models:{'gemini-pro':{disabled:false,quotaInfo:{remainingFraction:.8}}}},stamp);
  const lowModels = normalizeCloudModels({models:{'gemini-pro':{disabled:true,quotaInfo:{remainingFraction:.2}}}},stamp);
  const model = mergeModelCatalogues([highModels,lowModels])[0];
  assert.equal(model.own_percentage,80); assert.equal(model.disabled,false);
});

test('缺失整个家族仍保留真实旧值和采样时间，并标注 carried', () => {
  const old = groups('Claude','weekly',.3,stamp-600);
  const {groups:merged,staleGroups} = mergeGroupsWithPrevious(groups('Gemini','5h',.8),old,now);
  const clause = merged.find(group=>group.family==='claude');
  assert.equal(clause.buckets[0].remaining_fraction,.3); assert.equal(clause.buckets[0].observed_at,stamp-600);
  assert.equal(clause.buckets[0].source,'carried'); assert.equal(staleGroups.length,1);
  assert.equal(familyWindowsFromGroups(merged,now).claude.weekly.stale,true);
});

test('旧 Argon 模型只有陈旧额度时不授予当前可用判断', () => {
  const old = normalizeCloudModels({models:{'gemini-4-argon':{disabled:false,quotaInfo:{remainingFraction:.8}}}},stamp-100);
  const carried = mergeModelsWithPrevious([],old).models;
  const argon = status(carried);
  assert.equal(argon.availability,'unknown'); assert.equal(argon.quotaState,'stale'); assert.equal(argon.remaining,.8);
});

test('推荐排除未知、禁用、陈旧与重置到期数据；新鲜 own 可用于推荐而不虚构窗口', () => {
  const manager = new AccountsManager('/nonexistent-gravitybox-quota-pure-fixture');
  const quota = manager.fuseQuota({models:{'gemini-pro':{quotaInfo:{remainingFraction:.65}}}});
  assert.equal(manager.getAccountRemaining({quota},'gemini'),65);
  assert.equal(manager.getAccountQuotaOverview({quota}).geminiFiveHourRemaining,null);
  const expired = structuredClone(quota); expired.last_updated = stamp-1000;
  expired.models[0].own_observed_at = stamp-1000;
  assert.equal(manager.getAccountRemaining({quota:expired},'gemini'),null);
  assert.equal(manager.getAccountRemaining({disabled:true,quota},'all'),null);
  const invalid = {models:[{name:'gemini-pro',percentage:NaN,percentage_known:true}],last_updated:stamp};
  assert.equal(manager.getAccountRemaining({quota:invalid}),null);
});

test('真实形状：真实生产目录无 Argon，保留权限未知且刷新状态独立', async t => {
  const directory = await mkdtemp(join(tmpdir(),'gb-quota-contract-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const manager = new AccountsManager(directory);
  const account = await manager.upsertAccount({email:'pro@example.test',refreshToken:'synthetic',accessToken:'synthetic',expiresIn:3600});
  manager.probeLiveLanguageServer = async () => buildLiveProbeResultFromRpc(
    {
      email: account.email,
      paidTier: { id: 'PRO' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          { modelId: 'gemini-pro-agent', modelOrAlias: { model: 'MODEL_GEMINI_PRO' }, quotaInfo: { remainingFraction: 1 } },
        ],
      },
    },
    { groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.87 }] }] },
  );
  const refreshed=await manager.refreshQuota(account.id, async () => { throw new Error('unexpected cloud call'); }), overview=manager.getAccountQuotaOverview(refreshed);
  assert.equal(overview.argonStatus.availability,'unknown');assert.equal(overview.argonStatus.remaining,null);
  assert.equal(overview.geminiFiveHourRemaining,null);assert.equal(overview.geminiWeeklyRemaining,87);
  assert.equal(overview.refreshState.complete,true);
});

test('本机实时部分返回也沿用旧窗口并明确标陈旧，不能借新时间戳刷新旧值', async t => {
  const directory=await mkdtemp(join(tmpdir(),'gb-quota-live-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const manager=new AccountsManager(directory);
  const account=await manager.upsertAccount({email:'live@example.test',refreshToken:'synthetic'});
  account.quota=manager.fuseQuota({models:{'gemini-pro':{quotaInfo:{remainingFraction:.5}}}},
    {groups:[{displayName:'Gemini',buckets:[{bucketId:'gemini-weekly',window:'weekly',remainingFraction:.2}]}]});
  await manager.saveAccount(account);
  const live=manager.fuseQuota({models:{'gemini-pro':{quotaInfo:{remainingFraction:.8}}}},
    {groups:[{displayName:'Gemini',buckets:[{bucketId:'gemini-5h',window:'5h',remainingFraction:.6}]}]});
  manager.probeLiveLanguageServer=async()=>({email:account.email,quota:live});
  const refreshed=await manager.refreshQuota(account.id,async()=>{throw Error('cloud must not run for matched live account')});
  const overview=manager.getAccountQuotaOverview(refreshed);
  assert.equal(overview.familyWindows.gemini.weekly.remaining,.2);
  assert.equal(overview.familyWindows.gemini.weekly.stale,true);
  assert.equal(overview.geminiFiveHourRemaining,60);
  assert.equal(overview.refreshState.complete,false);
  assert.equal(manager.getAccountRemaining(refreshed,'gemini'),60);
});

test('活跃账号 live summary 失败时仅保留 live carryover，绝不回退云端接口',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'gb-quota-live-summary-fail-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const manager=new AccountsManager(directory);
  const account=await manager.upsertAccount({email:'summary-fail@example.test',refreshToken:'synthetic',accessToken:'synthetic',expiresIn:3600});
  const oldSec = Math.floor(Date.now() / 1000) - 600;
  account.quota = {
    models: [{ name: 'gemini-pro', percentage: 40, percentage_known: true }],
    quota_groups: [{ display_name: 'Gemini', observed_at: oldSec, buckets: [{ bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.4, remaining_fraction_known: true, observed_at: oldSec }] }],
    last_updated: oldSec,
    is_forbidden: false,
    model_forwarding_rules: {},
    source: 'live',
  };
  await manager.saveAccount(account);
  manager.probeLiveLanguageServer = async () => buildLiveProbeResultFromRpc(
    {
      email: account.email,
      cascadeModelConfigData: { clientModelConfigs: [{ modelId: 'gemini-pro', quotaInfo: { remainingFraction: 1 } }] },
    },
    null,
  );
  let cloudCalls = 0;
  const refreshed=await manager.refreshQuota(account.id, async () => { cloudCalls++; throw new Error('unexpected cloud call'); });
  assert.equal(cloudCalls, 0);
  assert.equal(refreshed.quota.source, 'live');
  assert.equal(refreshed.quota.refresh_state.complete, false);
  assert.equal(refreshed.quota.stale_groups.length, 1);
  assert.equal(manager.getAccountQuotaOverview(refreshed).familyWindows.gemini.weekly.remaining, 0.4);
});

test('Gemini 4 Carbon 与无 groups[] 降级兼容：无模型证据时保持未知，有效独立模型自动同步且排除编排器与僵尸模型', () => {
  const proArgonDisabled = normalizeLiveModels([{modelId:'gemini-4-argon-disabled', disabled:true}], stamp);
  const windows = familyWindowsFromGroups([], now);
  const argonState = buildArgonStatus(proArgonDisabled, [], windows, now);
  assert.equal(argonState.availability, 'disabled');
  const carbonForPro = buildCarbonStatus(proArgonDisabled, [], windows, now, 'PRO');
  assert.equal(carbonForPro.availability, 'unknown');
  assert.equal(carbonForPro.remaining, null);

  const ultraModels = normalizeCloudModels({models:{
    'gemini-4-argon':{quotaInfo:{remainingFraction:.75}},
    'gemini-4-carbon':{quotaInfo:{remainingFraction:.9, resetTime:future}},
    'gemini-4-neon':{quotaBucketName:'Gemini 4 Neon', quotaInfo:{remainingFraction:.64, resetTime:future}},
    'nova-1-pro':{displayName:'Nova 1 Pro', quotaInfo:{remainingFraction:.55, resetTime:future}},
    'gemini-pro-orchestrator-neon':{displayName:'Orchestrator (Neon)', quotaInfo:{remainingFraction:1, resetTime:future}},
  }}, stamp);
  const carriedGhost = {
    ...normalizeCloudModels({models:{'vanished-ghost':{displayName:'Vanished Ghost', quotaInfo:{remainingFraction:.4, resetTime:future}}}}, stamp - 1000)[0],
    quota_source: 'carried',
    stale: true,
    own_stale: true,
  };
  const ultraWindows = familyWindowsFromGroups([], now);
  const applied = applyFamilyWindows([...ultraModels, carriedGhost], ultraWindows);
  const ultraArgon = buildArgonStatus(applied, [], ultraWindows, now);
  const ultraCarbon = buildCarbonStatus(applied, [], ultraWindows, now, 'ULTRA');
  assert.equal(ultraCarbon.availability, 'available');
  assert.equal(ultraCarbon.remaining, .9);
  const standalones = buildStandaloneModels(applied, [], ultraWindows, now, ultraArgon, ultraCarbon);
  assert.deepEqual(standalones.map(item => item.key), ['argon', 'carbon', 'gemini-4-neon', 'nova-1-pro']);
  assert.equal(standalones[2].remaining, .64);
  assert.equal(standalones[2].resetTime, future);
  assert.equal(standalones[3].remaining, .55);
});

test('Gemini 4 Hydrogen / Helium 归入基础 Gemini 共享池，不单独列为独立配额行；显式独立桶多档位变体不裂变重复行', () => {
  const models = normalizeCloudModels({
    models: {
      'gemini-4-hydrogen-low': { displayName: 'Gemini 4 Hydrogen (Low)', quotaInfo: { remainingFraction: 0.22, resetTime: future } },
      'gemini-4-hydrogen-medium': { displayName: 'Gemini 4 Hydrogen (Medium)', quotaInfo: { remainingFraction: 0.22, resetTime: future } },
      'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', quotaInfo: { remainingFraction: 0.22, resetTime: future } },
      'gemini-4-hydrogen-xhigh': { displayName: 'Gemini 4 Hydrogen (XHigh)', quotaInfo: { remainingFraction: 0.22, resetTime: future } },
      'gemini-4-helium-high': { displayName: 'Gemini 4 Helium (High)', quotaInfo: { remainingFraction: 0.85, resetTime: future } },
      'gemini-4-xenon-low': { displayName: 'Gemini 4 Xenon (Low)', quotaBucketName: 'Gemini 4 Xenon', quotaInfo: { remainingFraction: 0.85, resetTime: future } },
      'gemini-4-xenon-high': { displayName: 'Gemini 4 Xenon (High)', quotaBucketName: 'Gemini 4 Xenon', quotaInfo: { remainingFraction: 0.85, resetTime: future } },
    },
  }, stamp);
  for (const m of models.filter(m => m.model_id.includes('hydrogen') || m.model_id.includes('helium'))) {
    assert.equal(m.family, 'gemini');
  }

  // 旧持久化文件中被误标为 other 的 hydrogen / neon 也必须在读取时自愈归入 gemini
  const repaired = normalizedModelFromStored({
    name: 'gemini-4-hydrogen-xhigh',
    display_name: 'Gemini 4 Hydrogen (XHigh)',
    family: 'other',
    percentage: 22,
    percentage_known: true,
    own_percentage: 22,
    own_percentage_known: true,
    reset_time: future,
  });
  assert.equal(repaired.family, 'gemini');

  const groups = normalizeLiveGroups({
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.22, resetTime: future }],
      },
    ],
  }, stamp);
  const windows = familyWindowsFromGroups(groups, now);
  const applied = applyFamilyWindows(models, windows);
  const standalones = buildStandaloneModels(applied, groups, windows, now);
  // hydrogen/helium 归属 gemini 不凭百分比猜独立池；带显式非核心 quotaBucketName 的 xenon 多档位收敛为一条
  assert.deepEqual(standalones.map(item => item.key), ['gemini-4-xenon']);
  assert.equal(standalones[0].displayName, 'Gemini 4 Xenon');
  assert.equal(standalones[0].resetTime, future);
});

async function withQuotaAccountFixture(fn) {
  const d = await mkdtemp(join(tmpdir(), 'gb-quota-regression-'));
  try {
    await fn(d);
  } finally {
    await rm(d, { recursive: true, force: true }).catch(() => {});
  }
}

test('配额服务403不被误判为登录凭据失效', () => {
  const account = {
    token: { refresh_token: 'synthetic', access_token: 'synthetic-access', expiry_timestamp: Date.now() / 1000 + 3600 },
    quota_refresh_error: 'HTTP 403（官方产品许可校验未通过，错误码 3501）',
  };
  assert.equal(accountCredentialReadiness(account).state, 'ready');
  account.quota_refresh_error = 'HTTP 401';
  assert.equal(accountCredentialReadiness(account).state, 'needs_authorization');
});

test('已拒绝的配额范围在凭据更新时不被清空复活；凭据同步仍可继续', () => withQuotaAccountFixture(async d => {
  const m = new AccountsManager(join(d, 'state'));
  const a = await m.upsertAccount({ email: 'test@example.test', refreshToken: 'synthetic-refresh', accessToken: 'synthetic-access', expiresIn: 3600 });
  a.quota = { models: [], quota_groups: [], last_updated: 0, is_forbidden: false, model_forwarding_rules: {}, quota_warnings: ['UNVERIFIED_CLOUD_SCOPE: HTTP 403'], source: 'cloud' };
  await m.saveAccount(a);
  await m.upsertAccount({
    email: a.email,
    refreshToken: 'synthetic-refresh',
    accessToken: 'new-synthetic',
    expiresIn: 7200,
  });
  const saved = await m.getAccount(a.id);
  assert.deepEqual(saved.quota.models, []);
  assert.equal(saved.quota.quota_warnings[0], 'UNVERIFIED_CLOUD_SCOPE: HTTP 403');
  assert.equal(saved.quota.source, 'cloud');
  assert.equal(saved.token.access_token, 'new-synthetic');
}));

test('离线备用账号刷新绝不直连云端或 OAuth 接口，保留既有快照且零网络请求', () => withQuotaAccountFixture(async d => {
  const prevCid = process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
  const prevSec = process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
  process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = 'mock-id.apps.googleusercontent.com';
  process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = 'mock-secret';
  try {
    const m = new AccountsManager(d);
    m.probeLiveLanguageServer = async () => null;
    m.detectCurrentAntigravityEmail = async () => null;
    const a = await m.upsertAccount({ email: 'standby@example.test', refreshToken: 'synthetic-refresh', accessToken: 'synthetic-access', expiresIn: 3600 });
    a.quota = { models: [{ name: 'gemini-3.8-flash', percentage: 64, percentage_known: true }], quota_groups: [], last_updated: Math.floor(Date.now() / 1000), is_forbidden: false, model_forwarding_rules: {}, source: 'live' };
    await m.saveAccount(a);

    let fetchCalls = 0;
    await assert.rejects(
      m.refreshQuota(a.id, async () => { fetchCalls++; throw new Error('unexpected cloud call'); }),
      err => accountErrorCode(err) === 'missing_oauth_client'
    );
    assert.equal(fetchCalls, 0);
    const saved = await m.getAccount(a.id);
    assert.equal(saved.quota.models[0].percentage, 64);
    assert.equal(saved.quota_refresh_error ?? null, null);
  } finally {
    if (prevCid === undefined) delete process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
    else process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = prevCid;
    if (prevSec === undefined) delete process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
    else process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = prevSec;
  }
}));

test('仅采纳官方进程的固定Google服务端点', async () => {
  const { applicationTarget, resolveBundleLayout } = await import('../dist/application-target.js');
  const rawLs = resolveBundleLayout(applicationTarget('stable').appPath).languageServerPath;
  const lsCmd = /\s/.test(rawLs) ? `"${rawLs}"` : rawLs;
  const origin = 'https://daily-cloudcode-pa.googleapis.com';
  assert.equal(cloudOriginFromCommand(`${lsCmd} --cloud_code_endpoint ` + origin), origin);
  assert.equal(cloudOriginFromCommand('/tmp/fake --cloud_code_endpoint ' + origin), null);
  assert.equal(cloudOriginFromCommand(`${lsCmd} --cloud_code_endpoint https://attacker.invalid`), null);
});

test('account-quota: mergeLiveQuotaSnapshot 统一保留缺失历史分组为 stale 并保守取最早 last_updated', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  const prevQuota = {
    last_updated: nowSec - 600,
    models: [],
    quota_groups: [
      {
        group_id: 'claude',
        display_name: 'Claude',
        family: 'claude',
        observed_at: nowSec - 600,
        buckets: [{ bucket_id: 'claude-5h', window: '5h', remaining_fraction: 0.7, reset_time: futureIso }],
      },
      {
        group_id: 'gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: nowSec - 600,
        buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: futureIso }],
      },
    ],
  };
  const freshPartialQuota = {
    last_updated: nowSec,
    models: [],
    quota_groups: [
      {
        group_id: 'gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: nowSec,
        buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, reset_time: futureIso }],
      },
    ],
  };

  const merged = mergeLiveQuotaSnapshot({
    fresh: freshPartialQuota,
    previous: prevQuota,
    subscriptionTier: 'PRO',
    baseRefreshState: { complete: true, missingWindows: [], carriedGroups: 0, carriedModels: 0 },
    staleSeconds: 1800,
    nowMs: nowSec * 1000,
    source: 'live',
  });

  assert.equal(merged.complete, false);
  assert.equal(merged.carriedGroups, 1);
  assert.equal(merged.quota.source, 'live');
  assert.equal(merged.quota.subscription_tier, 'PRO');
  assert.equal(merged.quota.last_updated, nowSec - 600);
  assert.equal(merged.quota.quota_groups.length, 2);
  assert.equal(merged.quota.refresh_state.carriedGroups, 1);
});
