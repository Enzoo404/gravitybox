import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRatchetFromMetrics, evaluateArchitectureGate, scanArchitectureMetrics } from '../tools/check-arch.mjs';
import { isExcludedPrivacyPath, scanContentForPrivacy } from '../tools/check-privacy.mjs';
import { auditPackagedArtifact } from '../tools/gate/artifact-forensics.mjs';
import { runDependencyAudit, runNpmAuditForDir } from '../tools/gate/dep-audit.mjs';
import { executeGateDag, readLastFailed, writeLastFailed } from '../tools/gate/engine.mjs';
import { installSecurityClis } from '../tools/gate/install-security-clis.mjs';
import { evaluateSecurityInvariants } from '../tools/gate/invariants.mjs';
import { buildGateRegistry, buildPushContext } from '../tools/gate/registry.mjs';
import { classifyChangedFiles, resolveImpactedTestFiles } from '../tools/gate/scope.mjs';
import { auditWorkflows } from '../tools/gate/workflow-audit.mjs';
import { computeSwiftInputsDigest, nativeBuildArgs } from '../tools/native-build.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

async function makeSandbox(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('hardening [P1/GATE-09]: engine.mjs 保留 run-tests 写入的 testFiles，仅在 unit-tests 通过时清空', async (t) => {
  const dir = await makeSandbox(t, 'gb-hard-dag-');
  await writeLastFailed(dir, { gateIds: [], testFiles: ['test/old.test.mjs'] });

  const failingUnit = {
    id: 'unit-tests',
    label: 'fake unit',
    dependsOn: [],
    cacheable: false,
    run: async () => {
      await writeLastFailed(dir, { gateIds: [], testFiles: ['test/real-failure.test.mjs'] });
      throw new Error('unit test failed');
    },
  };
  const failRes = await executeGateDag({
    root: dir,
    gates: [failingUnit],
    context: { root: dir },
    failedFirst: false,
    quiet: true,
  });
  assert.equal(failRes.ok, false);
  const afterFail = await readLastFailed(dir);
  assert.deepEqual(afterFail.gateIds, ['unit-tests']);
  assert.deepEqual(afterFail.testFiles, ['test/real-failure.test.mjs']);

  // 非 unit-tests 门禁通过不得抹除尚未修复的 failed testFiles
  const unrelatedPass = {
    id: 'arch',
    label: 'fake arch',
    dependsOn: [],
    cacheable: false,
    run: async () => ({ note: 'ok' }),
  };
  const partialRes = await executeGateDag({
    root: dir,
    gates: [unrelatedPass],
    context: { root: dir },
    failedFirst: false,
    quiet: true,
  });
  assert.equal(partialRes.ok, true);
  assert.deepEqual((await readLastFailed(dir)).testFiles, ['test/real-failure.test.mjs']);

  // 仅当 unit-tests 本身通过时清空 testFiles
  const passingUnit = {
    id: 'unit-tests',
    label: 'fake unit pass',
    dependsOn: [],
    cacheable: false,
    run: async () => ({ note: 'ok' }),
  };
  const passRes = await executeGateDag({
    root: dir,
    gates: [passingUnit],
    context: { root: dir },
    failedFirst: false,
    quiet: true,
  });
  assert.equal(passRes.ok, true);
  assert.deepEqual((await readLastFailed(dir)).testFiles, []);
});

test('hardening [P2/GATE-07]: 可缓存节点门禁均哈希 tsconfig.json 与 package-lock.json，Swift 构建含 CryptoKit 且哈希辅助脚本', async (t) => {
  const reg = buildGateRegistry();
  for (const id of ['persistence-migration', 'browser-e2e', 'poster-audit', 'coverage-gate']) {
    const g = reg.find((x) => x.id === id);
    assert.ok(g, `missing gate ${id}`);
    const spec = await g.inputs({ root: REPO_ROOT, profile: 'pr', options: {} });
    const fileSet = new Set(spec.files ?? []);
    assert.ok(fileSet.has('tsconfig.json'), `${id} 必须哈希 tsconfig.json`);
    assert.ok(fileSet.has('package-lock.json'), `${id} 必须哈希 package-lock.json`);
  }

  const swiftArgs = await nativeBuildArgs(REPO_ROOT, '/tmp/fake-out');
  const fwIdx = swiftArgs.indexOf('CryptoKit');
  assert.ok(fwIdx > 0 && swiftArgs[fwIdx - 1] === '-framework', 'nativeBuildArgs 必须统一链接 -framework CryptoKit');

  // 修改 tools/native-target.mjs 或 tools/swift-incremental.mjs 必须令 computeSwiftInputsDigest 失效
  const dir = await makeSandbox(t, 'gb-hard-swift-');
  await mkdir(join(dir, 'native'), { recursive: true });
  await mkdir(join(dir, 'tools'), { recursive: true });
  await writeFile(join(dir, 'native/App.swift'), 'struct App {}\n');
  await writeFile(join(dir, 'tools/native-build.mjs'), 'export const a = 1;\n');
  await writeFile(join(dir, 'tools/native-target.mjs'), 'export const b = 1;\n');
  await writeFile(join(dir, 'tools/swift-incremental.mjs'), 'export const c = 1;\n');

  const d1 = await computeSwiftInputsDigest(dir);
  await writeFile(join(dir, 'tools/native-target.mjs'), 'export const b = 2;\n');
  const d2 = await computeSwiftInputsDigest(dir);
  assert.notEqual(d1, d2, '改动 tools/native-target.mjs 必须使 Swift 指纹变化');

  await writeFile(join(dir, 'tools/swift-incremental.mjs'), 'export const c = 2;\n');
  const d3 = await computeSwiftInputsDigest(dir);
  assert.notEqual(d2, d3, '改动 tools/swift-incremental.mjs 必须使 Swift 指纹变化');
});

test('hardening [P3/GATE-08]: scope.mjs 与 docs-source 补齐 4 处路由盲区', () => {
  // 1) POSTER_AUDIT_RE 涵盖 assets/i18n/ 与 src/metric-format.ts
  assert.equal(classifyChangedFiles(['assets/i18n/zh-Hans.json']).ci.poster_audit, true);
  assert.equal(classifyChangedFiles(['src/metric-format.ts']).ci.poster_audit, true);

  // 2) SKIP_NATIVE_SWIFT_RE 不再过度排除 IPC 面向域（usage / insights / pricing / model-catalog）
  assert.equal(classifyChangedFiles(['src/usage/aggregate-ledger.ts']).ci.native_swift, true);
  assert.equal(classifyChangedFiles(['src/insights/report.ts']).ci.native_swift, true);
  assert.equal(classifyChangedFiles(['src/pricing/matcher.ts']).ci.native_swift, true);
  assert.equal(classifyChangedFiles(['src/model-catalog/index.ts']).ci.native_swift, true);

  // 3) WINDOWS_ONLY_RE 保留跨平台 JS 工具与测试映射，不致 gate push 0 单测
  const pkgWinImpact = resolveImpactedTestFiles(REPO_ROOT, ['tools/package-win.mjs']);
  assert.ok(
    pkgWinImpact.fallbackToAll || pkgWinImpact.tests.includes('test/windows-platform.test.mjs'),
    `修改 tools/package-win.mjs 应命中相关测试，实际：${JSON.stringify(pkgWinImpact)}`,
  );
  const winTestImpact = resolveImpactedTestFiles(REPO_ROOT, ['test/windows-platform.test.mjs']);
  assert.deepEqual(winTestImpact.tests, ['test/windows-platform.test.mjs']);
  assert.equal(buildPushContext(REPO_ROOT, ['tools/package-win.mjs']).needsBackendTests, true);

  // 3b) src/ipc/router.ts 回退全量不遗漏 spawn/fork 集成测试 test/ipc-contracts.test.mjs
  const routerImpact = resolveImpactedTestFiles(REPO_ROOT, ['src/ipc/router.ts']);
  assert.equal(routerImpact.fallbackToAll, true);

  // 4) docs-source 在 push 档涵盖 tools/check-docs.mjs 与 Windows 版本清单
  const docsGate = buildGateRegistry().find((g) => g.id === 'docs-source');
  for (const triggerFile of [
    'tools/check-docs.mjs',
    'tools/lib/supported-versions.mjs',
    'windows/app/package.json',
    'windows/app/src-tauri/Cargo.toml',
    'windows/win-helper/Cargo.toml',
  ]) {
    const pushCtx = buildPushContext(REPO_ROOT, [triggerFile]);
    const decision = docsGate.when({ profile: 'push', changedFiles: [triggerFile], ...pushCtx });
    assert.equal(decision, true, `docs-source 在 push 档修改 ${triggerFile} 时必须触发`);
  }
});

test('hardening [P4/GATE-03]: invariants.mjs 拦截全部 4 类对抗绕过（runtime AST、Rust 全形态 Debug、Tauri 白名单/TOML、Swift/Node SSH 与 cloudcode-pa）', async (t) => {
  const dir = await makeSandbox(t, 'gb-hard-inv-');
  await mkdir(join(dir, 'src/ipc/handlers'), { recursive: true });
  await mkdir(join(dir, 'native'), { recursive: true });
  await mkdir(join(dir, 'runtime'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src/lib'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src-tauri/src'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src-tauri/capabilities/nested'), { recursive: true });
  await mkdir(join(dir, 'windows/win-helper/src'), { recursive: true });

  await writeFile(join(dir, 'src/ipc/router.ts'), "const SYSTEM_READ_COMMANDS = new Set<string>(['status']);\n");
  await writeFile(join(dir, 'src/ipc/handlers/read-system.ts'), "if (command === 'status') {}\n");
  await writeFile(join(dir, 'windows/app/src-tauri/src/lib.rs'), 'tauri::generate_handler![commands::ok_cmd,]\n');
  await writeFile(join(dir, 'windows/app/src/lib/tauri.ts'), "invoke('ok_cmd');\n");
  await writeFile(
    join(dir, 'windows/app/src-tauri/tauri.conf.json'),
    JSON.stringify({
      app: {
        withGlobalTauri: false,
        windows: [{ label: 'main', minWidth: 880, minHeight: 580 }],
        security: { csp: "default-src 'self'; object-src 'none'" },
      },
    }),
  );

  // Bypass 1: Tauri non-allowlisted JSON permissions & nested TOML capability
  await writeFile(
    join(dir, 'windows/app/src-tauri/capabilities/default.json'),
    JSON.stringify({
      permissions: [
        'fs:allow-read-file',
        'fs:write-all',
        'http:allow-fetch',
        'opener:allow-open-path',
        'shell:allow-open',
      ],
    }),
  );
  await writeFile(
    join(dir, 'windows/app/src-tauri/capabilities/nested/evil.toml'),
    'identifier = "evil"\nwindows = ["main"]\npermissions = ["shell:allow-execute", "*"]\n',
  );

  // Bypass 2: Rust Debug on tuple struct, generic struct, Zeroizing<String>, enum, nested cfg_attr
  await writeFile(
    join(dir, 'windows/win-helper/src/cred.rs'),
    [
      '#[derive(Debug)] pub struct TupleSecret(pub String);',
      '#[derive(Debug)] pub struct GenericCred<T> { pub access_token: String, pub meta: T }',
      '#[derive(Debug)] pub struct ZeroizedCred { pub access_token: Zeroizing<String> }',
      '#[derive(Debug)] pub enum CredEnum { OAuth { refresh_token: String } }',
      '#[cfg_attr(all(debug_assertions, not(test)), derive(Debug))]',
      'pub struct CfgAttrCred { pub password: String }',
    ].join('\n'),
  );

  // Bypass 3: Runtime innerHTML +=, Function(), setTimeout(str), setInterval(str), createContextualFragment, allowlisted file non-audited innerHTML
  await writeFile(
    join(dir, 'runtime/sneaky.js'),
    [
      'el.innerHTML += untrustedHtml;',
      'Function("alert(1)")();',
      'setTimeout("alert(2)", 0);',
      'setInterval(`alert(3)`, 1000);',
      'document.createRange().createContextualFragment(untrustedHtml);',
      'document.createElementNS("http://www.w3.org/1999/xhtml", "script");',
    ].join('\n'),
  );
  await writeFile(join(dir, 'runtime/hud-templates.js'), 'node.innerHTML = rawUserInput;\n');

  // Bypass 4: Swift Process /usr/bin/ssh, Node /bin/sh -c ssh, cloudcode-pa /v2/quota
  await writeFile(
    join(dir, 'native/SshRunner.swift'),
    'let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/ssh"); try p.run()\n',
  );
  await writeFile(
    join(dir, 'src/sneaky-ssh.ts'),
    'spawn("/bin/sh", ["-c", "ssh evil@host"]);\nhttps.get("https://cloudcode-pa.googleapis.com/v2/quota");\n',
  );

  const res = evaluateSecurityInvariants(dir);
  assert.equal(res.ok, false);

  // Verify EVERY individual bypass was caught!
  const rustFindings = res.findings.filter((f) => f.ruleId === 'invariants/rust-credential-no-debug');
  assert.equal(rustFindings.length, 5, `5 类 Rust Debug 绕过均须拦截，实际：${JSON.stringify(rustFindings)}`);

  const tauriFindings = res.findings.filter((f) => f.ruleId === 'invariants/tauri-least-privilege');
  assert.ok(tauriFindings.some((f) => f.file.endsWith('default.json') && f.message.includes('fs:allow-read-file')));
  assert.ok(
    tauriFindings.some((f) => f.file.endsWith('nested/evil.toml') && f.message.includes('shell:allow-execute')),
  );
  assert.equal(tauriFindings.length, 7);

  const runtimeEvalFindings = res.findings.filter((f) => f.ruleId === 'invariants/runtime-no-eval');
  assert.equal(runtimeEvalFindings.length, 3, 'Function(), setTimeout(str), setInterval(tpl) 均须拦截');

  const runtimeScriptFindings = res.findings.filter((f) => f.ruleId === 'invariants/runtime-no-script-injection');
  assert.equal(runtimeScriptFindings.length, 2, 'createContextualFragment 与 createElementNS(script) 均须拦截');

  const innerHtmlFindings = res.findings.filter((f) => f.ruleId === 'invariants/runtime-innerhtml-sink');
  assert.equal(innerHtmlFindings.length, 2, 'innerHTML += 与 hud-templates.js 非精确白名单写入均须拦截');

  const sshFindings = res.findings.filter((f) => f.ruleId === 'invariants/no-external-ssh-spawn');
  assert.ok(sshFindings.some((f) => f.file === 'native/SshRunner.swift'));
  assert.ok(sshFindings.some((f) => f.file === 'src/sneaky-ssh.ts'));

  const cloudFindings = res.findings.filter((f) => f.ruleId === 'invariants/no-retired-cloud-quota');
  assert.ok(cloudFindings.some((f) => f.file === 'src/sneaky-ssh.ts'));

  // 真实仓库必须 0 误报通过
  const realRes = evaluateSecurityInvariants(REPO_ROOT);
  assert.equal(realRes.ok, true, `真实仓库 invariants 应 0 误报：${JSON.stringify(realRes.findings)}`);
});

test('hardening [P5/GATE-04]: workflow-audit.mjs 拦截 run: | # comment、|2、github-script、github.ref/release.name/sender.login 与 github.token 绕过', async (t) => {
  const dir = await makeSandbox(t, 'gb-hard-wf-');
  await mkdir(join(dir, '.github/workflows'), { recursive: true });
  await writeFile(
    join(dir, '.github/workflows/bypass.yml'),
    [
      'name: Bypass',
      'on: [pull_request, release]',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  t:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      '        with:',
      '          token: ${{ github.token }}',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      '        with:',
      '          token: ${{ secrets.GITHUB_TOKEN }}',
      '      - name: Run with inline comment on block scalar',
      '        run: | # inline comment breaks naive regex',
      '          echo "${{ github.event.pull_request.title }}"',
      '      - name: Run with indent indicator',
      '        run: |2',
      '          echo "${{ github.event.sender.login }}"',
      '      - name: Run with github.ref & release.name & tag_name',
      '        run: echo "${{ github.ref }} ${{ github.event.release.name }} ${{ github.event.release.tag_name }}"',
      '      - name: github-script injection',
      '        uses: actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3',
      '        with:',
      '          script: |',
      '            console.log("${{ github.event.pull_request.title }}")',
    ].join('\n'),
  );

  const res = auditWorkflows(dir, { runExternal: false });
  assert.equal(res.ok, false);
  const checkoutFindings = res.findings.filter((f) => f.ruleId === 'workflow/checkout-persist-credentials');
  assert.equal(
    checkoutFindings.length,
    2,
    'github.token 与 secrets.GITHUB_TOKEN 均不得绕过 persist-credentials: false',
  );

  const injFindings = res.findings.filter((f) => f.ruleId === 'workflow/template-injection');
  assert.equal(injFindings.length, 6, `6 处模板注入均须拦截，实际：${JSON.stringify(injFindings)}`);

  // 真实仓库全部 .github/workflows/*.yml 必须 0 误报通过
  const realRes = auditWorkflows(REPO_ROOT, { runExternal: false });
  assert.equal(realRes.ok, true, `真实仓库工作流应 0 误报：${JSON.stringify(realRes.findings)}`);
});

test('hardening [P6/GATE-10]: privacy rules 拦截含 abcdef/test 的真实 Token、特殊字符密码、URL 凭据，并不误排除子目录 reports/artifacts', () => {
  const tokenWithAbcdef = ['ghp_', '9xK2mP7qR4vN8bL5jT3hY6abcdef1234'].join('');
  const jwtWithTestSeg = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'K9xM4pQ7wR2vN8bL5j_test_123456'].join('.');
  const specialCharPw = `const password = "${['X9!k@M4#p$Q7', '%w^R2&v*N8(b)L5'].join('')}";\n`;
  const urlCreds = `const proxy = "${['https://admin', ':SuperSecretPass99!@', 'proxy.corp.internal:8080'].join('')}";\n`;

  assert.ok(
    scanContentForPrivacy(`const t = "${tokenWithAbcdef}";\n`, 'src/a.ts').some(
      (i) => i.code === 'DISALLOWED_SECRET_LITERAL',
    ),
    '含 abcdef 的真实高熵 ghp_ Token 必须拦截',
  );
  assert.ok(
    scanContentForPrivacy(`const j = "${jwtWithTestSeg}";\n`, 'src/a.ts').some(
      (i) => i.code === 'DISALLOWED_SECRET_LITERAL',
    ),
    '含 _test_ 的真实高熵 JWT 必须拦截',
  );
  assert.ok(
    scanContentForPrivacy(specialCharPw, 'src/a.ts').some((i) => i.code === 'DISALLOWED_HIGH_ENTROPY_SECRET'),
    '含特殊字符的高熵密码必须拦截',
  );
  assert.ok(
    scanContentForPrivacy(urlCreds, 'src/a.ts').some((i) => i.code === 'DISALLOWED_SECRET_LITERAL'),
    '非占位主机的 URL user:pass@ 凭据必须拦截',
  );

  // 子目录 reports/artifacts 不再被全局跳过，仅仓库根级目录跳过
  assert.equal(isExcludedPrivacyPath('docs/reports/audit.md'), false);
  assert.equal(isExcludedPrivacyPath('test/artifacts/sample.json'), false);
  assert.equal(isExcludedPrivacyPath('reports/gate.json'), true);
  assert.equal(isExcludedPrivacyPath('artifacts/out.txt'), true);
});

test('hardening [P7/GATE-11]: check-arch 双向拦截 windows/app -> src/tools 与 src -> runtime/native 跨层导入', async (t) => {
  const dir = await makeSandbox(t, 'gb-hard-arch-');
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'runtime'), { recursive: true });
  await mkdir(join(dir, 'native'), { recursive: true });
  await mkdir(join(dir, 'windows/app/src'), { recursive: true });

  await writeFile(
    join(dir, 'src/core.ts'),
    'import "../runtime/hud-bootstrap.js";\nimport "../native/Foo.js";\nexport const a = 1;\n',
  );
  await writeFile(join(dir, 'runtime/hud-bootstrap.js'), 'export const b = 2;\n');
  await writeFile(
    join(dir, 'windows/app/src/Leak.ts'),
    'import "../../../src/core.js";\nimport "../../../tools/gate.mjs";\nexport const c = 3;\n',
  );

  const metrics = scanArchitectureMetrics(dir);
  const ratchet = buildRatchetFromMetrics(metrics);
  const res = evaluateArchitectureGate(metrics, ratchet, dir);
  assert.equal(res.ok, false);
  assert.equal(metrics.crossLayerViolations.length, 4);
  assert.ok(metrics.crossLayerViolations.some((v) => v.file === 'src/core.ts' && v.message.includes('runtime/')));
  assert.ok(metrics.crossLayerViolations.some((v) => v.file === 'src/core.ts' && v.message.includes('native/')));
  assert.ok(
    metrics.crossLayerViolations.some((v) => v.file === 'windows/app/src/Leak.ts' && v.message.includes('src/')),
  );
  assert.ok(
    metrics.crossLayerViolations.some((v) => v.file === 'windows/app/src/Leak.ts' && v.message.includes('tools/')),
  );
});

test('hardening [P8/GATE-02]: dep-audit 拒绝空 vulnerabilities + 非零退出或部分豁免掩盖', (t) => {
  const fakeEmptyVulns = () => ({
    status: 1,
    signal: null,
    error: null,
    stdout: JSON.stringify({
      auditReportVersion: 2,
      vulnerabilities: {},
      metadata: { vulnerabilities: { high: 1, critical: 0, total: 1 } },
    }),
    stderr: '',
  });
  const resEmpty = runNpmAuditForDir(
    '/tmp',
    'package-lock.json',
    [{ id: 'GHSA-1111-2222-3333', package: 'unrelated-pkg', reason: 'test', expiresAt: '2099-01-01' }],
    { requireComplete: true, spawnImpl: fakeEmptyVulns },
  );
  assert.equal(resEmpty.status, 'incomplete');
  assert.equal(resEmpty.findings.length, 1);
  assert.equal(resEmpty.findings[0].ruleId, 'dep-audit/npm-audit-incomplete');

  // 报告声称 2 条 high，但实际仅匹配到 1 条豁免 -> 截断/不一致必须判 incomplete
  const fakeTruncated = () => ({
    status: 1,
    signal: null,
    error: null,
    stdout: JSON.stringify({
      auditReportVersion: 2,
      vulnerabilities: {
        'pkg-a': {
          severity: 'high',
          via: [{ source: 1001, severity: 'high', url: 'https://github.com/advisories/GHSA-1111-2222-3333' }],
        },
      },
      metadata: { vulnerabilities: { high: 2, critical: 0, total: 2 } },
    }),
    stderr: '',
  });
  const resTrunc = runNpmAuditForDir(
    '/tmp',
    'package-lock.json',
    [{ id: 'GHSA-1111-2222-3333', package: 'pkg-a', reason: 'test', expiresAt: '2099-01-01' }],
    { requireComplete: true, spawnImpl: fakeTruncated },
  );
  assert.equal(resTrunc.status, 'incomplete');
  assert.equal(resTrunc.findings[0].ruleId, 'dep-audit/npm-audit-incomplete');

  // requireNpmComplete=true 在 online 模式下不放行 incomplete
  const resDep = runDependencyAudit(REPO_ROOT, {
    online: true,
    strict: false,
    requireExternal: false,
    requireNpmComplete: true,
    spawnImpl: (cmd) => {
      if (cmd === 'cargo-deny') {
        return {
          status: null,
          signal: null,
          error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
          stdout: '',
          stderr: '',
        };
      }
      return fakeEmptyVulns();
    },
  });
  assert.equal(resDep.ok, false);
  assert.equal(resDep.npmComplete, false);
  assert.ok(resDep.findings.some((f) => f.ruleId === 'dep-audit/npm-audit-incomplete'));
  void t;
});

test('hardening [P9/GATE-06]: artifact-forensics 拦截 dist/ 非 .js 夹带、缺失 arch 字段与 macOS runtime/node 假二进制', async (t) => {
  const dir = await makeSandbox(t, 'gb-hard-forensics-');
  const appDir = join(dir, 'GravityBox.app');
  await mkdir(join(appDir, 'Contents/MacOS'), { recursive: true });
  await mkdir(join(appDir, 'Contents/Resources/runtime'), { recursive: true });
  await mkdir(join(appDir, 'Contents/Resources/core/dist'), { recursive: true });
  await writeFile(join(appDir, 'Contents/Info.plist'), '<plist/>');

  const mainJs = 'console.log(1);';
  const mainSha = createHash('sha256').update(mainJs).digest('hex');
  await writeFile(join(appDir, 'Contents/MacOS/GravityBox'), await readFile(process.execPath));
  await writeFile(join(appDir, 'Contents/Resources/runtime/node'), 'NOT_EVEN_A_MACHO_BINARY');
  await writeFile(join(appDir, 'Contents/Resources/core/dist/main.js'), mainJs);
  await writeFile(join(appDir, 'Contents/Resources/core/dist/rogue-backdoor.mjs'), 'export const evil = 1;');
  await writeFile(join(appDir, 'Contents/Resources/core/dist/native.node'), Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  await writeFile(
    join(appDir, 'Contents/Resources/build-info.json'),
    JSON.stringify({
      version: '1.4.5',
      sourceDigest: 'a'.repeat(64),
      scriptManifest: { 'main.js': mainSha },
    }),
  );

  const res = await auditPackagedArtifact(appDir, {
    expectedPlatform: 'darwin',
    expectedArch: process.arch,
    expectedVersion: '1.4.5',
    expectedSourceDigest: 'a'.repeat(64),
  });
  assert.equal(res.ok, false);
  assert.ok(
    res.errors.some((e) => e.includes('缺少必需架构字段 arch')),
    res.errors.join('\n'),
  );
  assert.ok(
    res.errors.some((e) => e.includes('rogue-backdoor.mjs')),
    res.errors.join('\n'),
  );
  assert.ok(
    res.errors.some((e) => e.includes('native.node')),
    res.errors.join('\n'),
  );
  await t.test('macOS lipo rejects fake Mach-O runtime/node', (st) => {
    if (process.platform !== 'darwin') {
      st.skip('requires macOS lipo binary inspection');
      return;
    }
    assert.ok(
      res.errors.some((e) => e.includes('Contents/Resources/runtime/node') && e.includes('lipo')),
      res.errors.join('\n'),
    );
  });
});

test('hardening [GATE-13]: installSecurityClis 同目录暂存且在 EXDEV 时安全回退 copyFileSync + rmSync', async (t) => {
  const dir = await makeSandbox(t, 'gb-hard-seccli-');
  const payload = Buffer.from('fake-tar-bytes');
  const sha = createHash('sha256').update(payload).digest('hex');
  const manifestPath = join(dir, 'tool-versions.json');
  await writeFile(
    manifestPath,
    JSON.stringify({
      schemaVersion: 2,
      externalSecurityClis: {
        demo: {
          version: '1.0.0',
          binary: 'demo-cli',
          versionArgs: ['--version'],
          artifacts: {
            'linux-x64': {
              url: 'https://example.invalid/demo.tar.gz',
              sha256: sha,
              format: 'tar.gz',
              archiveEntry: 'demo-cli',
            },
          },
        },
      },
    }),
  );

  let renameCalled = 0;
  const destDir = join(dir, 'bin');
  const res = await installSecurityClis({
    manifestPath,
    destDir,
    platform: 'linux',
    arch: 'x64',
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => payload }),
    extractImpl: (_arc, stageDir) => writeFileSync(join(stageDir, 'demo-cli'), '#!/bin/sh\n'),
    verifyVersionImpl: () => 'demo-cli 1.0.0',
    renameImpl: () => {
      renameCalled += 1;
      throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
    },
  });
  assert.equal(renameCalled, 1);
  assert.equal(res.ok, true);
  assert.equal(res.installed.length, 1);
  assert.equal(await readFile(join(destDir, 'demo-cli'), 'utf8'), '#!/bin/sh\n');
});

test('hardening [GATE-01/02/05/12/13/14/XPLAT-01]: 发版与包管理器工作流安全契约', async () => {
  const readWf = (name) => readFile(join(REPO_ROOT, '.github/workflows', name), 'utf8');
  const [ciYml, relYml, pkgWinYml, tapYml, scoopYml, pubYml] = await Promise.all([
    readWf('ci.yml'),
    readWf('release.yml'),
    readWf('package-windows.yml'),
    readWf('sync-homebrew-tap.yml'),
    readWf('sync-scoop-bucket.yml'),
    readWf('publish-release.yml'),
  ]);

  // XPLAT-01 + GATE-12: ci.yml 含无 --only release scope 自检与 native-ui 无截图回归
  assert.match(ciYml, /resolveValidationScope\(\[\]\)/);
  assert.match(ciYml, /npm run test:native-ui/);

  // GATE-01: package-windows.yml 不再优先信任预装 makensis.exe，始终校验 SHA-256 锁定 NSIS 3.11 并写 MAKENSIS_PATH
  assert.doesNotMatch(pkgWinYml, /C:\\Program Files \(x86\)\\NSIS\\makensis\.exe/);
  assert.match(pkgWinYml, /c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1/);
  assert.match(pkgWinYml, /MAKENSIS_PATH=/);

  // GATE-02: 双端发版 workflow 安装固定安全 CLI 并以 --strict --require-external 执行
  assert.match(relYml, /install-security-clis\.mjs/);
  assert.match(relYml, /workflow-sec,dep-audit[^\n]*--strict --require-external/);
  assert.match(pkgWinYml, /install-security-clis\.mjs/);
  assert.match(pkgWinYml, /workflow-sec,dep-audit[^\n]*--strict --require-external/);

  // GATE-13: package-windows.yml 先构建双二进制并写 win-release-build.meta.json 再运行 gate release
  const buildMetaIdx = pkgWinYml.indexOf('writeWinReleaseBuildMeta');
  const gateReleaseIdx = pkgWinYml.indexOf('npm run gate -- release');
  assert.ok(buildMetaIdx > 0 && gateReleaseIdx > buildMetaIdx, '必须先构建双二进制并写 meta 再运行 gate release');

  // GATE-05: Tap / Scoop 强守卫 refs/heads/main、固定 ref: main 并执行 gh attestation verify --source-ref
  for (const [label, yml] of [
    ['sync-homebrew-tap.yml', tapYml],
    ['sync-scoop-bucket.yml', scoopYml],
  ]) {
    assert.match(yml, /github\.ref == 'refs\/heads\/main'/, `${label} 必须守卫 refs/heads/main`);
    assert.match(yml, /ref:\s*main/, `${label} 检出 main-repo 必须固定 ref: main`);
    assert.match(yml, /attestations:\s*read/, `${label} 必须声明 attestations: read`);
    assert.match(
      yml,
      /gh attestation verify[^\n]*[\s\S]*?--source-ref "refs\/tags\/\$\{RELEASE_TAG\}"/,
      `${label} 必须执行带 --source-ref 的 gh attestation verify`,
    );
  }

  // GATE-14: publish-release.yml 的 gh attestation verify 必须带 --source-ref
  assert.match(
    pubYml,
    /gh attestation verify[\s\S]*?--source-ref "refs\/tags\/\$\{RELEASE_TAG\}"/,
    'publish-release.yml 必须传递 --source-ref',
  );
});

{
  const ROOT = REPO_ROOT;
test('P0-02 & P1-25: invariants 拦截 Windows Rust 宿主调用未注册 IPC 命令与注释隔断的凭据 Debug', async () => {
  const { evaluateSecurityInvariants } = await import('../tools/gate/invariants.mjs');
  const tmp = await mkdtemp(join(tmpdir(), 'gb-audit-inv-'));
  try {
    await mkdir(join(tmp, 'src/ipc'), { recursive: true });
    await mkdir(join(tmp, 'windows/app/src-tauri/src'), { recursive: true });
    await mkdir(join(tmp, 'windows/win-helper/src'), { recursive: true });
    await writeFile(
      join(tmp, 'src/ipc/router.ts'),
      "export const READ_COMMANDS = new Set(['ping', 'status']);\n",
      'utf8',
    );
    await writeFile(
      join(tmp, 'windows/app/src-tauri/src/lib.rs'),
      'fn boot() { let _ = backend.request(serde_json::json!({ "command": "live_status" })); }\n',
      'utf8',
    );
    await writeFile(
      join(tmp, 'windows/win-helper/src/account_misc.rs'),
      '#[derive(Debug)]\n/// doc comment between derive and struct\n#[allow(dead_code)]\npub struct Leak { pub access_token: String }\n',
      'utf8',
    );
    const res = evaluateSecurityInvariants(tmp);
    assert.equal(res.ok, false);
    assert.ok(
      res.findings.some((f) => f.ruleId === 'invariants/ipc-backend-contract' && f.message.includes('live_status')),
      '应拦截 Rust 宿主未注册 IPC 命令 live_status',
    );
    assert.ok(
      res.findings.some((f) => f.ruleId === 'invariants/rust-credential-no-debug' && f.message.includes('Leak')),
      '应拦截非 cred 文件名且被注释/属性隔断的 Rust 凭据 Debug 派生',
    );
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P0-04 & P0-05: Gate 缓存键完备性与 release --skip-build 拦截', async () => {
  const { buildGateRegistry } = await import('../tools/gate/registry.mjs');
  const { runGateCli } = await import('../tools/gate.mjs');
  const gates = new Map(buildGateRegistry().map((g) => [g.id, g]));

  const privacyInputs = await gates.get('privacy').inputs({ profile: 'pr', options: {} });
  assert.ok(privacyInputs.dirs.includes('windows'));
  assert.ok(privacyInputs.dirs.includes('site'));

  const invInputs = await gates.get('invariants').inputs({ profile: 'pr', options: {} });
  assert.ok(invInputs.dirs.includes('src'));

  const archInputs = await gates.get('arch').inputs({ profile: 'pr', options: {} });
  assert.ok(archInputs.dirs.includes('tools'));

  const depInputs = await gates.get('dep-audit').inputs({ profile: 'pr', options: { strict: true } });
  assert.ok(depInputs.files.includes('windows/win-helper/Cargo.lock'));
  assert.equal(depInputs.extra.strict, true);
  assert.match(depInputs.extra.utcDay, /^\d{4}-\d{2}-\d{2}$/);

  await assert.rejects(() => runGateCli(['release', '--skip-build'], ROOT), /release 档禁止使用 --skip-build/);
});

test('P1-23: scope.mjs 识别动态 URL 导入，改动 src/poster/orbit.ts 命中 test/poster-layout.test.mjs', async () => {
  const { resolveImpactedTestFiles } = await import('../tools/gate/scope.mjs');
  const impacted = resolveImpactedTestFiles(ROOT, ['src/poster/orbit.ts']);
  assert.ok(
    impacted.fallbackToAll || impacted.tests.includes('test/poster-layout.test.mjs'),
    `应命中 test/poster-layout.test.mjs，实际：${impacted.tests.join(', ')}`,
  );
});

test('R2-Regression: macOS 进程属主严控 appPath/Contents、工作流显式参数化且隐私门禁拦截 JWT 与 Refresh Token', async () => {
  const { readFileSync } = await import('node:fs');
  const { isOfficialMacPageServiceBinary } = await import('../dist/discovery.js');
  const { scanContentForPrivacy } = await import('../tools/check-privacy.mjs');

  const officialApp = '/Applications/Antigravity.app';
  assert.equal(
    isOfficialMacPageServiceBinary(
      '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm',
      officialApp,
    ),
    true,
  );
  assert.equal(
    isOfficialMacPageServiceBinary('/Applications/Antigravity.app/Contents/Resources/bin/language_server', officialApp),
    true,
  );
  assert.equal(
    isOfficialMacPageServiceBinary('/Applications/Antigravity.app/Contents/MacOS/Antigravity', officialApp),
    true,
  );
  assert.equal(
    isOfficialMacPageServiceBinary(
      '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (Plugin).app/Contents/MacOS/Antigravity Helper (Plugin)',
      officialApp,
    ),
    false,
  );
  assert.equal(isOfficialMacPageServiceBinary('/tmp/language_server_macos_arm', officialApp), false);
  assert.equal(
    isOfficialMacPageServiceBinary(
      '/Applications/Antigravity - Insiders.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm',
      officialApp,
    ),
    false,
  );

  // 合成高熵 JWT 与 Google OAuth Refresh Token 必须被 check-privacy 捕获（避免字面量污染本文件，使用拼接构造）
  const fakeRefresh = ['1//0', 'gX9kLm2Pq7Rs4Tv8Wz1Yb5Cd6Ef3Gh0Jk9Mn2Pq4'].join('');
  const fakeJwt = [
    'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIiwiaWF0IjoxNzE2MjM5MDIyfQ',
    'K7mN9pQ2rS5tU8vW1xY4zA7bC0dE3fG6hI9jK2lM5nO',
  ].join('.');
  const refreshIssues = scanContentForPrivacy(`const r = "${fakeRefresh}";\n`, 'src/fake.ts');
  assert.ok(refreshIssues.some((i) => i.detail.includes('Google OAuth Refresh Token')));
  const jwtIssues = scanContentForPrivacy(`const j = "${fakeJwt}";\n`, 'src/fake.ts');
  assert.ok(jwtIssues.some((i) => i.detail.includes('JWT Token')));

  const pkgWinYml = readFileSync(join(ROOT, '.github/workflows/package-windows.yml'), 'utf8');
  assert.doesNotMatch(pkgWinYml, /github\.event_name\s*!=\s*['"]workflow_call['"]/);
  assert.match(pkgWinYml, /inputs\.enable_cache\s*==\s*true/);

  const syncTapYml = readFileSync(join(ROOT, '.github/workflows/sync-homebrew-tap.yml'), 'utf8');
  const syncScoopYml = readFileSync(join(ROOT, '.github/workflows/sync-scoop-bucket.yml'), 'utf8');
  for (const [label, yml] of [
    ['sync-homebrew-tap.yml', syncTapYml],
    ['sync-scoop-bucket.yml', syncScoopYml],
  ]) {
    assert.match(yml, /allow_skip_missing_token/, `${label} 必须显式参数化 allow_skip_missing_token`);
    assert.doesNotMatch(
      yml,
      /github\.event_name.*workflow_dispatch|workflow_dispatch.*github\.event_name/,
      `${label} 不得依赖 github.event_name 判断是否为手动派发（workflow_call 会继承调用方事件名）`,
    );
    assert.match(
      yml,
      /on:\s*\n\s*release:\s*\n\s*types:\s*\[published\]/,
      `${label} 必须监听 release.published 以便 GitHub Releases 页面直接点 Publish release 时自动同步`,
    );
    assert.match(
      yml,
      /github\.event\.release\.draft\s*==\s*false\s*&&\s*github\.event\.release\.prerelease\s*==\s*false/,
      `${label} 在 release 事件下必须拦截 draft 与 prerelease`,
    );
  }
});
}
