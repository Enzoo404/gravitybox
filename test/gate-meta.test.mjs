import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildRatchetFromMetrics, evaluateArchitectureGate, scanArchitectureMetrics } from '../tools/check-arch.mjs';
import { scanContentForPrivacy, shannonEntropy } from '../tools/check-privacy.mjs';
import { auditPackagedArtifact } from '../tools/gate/artifact-forensics.mjs';
import { computeGateInputHash, readGateCache, writeGateCache } from '../tools/gate/cache.mjs';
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
  await writeFile(join(dir, 'assets/i18n/en.json'), JSON.stringify({ 'app.hello': 'Hi {name}' }));
  await writeFile(join(dir, 'assets/i18n/zh-Hans.json'), JSON.stringify({ 'app.hello': '你好 {name}' }));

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
  await writeFile(join(dir, 'assets/i18n/zh-Hans.json'), JSON.stringify({ 'app.hello': '你好 {wrong}' }));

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
