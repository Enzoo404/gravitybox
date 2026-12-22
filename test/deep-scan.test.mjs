import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,symlink,rm}from'node:fs/promises';
import{tmpdir}from'node:os';import{join}from'node:path';
import{pluginDisplay,readPluginCatalog}from'../dist/plugin-catalog.js';
import{sanitizeNativeMenus,deepMarkdown}from'../dist/deep-scan.js';
test('插件扫描仅读取展示字段，拒绝符号链接和凭据形状，不执行插件',async()=>{
 const temp=await mkdtemp(join(tmpdir(),'gravitybox-plugin-test-'));try{
  const root=join(temp,'plugins');await mkdir(root);await mkdir(join(root,'safe'));await writeFile(join(root,'safe','plugin.json'),JSON.stringify({name:'safe-plugin',displayName:'Sample',description:'A useful plugin description',mcpServers:{apiKey:'private-key-must-not-appear'},scripts:{install:'must-not-run'}}));
  await mkdir(join(root,'linked'));await writeFile(join(temp,'outside.json'),JSON.stringify({name:'outside',description:'must-not-read'}));
  let linkedCreated=false;
  try{await symlink(join(temp,'outside.json'),join(root,'linked','plugin.json'));linkedCreated=true;}catch(err){if(process.platform!=='win32'||err?.code!=='EPERM')throw err;await symlink(join(temp),join(root,'linked-dir'),'junction');linkedCreated=true;}
  const catalog=await readPluginCatalog(root,new AbortController().signal);assert.equal(catalog.entries.length,1);assert.equal(catalog.inspectedFiles,1);assert.ok(!linkedCreated||catalog.skipped>0);assert.equal(JSON.stringify(catalog).includes('private-key'),false);assert.equal(catalog.entries[0].onlineEligible,false);assert.equal(pluginDisplay({name:'bad',description:'Bearer secret-value'},'bad'),undefined);
 }finally{await rm(temp,{recursive:true,force:true})}
});
test('菜单报告只接纳已知标题，权限缺失不伪造结果，插件 Markdown 不加载外部图像',()=>{
 const menu=sanitizeNativeMenus({state:'read',labels:['File','Secret document title','File'],unmatched:1},new Set(['File']));assert.deepEqual(menu.labels,['File']);assert.deepEqual(sanitizeNativeMenus({state:'permission-required',labels:['File']},new Set(['File'])).labels,[]);
 const report={startedAt:'today',state:'partial',steps:[],plugins:{entries:[{name:'Sample',description:'![remote](https://example.invalid/x) <script>',source:'installed-manifest',truncated:false}],inspectedFiles:1},nativeMenus:menu,notes:[]};const md=deepMarkdown(report);assert.equal(md.includes('![remote]('),false);assert.equal(md.includes('<script>'),false);
});
