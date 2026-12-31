import test from "node:test";
import { describe as describeContractGroup } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { UsageStatsManager } from "../dist/usage.js";
import { ProtobufWriter as W } from "../dist/protobuf.js";
import {
  matchPricingKeys,
  priceStatus,
  DEFAULT_API_PRICES,
  PRICING_METADATA,
  calculateEstimatedUsd,
  resolvePricingForTimestamp,
  validatePricingIntervals,
  validateRawPrices,
  mergePricingEntries,
} from "../dist/pricing.js";
import {
  CATALOG_PRICING_VERSION,
  CATALOG_PRICING_UPDATED_AT,
  getEffectiveModelDisplayName,
  getModelMappingEpoch,
  getRemoteModelSpec,
  resetAndRegisterRemoteModelMetadata,
} from "../dist/model-catalog.js";
import { executeRemotePricingSync } from "../dist/usage-pricing.js";
import { createSandbox } from "./helpers/sandbox.mjs";
import { mkdtempSync as bdrPrMkdtempSync, rmSync as bdrPrRmSync } from 'node:fs';
import { validateRawPrices as bdrValidateRawPrices } from '../dist/pricing/validation.js';
import { assertAllowedPricingFeedUrl, isOfficialPricingFeedUrl } from '../dist/usage/pricing-local.js';
import { executeRemotePricingSync as bdrExecuteRemotePricingSync } from '../dist/usage/pricing-remote-sync.js';
import { fileURLToPath as zPrFileURLToPath } from 'node:url';

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("费率与价格 · optimization-20261022", { concurrency: false }, async () => {

const fixture=async fn=>{const dir=await mkdtemp(join(tmpdir(),'gb-opt-'));try{return await fn(dir);}finally{await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});}};

test('活跃数据库按 WAL 变更排序，未知模型变体不套用价格，优惠价过期可识别',()=>fixture(async dir=>{
 const conv=join(dir,'antigravity','conversations');await mkdir(conv,{recursive:true});const older=join(conv,'old.db'),newer=join(conv,'new.db');await writeFile(older,'');await writeFile(newer,'');await utimes(older,1,1);await utimes(newer,2000,2000);await writeFile(older+'-wal','wal');const usage=new UsageStatsManager({stateDir:dir,geminiDir:dir});
 try {
 assert.equal((await usage.discoverDatabaseFiles(1))[0],older);
 for(const name of ['my-gpt-4o-unsupported','gemini-2.5-pro-expensive-custom','gemini-3.8-flash-lite','gemini-3.8-flash-exp']) assert.equal(matchPricingKeys(name),name);
 assert.equal(matchPricingKeys('gemini-2.5-flash-high'),'gemini-2.5-flash');
 assert.equal(priceStatus(DEFAULT_API_PRICES['gemini-3.8-flash'],Date.parse('2027-01-01')),'confirmed');
 assert.equal(priceStatus({model:'promo-only',input:1,output:5,cached:0.1,provenance:{validUntil:'2026-12-31T23:59:59Z',verification:'confirmed'}},Date.parse('2027-01-01')),'expired');
 } finally { await usage.shutdown(2000); }
}));
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("费率与价格 · phase2-audit-verification", { concurrency: false }, async () => {
test('阶段2验证 - R06: 内置价格表包含结构化审计元数据并与 catalog 版本/2026-12-01 生效日对齐', () => {
  assert.ok(PRICING_METADATA.version, '必须有版本');
  assert.ok(PRICING_METADATA.sourceUrl, '必须有权威来源URL');
  assert.ok(PRICING_METADATA.effectiveDate, '必须有效日期');
  assert.equal(PRICING_METADATA.version, CATALOG_PRICING_VERSION);
  assert.equal(PRICING_METADATA.updatedAt, CATALOG_PRICING_UPDATED_AT);
  assert.equal(PRICING_METADATA.effectiveDate, '2026-12-01');

  const beforeTs = Date.parse('2026-11-30T23:59:58Z') / 1000;
  const effectiveTs = Date.parse('2026-12-01T00:00:00Z') / 1000;
  for (const modelKey of ['gemini-4-argon', 'gemini-4-carbon']) {
    const promo = resolvePricingForTimestamp(DEFAULT_API_PRICES[modelKey], beforeTs);
    const standard = resolvePricingForTimestamp(DEFAULT_API_PRICES[modelKey], effectiveTs);
    assert.ok(promo, `${modelKey} 切换前应解析出推广期费率`);
    assert.ok(standard, `${modelKey} 2026-12-01 应解析出标准费率`);
    assert.deepEqual(
      { input: promo.input, output: promo.output, cached: promo.cached },
      { input: 2, output: 10, cached: 0.1 },
    );
    assert.deepEqual(
      { input: standard.input, output: standard.output, cached: standard.cached },
      { input: 4, output: 20, cached: 0.2 },
    );
  }
});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("费率与价格 · repair-20261023", { concurrency: false }, async () => {
async function fixture(t){const d=await mkdtemp(join(tmpdir(),'gb-repair-'));t.after(async()=>{try{await rm(d,{recursive:true,force:true,maxRetries:10,retryDelay:50});}catch{}});return d;}
test('不凭等长步骤推断时间；精确价格覆盖优先、负价格拒绝',async t=>{const d=await fixture(t),dir=join(d,'antigravity','conversations');await mkdir(dir,{recursive:true});const db=new DatabaseSync(join(dir,'fixture.db'));db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,metadata BLOB)');db.prepare('INSERT INTO gen_metadata VALUES(0,?)').run(W.encodeLengthDelimited(1,Buffer.concat([W.encodeString(19,'gemini-3.8-flash-n'),W.encodeLengthDelimited(4,W.encodeVarintField(2,1000000))])));db.prepare('INSERT INTO steps VALUES(99,15,?)').run(W.encodeLengthDelimited(1,W.encodeVarintField(1,Math.floor(Date.now()/1000))));db.close();const m=new UsageStatsManager({geminiDir:d,stateDir:d});try{await assert.rejects(m.savePricingTable({x:{model:'x',input:-1,output:1,cached:1}}),/无效/);await m.savePricingTable({'gemini-3.8-flash-n':{model:'gemini-3.8-flash-n',input:2,output:3,cached:1}});const s=await m.getUsageSummary(true);assert.equal(s.unknown_time_records,1);assert.equal(s.all_time.estimated_usd,0);assert.equal(s.today.totals.total_tokens,0);assert.equal(matchPricingKeys('gemini-3.8-flash-n'),'gemini-3.8-flash-n');assert.throws(()=>calculateEstimatedUsd(-1,0,0,{model:'x',input:1,output:1,cached:1}),/无效/);}finally{await m.shutdown(2000);}});
});

describeContractGroup("费率与价格 · remote-sync & provenance-bounds", { concurrency: false }, () => {
  test('4-01 & 4-02: 拒绝无日期版本定价表覆盖，且默认官方源拒绝重定向至非白名单域名', async (t) => {
    const { dir } = await createSandbox(t, 'gb-401-');
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            schema: 1,
            prices: { 'gemini-2.5-pro': { input: 1.25, output: 10, cachedInput: 0.125 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );

      const state = {
        lastRemoteSyncAt: 0,
        lastSyncSuccess: false,
        lastCheckAt: 0,
        lastCheckSuccess: false,
        nextAutoSyncAt: 0,
        lastSyncError: null,
        lastSyncedSourceUrl: '',
        lastSyncedVersion: '2026-11-13',
      };
      const res1 = await executeRemotePricingSync({
        candidateUrls: ['https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json'],
        remotePricingCachePath: join(dir, 'pricing-cache.json'),
        pricingSyncStatePath: join(dir, 'pricing-state.json'),
        state,
        now: Date.now(),
        force: true,
      });
      assert.equal(res1.synced, false, '缺少有效日期版本的定价表不得覆盖同步');

      globalThis.fetch = async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.invalid/pricing-feed.json' },
        });
      const res2 = await executeRemotePricingSync({
        candidateUrls: ['https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json'],
        remotePricingCachePath: join(dir, 'pricing-cache.json'),
        pricingSyncStatePath: join(dir, 'pricing-state.json'),
        state,
        now: Date.now(),
        force: true,
      });
      assert.equal(res2.synced, false, '官方定价源重定向至第三方域必须被拒绝');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('B02-07 & B02-09: 定价缓存写盘失败不污染全局模型目录；无有效缓存的 304 不得报同步成功', async (t) => {
    const { dir } = await createSandbox(t, 'gb-b02-07-09-');
    const cacheAsDir = join(dir, 'remote_pricing.json');
    const syncStatePath = join(dir, 'pricing-sync-status.json');
    await mkdir(cacheAsDir, { recursive: true });

    resetAndRegisterRemoteModelMetadata({
      models: {
        MODEL_BASE_ONLY: { displayName: 'Baseline Model' },
      },
    });
    const epochBefore = getModelMappingEpoch();

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            schema: 1,
            version: '2099-01-01',
            updatedAt: '2099-01-01T00:00:00Z',
            models: {
              MODEL_GHOST_NEW: { displayName: 'Ghost Model Should Not Publish' },
            },
            prices: {
              'claude-sonnet-4-5': { model: 'claude-sonnet-4-5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const state = {
        lastRemoteSyncAt: 0,
        lastSyncSuccess: false,
        lastCheckAt: 0,
        lastCheckSuccess: false,
        nextAutoSyncAt: 0,
        lastSyncError: null,
        lastSyncedSourceUrl: '',
        lastSyncedVersion: '',
        lastSyncedUpdatedAt: '',
        lastSyncedEtag: '',
        lastSyncedSha256: '',
      };

      const failRes = await executeRemotePricingSync({
        candidateUrls: ['http://127.0.0.1:19999/pricing.json'],
        remotePricingCachePath: cacheAsDir,
        pricingSyncStatePath: syncStatePath,
        state,
        now: Date.now(),
        force: true,
        allowLoopback: true,
      });
      assert.equal(failRes.synced, false);
      assert.equal(getModelMappingEpoch(), epochBefore, '写盘失败后 modelMappingEpoch 不得变更');
      assert.equal(getRemoteModelSpec('MODEL_GHOST_NEW'), undefined, '未落盘的远端模型规格不得泄漏至内存目录');
      assert.equal(getEffectiveModelDisplayName('MODEL_BASE_ONLY'), 'Baseline Model', '原有模型目录应保持完好');

      const missingCachePath = join(dir, 'nonexistent_remote_pricing.json');
      globalThis.fetch = async () => new Response(null, { status: 304 });
      const res304 = await executeRemotePricingSync({
        candidateUrls: ['http://127.0.0.1:19999/pricing.json'],
        remotePricingCachePath: missingCachePath,
        pricingSyncStatePath: syncStatePath,
        state: { ...state, lastSyncedEtag: '"stale-etag"' },
        now: Date.now(),
        force: false,
        allowLoopback: true,
      });
      assert.equal(res304.synced, false, '无可用缓存时的 304 必须视为失败而非成功');
    } finally {
      globalThis.fetch = originalFetch;
      resetAndRegisterRemoteModelMetadata({});
    }
  });

  test('P0-04: single-entry top-level provenance validFrom/validUntil is enforced at billing time', () => {
    const entry = {
      model: 'promo-model',
      input: 1,
      output: 2,
      cached: 0.1,
      provenance: {
        source: 'test',
        verification: 'confirmed',
        validFrom: '2026-01-01T00:00:00Z',
        validUntil: '2026-02-01T00:00:00Z',
      },
    };
    const beforeFrom = Math.floor(Date.parse('2025-12-31T23:59:59Z') / 1000);
    const atFrom = Math.floor(Date.parse('2026-01-01T00:00:00Z') / 1000);
    const atUntil = Math.floor(Date.parse('2026-02-01T00:00:00Z') / 1000);
    assert.equal(resolvePricingForTimestamp(entry, beforeFrom), null);
    assert.equal(resolvePricingForTimestamp(entry, atFrom)?.input, 1);
    assert.equal(resolvePricingForTimestamp(entry, atUntil), null, 'expired top-level rate must not resolve');
    assert.throws(() => validateRawPrices({
      bad: { ...entry, provenance: { source: 'test', validFrom: 'not-a-date' } },
    }));
  });

  test('pricing/validation: 确定性覆盖 validateRawPrices / validatePricingIntervals / contextTiers / mergePricingEntries 全分支', () => {
    const validTier = { thresholdTokens: 200_000, input: 2.5, output: 15, cached: 0.25, cacheWrite: 3.125 };
    const validInterval = {
      model: 'tiered-model',
      input: 1.25,
      output: 10,
      cached: 0.125,
      cacheWrite: 1.5,
      validFrom: '2026-01-01T00:00:00Z',
      validUntil: '2026-12-31T23:59:59Z',
      contextTiers: [validTier],
    };

    // 1. validateRawPrices 顶层/原型污染/单条/阶梯/时序边界
    assert.throws(() => validateRawPrices(null));
    assert.throws(() => validateRawPrices([]));
    assert.throws(() => validateRawPrices(JSON.parse('{"__proto__":{}}')));
    assert.throws(() => validateRawPrices({ constructor: {} }));
    assert.throws(() => validateRawPrices({ prototype: {} }));
    assert.throws(() => validateRawPrices({ emptyArr: [] }));
    assert.throws(() => validateRawPrices({ badObj: null }));
    assert.throws(() => validateRawPrices({ badCacheWrite: { model: 'm', input: 1, output: 2, cached: 0.1, cacheWrite: 501 } }));

    // contextTiers 非法形态（覆盖 validateContextTiers 全部拒绝分支）
    const baseModel = { model: 'm', input: 1, output: 2, cached: 0.1 };
    assert.throws(() => validateRawPrices({ t1: { ...baseModel, contextTiers: 'not-array' } }));
    assert.throws(() => validateRawPrices({ t2: { ...baseModel, contextTiers: [null] } }));
    assert.throws(() => validateRawPrices({ t3: { ...baseModel, contextTiers: [[]] } }));
    assert.throws(() => validateRawPrices({ t4: { ...baseModel, contextTiers: [{ ...validTier, thresholdTokens: 0 }] } }));
    assert.throws(() => validateRawPrices({ t5: { ...baseModel, contextTiers: [{ ...validTier, thresholdTokens: 1.5 }] } }));
    assert.throws(() => validateRawPrices({ t6: { ...baseModel, contextTiers: [{ ...validTier, input: -1 }] } }));
    assert.throws(() => validateRawPrices({ t7: { ...baseModel, contextTiers: [{ ...validTier, cacheWrite: 999 }] } }));

    // provenance validFrom / validUntil 校验分支
    assert.throws(() => validateRawPrices({ p1: { ...baseModel, provenance: { validFrom: 123 } } }));
    assert.throws(() => validateRawPrices({ p2: { ...baseModel, provenance: { validUntil: 'bad-date' } } }));
    assert.throws(() => validateRawPrices({ p3: { ...baseModel, provenance: { validUntil: 456 } } }));
    assert.throws(() => validateRawPrices({
      p4: { ...baseModel, provenance: { validFrom: '2026-06-01T00:00:00Z', validUntil: '2026-01-01T00:00:00Z' } },
    }));

    // intervals 非法形态（覆盖 validatePricingIntervals 全部拒绝分支）
    assert.throws(() => validateRawPrices({ i1: { ...baseModel, intervals: [] } }));
    assert.throws(() => validateRawPrices({ i2: { ...baseModel, intervals: 'bad' } }));
    assert.throws(() => validatePricingIntervals([null], 'k'));
    assert.throws(() => validatePricingIntervals([[]], 'k'));
    assert.throws(() => validatePricingIntervals([{ ...validInterval, output: -1 }], 'k'));
    assert.throws(() => validatePricingIntervals([{ ...validInterval, cacheWrite: -0.1 }], 'k'));
    assert.throws(() => validatePricingIntervals([{ ...validInterval, validFrom: 'not-a-date' }], 'k'));
    assert.throws(() => validatePricingIntervals([{ ...validInterval, validUntil: 'not-a-date' }], 'k'));

    // 合法数组条目、带 contextTiers 与 intervals 的对象条目
    const validated = validateRawPrices({
      arrModel: [
        { ...validInterval, validFrom: null, validUntil: null },
      ],
      objModel: {
        ...baseModel,
        contextTiers: [{ thresholdTokens: 128_000, input: 2, output: 8, cached: 0.2 }],
        provenance: { source: 'unit', validFrom: '2026-01-01T00:00:00Z', validUntil: '2026-12-31T00:00:00Z' },
        intervals: [validInterval],
      },
    });
    assert.equal(Array.isArray(validated.arrModel), true);
    assert.equal(validated.objModel.intervals.length, 1);

    // 2. mergePricingEntries 全部路径（有/无 baseProv × 数组/对象 × 有/无 intervals × 有/无 provenance + catch 告警）
    const baseProv = {
      source: 'builtin',
      verification: 'confirmed',
      validFrom: '2026-01-01T00:00:00Z',
      validUntil: '2026-06-01T00:00:00Z',
    };
    const merged = {
      arrBase: { ...baseModel, provenance: baseProv },
      objWithIntervals: { ...baseModel, provenance: baseProv },
      objPlainNoProv: { ...baseModel, provenance: baseProv },
    };
    const warnings = [];
    const acceptedKeys = new Set();
    mergePricingEntries(
      merged,
      {
        arrBase: [validInterval],
        objWithIntervals: {
          ...baseModel,
          intervals: [validInterval],
        },
        objPlainNoProv: { ...baseModel, input: 1.5 },
        brandNewArr: [validInterval],
        brandNewObjWithIntervals: { ...baseModel, intervals: [validInterval] },
        brandNewPlain: { ...baseModel, input: 0.5 },
        invalidItem: { model: 'bad', input: -5, output: 1, cached: 0 },
      },
      'warn:',
      warnings,
      acceptedKeys,
    );

    assert.equal(Array.isArray(merged.arrBase), true);
    assert.equal(merged.arrBase[0].provenance?.source, 'builtin');
    assert.equal(merged.objWithIntervals.provenance?.validUntil, '2026-06-01T00:00:00Z');
    assert.equal(merged.objWithIntervals.intervals[0].provenance?.source, 'builtin');
    assert.equal(merged.objPlainNoProv.provenance?.source, 'builtin');
    assert.equal(merged.objPlainNoProv.provenance?.validUntil, undefined);
    assert.equal(Array.isArray(merged.brandNewArr), true);
    assert.equal(merged.brandNewObjWithIntervals.intervals.length, 1);
    assert.equal(merged.brandNewPlain.input, 0.5);
    assert.equal(acceptedKeys.has('arrBase'), true);
    assert.equal(acceptedKeys.has('invalidItem'), false);
    assert.deepEqual(warnings, ['warn:invalidItem']);
  });
});

{
  const mkdtempSync = bdrPrMkdtempSync, rmSync = bdrPrRmSync, validateRawPrices = bdrValidateRawPrices, executeRemotePricingSync = bdrExecuteRemotePricingSync;
test('BD-05: pricing feed URL rules, redirect body cancellation, and interval/provenance validation', async (t) => {
  const disallowed = [
    'https://raw.githubusercontent.com:8443/Enzoo404/gravitybox/main/pricing.json',
    'https://api.github.com/repos/Enzoo404/gravitybox/contents/..%2f..%2f..%2fattacker/evil/contents/pricing.json',
    'https://cdn.jsdelivr.net/gh/Enzoo404/gravitybox@main/%2e%2e/evil@main/pricing.json',
    'https://api.github.com/repos/Enzoo404/gravitybox/contents/pricing.json?ref=malicious-branch',
    'https://raw.githubusercontent.com/Enzoo404/gravitybox/main/..\\evil.json',
  ];
  for (const url of disallowed) {
    assert.equal(isOfficialPricingFeedUrl(url), false, `should reject ${url}`);
    assert.throws(() => assertAllowedPricingFeedUrl(url, { allowLoopback: false }), `assertAllowed must reject ${url}`);
  }
  assert.equal(
    isOfficialPricingFeedUrl(
      'https://api.github.com/repos/Enzoo404/gravitybox/contents/assets/pricing-feed.json?ref=main',
    ),
    true,
  );
  assert.equal(
    isOfficialPricingFeedUrl('https://raw.githubusercontent.com:443/Enzoo404/gravitybox/main/assets/pricing-feed.json'),
    true,
  );

  // Interval inverted bounds & malformed provenance
  assert.throws(() =>
    validateRawPrices({
      'test-model': [
        { input: 1, output: 2, cached: 0.1, validFrom: '2026-12-31T00:00:00Z', validUntil: '2026-01-01T00:00:00Z' },
      ],
    }),
  );
  assert.throws(() =>
    validateRawPrices({
      'test-model-prov': { model: 'Test', input: 1, output: 2, cached: 0.1, provenance: 'not-an-object' },
    }),
  );
  assert.throws(() =>
    validateRawPrices({
      'test-model-prov-huge': {
        model: 'Test',
        input: 1,
        output: 2,
        cached: 0.1,
        provenance: { source: 'x'.repeat(600) },
      },
    }),
  );

  // Redirect response body cancellation in executeRemotePricingSync
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd05-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  let redirectCancelled = false;
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
  });
  globalThis.fetch = async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('redirect'));
      },
      cancel() {
        redirectCancelled = true;
      },
    });
    return new Response(stream, {
      status: 302,
      headers: { location: 'https://evil.example.test/pricing.json' },
    });
  };
  const syncRes = await executeRemotePricingSync({
    candidateUrls: ['https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json'],
    remotePricingCachePath: join(workDir, 'remote_pricing.json'),
    pricingSyncStatePath: join(workDir, 'pricing-sync-state.json'),
    state: {
      lastRemoteSyncAt: 0,
      lastSyncSuccess: false,
      lastCheckAt: 0,
      lastCheckSuccess: false,
      nextAutoSyncAt: 0,
      lastSyncError: null,
      lastSyncedSourceUrl: '',
      lastSyncedVersion: '',
    },
    now: Date.now(),
    allowLoopback: false,
  });
  assert.equal(syncRes.synced, false);
  assert.equal(redirectCancelled, true);
});
}

{
  const ROOT = zPrFileURLToPath(new URL('../', import.meta.url));
test('P1-11(F06核实): gemini-2.5-flash 维持 F06 既有本地核价边界契约', async () => {
  const { resolvePricingForTimestamp } = await import('../dist/pricing/temporal-pricing.js');
  const { readFileSync } = await import('node:fs');
  const catalog = JSON.parse(readFileSync(join(ROOT, 'assets/model-catalog.json'), 'utf8'));
  const before = resolvePricingForTimestamp(
    catalog.prices['gemini-2.5-flash'],
    Math.floor(Date.parse('2026-11-01T12:00:00Z') / 1000),
  );
  const after = resolvePricingForTimestamp(
    catalog.prices['gemini-2.5-flash'],
    Math.floor(Date.parse('2026-11-12T12:00:00Z') / 1000),
  );
  assert.equal(before, null);
  assert.ok(after !== null);
  assert.equal(after.input, 0.3);
});

test('pricing/provenance-i18n: 全量覆盖英文条款翻译、WeakMap 缓存失效与内置目录无残留中文', async () => {
  const { localizePricingProvenance, localizePricingTable } = await import('../dist/pricing.js');
  const { readFileSync } = await import('node:fs');

  // 1. 空值与非英文 locale 透传
  assert.equal(localizePricingProvenance(null, 'en'), null);
  assert.equal(localizePricingProvenance(undefined, 'en'), undefined);
  const zhProv = { platform: 'Google Cloud 标准 Global API', conditions: '标准全量定价' };
  assert.equal(localizePricingProvenance(zhProv, 'zh-Hans'), zhProv);

  // 2. WeakMap 缓存命中与原地字段变更后自动失效
  const firstEn = localizePricingProvenance(zhProv, 'en');
  assert.equal(firstEn?.platform, 'Google Cloud Standard Global API');
  assert.equal(firstEn?.conditions, 'Standard list pricing');
  assert.equal(localizePricingProvenance(zhProv, 'en'), firstEn, '相同字段应命中 WeakMap 缓存返回同一引用');
  zhProv.conditions = '文本基准；恢复为标准全量定价';
  const updatedEn = localizePricingProvenance(zhProv, 'en');
  assert.notEqual(updatedEn, firstEn);
  assert.equal(updatedEn?.conditions, 'Text benchmark; reverted to standard list pricing');

  // 3. 显式 platformEn/conditionsEn 优先；纯英文无变化返回原对象引用
  const alreadyEn = { platform: 'Custom API', conditions: 'Already English (<=200k tokens)' };
  assert.equal(localizePricingProvenance(alreadyEn, 'en'), alreadyEn);
  const explicitOverride = {
    platform: 'Anthropic 标准 API',
    platformEn: 'Anthropic Direct',
    conditions: '标准全量定价',
    conditionsEn: 'Direct list rate',
  };
  const overrideRes = localizePricingProvenance(explicitOverride, 'en');
  assert.equal(overrideRes?.platform, 'Anthropic Direct');
  assert.equal(overrideRes?.conditions, 'Direct list rate');

  // 4. 覆盖全量平台映射与条款翻译分支
  const samples = [
    ['Google Cloud 标准 Global API', 'Google Cloud 官方推广期标准 Global API 文本基准；优惠截至2026-12-31'],
    ['Anthropic 标准 API', 'Anthropic 官方 Claude 4.5 标准 API 最新降价（2026-12-01生效）'],
    ['OpenAI 标准 API', '参考 GPT-5 标准文本基准估算（<=200k Tokens；缓存写入 $1.25 自 2026-11-01 起生效）'],
    ['开放权重模型 API 参考基准', '参考同类开放权重 120B 模型公开 API 基准估算（含 Medium / High / Thinking 变体）'],
    ['未知平台', 'Google Cloud 标准文本参考价；2026-11-12为本地核价起点，不代表官方调价日期'],
    [undefined, '文本基准；缓存读取 $0.3/MTok，缓存写入 $3.75/MTok；不含工具费用'],
  ];
  for (const [platform, conditions] of samples) {
    const res = localizePricingProvenance({ ...(platform ? { platform } : {}), conditions }, 'en');
    assert.ok(res?.conditions && !/[\u4e00-\u9fff]/.test(res.conditions), `条款应完成英文化: ${res?.conditions}`);
  }

  // 5. localizePricingTable（非英文透传 + 英文递归处理顶层与 intervals[].provenance）
  const sampleTable = {
    'model-a': {
      model: 'model-a',
      input: 1,
      output: 2,
      cached: 0.1,
      provenance: { platform: 'OpenAI 标准 API', conditions: '标准全量定价' },
      intervals: [
        {
          model: 'model-a',
          input: 0.5,
          output: 1,
          cached: 0.05,
          validFrom: '2026-01-01T00:00:00Z',
          validUntil: '2026-06-01T00:00:00Z',
          provenance: { platform: 'Google Cloud 标准 Global API', conditions: '文本基准；输入/输出采用限时优惠；优惠截至2026-06-01' },
        },
        {
          model: 'model-a',
          input: 1,
          output: 2,
          cached: 0.1,
          validFrom: '2026-06-01T00:00:00Z',
        },
      ],
    },
    'model-b': { model: 'model-b', input: 2, output: 4, cached: 0.2 },
  };
  assert.equal(localizePricingTable(sampleTable, 'zh-Hans'), sampleTable);
  const enTable = localizePricingTable(sampleTable, 'en');
  assert.equal(enTable['model-a'].provenance?.platform, 'OpenAI Standard API');
  assert.equal(enTable['model-a'].intervals?.[0]?.provenance?.platform, 'Google Cloud Standard Global API');
  assert.equal(enTable['model-a'].intervals?.[1]?.provenance, undefined);
  assert.equal(enTable['model-b'].provenance, undefined);

  // 6. 对真实 assets/model-catalog.json 全量定价条目做英文渲染验证，确保所有内置中文条款均有翻译规则覆盖
  const catalog = JSON.parse(readFileSync(join(ROOT, 'assets/model-catalog.json'), 'utf8'));
  const localizedCatalog = localizePricingTable(catalog.prices, 'en');
  for (const [key, entry] of Object.entries(localizedCatalog)) {
    const provs = [entry.provenance, ...(entry.intervals ?? []).map((iv) => iv.provenance)].filter(Boolean);
    for (const prov of provs) {
      if (prov.platform) assert.ok(!/[\u4e00-\u9fff]/.test(prov.platform), `${key} platform 未翻译: ${prov.platform}`);
      if (prov.conditions) assert.ok(!/[\u4e00-\u9fff]/.test(prov.conditions), `${key} conditions 未翻译: ${prov.conditions}`);
    }
  }
});
}
