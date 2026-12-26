import test from 'node:test';import assert from 'node:assert/strict';import{mkdtemp,rm}from'node:fs/promises';import{tmpdir}from'node:os';import{join}from'node:path';
import{AccountsManager,accountErrorCode}from'../dist/accounts.js';
import{buildLiveProbeResultFromRpc}from'../dist/account-probe.js';
test('活跃本地探测取得 Argon 独立周桶，不借 Gemini 额度；离线备用号不直连云端',async t=>{
 const d=await mkdtemp(join(tmpdir(),'gb-argon-'));t.after(()=>rm(d,{recursive:true,force:true}));
 const manager=new AccountsManager(d);
 const a=await manager.upsertAccount({email:'synthetic@example.invalid',accessToken:'synthetic-access',refreshToken:'synthetic-refresh',expiresIn:3600});
 a.quota={models:[],quota_groups:[{display_name:'Gemini 4 Argon',buckets:[{bucket_id:'old-argon-week',window:'weekly',remaining_fraction:1,remaining_fraction_known:true}]}],last_updated:Math.floor(Date.now()/1000)};await manager.saveAccount(a);
 const standby=await manager.upsertAccount({email:'standby-argon@example.invalid',accessToken:'synthetic-access-2',refreshToken:'synthetic-refresh-2',expiresIn:3600});
 manager.probeLiveLanguageServer=async()=>buildLiveProbeResultFromRpc(
  {email:a.email,paidTier:{id:'g1-pro-tier'},cascadeModelConfigData:{clientModelConfigs:[{modelOrAlias:{model:'gemini-4-argon-high'},label:'Gemini 4 Argon (High)',quotaInfo:{remainingFraction:.00803,resetTime:'2030-10-24T15:07:45Z'}},{modelOrAlias:{model:'gemini-3.8-flash'},quotaInfo:{remainingFraction:1}}]}},
  {groups:[{displayName:'Gemini Models',buckets:[{bucketId:'gemini-weekly',window:'weekly',remainingFraction:.36}]},{displayName:'Gemini 4 Argon',buckets:[{bucketId:'gemini-argon-wtu-weekly',window:'weekly',remainingFraction:.00803,resetTime:'2030-10-24T15:07:45Z'}]}]}
 );
 let cloudCalls=0;
 const fresh=await manager.refreshQuota(a.id,async()=>{cloudCalls++;throw new Error('unexpected cloud call');}),overview=manager.getAccountQuotaOverview(fresh);
 assert.equal(cloudCalls,0);assert.equal(overview.argonStatus.availability,'available');assert.equal(overview.argonStatus.period,'weekly');assert.equal(overview.argonStatus.remaining,.00803);assert.equal(overview.geminiWeeklyRemaining,36);assert.equal(overview.argonWeeklyRemaining,1);assert.equal(fresh.quota.refresh_state.carriedGroups,0);
 await assert.rejects(manager.refreshQuota(standby.id,async()=>{cloudCalls++;throw new Error('unexpected cloud call');}),err=>accountErrorCode(err)==='missing_oauth_client');
 assert.equal(cloudCalls,0);
});

test('Carbon 自身真实额度足以构成独立配额证据，不要求伪造分组桶', async t => {
 const directory=await mkdtemp(join(tmpdir(),'gb-carbon-own-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const manager=new AccountsManager(directory);
 const account=await manager.upsertAccount({email:'carbon@example.invalid',accessToken:'synthetic-access',refreshToken:'synthetic-refresh',expiresIn:3600});
 manager.probeLiveLanguageServer=async()=>buildLiveProbeResultFromRpc(
  {email:account.email,paidTier:{id:'ultra'},cascadeModelConfigData:{clientModelConfigs:[{modelOrAlias:{model:'gemini-4-carbon'},disabled:false,quotaInfo:{remainingFraction:.6,resetTime:'2030-10-24T15:07:45Z'}}]}},
  {groups:[],buckets:[]}
 );
 const refreshed=await manager.refreshQuota(account.id,async()=>{throw new Error('unexpected cloud call');});
 assert.equal(refreshed.quota_refresh_error,null);
 assert.deepEqual(refreshed.quota.quota_groups,[]);
 assert.deepEqual(refreshed.quota.refresh_state.missingFamilies,[]);
 const state=manager.getAccountQuotaOverview(refreshed).carbonStatus;
 assert.equal(state.availability,'available');assert.equal(state.remaining,.6);assert.equal(state.period,'unspecified');
});
