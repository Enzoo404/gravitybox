import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDependencyAudit, runNpmAuditForDir } from '../tools/gate/dep-audit.mjs';
import { auditWorkflows } from '../tools/gate/workflow-audit.mjs';
import { installSecurityClis } from '../tools/gate/install-security-clis.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeCleanReport() {
  return JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {},
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } },
  });
}

function makeValidHighReport() {
  return JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {
      'demo-pkg': {
        name: 'demo-pkg',
        severity: 'high',
        via: [
          {
            source: 1001,
            name: 'demo-pkg',
            url: 'https://github.com/advisories/GHSA-1111-1111-1111',
            severity: 'high',
            title: 'First issue',
          },
          {
            source: 1002,
            name: 'demo-pkg',
            url: 'https://github.com/advisories/GHSA-2222-2222-2222',
            severity: 'critical',
            title: 'Second issue',
          },
        ],
      },
    },
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 1, total: 2 } },
  });
}

test('06: installSecurityClis enforces HTTP status, SHA-256 digest, binary presence, and version verification', async (t) => {
  const work = makeTempDir('gb-b3-06-inst-');
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const payload = Buffer.from('fake-tar-gz-bytes');
  const goodSha = createHash('sha256').update(payload).digest('hex');
  const manifestPath = join(work, 'tool-versions.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schemaVersion: 2,
      externalSecurityClis: {
        demo: {
          version: '2.3.4',
          binary: 'demo-bin',
          versionArgs: ['--version'],
          artifacts: {
            'linux-x64': {
              url: 'https://example.invalid/demo-2.3.4.tar.gz',
              sha256: goodSha,
              format: 'tar.gz',
              archiveEntry: 'demo-bin',
            },
          },
        },
      },
    }),
  );

  // 1) HTTP 404 rejected
  await assert.rejects(
    () =>
      installSecurityClis({
        manifestPath,
        destDir: join(work, 'out-404'),
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async () => ({ ok: false, status: 404 }),
      }),
    /HTTP 404/,
  );

  // 2) SHA-256 mismatch rejected before extraction
  let extractedOnMismatch = false;
  await assert.rejects(
    () =>
      installSecurityClis({
        manifestPath,
        destDir: join(work, 'out-sha'),
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('tampered') }),
        extractImpl: () => {
          extractedOnMismatch = true;
        },
      }),
    /SHA-256 mismatch/,
  );
  assert.equal(extractedOnMismatch, false, 'extraction must never run when SHA-256 mismatches');

  // 3) Missing binary after extract rejected
  await assert.rejects(
    () =>
      installSecurityClis({
        manifestPath,
        destDir: join(work, 'out-nobin'),
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => payload }),
        extractImpl: () => {},
      }),
    /did not contain binary/,
  );

  // 4) Version mismatch rejected
  await assert.rejects(
    () =>
      installSecurityClis({
        manifestPath,
        destDir: join(work, 'out-ver'),
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => payload }),
        extractImpl: (_arc, stageDir) => writeFileSync(join(stageDir, 'demo-bin'), '#!/bin/sh\n', { mode: 0o755 }),
        verifyVersionImpl: () => {
          throw new Error('Version mismatch for demo-bin: expected 2.3.4, got "1.0.0"');
        },
      }),
    /Version mismatch/,
  );

  // 5) Happy path succeeds
  const ok = await installSecurityClis({
    manifestPath,
    destDir: join(work, 'out-ok'),
    platform: 'linux',
    arch: 'x64',
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => payload }),
    extractImpl: (_arc, stageDir) => writeFileSync(join(stageDir, 'demo-bin'), '#!/bin/sh\n', { mode: 0o755 }),
    verifyVersionImpl: () => 'demo-bin 2.3.4',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.installed.length, 1);
  assert.equal(ok.installed[0].sha256, goodSha);
});

test('06: workflow-audit catches branch template interpolation and distinguishes missing/tool-error/findings', (t) => {
  const repo = makeTempDir('gb-b3-06-wf-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  writeFileSync(
    join(repo, '.github', 'workflows', 'bad.yml'),
    [
      'name: Bad',
      'on: workflow_dispatch',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: |',
      '          echo "${{ github.event.repository.default_branch }}"',
      '          echo "${{ github.ref_name }}"',
    ].join('\n'),
  );
  const res = auditWorkflows(repo, { runExternal: false });
  assert.equal(res.ok, false);
  const injections = res.findings.filter((f) => f.ruleId === 'workflow/template-injection');
  assert.equal(injections.length, 2, 'must catch both default_branch and ref_name direct interpolation in run:');

  // With empty PATH and requireExternal=true, missing external tools must fail
  const prevPath = process.env.PATH;
  try {
    process.env.PATH = repo;
    const extRes = auditWorkflows(repo, { runExternal: true, requireExternal: true });
    assert.equal(extRes.ok, false);
    assert.ok(extRes.findings.some((f) => f.ruleId === 'workflow/actionlint-missing'));
    assert.ok(extRes.findings.some((f) => f.ruleId === 'workflow/zizmor-missing'));
  } finally {
    process.env.PATH = prevPath;
  }
});

test('06: workflow-audit enforces persist-credentials: false on read-only actions/checkout and allows explicit token', (t) => {
  const repo = makeTempDir('gb-b3-06-checkout-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  const checkoutRef = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
  const nodeRef = 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce';

  writeFileSync(
    join(repo, '.github', 'workflows', 'checkout-cases.yml'),
    [
      'name: Checkout Cases',
      'on: workflow_dispatch',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  audit:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      `      - uses: ${checkoutRef} # bare inline checkout`,
      `      - uses: ${nodeRef}`,
      '        with:',
      '          persist-credentials: false',
      '      - name: Named checkout missing persist-credentials',
      `        uses: ${checkoutRef}`,
      '        with: # only fetch-depth',
      '          fetch-depth: 0',
      '      - name: Safe read-only checkout',
      `        uses: ${checkoutRef} # v7.0.1`,
      '        with:',
      '          fetch-depth: 0',
      '          persist-credentials: false # disable token persistence',
      '      - name: Intentional write checkout with explicit token',
      `        uses: ${checkoutRef} # v7.0.1`,
      '        with:',
      '          repository: Enzoo404/homebrew-tap',
      '          token: ${{ secrets.HOMEBREW_TAP_TOKEN }}',
      '          path: tap-repo',
      `      - uses: ${checkoutRef}`,
      '        with:',
      '          persist-credentials: true',
    ].join('\n'),
  );

  const res = auditWorkflows(repo, { runExternal: false });
  assert.equal(res.ok, false);
  const checkoutFindings = res.findings.filter((f) => f.ruleId === 'workflow/checkout-persist-credentials');
  assert.deepEqual(
    checkoutFindings.map((f) => f.line),
    [9, 14, 28],
    'must flag bare checkout, checkout missing persist-credentials, and persist-credentials: true without false positives on safe or token checkouts',
  );
});

test('07: npm audit rejects all malformed/error/timeout reports, preserves valid high findings, enforces per-advisory allowlist & dual-dir completion', (t) => {
  const repo = makeTempDir('gb-b3-07-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, 'package-lock.json'), '{}');
  mkdirSync(join(repo, 'windows', 'app'), { recursive: true });
  writeFileSync(join(repo, 'windows', 'app', 'package-lock.json'), '{}');

  const malformedCases = [
    ['exit0-empty-object', { status: 0, signal: null, error: null, stdout: '{}', stderr: '' }],
    [
      'exit1-error-json',
      { status: 1, signal: null, error: null, stdout: '{"error":{"code":"E503","summary":"bad gateway"}}', stderr: '' },
    ],
    [
      'truncated-json',
      { status: 1, signal: null, error: null, stdout: '{"auditReportVersion":2,"vulnerabilities":', stderr: '' },
    ],
    ['empty-output', { status: 1, signal: null, error: null, stdout: '', stderr: 'network error' }],
    [
      'timeout',
      {
        status: null,
        signal: 'SIGTERM',
        error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
        stdout: '',
        stderr: '',
      },
    ],
    [
      'bad-structure',
      {
        status: 0,
        signal: null,
        error: null,
        stdout: '{"auditReportVersion":2,"vulnerabilities":[],"metadata":{"vulnerabilities":{"high":0,"critical":0}}}',
        stderr: '',
      },
    ],
    [
      'unsupported-version',
      {
        status: 0,
        signal: null,
        error: null,
        stdout: '{"auditReportVersion":1,"vulnerabilities":{},"metadata":{"vulnerabilities":{"high":0,"critical":0}}}',
        stderr: '',
      },
    ],
  ];

  for (const [label, fakeProc] of malformedCases) {
    const r = runNpmAuditForDir(repo, 'package-lock.json', [], {
      requireComplete: true,
      spawnImpl: () => fakeProc,
    });
    assert.equal(r.status, 'incomplete', `${label}: must be classified incomplete`);
    assert.equal(r.findings.length, 1, `${label}: strict mode must emit incomplete error finding`);
    assert.equal(r.findings[0].ruleId, 'dep-audit/npm-audit-incomplete');
  }

  // Clean report passes
  const cleanRes = runDependencyAudit(repo, {
    online: true,
    strict: true,
    requireExternal: false,
    spawnImpl: () => ({ status: 0, signal: null, error: null, stdout: makeCleanReport(), stderr: '' }),
  });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.npmReports.length, 2);
  assert.ok(cleanRes.npmReports.every((r) => r.status === 'completed_clean'));

  // Valid high/critical report (exit 1) reports real vulnerabilities, NOT network/incomplete error
  const highRes = runNpmAuditForDir(repo, 'package-lock.json', [], {
    requireComplete: true,
    spawnImpl: () => ({ status: 1, signal: null, error: null, stdout: makeValidHighReport(), stderr: '' }),
  });
  assert.equal(highRes.status, 'findings_detected');
  assert.equal(highRes.findings.length, 2);
  assert.ok(highRes.findings.every((f) => f.ruleId === 'dep-audit/npm-high' || f.ruleId === 'dep-audit/npm-critical'));
  assert.ok(highRes.findings.some((f) => f.message.includes('demo-pkg') && f.message.includes('1001')));
  assert.ok(highRes.findings.some((f) => f.message.includes('demo-pkg') && f.message.includes('1002')));

  // Exempting only one advisory (by source ID or GHSA ID) must NOT exempt the second advisory on the same package
  const future = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  for (const exemptId of ['1001', 'GHSA-1111-1111-1111']) {
    const partialRes = runNpmAuditForDir(
      repo,
      'package-lock.json',
      [{ id: exemptId, package: 'demo-pkg', reason: 'scoped', expiresAt: future }],
      {
        requireComplete: true,
        spawnImpl: () => ({ status: 1, signal: null, error: null, stdout: makeValidHighReport(), stderr: '' }),
      },
    );
    assert.equal(partialRes.status, 'findings_detected', `exempt=${exemptId}: second advisory must still fail`);
    assert.equal(partialRes.findings.length, 1);
    assert.ok(
      partialRes.findings[0].message.includes('1002') || partialRes.findings[0].message.includes('GHSA-2222-2222-2222'),
    );
  }

  // Only second directory (windows/app) fails -> overall audit fails and reports both dirs independently
  let callCount = 0;
  const secondDirFail = runDependencyAudit(repo, {
    online: true,
    strict: true,
    requireExternal: false,
    spawnImpl: () => {
      callCount += 1;
      if (callCount === 1) {
        return { status: 0, signal: null, error: null, stdout: makeCleanReport(), stderr: '' };
      }
      return { status: 1, signal: null, error: null, stdout: '{"error":{"code":"E503"}}', stderr: '' };
    },
  });
  assert.equal(secondDirFail.ok, false);
  assert.equal(secondDirFail.npmReports[0].status, 'completed_clean');
  assert.equal(secondDirFail.npmReports[1].status, 'incomplete');
  assert.equal(secondDirFail.findings[0].file, 'windows/app/package-lock.json');

  // Expired allowlist entry rejected even if report is clean
  mkdirSync(join(repo, '.github'), { recursive: true });
  writeFileSync(
    join(repo, '.github', 'security-allowlist.json'),
    JSON.stringify({
      schemaVersion: 1,
      maxWindowDays: 35,
      allowlist: [{ id: 'GHSA-1111-1111-1111', package: 'demo-pkg', reason: 'old', expiresAt: '2020-01-01' }],
    }),
  );
  const expiredRes = runDependencyAudit(repo, {
    online: true,
    strict: true,
    requireExternal: false,
    spawnImpl: () => ({ status: 0, signal: null, error: null, stdout: makeCleanReport(), stderr: '' }),
  });
  assert.equal(expiredRes.ok, false);
  assert.ok(expiredRes.findings.some((f) => f.ruleId === 'dep-audit/expired-allowlist'));
});

test('05: both Rust Cargo.lock files resolve serde_json >= 1.0.157 and non-yanked pin-project-lite', () => {
  const helperLock = readFileSync('windows/win-helper/Cargo.lock', 'utf8');
  const tauriLock = readFileSync('windows/app/src-tauri/Cargo.lock', 'utf8');

  const extractPkgVersions = (lockText, pkgName) => {
    const re = new RegExp(`name = "${pkgName}"\\r?\\nversion = "([^"]+)"`, 'g');
    return [...lockText.matchAll(re)].map((m) => m[1]);
  };

  for (const [label, lockText] of [
    ['win-helper', helperLock],
    ['src-tauri', tauriLock],
  ]) {
    const versions = extractPkgVersions(lockText, 'serde_json');
    assert.ok(versions.length >= 1, `${label}: serde_json must be present in Cargo.lock`);
    for (const v of versions) {
      const [maj, min, patch] = v.split('.').map(Number);
      assert.ok(maj > 1 || (maj === 1 && (min > 0 || patch >= 157)), `${label}: serde_json ${v} must be >= 1.0.157`);
    }
  }

  const pplVersions = extractPkgVersions(tauriLock, 'pin-project-lite');
  assert.ok(pplVersions.length >= 1);
  assert.ok(!pplVersions.includes('0.2.18'), 'yanked pin-project-lite 0.2.18 must be replaced');
});
