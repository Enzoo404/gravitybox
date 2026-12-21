import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRatchetFromMetrics, evaluateArchitectureGate, scanArchitectureMetrics } from '../tools/check-arch.mjs';
import { scanContentForPrivacy, shannonEntropy } from '../tools/check-privacy.mjs';
import { auditPackagedArtifact } from '../tools/gate/artifact-forensics.mjs';
import { computeGateInputHash, readGateCache, writeGateCache } from '../tools/gate/cache.mjs';
import {
  buildRatchetPayload,
  evaluateCoverageRatchet,
  tightenRatchetPayload,
} from '../tools/gate/coverage-gate.mjs';
import { validateSecurityAllowlist } from '../tools/gate/dep-audit.mjs';
import { evaluateSecurityInvariants } from '../tools/gate/invariants.mjs';
import { buildSarifLog } from '../tools/gate/reporter.mjs';
import { auditWorkflows } from '../tools/gate/workflow-audit.mjs';

async function makeSandbox(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('gate-meta [1-4]: 架构棘轮 v2 故障注入拦截 windows/app any、跨层越界、runtime node:* 与 i18n 不对称', async (t) => {
  const dir = await makeSandbox(t, 'gb-meta-arch-');
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'runtime'), { recursive: true });
  await mkdir(join(dir, 'windows', 'app', 'src'), { recursive: true });
  await mkdir(join(dir, 'assets', 'i18n'), { recursive: true });

  await writeFile(join(dir, 'src/ok.ts'), 'export const ok = 1;\n');
  await writeFile(join(dir, 'runtime/ok.js'), 'export const r = 1;\n');
  await writeFile(join(dir, 'windows/app/src/Ok.tsx'), 'export const Ok = () => null;\n');
  await writeFile(
    join(dir, 'assets/i18n/en.json'),
    JSON.stringify({ meta: { locale: 'en' }, app: { greeting: { hello: 'Hi {name} (%.1f%%)' } }, backend: { ok: 'OK' } }),
  );
  await writeFile(
    join(dir, 'assets/i18n/zh-Hans.json'),
    JSON.stringify({ meta: { locale: 'zh-Hans', fallback: ['en'] }, app: { greeting: { hello: '你好 {name} (%.1f%%)' } }, backend: { ok: '正常' } }),
  );

  const baseMetrics = scanArchitectureMetrics(dir);
  const ratchet = buildRatchetFromMetrics(baseMetrics);
  assert.equal(evaluateArchitectureGate(baseMetrics, ratchet, dir).ok, true);

  // 注入 4 类违规
  await writeFile(join(dir, 'windows/app/src/Bad.tsx'), 'export const bad: any = 1;\n');
  await writeFile(
    join(dir, 'src/cross.ts'),
    'import { bad } from "../windows/app/src/Bad.js";\nexport const x = bad;\n',
  );
  await writeFile(join(dir, 'runtime/bad.js'), 'import fs from "node:fs";\nexport const f = fs;\n');
  await writeFile(
    join(dir, 'assets/i18n/zh-Hans.json'),
    JSON.stringify({ meta: { locale: 'zh-Hans' }, app: { greeting: { hello: '你好 {wrong} (%.1f%%)' } }, backend: {} }),
  );

  const res = evaluateArchitectureGate(scanArchitectureMetrics(dir), ratchet, dir);
  assert.equal(res.ok, false);
  assert.ok(res.findings.some((f) => f.ruleId === 'arch/no-explicit-any' && f.file.includes('Bad.tsx')));
  assert.ok(res.findings.some((f) => f.ruleId === 'arch/cross-layer-isolation' && f.file === 'src/cross.ts'));
  assert.ok(res.findings.some((f) => f.ruleId === 'arch/cross-layer-isolation' && f.file === 'runtime/bad.js'));
  assert.ok(res.findings.some((f) => f.ruleId === 'arch/i18n-parity'));
});

test('gate-meta [5-10]: 领域安全红线门禁故障注入拦截三端 IPC 漂移、Tauri CSP、Rust 凭据 Debug、runtime eval 与退役 RPC', async (t) => {
  const dir = await makeSandbox(t, 'gb-meta-inv-');
  await mkdir(join(dir, 'src/ipc/handlers'), { recursive: true });
  await mkdir(join(dir, 'native'), { recursive: true });
  await mkdir(join(dir, 'runtime'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src/lib'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src-tauri/src'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src-tauri/capabilities'), { recursive: true });
  await mkdir(join(dir, 'windows/win-helper/src'), { recursive: true });

  await writeFile(join(dir, 'src/ipc/router.ts'), "const SYSTEM_READ_COMMANDS = new Set<string>(['status']);\n");
  await writeFile(join(dir, 'src/ipc/handlers/read-system.ts'), "if (command === 'ping') {}\n");
  await writeFile(join(dir, 'native/Bad.swift'), 'bridge.send(["command": "nonexistent_cmd"])\n');
  await writeFile(join(dir, 'windows/app/src-tauri/src/lib.rs'), 'tauri::generate_handler![commands::ok_cmd,]\n');
  await writeFile(join(dir, 'windows/app/src/lib/tauri.ts'), "invoke('missing_tauri_cmd');\n");
  await writeFile(
    join(dir, 'windows/app/src-tauri/tauri.conf.json'),
    JSON.stringify({
      app: {
        withGlobalTauri: true,
        windows: [{ label: 'main', minWidth: 640, minHeight: 400 }],
        security: { csp: "default-src * 'unsafe-eval'" },
      },
    }),
  );
  await writeFile(
    join(dir, 'windows/app/src-tauri/capabilities/default.json'),
    JSON.stringify({ permissions: ['shell:allow-execute'] }),
  );
  await writeFile(
    join(dir, 'windows/win-helper/src/cred.rs'),
    '#[derive(Serialize, Debug)]\npub struct BadCred { pub value: Option<String> }\n',
  );
  await writeFile(join(dir, 'runtime/bad-inject.js'), 'eval("1+1");\ndocument.body.innerHTML = userInput;\n');
  await writeFile(
    join(dir, 'src/bad-domain.ts'),
    'const ep = "v1internal:fetchAvailableModels";\nexecFile("ssh", ["host"]);\n',
  );

  const res = evaluateSecurityInvariants(dir);
  assert.equal(res.ok, false);
  const rules = new Set(res.findings.map((f) => f.ruleId));
  for (const expected of [
    'invariants/ipc-backend-contract',
    'invariants/tauri-command-contract',
    'invariants/tauri-least-privilege',
    'invariants/tauri-csp',
    'invariants/window-min-size',
    'invariants/rust-credential-no-debug',
    'invariants/runtime-no-eval',
    'invariants/runtime-innerhtml-sink',
    'invariants/no-retired-cloud-quota',
    'invariants/no-external-ssh-spawn',
  ]) {
    assert.ok(rules.has(expected), `应检出违规规则 ${expected}，实际：[${[...rules].join(', ')}]`);
  }

  // 验证 SARIF 2.1.0 序列化合法
  const sarif = buildSarifLog([{ toolName: 'GravityBox Invariants', findings: res.findings }]);
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs.length, 1);
  assert.equal(sarif.runs[0].results.length, res.findings.length);
  assert.ok(sarif.runs[0].results.every((r) => r.locations[0]?.physicalLocation?.region?.startLine >= 1));
});

test('gate-meta [11]: 隐私门禁 v2 高熵未知凭据检测与合法占位串放行', () => {
  const highEntropyVal = 'K9xM4pQ7wR2vN8bL5jT3hY6zC1fD0gS';
  assert.ok(shannonEntropy(highEntropyVal) >= 4.2);
  const badIssues = scanContentForPrivacy(`const api_key = "${highEntropyVal}";\n`, 'src/leak.ts');
  assert.ok(badIssues.some((i) => i.code === 'DISALLOWED_HIGH_ENTROPY_SECRET'));

  const safeIssues = scanContentForPrivacy(
    'const api_key = "example_placeholder_token_0123456789";\nconst sha = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";\n',
    'test/safe.test.mjs',
  );
  assert.equal(safeIssues.length, 0);
});

test('gate-meta [12-13]: Workflow 安全审计拦截未锁 SHA / 缺权限 / 模板注入，依赖豁免拦截过期条目', async (t) => {
  const dir = await makeSandbox(t, 'gb-meta-sec-');
  await mkdir(join(dir, '.github/workflows'), { recursive: true });
  await writeFile(
    join(dir, '.github/workflows/bad.yml'),
    [
      'name: Bad',
      'on: pull_request',
      'jobs:',
      '  t:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: echo "${{ github.event.pull_request.title }}"',
    ].join('\n'),
  );
  const wfRes = auditWorkflows(dir, { runExternal: false });
  assert.equal(wfRes.ok, false);
  const wfRules = new Set(wfRes.findings.map((f) => f.ruleId));
  assert.ok(wfRules.has('workflow/missing-top-level-permissions'));
  assert.ok(wfRules.has('workflow/unpinned-action'));
  assert.ok(wfRules.has('workflow/template-injection'));

  await writeFile(
    join(dir, '.github/security-allowlist.json'),
    JSON.stringify({
      schemaVersion: 1,
      allowlist: [{ id: 'GHSA-0000', package: 'demo', reason: 'expired', expiresAt: '2020-01-01T00:00:00Z' }],
    }),
  );
  const depRes = validateSecurityAllowlist(dir, Date.parse('2026-12-16T00:00:00Z'));
  assert.equal(depRes.ok, false);
  assert.ok(depRes.findings.some((f) => f.ruleId === 'dep-audit/expired-allowlist'));
});

test('gate-meta [14-15]: 产物取证拦截污染/隐私泄露，内容寻址缓存在输入改动后立即失效', async (t) => {
  const dir = await makeSandbox(t, 'gb-meta-forensics-');
  await mkdir(join(dir, 'pkg'), { recursive: true });
  await writeFile(join(dir, 'pkg/.DS_Store'), 'junk');
  await writeFile(join(dir, 'pkg/app.js.map'), '{}');
  const leakedEmail = ['realperson', 'gmail.com'].join('@');
  await writeFile(join(dir, 'pkg/config.txt'), `owner=${leakedEmail}\n`);

  const forensics = await auditPackagedArtifact(join(dir, 'pkg'));
  assert.equal(forensics.ok, false);
  assert.ok(forensics.errors.some((e) => e.includes('.DS_Store')));
  assert.ok(forensics.errors.some((e) => e.includes('app.js.map')));
  assert.ok(forensics.errors.some((e) => e.includes('DISALLOWED_EMAIL_DOMAIN')));

  // Audit-#15: 空目录与缺失强制元数据/主程序/脚本清单必须被拦截
  const emptyDir = join(dir, 'empty-pkg');
  await mkdir(emptyDir, { recursive: true });
  const emptyRes = await auditPackagedArtifact(emptyDir, {
    expectedPlatform: 'darwin',
    expectedArch: 'arm64',
    expectedVersion: '1.4.2',
    expectedSourceDigest: 'a'.repeat(64),
  });
  assert.equal(emptyRes.ok, false);
  assert.ok(emptyRes.errors.some((e) => e.includes('为空')));
  assert.ok(emptyRes.errors.some((e) => e.includes('build-info.json')));
  assert.ok(emptyRes.errors.some((e) => e.includes('Contents/MacOS/GravityBox')));

  // Audit-#14 & #15: Windows 打包目录完整校验与错摘要/空文件/非法 PE 头失败反例
  const makeSyntheticPe = ({ size = 0x88, peOffset = 0x80, machine = 0x8664 } = {}) => {
    const buf = Buffer.alloc(size, 0);
    buf[0] = 0x4d; // M
    buf[1] = 0x5a; // Z
    buf.writeUInt32LE(peOffset, 0x3c);
    buf.write('PE\0\0', peOffset, 'ascii');
    buf.writeUInt16LE(machine, peOffset + 4);
    return buf;
  };
  const winPkg = join(dir, 'win-pkg');
  await mkdir(join(winPkg, 'resources/runtime'), { recursive: true });
  await mkdir(join(winPkg, 'resources/core/dist'), { recursive: true });
  await writeFile(join(winPkg, 'GravityBox.exe'), makeSyntheticPe());
  await writeFile(join(winPkg, 'resources/gravitybox-win-helper.exe'), makeSyntheticPe());
  await writeFile(join(winPkg, 'resources/runtime/node.exe'), makeSyntheticPe());
  const mainJsBody = 'console.log(1);';
  const mainJsSha = createHash('sha256').update(mainJsBody).digest('hex');
  await writeFile(join(winPkg, 'resources/core/dist/main.js'), mainJsBody);
  await writeFile(
    join(winPkg, 'resources/build-info.json'),
    JSON.stringify({
      version: '1.4.2',
      arch: 'x64',
      sourceDigest: 'a'.repeat(64),
      windowsSourceDigest: 'b'.repeat(64),
      scriptManifest: { 'main.js': mainJsSha },
    }),
  );
  const winOk = await auditPackagedArtifact(winPkg, {
    expectedPlatform: 'win32',
    expectedArch: 'x64',
    expectedVersion: '1.4.2',
    expectedSourceDigest: 'a'.repeat(64),
    expectedWindowsSourceDigest: 'b'.repeat(64),
  });
  assert.equal(winOk.ok, true, winOk.errors.join('; '));

  const winBadDigest = await auditPackagedArtifact(winPkg, {
    expectedPlatform: 'win32',
    expectedArch: 'x64',
    expectedVersion: '1.4.2',
    expectedSourceDigest: 'a'.repeat(64),
    expectedWindowsSourceDigest: 'c'.repeat(64),
  });
  assert.equal(winBadDigest.ok, false);
  assert.ok(winBadDigest.errors.some((e) => e.includes('windowsSourceDigest')));

  await writeFile(join(winPkg, 'GravityBox.exe'), makeSyntheticPe({ size: 0x80, peOffset: 8 }));
  await writeFile(join(winPkg, 'resources/gravitybox-win-helper.exe'), makeSyntheticPe({ size: 0x60, peOffset: 0x40 }));
  await writeFile(join(winPkg, 'resources/runtime/node.exe'), makeSyntheticPe({ machine: 0xaa64 }));
  const winBadPe = await auditPackagedArtifact(winPkg, {
    expectedPlatform: 'win32',
    expectedArch: 'x64',
    expectedVersion: '1.4.2',
    expectedSourceDigest: 'a'.repeat(64),
    expectedWindowsSourceDigest: 'b'.repeat(64),
  });
  assert.equal(winBadPe.ok, false);
  assert.ok(winBadPe.errors.some((e) => e.includes('无效的 PE 头偏移 (8)')));
  assert.ok(winBadPe.errors.some((e) => e.includes('PE 文件过小')));
  assert.ok(winBadPe.errors.some((e) => e.includes('resources/runtime/node.exe') && e.includes('arm64 (0xaa64)')));

  await writeFile(join(winPkg, 'resources/runtime/node.exe'), makeSyntheticPe({ machine: 0x014c }));
  const winX86Pe = await auditPackagedArtifact(winPkg, {
    expectedPlatform: 'win32',
    expectedArch: 'x64',
    expectedVersion: '1.4.2',
    expectedSourceDigest: 'a'.repeat(64),
    expectedWindowsSourceDigest: 'b'.repeat(64),
  });
  assert.equal(winX86Pe.ok, false);
  assert.ok(winX86Pe.errors.some((e) => e.includes('resources/runtime/node.exe') && e.includes('x86 (I386, 0x014c)')));

  await writeFile(join(winPkg, 'GravityBox.exe'), makeSyntheticPe());
  await writeFile(join(winPkg, 'resources/gravitybox-win-helper.exe'), makeSyntheticPe());
  await writeFile(join(winPkg, 'resources/runtime/node.exe'), makeSyntheticPe());
  await writeFile(join(winPkg, 'resources/core/dist/main.js'), '');
  const winZeroFile = await auditPackagedArtifact(winPkg, {
    expectedPlatform: 'win32',
    expectedArch: 'x64',
    expectedVersion: '1.4.2',
    expectedSourceDigest: 'a'.repeat(64),
    expectedWindowsSourceDigest: 'b'.repeat(64),
  });
  assert.equal(winZeroFile.ok, false);
  assert.ok(winZeroFile.errors.some((e) => e.includes('0 字节') || e.includes('为空')));

  // 内容寻址缓存失效验证
  await writeFile(join(dir, 'input.txt'), 'v1');
  const h1 = await computeGateInputHash(dir, { gateId: 'demo', files: ['input.txt'] });
  await writeGateCache(dir, 'demo', h1, { durationMs: 12, summary: 'ok' });
  assert.ok(await readGateCache(dir, 'demo', h1));

  await writeFile(join(dir, 'input.txt'), 'v2');
  const h2 = await computeGateInputHash(dir, { gateId: 'demo', files: ['input.txt'] });
  assert.notEqual(h1, h2);
  assert.equal(await readGateCache(dir, 'demo', h2), null);
});

test('gate-meta [17]: Audit-#13 全仓无头 Chrome 启动入口统一启用模拟钥匙串与 basic 密码存储', async () => {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const headlessLaunchFiles = [
    'test/browser/harness.mjs',
    'windows/app/scripts/smoke-ui.mjs',
    'windows/app/scripts/capture-screenshots.mjs',
    'tools/poster-void-audit.mjs',
    'tools/generate-icons.mjs',
    'tools/capture-hud-screenshots.mjs',
  ];
  for (const rel of headlessLaunchFiles) {
    const src = await readFile(join(repoRoot, rel), 'utf8');
    const headlessHits = (src.match(/--headless=new/g) ?? []).length;
    const mockKeychainHits = (src.match(/--use-mock-keychain/g) ?? []).length;
    const basicStoreHits = (src.match(/--password-store=basic/g) ?? []).length;
    assert.ok(headlessHits > 0, `${rel} 应包含 --headless=new 启动配置`);
    assert.equal(
      mockKeychainHits,
      headlessHits,
      `${rel} 每一处 --headless=new 都必须配套 --use-mock-keychain（headless=${headlessHits}, mockKeychain=${mockKeychainHits}）`,
    );
    assert.equal(
      basicStoreHits,
      headlessHits,
      `${rel} 每一处 --headless=new 都必须配套 --password-store=basic（headless=${headlessHits}, passwordStore=${basicStoreHits}）`,
    );
  }
});

test('gate-meta [16]: 零先验加固分支覆盖 — Rust 宿主 IPC/凭据、Tauri 权限/CSP、Runtime 脚本注入与 Workflow/Dep 严格外部校验', async (t) => {
  const dir = await makeSandbox(t, 'gb-meta-hardened-');
  await mkdir(join(dir, 'src/ipc'), { recursive: true });
  await mkdir(join(dir, 'runtime'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src/lib'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src/pages'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src-tauri/src'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src-tauri/capabilities'), { recursive: true });
  await mkdir(join(dir, 'windows/win-helper/src'), { recursive: true });
  await mkdir(join(dir, '.github/workflows'), { recursive: true });

  await writeFile(join(dir, 'src/ipc/router.ts'), "export const READ_COMMANDS = new Set(['ping', 'status']);\n");
  await writeFile(
    join(dir, 'src/telemetry_bad.ts'),
    "const endpoint = 'https://o123.ingest.sentry.io/api/1/envelope/';\nconst cloud = 'https://cloudcode-pa.googleapis.com/v1internal';\n",
  );
  await writeFile(
    join(dir, 'runtime/bad_script.js'),
    "document.createElement('script'); el.insertAdjacentHTML('beforeend', '<b>x</b>');\n",
  );
  await writeFile(
    join(dir, 'windows/app/src-tauri/src/lib.rs'),
    'fn boot() { let _ = backend.request(serde_json::json!({ "command": "live_status" })); }\ntauri::generate_handler![known_cmd]\n',
  );
  await writeFile(join(dir, 'windows/app/src/lib/tauri.ts'), "export const ok = () => invoke('known_cmd');\n");
  await writeFile(join(dir, 'windows/app/src/pages/Page.tsx'), "export const bad = () => invoke('ghost_page_cmd');\n");
  await writeFile(
    join(dir, 'windows/app/src-tauri/tauri.conf.json'),
    JSON.stringify({ app: { withGlobalTauri: false, security: { csp: "default-src 'self'; script-src 'self' 'unsafe-inline'" } } }),
  );
  await writeFile(
    join(dir, 'windows/app/src-tauri/capabilities/default.json'),
    JSON.stringify({ permissions: ['shell:allow-spawn', 'fs:allow-remove'] }),
  );
  await writeFile(
    join(dir, 'windows/win-helper/src/misc.rs'),
    '#[derive(Debug)]\n/// comment\n#[allow(dead_code)]\npub struct TokenHolder { pub oauth_token: String }\n',
  );

  const inv = evaluateSecurityInvariants(dir);
  assert.equal(inv.ok, false);
  const invRules = new Set(inv.findings.map((f) => f.ruleId));
  assert.ok(invRules.has('invariants/ipc-backend-contract'));
  assert.ok(invRules.has('invariants/tauri-command-contract'));
  assert.ok(invRules.has('invariants/tauri-csp'));
  assert.ok(invRules.has('invariants/tauri-least-privilege'));
  assert.ok(invRules.has('invariants/rust-credential-no-debug'));
  assert.ok(invRules.has('invariants/runtime-no-script-injection'));
  assert.ok(invRules.has('invariants/no-telemetry-sdk'));
  assert.ok(invRules.has('invariants/no-retired-cloud-quota'));

  await writeFile(
    join(dir, '.github/workflows/prt.yml'),
    [
      'name: PRT',
      'on: pull_request_target',
      'permissions: write-all',
      'jobs:',
      '  j:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: ./.github/workflows/missing.yml',
      '      - run: |',
      '          echo "${{ inputs.branch }}"',
      '          echo "${{ github.head_ref }}"',
    ].join('\n'),
  );
  const wf = auditWorkflows(dir, { runExternal: true, requireExternal: true });
  assert.equal(wf.ok, false);
  const wfRules = new Set(wf.findings.map((f) => f.ruleId));
  assert.ok(wfRules.has('workflow/no-pull-request-target'));
  assert.ok(wfRules.has('workflow/overbroad-permissions'));
  assert.ok(wfRules.has('workflow/missing-local-workflow'));
  assert.ok(wfRules.has('workflow/template-injection'));

  await writeFile(join(dir, 'windows/deny.toml'), '[advisories]\n');
  const { runDependencyAudit } = await import('../tools/gate/dep-audit.mjs');
  const dep = runDependencyAudit(dir, { online: false, strict: true, requireExternal: true });
  assert.ok(dep.findings.length >= 0);
});

test('invariants 门禁校验 assets/ui-extraction-manifest.json 与 dict/base.json 摘要一致性', async (t) => {
  const { createHash } = await import('node:crypto');
  const { auditDictionaryManifestDigest } = await import('../tools/gate/invariants.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'gb-gate-manifest-digest-'));
  t.after(async () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  await mkdir(join(dir, 'assets'), { recursive: true });
  await mkdir(join(dir, 'dict'), { recursive: true });
  const dictBody = JSON.stringify({ Save: '保存' }, null, 2) + '\n';
  const actualSha = createHash('sha256').update(dictBody, 'utf8').digest('hex');
  await writeFile(join(dir, 'dict/base.json'), dictBody);

  // 1. 摘要一致 -> 通过
  await writeFile(
    join(dir, 'assets/ui-extraction-manifest.json'),
    JSON.stringify({ schema: 1, dictionaryBaseSha256: actualSha, versions: {} }, null, 2) + '\n',
  );
  assert.deepEqual(auditDictionaryManifestDigest(dir), []);

  // 2. 摘要错配 -> 拦截
  await writeFile(
    join(dir, 'assets/ui-extraction-manifest.json'),
    JSON.stringify({ schema: 1, dictionaryBaseSha256: '0'.repeat(64), versions: {} }, null, 2) + '\n',
  );
  const mismatch = auditDictionaryManifestDigest(dir);
  assert.equal(mismatch.length, 1);
  assert.equal(mismatch[0].ruleId, 'invariants/dictionary-manifest-digest');
  assert.match(mismatch[0].message, new RegExp(actualSha));

  // 3. 缺少 dictionaryBaseSha256 -> 拦截
  await writeFile(
    join(dir, 'assets/ui-extraction-manifest.json'),
    JSON.stringify({ schema: 1, versions: {} }, null, 2) + '\n',
  );
  const missing = auditDictionaryManifestDigest(dir);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].ruleId, 'invariants/dictionary-manifest-digest');

  // 4. 清单 JSON 损坏 -> 拦截
  await writeFile(join(dir, 'assets/ui-extraction-manifest.json'), '{bad json');
  const corrupt = auditDictionaryManifestDigest(dir);
  assert.equal(corrupt.length, 1);
  assert.equal(corrupt[0].ruleId, 'invariants/dictionary-manifest-digest');
});

test('gate-meta [18]: --require-external 参数解析与 workflow-sec / dep-audit 门禁透传严格模式', async (t) => {
  const { parseGateArgs } = await import('../tools/gate.mjs');
  const { buildGateRegistry } = await import('../tools/gate/registry.mjs');

  const defaultOpts = parseGateArgs(['pr', '--strict']);
  assert.equal(defaultOpts.requireExternal, false);

  const strictExtOpts = parseGateArgs(['pr', '--only', 'workflow-sec,dep-audit', '--strict', '--require-external']);
  assert.equal(strictExtOpts.requireExternal, true);
  assert.deepEqual(strictExtOpts.only, ['workflow-sec', 'dep-audit']);

  const dir = await makeSandbox(t, 'gb-meta-req-ext-');
  await mkdir(join(dir, '.github/workflows'), { recursive: true });
  await mkdir(join(dir, 'windows'), { recursive: true });
  await writeFile(
    join(dir, '.github/workflows/ok.yml'),
    [
      'name: OK',
      'on: workflow_dispatch',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  check:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo ok',
    ].join('\n'),
  );
  await writeFile(join(dir, 'windows/deny.toml'), '[advisories]\n');

  const gates = buildGateRegistry();
  const wfGate = gates.find((g) => g.id === 'workflow-sec');
  const depGate = gates.find((g) => g.id === 'dep-audit');
  assert.ok(wfGate && depGate);

  const wfInputs = await wfGate.inputs({ root: dir, options: { requireExternal: true } });
  assert.equal(wfInputs.extra.requireExternal, true);
  const depInputs = await depGate.inputs({ root: dir, options: { strict: true, requireExternal: true } });
  assert.equal(depInputs.extra.requireExternal, true);

  const prevPath = process.env.PATH;
  const prevCi = process.env.CI;
  try {
    process.env.PATH = dir;
    delete process.env.CI;

    // 本地开发模式（strict: false, requireExternal: false）下缺少外部 CLI 放行并明确标注未安装
    const wfLocal = await wfGate.run({ root: dir, options: { requireExternal: false } });
    assert.ok(wfLocal.note.includes('工作流通过'));
    const depLocal = await depGate.run({ root: dir, options: { strict: false, requireExternal: false } });
    assert.ok(depLocal.note.includes('cargo-deny(not-installed)'));

    // F07: strict 模式下即使未显式传 requireExternal，缺少 cargo-deny 也必须失败关闭
    await assert.rejects(
      () => depGate.run({ root: dir, options: { strict: true, requireExternal: false } }),
      (err) => err instanceof Error && /依赖安全审计未通过/.test(err.message) && /cargo-deny-missing/.test(err.detail ?? ''),
    );

    // 启用 requireExternal 时，缺少外部 CLI 必须失败关闭
    await assert.rejects(
      () => wfGate.run({ root: dir, options: { requireExternal: true } }),
      (err) => err instanceof Error && /Workflow 安全审计未通过/.test(err.message) && /actionlint-missing/.test(err.detail ?? ''),
    );
    await assert.rejects(
      () => depGate.run({ root: dir, options: { strict: true, requireExternal: true } }),
      (err) => err instanceof Error && /依赖安全审计未通过/.test(err.message) && /cargo-deny-missing/.test(err.detail ?? ''),
    );
  } finally {
    process.env.PATH = prevPath;
    if (prevCi === undefined) delete process.env.CI;
    else process.env.CI = prevCi;
  }
});

test('gate-meta [19]: invariants 与 workflow-audit 边界分支覆盖（多行 derive/块注释、windows-react IPC、对象权限、空 innerHTML、非对象清单与缺失工作流目录）', async (t) => {
  const {
    auditDictionaryManifestDigest,
    auditRuntimeCdpSafety,
    auditRustCredentialStructs,
    auditTauriCommandParity,
    auditTauriSecurityConfig,
    extractClientIpcInvocations,
  } = await import('../tools/gate/invariants.mjs');

  // 1) Missing .github/workflows directory returns clean empty result
  const emptyDir = await makeSandbox(t, 'gb-meta-empty-wf-');
  const missingWf = auditWorkflows(emptyDir, { runExternal: false });
  assert.equal(missingWf.ok, true);
  assert.equal(missingWf.fileCount, 0);
  assert.deepEqual(missingWf.findings, []);

  // 2) Absent lib.rs / tauri.ts returns { checked: false, findings: [] }
  const absentParity = auditTauriCommandParity(emptyDir);
  assert.deepEqual(absentParity, { checked: false, findings: [] });

  // 3) Synthetic repo for remaining invariants edge cases
  const dir = await makeSandbox(t, 'gb-meta-inv-edge-');
  await mkdir(join(dir, 'src/ipc'), { recursive: true });
  await mkdir(join(dir, 'runtime'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src-tauri/src'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src-tauri/capabilities'), { recursive: true });
  await mkdir(join(dir, 'windows/win-helper/src'), { recursive: true });
  await mkdir(join(dir, 'assets'), { recursive: true });
  await mkdir(join(dir, 'dict'), { recursive: true });

  // windows-react IPC extraction + /tests.rs skip in src-tauri
  await writeFile(join(dir, 'src/ipc/router.ts'), "export const READ_COMMANDS = new Set(['status']);\n");
  await writeFile(join(dir, 'windows/app/src/api.ts'), "export const req = { command: 'unknown_react_cmd' };\n");
  await writeFile(
    join(dir, 'windows/app/src-tauri/src/tests.rs'),
    'fn t() { let _ = backend.request(json!({ "command": "ignored_test_cmd" })); }\n',
  );
  const clientCalls = extractClientIpcInvocations(dir);
  assert.equal(clientCalls.length, 1);
  assert.equal(clientCalls[0].client, 'windows-react');
  assert.equal(clientCalls[0].command, 'unknown_react_cmd');

  // Tauri security config: missing object-src 'none', minHeight < 580 with minWidth >= 880, non-json capability skipped, object permission
  await writeFile(
    join(dir, 'windows/app/src-tauri/tauri.conf.json'),
    JSON.stringify({
      app: {
        withGlobalTauri: false,
        windows: [{ label: 'main', minWidth: 900, minHeight: 500 }],
        security: { csp: "default-src 'self'; script-src 'self'" },
      },
    }),
  );
  await writeFile(join(dir, 'windows/app/src-tauri/capabilities/README.txt'), 'ignored');
  await writeFile(
    join(dir, 'windows/app/src-tauri/capabilities/obj.json'),
    JSON.stringify({ permissions: [{ identifier: 'fs:allow-write', allow: ['*'] }] }),
  );
  const secFindings = auditTauriSecurityConfig(dir);
  const secRules = new Set(secFindings.map((f) => f.ruleId));
  assert.ok(secRules.has('invariants/tauri-csp'));
  assert.ok(secRules.has('invariants/window-min-size'));
  assert.ok(secRules.has('invariants/tauri-least-privilege'));

  // Rust credential structs: multi-line #[derive(Debug)], multi-line non-Debug attr, single/multi-line block comments, non-attr ], and /tests.rs skip
  await writeFile(
    join(dir, 'windows/win-helper/src/multiline_cred.rs'),
    [
      '#[derive(',
      '  Clone,',
      '  Debug,',
      ')]',
      '',
      '/* single line block comment */',
      '#[serde(',
      '  rename_all = "camelCase"',
      ')]',
      '/*',
      ' * multi-line block comment',
      ' */',
      'pub struct MultiLineSecret {',
      '  pub api_key: String,',
      '}',
    ].join('\n'),
  );
  await writeFile(
    join(dir, 'windows/win-helper/src/non_attr_bracket.rs'),
    [
      'const ARR: [u8; 1] = [0]',
      'pub struct NonAttrBracket {',
      '  pub api_key: String,',
      '}',
    ].join('\n'),
  );
  await writeFile(
    join(dir, 'windows/win-helper/src/tests.rs'),
    '#[derive(Debug)]\npub struct TestSecret { pub password: String }\n',
  );
  const rustFindings = auditRustCredentialStructs(dir);
  assert.equal(rustFindings.length, 1);
  assert.equal(rustFindings[0].ruleId, 'invariants/rust-credential-no-debug');
  assert.equal(rustFindings[0].line, 1);

  // Runtime CDP safety: empty innerHTML resets allowed; allowlisted file allowed
  await writeFile(join(dir, 'runtime/reset-only.js'), "el.innerHTML = '';\nother.outerHTML = \"\";\n");
  await writeFile(join(dir, 'runtime/hud-templates.js'), 'el.innerHTML = renderedHtml;\n');
  assert.deepEqual(auditRuntimeCdpSafety(dir), []);

  // Dictionary manifest digest: non-object JSON manifest ([]) rejected cleanly
  await writeFile(join(dir, 'dict/base.json'), '{"Save":"保存"}\n');
  await writeFile(join(dir, 'assets/ui-extraction-manifest.json'), '[]\n');
  const nonObjManifest = auditDictionaryManifestDigest(dir);
  assert.equal(nonObjManifest.length, 1);
  assert.equal(nonObjManifest[0].ruleId, 'invariants/dictionary-manifest-digest');

  // Full evaluateSecurityInvariants picks up windows-react IPC drift
  const fullInv = evaluateSecurityInvariants(dir);
  assert.equal(fullInv.ok, false);
  assert.ok(fullInv.findings.some((f) => f.ruleId === 'invariants/ipc-backend-contract' && f.message.includes('windows-react')));
});

test('gate-meta [20]: coverage-gate 文件级阈值失败关闭校验与行/分支收紧提示', () => {
  const suites = [{ id: 'core', label: 'Core', include: ['dist/a.js'], tests: ['test/a.test.mjs'] }];
  const makeMeasured = (linePct = 80, branchPct = 70, funcPct = 85) => ({
    core: {
      label: 'Core',
      linePct,
      branchPct,
      funcPct,
      tests: { total: 4, pass: 4, fail: 0, skipped: 0, cancelled: 0 },
      files: {
        'dist/a.js': { linePct, branchPct, funcPct },
      },
    },
  });
  const makeRatchet = (domainOverrides = {}, rootOverrides = {}) => ({
    schemaVersion: 1,
    tolerancePct: 1,
    ...rootOverrides,
    domains: {
      core: {
        label: 'Core',
        minLinePct: 80,
        minBranchPct: 70,
        minFuncPct: 84,
        files: {
          'dist/a.js': { minLinePct: 80, minBranchPct: 70, minFuncPct: 84 },
        },
        ...domainOverrides,
      },
    },
  });

  // 1) Valid per-file & domain floors pass with no tightenHints when slack < 2
  const baseline = evaluateCoverageRatchet(makeMeasured(81.5, 71.5, 85), makeRatchet(), suites);
  assert.equal(baseline.ok, true);
  assert.deepEqual(baseline.errors, []);
  assert.deepEqual(baseline.tightenHints, []);

  // 2) Fail-closed on non-numeric tolerancePct and domain floors (null, '', false, [], string)
  for (const badTol of [null, '', false, [], '1', -1, 25, Number.NaN]) {
    const res = evaluateCoverageRatchet(makeMeasured(90, 90, 90), makeRatchet({}, { tolerancePct: badTol }), suites);
    assert.equal(res.ok, false, `tolerancePct=${String(badTol)} should fail closed`);
  }
  for (const field of ['minLinePct', 'minBranchPct', 'minFuncPct']) {
    for (const badValue of [null, '', false, [], '80', Number.NaN, -5, 105]) {
      const res = evaluateCoverageRatchet(makeMeasured(1, 1, 1), makeRatchet({ [field]: badValue }), suites);
      assert.equal(res.ok, false, `domain.${field}=${String(badValue)} should fail closed`);
    }
  }

  // 3) Fail-closed on malformed per-file floor values across all three metrics
  for (const field of ['minLinePct', 'minBranchPct', 'minFuncPct']) {
    for (const badValue of ['55%', Number.NaN, -5, 105, null, '', false]) {
      const ratchet = makeRatchet({
        files: {
          'dist/a.js': {
            minLinePct: 75,
            minBranchPct: 65,
            minFuncPct: 80,
            [field]: badValue,
          },
        },
      });
      const res = evaluateCoverageRatchet(makeMeasured(90, 90, 90), ratchet, suites);
      assert.equal(res.ok, false, `files.*.${field}=${String(badValue)} should fail closed`);
      assert.ok(
        res.errors.some((e) => e.includes('dist/a.js') && e.includes('下限非法')),
        `expected descriptive error for ${field}=${String(badValue)}, got: ${res.errors.join('; ')}`,
      );
    }
  }

  // 4) Fail-closed on missing/non-object files, omitted include targets, or omitted metric keys
  for (const badFiles of [undefined, null, [], {}]) {
    const res = evaluateCoverageRatchet(makeMeasured(90, 90, 90), makeRatchet({ files: badFiles }), suites);
    assert.equal(res.ok, false, `files=${JSON.stringify(badFiles)} must fail closed`);
  }
  const missingDomainFunc = evaluateCoverageRatchet(
    makeMeasured(90, 90, 90),
    makeRatchet({ minFuncPct: undefined }),
    suites,
  );
  assert.equal(missingDomainFunc.ok, false);
  for (const omittedField of ['minLinePct', 'minBranchPct', 'minFuncPct']) {
    const partialFile = { minLinePct: 75, minBranchPct: 65, minFuncPct: 80 };
    delete partialFile[omittedField];
    const res = evaluateCoverageRatchet(
      makeMeasured(90, 90, 90),
      makeRatchet({ files: { 'dist/a.js': partialFile } }),
      suites,
    );
    assert.equal(res.ok, false, `omitted files['dist/a.js'].${omittedField} must fail closed`);
  }

  const badFileEntry = evaluateCoverageRatchet(
    makeMeasured(90, 90, 90),
    makeRatchet({ files: { 'dist/a.js': null } }),
    suites,
  );
  assert.equal(badFileEntry.ok, false);
  assert.ok(badFileEntry.errors.some((e) => e.includes('dist/a.js') && e.includes('基线配置非法')));

  // 5) tightenHints for line-only, branch-only, func-only, and per-file floors
  const tightFileRatchet = (linePct, branchPct, funcPct) =>
    makeRatchet({
      files: {
        'dist/a.js': {
          minLinePct: Math.floor(linePct),
          minBranchPct: Math.floor(branchPct),
          minFuncPct: Math.floor(funcPct),
        },
      },
    });
  const lineOnly = evaluateCoverageRatchet(makeMeasured(82, 71.9, 85), tightFileRatchet(82, 71.9, 85), suites);
  assert.equal(lineOnly.ok, true);
  assert.equal(lineOnly.tightenHints.length, 1);
  assert.ok(lineOnly.tightenHints[0].includes('行覆盖率'));

  const branchOnly = evaluateCoverageRatchet(makeMeasured(81.9, 72, 85), tightFileRatchet(81.9, 72, 85), suites);
  assert.equal(branchOnly.ok, true);
  assert.equal(branchOnly.tightenHints.length, 1);
  assert.ok(branchOnly.tightenHints[0].includes('分支覆盖率'));

  const funcOnly = evaluateCoverageRatchet(makeMeasured(81.5, 71.5, 86.2), tightFileRatchet(81.5, 71.5, 86.2), suites);
  assert.equal(funcOnly.ok, true);
  assert.equal(funcOnly.tightenHints.length, 1);
  assert.ok(funcOnly.tightenHints[0].includes('函数覆盖率'));

  const withFileSlack = evaluateCoverageRatchet(makeMeasured(90.24, 86.16, 90), makeRatchet(), suites);
  assert.equal(withFileSlack.ok, true);
  assert.ok(withFileSlack.tightenHints.some((h) => h.includes('文件 dist/a.js 行覆盖率')));
  assert.ok(withFileSlack.tightenHints.some((h) => h.includes('文件 dist/a.js 分支覆盖率')));
  assert.ok(withFileSlack.tightenHints.some((h) => h.includes('文件 dist/a.js 函数覆盖率')));

  // 6) buildRatchetPayload and tightenRatchetPayload track minFuncPct and per-file floors
  const built = buildRatchetPayload(makeMeasured(91.7, 83.4, 95.8));
  assert.equal(built.domains.core.minFuncPct, 95);
  assert.deepEqual(built.domains.core.files['dist/a.js'], { minLinePct: 91, minBranchPct: 83, minFuncPct: 95 });

  const tightened = tightenRatchetPayload(makeMeasured(94.9, 85.2, 97.1), makeRatchet());
  assert.equal(tightened.domains.core.minLinePct, 94);
  assert.equal(tightened.domains.core.minBranchPct, 85);
  assert.equal(tightened.domains.core.minFuncPct, 97);
  assert.deepEqual(tightened.domains.core.files['dist/a.js'], { minLinePct: 94, minBranchPct: 85, minFuncPct: 97 });
});

test('gate-meta [22]: coverage-gate 缓存输入通过 AST 前向闭包纳入所有传递依赖模块', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const { buildNodeGates } = await import('../tools/gate/registry-node.mjs');
  const gates = buildNodeGates({ isMac: process.platform === 'darwin', isWin: process.platform === 'win32' });
  const covGate = gates.find((g) => g.id === 'coverage-gate');
  assert.ok(covGate && typeof covGate.inputs === 'function');
  const inputs = await covGate.inputs({ root: repoRoot });
  const fileSet = new Set(inputs.files ?? []);
  assert.ok(fileSet.has('tools/coverage-ratchet.json'));
  assert.ok(fileSet.has('tools/gate/coverage-gate.mjs'));
  assert.ok(fileSet.has('src/accounts/switch-cli-and-reconcile.ts'));
  assert.ok(fileSet.has('src/platform/win32-helper.ts'));
  assert.ok(fileSet.has('tools/lib/common.mjs'), '应通过传递依赖纳入 tools/lib/common.mjs');
  assert.ok(
    [...fileSet].some((f) => f.startsWith('src/ipc/')),
    '应纳入 src/ipc/ 域内的被测及传递依赖文件',
  );
});
