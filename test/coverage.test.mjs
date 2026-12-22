import test from 'node:test';
import assert from 'node:assert/strict';
import { dictionaryFromEntries } from '../dist/dictionary.js';
import { staticReferences, createCoverage, classifyCoverage } from '../dist/coverage.js';
test('扫描区分静态覆盖、原样译文、动态模板、原生界面；不把资源覆盖等同实机完成',()=>{
 const report=createCoverage([{id:'/main.js',scope:'renderer',source:'const x={label:"Open a review",title:"Keep unchanged",description:`Resets in ${time}`}; const a="A standalone notice";'},{id:'app.asar/dist/menu.js',scope:'native',source:'const m={label:"Open a review"}'}],dictionaryFromEntries({'Open a review':'打开审查','Keep unchanged':'Keep unchanged'}),'2.23.1','sha');
 assert.equal(report.entries.find(e=>e.key==='Open a review'&&e.status!=='native').status,'translated');assert.equal(report.entries.find(e=>e.key==='Keep unchanged').status,'unchanged');assert.equal(report.counts.verified,undefined);assert.ok(report.entries.some(e=>e.status==='native'));assert.ok(report.entries.some(e=>e.confidence==='literal'));assert.equal(classifyCoverage('Gemini', 'Gemini'),'preserved');assert.equal(classifyCoverage('teamwork-preview','teamwork-preview'),'unchanged');
});
test('只跟踪静态本机资源引用，排除外部地址、API、查询和父路径',()=>{
 assert.deepEqual(staticReferences('<script src="/main.js"></script><script src="https://remote.invalid/a.js"></script><a href="/api/account"></a><script src="/a.js?token=secret"></script>import("./chunk.js");import("../outside.js")'),['/main.js','./chunk.js']);
});
test('资源中的低置信度候选默认记为 review，不把品牌计为漏译',()=>{
 const report=createCoverage([{id:'/main.js',scope:'renderer',source:'const x="An observed interface notice";const y={label:"Google Chrome"};'}],dictionaryFromEntries({'Google Chrome':'Google Chrome'}),'2.23.1','sha');
 assert.equal(report.entries.find(e=>e.key==='An observed interface notice').status,'review');
 assert.equal(report.entries.find(e=>e.key==='Google Chrome').status,'preserved');
});
