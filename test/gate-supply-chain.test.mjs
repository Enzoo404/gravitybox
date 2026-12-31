import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDependencyAudit, runNpmAuditForDir, validateSecurityAllowlist } from '../tools/gate/dep-audit.mjs';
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

test('08: validateSecurityAllowlist covers missing file, invalid JSON, missing fields, invalid expiry, >35d window, and valid entries', (t) => {
  const repo = makeTempDir('gb-b3-08-allow-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const nowMs = Date.parse('2026-06-01T00:00:00Z');

  // Missing allowlist file -> ok
  const missingRes = validateSecurityAllowlist(repo, nowMs);
  assert.equal(missingRes.ok, true);
  assert.equal(missingRes.activeEntries.length, 0);
  assert.equal(missingRes.activeIds.size, 0);

  mkdirSync(join(repo, '.github'), { recursive: true });
  const allowPath = join(repo, '.github', 'security-allowlist.json');

  // Invalid JSON
  writeFileSync(allowPath, '{broken json');
  const invalidJson = validateSecurityAllowlist(repo, nowMs);
  assert.equal(invalidJson.ok, false);
  assert.equal(invalidJson.findings[0].ruleId, 'dep-audit/invalid-allowlist');

  // Non-array allowlist -> ok with empty entries
  writeFileSync(allowPath, JSON.stringify({ schemaVersion: 1 }));
  const nonArray = validateSecurityAllowlist(repo, nowMs);
  assert.equal(nonArray.ok, true);
  assert.equal(nonArray.activeEntries.length, 0);

  // Mixed invalid + valid entries in one file
  writeFileSync(
    allowPath,
    JSON.stringify({
      schemaVersion: 1,
      allowlist: [
        { id: 'GHSA-missing-reason', package: 'pkg-a', expiresAt: '2026-06-15T00:00:00Z' },
        { id: 'GHSA-bad-date', package: 'pkg-b', reason: 'bad date', expiresAt: 'not-a-date' },
        { id: 'GHSA-expired', package: 'pkg-c', reason: 'past', expiresAt: '2026-05-01T00:00:00Z' },
        { id: 'GHSA-too-long', package: 'pkg-d', reason: '40 days', expiresAt: '2026-07-15T00:00:00Z' },
        { id: 'CVE-2026-9999', package: 'pkg-ok', reason: 'temporary window', expiresAt: '2026-06-20T00:00:00Z' },
      ],
    }),
  );
  const mixed = validateSecurityAllowlist(repo, nowMs);
  assert.equal(mixed.ok, false);
  const ruleIds = new Set(mixed.findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has('dep-audit/invalid-allowlist-entry'));
  assert.ok(ruleIds.has('dep-audit/invalid-allowlist-expiry'));
  assert.ok(ruleIds.has('dep-audit/expired-allowlist'));
  assert.ok(ruleIds.has('dep-audit/excessive-allowlist-window'));
  assert.equal(mixed.activeEntries.length, 1);
  assert.equal(mixed.activeIds.has('CVE-2026-9999'), true);

  // Valid-only file -> ok
  writeFileSync(
    allowPath,
    JSON.stringify({
      schemaVersion: 1,
      allowlist: [
        { id: 'CVE-2026-9999', package: 'pkg-ok', reason: 'temporary window', expiresAt: '2026-06-20T00:00:00Z' },
      ],
    }),
  );
  const validOnly = validateSecurityAllowlist(repo, nowMs);
  assert.equal(validOnly.ok, true);
  assert.equal(validOnly.activeEntries.length, 1);
  assert.equal(validOnly.activeEntries[0].package, 'pkg-ok');
});

test('09: runNpmAuditForDir covers CVE/CWE/title identifiers, transitive via, signal/malformed guards, and contradictory exits', (t) => {
  const repo = makeTempDir('gb-b3-09-npm-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const future = '2026-06-20';

  // Advisory identifier extraction: CVE URL, CWE string, title fallback, empty fallback, moderate skipped, inherited severity
  const identifierReport = JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {
      'cve-pkg': {
        severity: 'high',
        via: [
          { url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-12345', severity: 'high' },
          { cwe: 'CWE-79', severity: 'critical' },
          { title: 'Title-only advisory' },
          { severity: 'moderate', title: 'Ignored moderate' },
          { severity: 'high' },
        ],
      },
    },
    metadata: { vulnerabilities: { high: 3, critical: 1, total: 4 } },
  });

  const idRes = runNpmAuditForDir(repo, 'package-lock.json', [], {
    requireComplete: true,
    spawnImpl: () => ({ status: 1, signal: null, error: null, stdout: identifierReport, stderr: '' }),
  });
  assert.equal(idRes.status, 'findings_detected');
  assert.equal(idRes.findings.length, 4);
  assert.ok(idRes.findings.some((f) => f.message.includes('CVE-2025-12345')));
  assert.ok(idRes.findings.some((f) => f.message.includes('CWE-79')));
  assert.ok(idRes.findings.some((f) => f.message.includes('Title-only advisory')));
  assert.ok(idRes.findings.some((f) => f.message.includes('see npm audit')));

  // Exempting by CVE, CWE, and title leaves only the identifier-less advisory
  const idExemptRes = runNpmAuditForDir(
    repo,
    'package-lock.json',
    [
      { id: 'CVE-2025-12345', package: 'cve-pkg', reason: 'r1', expiresAt: future },
      { id: 'CWE-79', package: 'cve-pkg', reason: 'r2', expiresAt: future },
      { id: 'Title-only advisory', package: 'cve-pkg', reason: 'r3', expiresAt: future },
    ],
    {
      requireComplete: true,
      spawnImpl: () => ({ status: 1, signal: null, error: null, stdout: identifierReport, stderr: '' }),
    },
  );
  assert.equal(idExemptRes.status, 'findings_detected');
  assert.equal(idExemptRes.findings.length, 1);
  assert.ok(idExemptRes.findings[0].message.includes('see npm audit'));

  // Transitive-only via: unexempted, empty via fallback, and fully exempted
  const transitiveReport = JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {
      'parent-pkg': { severity: 'high', via: ['leaf-a', 'leaf-b'] },
      'empty-via-pkg': { severity: 'critical', via: [] },
    },
    metadata: { vulnerabilities: { high: 1, critical: 1, total: 2 } },
  });
  const transUnexempt = runNpmAuditForDir(repo, 'package-lock.json', [], {
    requireComplete: true,
    spawnImpl: () => ({ status: 1, signal: null, error: null, stdout: transitiveReport, stderr: '' }),
  });
  assert.equal(transUnexempt.status, 'findings_detected');
  assert.equal(transUnexempt.findings.length, 2);
  assert.ok(transUnexempt.findings.some((f) => f.message.includes('leaf-a, leaf-b')));
  assert.ok(transUnexempt.findings.some((f) => f.ruleId === 'dep-audit/npm-critical' && f.message.includes('see npm audit')));

  const transOnlyReport = JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {
      'parent-pkg': { severity: 'high', via: ['leaf-a', 'leaf-b'] },
    },
    metadata: { vulnerabilities: { high: 1, critical: 0, total: 1 } },
  });
  const transExempt = runNpmAuditForDir(
    repo,
    'package-lock.json',
    [
      { id: 'leaf-a', package: 'parent-pkg', reason: 'r1', expiresAt: future },
      { id: 'leaf-b', package: 'parent-pkg', reason: 'r2', expiresAt: future },
    ],
    {
      requireComplete: true,
      spawnImpl: () => ({ status: 1, signal: null, error: null, stdout: transOnlyReport, stderr: '' }),
    },
  );
  assert.equal(transExempt.status, 'completed_clean');
  assert.equal(transExempt.findings.length, 0);

  // Additional incomplete guards: signal without error, error without code, requireComplete=false,
  // non-object root, string error, missing metadata.vulnerabilities, non-finite counts, malformed entry
  const extraIncompleteCases = [
    ['signal-only', { status: null, signal: 'SIGKILL', error: null, stdout: '', stderr: '' }],
    ['error-no-code', { status: null, signal: null, error: new Error('spawn failed'), stdout: '', stderr: '' }],
    ['non-object-root', { status: 0, signal: null, error: null, stdout: '[]', stderr: '' }],
    ['string-error', { status: 1, signal: null, error: null, stdout: '{"error":"plain failure"}', stderr: '' }],
    ['missing-meta', { status: 0, signal: null, error: null, stdout: '{"auditReportVersion":2,"vulnerabilities":{}}', stderr: '' }],
    [
      'non-finite-counts',
      {
        status: 0,
        signal: null,
        error: null,
        stdout: '{"auditReportVersion":2,"vulnerabilities":{},"metadata":{"vulnerabilities":{"high":-1,"critical":0}}}',
        stderr: '',
      },
    ],
    [
      'malformed-entry',
      {
        status: 0,
        signal: null,
        error: null,
        stdout: '{"auditReportVersion":2,"vulnerabilities":{"bad":"not-an-object"},"metadata":{"vulnerabilities":{"high":0,"critical":0}}}',
        stderr: '',
      },
    ],
    [
      'contradictory-exit1-clean-meta',
      { status: 1, signal: null, error: null, stdout: makeCleanReport(), stderr: '' },
    ],
    [
      'contradictory-exit1-no-allowlist',
      {
        status: 1,
        signal: null,
        error: null,
        stdout: JSON.stringify({
          auditReportVersion: 2,
          vulnerabilities: {},
          metadata: { vulnerabilities: { high: 1, critical: 0, total: 1 } },
        }),
        stderr: '',
      },
    ],
  ];

  for (const [label, fakeProc] of extraIncompleteCases) {
    const strictRes = runNpmAuditForDir(repo, 'package-lock.json', [], {
      requireComplete: true,
      spawnImpl: () => fakeProc,
    });
    assert.equal(strictRes.status, 'incomplete', `${label}: must be incomplete`);
    assert.equal(strictRes.findings.length, 1, `${label}: strict mode emits error`);
  }

  const offlineRes = runNpmAuditForDir(repo, 'package-lock.json', [], {
    requireComplete: false,
    spawnImpl: () => ({ status: null, signal: 'SIGKILL', error: null, stdout: '', stderr: '' }),
  });
  assert.equal(offlineRes.status, 'incomplete');
  assert.equal(offlineRes.skippedOffline, true);
  assert.equal(offlineRes.findings.length, 0);
});

test('10: runDependencyAudit cargo-deny dispatch covers pass, findings, tool/db error, signal error, and probe failures offline', (t) => {
  const repo = makeTempDir('gb-b3-10-cargo-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, 'windows', 'win-helper'), { recursive: true });
  mkdirSync(join(repo, 'windows', 'app', 'src-tauri'), { recursive: true });
  writeFileSync(join(repo, 'windows', 'deny.toml'), '[advisories]\n');
  writeFileSync(join(repo, 'windows', 'win-helper', 'Cargo.toml'), '[package]\nname = "win-helper"\n');

  // 1) Pass (with second crate missing Cargo.toml skipped, and empty version stdout -> 'unknown')
  const passRes = runDependencyAudit(repo, {
    online: false,
    strict: true,
    requireExternal: true,
    spawnImpl: (cmd, args) => {
      assert.equal(cmd, 'cargo-deny');
      if (args[0] === '--version') return { status: 0, signal: null, error: null, stdout: '', stderr: '' };
      return { status: 0, signal: null, error: null, stdout: 'advisories ok\n', stderr: '' };
    },
  });
  assert.equal(passRes.ok, true);
  assert.equal(passRes.rustReports.length, 1);
  assert.equal(passRes.rustReports[0].status, 'passed');
  assert.equal(passRes.rustReports[0].version, 'unknown');

  // Add second crate to cover both crates in subsequent checks
  writeFileSync(join(repo, 'windows', 'app', 'src-tauri', 'Cargo.toml'), '[package]\nname = "app"\n');

  // 2) Findings: highlighted RUSTSEC output on crate 1, unhighlighted raw output on crate 2
  let checkIdx = 0;
  const findingsRes = runDependencyAudit(repo, {
    online: false,
    strict: true,
    requireExternal: true,
    spawnImpl: (_cmd, args) => {
      if (args[0] === '--version') return { status: 0, signal: null, error: null, stdout: 'cargo-deny 0.16.2\n', stderr: '' };
      checkIdx += 1;
      if (checkIdx === 1) {
        return {
          status: 1,
          signal: null,
          error: null,
          stdout: 'RUSTSEC-2025-0001 vulnerable crate\nadvisories FAILED\n',
          stderr: '',
        };
      }
      return { status: 1, signal: null, error: null, stdout: 'unlicensed dependency detected\n', stderr: '' };
    },
  });
  assert.equal(findingsRes.ok, false);
  assert.equal(findingsRes.rustReports.length, 2);
  assert.ok(findingsRes.rustReports.every((r) => r.status === 'findings_detected'));
  assert.ok(findingsRes.findings.length > 0);
  assert.ok(findingsRes.findings.every((f) => f.ruleId === 'dep-audit/cargo-deny'));

  // 3) Tool/database error vs signal error
  checkIdx = 0;
  const toolErrRes = runDependencyAudit(repo, {
    online: false,
    strict: true,
    requireExternal: true,
    spawnImpl: (_cmd, args) => {
      if (args[0] === '--version') return { status: 0, signal: null, error: null, stdout: 'cargo-deny 0.16.2\n', stderr: '' };
      checkIdx += 1;
      if (checkIdx === 1) {
        return {
          status: 1,
          signal: null,
          error: null,
          stdout: '',
          stderr: 'error: failed to fetch advisory database\n',
        };
      }
      return { status: null, signal: 'SIGTERM', error: null, stdout: '', stderr: '' };
    },
  });
  assert.equal(toolErrRes.ok, false);
  assert.equal(toolErrRes.rustReports.length, 2);
  assert.ok(toolErrRes.rustReports.every((r) => r.status === 'tool_error'));
  assert.equal(toolErrRes.findings.length, 2);
  assert.ok(toolErrRes.findings.every((f) => f.ruleId === 'dep-audit/cargo-deny-tool-error'));
  assert.ok(toolErrRes.findings[1].message.includes('signal SIGTERM'));

  // 4) Probe non-zero exit with requireExternal=true vs requireExternal=false
  const probeExitFail = runDependencyAudit(repo, {
    online: false,
    strict: true,
    requireExternal: true,
    spawnImpl: () => ({ status: 2, signal: null, error: null, stdout: '', stderr: 'broken binary' }),
  });
  assert.equal(probeExitFail.ok, false);
  assert.equal(probeExitFail.rustReports[0].status, 'missing');
  assert.equal(probeExitFail.findings[0].ruleId, 'dep-audit/cargo-deny-missing');
  assert.ok(probeExitFail.findings[0].message.includes('exit 2'));

  const probeEnoentLocal = runDependencyAudit(repo, {
    online: false,
    strict: false,
    requireExternal: false,
    spawnImpl: () => ({
      status: null,
      signal: null,
      error: Object.assign(new Error('not found'), { code: 'ENOENT' }),
      stdout: '',
      stderr: '',
    }),
  });
  assert.equal(probeEnoentLocal.ok, true);
  assert.ok(probeEnoentLocal.notes.includes('cargo-deny(not-installed)'));
});

test('11: auditWorkflows covers inline with mappings, quoted scalars, run-block exit, and offline actionlint/zizmor branches', (t) => {
  const repo = makeTempDir('gb-b3-11-wf-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  const checkoutRef = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';

  writeFileSync(
    join(repo, '.github', 'workflows', 'reusable.yml'),
    ['name: Reusable', 'on: workflow_call', 'permissions:', '  contents: read', 'jobs:', '  ok:', '    runs-on: ubuntu-latest', '    steps:', '      - run: echo ok'].join('\n'),
  );
  writeFileSync(
    join(repo, '.github', 'workflows', 'inline-and-run.yaml'),
    [
      'name: Inline And Run',
      'on: workflow_dispatch',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  call-local:',
      '    uses: ./.github/workflows/reusable.yml',
      '  check:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      `      - uses: '${checkoutRef}'`,
      "        with: { persist-credentials: 'false', fetch-depth: 0 }",
      `      - uses: "${checkoutRef}"`,
      '        with: { token: "${{ secrets.WRITE_TOKEN }}" }',
      '      - run: |',
      '          echo "line 1"',
      '          echo "line 2"',
      `      - uses: ${checkoutRef}`,
    ].join('\n'),
  );

  // Builtin audit: inline with mappings & quoted scalars pass, but checkout after exiting run: | block is flagged
  const builtinRes = auditWorkflows(repo, { runExternal: false });
  assert.equal(builtinRes.ok, false);
  assert.equal(builtinRes.fileCount, 2);
  const checkoutFindings = builtinRes.findings.filter((f) => f.ruleId === 'workflow/checkout-persist-credentials');
  assert.equal(checkoutFindings.length, 1);
  assert.equal(checkoutFindings[0].file, '.github/workflows/inline-and-run.yaml');
  assert.equal(checkoutFindings[0].line, 18);

  // Clean workflow repo for external CLI dispatch testing
  const cleanRepo = makeTempDir('gb-b3-11-wf-clean-');
  t.after(() => rmSync(cleanRepo, { recursive: true, force: true }));
  mkdirSync(join(cleanRepo, '.github', 'workflows'), { recursive: true });
  writeFileSync(
    join(cleanRepo, '.github', 'workflows', 'clean.yml'),
    ['name: Clean', 'on: workflow_dispatch', 'permissions:', '  contents: read', 'jobs:', '  ok:', '    runs-on: ubuntu-latest', '    steps:', '      - run: echo ok'].join('\n'),
  );

  // 1) Both actionlint and zizmor pass (empty version -> 'unknown')
  const extPass = auditWorkflows(cleanRepo, {
    runExternal: true,
    requireExternal: true,
    spawnImpl: (_cmd, args) => {
      if (args[0] === '-version' || args[0] === '--version') {
        return { status: 0, signal: null, error: null, stdout: '', stderr: '' };
      }
      return { status: 0, signal: null, error: null, stdout: '', stderr: '' };
    },
  });
  assert.equal(extPass.ok, true);
  assert.deepEqual(extPass.externalRan, ['actionlint', 'zizmor']);
  assert.equal(extPass.externalDetails.length, 2);
  assert.ok(extPass.externalDetails.every((d) => d.status === 'passed' && d.version === 'unknown'));

  // 2) actionlint parsed findings + unstructured line; zizmor exit 14 -> zizmor/high-severity
  const extFindings = auditWorkflows(cleanRepo, {
    runExternal: true,
    requireExternal: true,
    spawnImpl: (cmd, args) => {
      if (args[0] === '-version') return { status: 0, signal: null, error: null, stdout: '1.7.0\n', stderr: '' };
      if (args[0] === '--version') return { status: 0, signal: null, error: null, stdout: 'zizmor 1.5.0\n', stderr: '' };
      if (cmd === 'actionlint') {
        return {
          status: 1,
          signal: null,
          error: null,
          stdout: '.github/workflows/clean.yml:5:3: unexpected key\nunstructured diagnostic\n',
          stderr: '',
        };
      }
      return { status: 14, signal: null, error: null, stdout: 'high: unpinned-uses', stderr: '' };
    },
  });
  assert.equal(extFindings.ok, false);
  const alFindings = extFindings.findings.filter((f) => f.ruleId === 'actionlint/error');
  assert.equal(alFindings.length, 2);
  assert.equal(alFindings[0].file, '.github/workflows/clean.yml');
  assert.equal(alFindings[0].line, 5);
  assert.equal(alFindings[0].column, 3);
  assert.equal(alFindings[1].file, '.github/workflows');
  assert.ok(extFindings.findings.some((f) => f.ruleId === 'zizmor/high-severity'));
  assert.equal(extFindings.externalDetails.find((d) => d.tool === 'zizmor')?.status, 'findings');

  // 3) actionlint empty-output exit 1 -> actionlint/tool-error; zizmor exit 2 -> zizmor/tool-error
  const extToolErr = auditWorkflows(cleanRepo, {
    runExternal: true,
    requireExternal: true,
    spawnImpl: (cmd, args) => {
      if (args[0] === '-version' || args[0] === '--version') {
        return { status: 0, signal: null, error: null, stdout: '1.0.0\n', stderr: '' };
      }
      if (cmd === 'actionlint') return { status: 1, signal: null, error: null, stdout: '', stderr: '' };
      return { status: 2, signal: null, error: null, stdout: '', stderr: '' };
    },
  });
  assert.equal(extToolErr.ok, false);
  assert.ok(extToolErr.findings.some((f) => f.ruleId === 'actionlint/tool-error'));
  assert.ok(extToolErr.findings.some((f) => f.ruleId === 'zizmor/tool-error'));
  assert.equal(extToolErr.externalDetails.find((d) => d.tool === 'zizmor')?.status, 'tool_error');

  // 4) actionlint execution error + zizmor signal error
  const extSignalErr = auditWorkflows(cleanRepo, {
    runExternal: true,
    requireExternal: true,
    spawnImpl: (cmd, args) => {
      if (args[0] === '-version' || args[0] === '--version') {
        return { status: 0, signal: null, error: null, stdout: '1.0.0\n', stderr: '' };
      }
      if (cmd === 'actionlint') return { status: null, signal: null, error: new Error('exec fail'), stdout: '', stderr: '' };
      return { status: null, signal: 'SIGTERM', error: null, stdout: '', stderr: '' };
    },
  });
  assert.equal(extSignalErr.ok, false);
  assert.ok(extSignalErr.findings.some((f) => f.ruleId === 'actionlint/tool-error' && f.message.includes('exec fail')));
  assert.ok(extSignalErr.findings.some((f) => f.ruleId === 'zizmor/tool-error' && f.message.includes('signal SIGTERM')));

  // 5) Probe non-ENOENT error (EACCES) and non-zero probe exit
  const probeErrs = auditWorkflows(cleanRepo, {
    runExternal: true,
    requireExternal: true,
    spawnImpl: (cmd) => {
      if (cmd === 'actionlint') {
        return {
          status: null,
          signal: null,
          error: Object.assign(new Error('permission denied'), { code: 'EACCES' }),
          stdout: '',
          stderr: '',
        };
      }
      return { status: 2, signal: null, error: null, stdout: '', stderr: 'bad flag' };
    },
  });
  assert.equal(probeErrs.ok, false);
  assert.ok(probeErrs.findings.some((f) => f.ruleId === 'workflow/actionlint-missing' && f.message.includes('permission denied')));
  assert.ok(probeErrs.findings.some((f) => f.ruleId === 'workflow/zizmor-missing' && f.message.includes('exited with 2')));
});

test('F07: runDependencyAudit distinguishes skipped_offline from completed_clean and fails strict mode when lockfiles are unaudited', async (t) => {
  const repo = makeTempDir('gb-f07-dep-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, 'windows', 'app'), { recursive: true });
  mkdirSync(join(repo, 'windows', 'win-helper'), { recursive: true });
  mkdirSync(join(repo, 'windows', 'app', 'src-tauri'), { recursive: true });
  writeFileSync(join(repo, 'package-lock.json'), '{}');
  writeFileSync(join(repo, 'windows', 'app', 'package-lock.json'), '{}');
  writeFileSync(join(repo, 'windows', 'deny.toml'), '[advisories]\n');
  writeFileSync(join(repo, 'windows', 'win-helper', 'Cargo.toml'), '[package]\nname="win-helper"\n');

  const noCargoDeny = () => ({
    status: null,
    signal: null,
    error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
    stdout: '',
    stderr: '',
  });

  // 1) Offline + strict=true must fail and report skipped_offline for both lockfiles and missing cargo-deny
  const strictOffline = runDependencyAudit(repo, { online: false, strict: true, requireExternal: false, spawnImpl: noCargoDeny });
  assert.equal(strictOffline.ok, false);
  assert.equal(strictOffline.complete, false);
  assert.equal(strictOffline.npmComplete, false);
  assert.equal(strictOffline.rustComplete, false);
  assert.equal(strictOffline.npmReports.length, 2);
  assert.ok(strictOffline.npmReports.every((r) => r.status === 'skipped_offline'));
  assert.equal(strictOffline.findings.filter((f) => f.ruleId === 'dep-audit/npm-audit-skipped').length, 2);
  assert.ok(strictOffline.findings.some((f) => f.ruleId === 'dep-audit/cargo-deny-missing'));

  // 1b) Online + strict=true WITHOUT requireExternal, but missing cargo-deny -> MUST fail (complete=false never passes strict!)
  const strictOnlineNoCargo = runDependencyAudit(repo, {
    online: true,
    strict: true,
    requireExternal: false,
    spawnImpl: (cmd) => {
      if (cmd === 'cargo-deny') return noCargoDeny();
      return { status: 0, signal: null, error: null, stdout: makeCleanReport(), stderr: '' };
    },
  });
  assert.equal(strictOnlineNoCargo.ok, false, 'strict online audit missing cargo-deny must fail');
  assert.equal(strictOnlineNoCargo.complete, false);
  assert.equal(strictOnlineNoCargo.npmComplete, true);
  assert.equal(strictOnlineNoCargo.rustComplete, false);
  assert.ok(strictOnlineNoCargo.findings.some((f) => f.ruleId === 'dep-audit/cargo-deny-missing'));

  // 1c) Online + strict=true with cargo-deny advisory DB error -> MUST fail
  const strictAdvisoryDbErr = runDependencyAudit(repo, {
    online: true,
    strict: true,
    requireExternal: false,
    spawnImpl: (cmd, args) => {
      if (cmd === 'cargo-deny') {
        if (args[0] === '--version') return { status: 0, signal: null, error: null, stdout: 'cargo-deny 0.16.2\n', stderr: '' };
        return { status: 1, signal: null, error: null, stdout: '', stderr: 'failed to fetch advisory db' };
      }
      return { status: 0, signal: null, error: null, stdout: makeCleanReport(), stderr: '' };
    },
  });
  assert.equal(strictAdvisoryDbErr.ok, false);
  assert.equal(strictAdvisoryDbErr.complete, false);
  assert.ok(strictAdvisoryDbErr.findings.some((f) => f.ruleId === 'dep-audit/cargo-deny-tool-error'));

  // 2) Offline + strict=true + requireExternal=true fails for both npm skipped and cargo-deny missing
  const strictExtOffline = runDependencyAudit(repo, { online: false, strict: true, requireExternal: true, spawnImpl: noCargoDeny });
  assert.equal(strictExtOffline.ok, false);
  assert.equal(strictExtOffline.complete, false);
  assert.ok(strictExtOffline.findings.some((f) => f.ruleId === 'dep-audit/npm-audit-skipped'));
  assert.ok(strictExtOffline.findings.some((f) => f.ruleId === 'dep-audit/cargo-deny-missing'));

  // 3) Offline + strict=false allows local dev but explicitly reports complete=false and skippedChecks
  const devOffline = runDependencyAudit(repo, { online: false, strict: false, requireExternal: false, spawnImpl: noCargoDeny });
  assert.equal(devOffline.ok, true);
  assert.equal(devOffline.complete, false);
  assert.ok(devOffline.skippedChecks.includes('package-lock.json'));
  assert.ok(devOffline.skippedChecks.includes('windows/app/package-lock.json'));
  assert.ok(devOffline.skippedChecks.includes('cargo-deny'));

  // 4) Online + mocked clean npm reports + mocked cargo-deny ok => ok=true, complete=true
  const fullOnline = runDependencyAudit(repo, {
    online: true,
    strict: true,
    requireExternal: true,
    spawnImpl: (cmd, args) => {
      if (cmd === 'cargo-deny') {
        return { status: 0, signal: null, error: null, stdout: args[0] === '--version' ? 'cargo-deny 0.16.2\n' : 'ok\n', stderr: '' };
      }
      return { status: 0, signal: null, error: null, stdout: makeCleanReport(), stderr: '' };
    },
  });
  assert.equal(fullOnline.ok, true);
  assert.equal(fullOnline.complete, true);
  assert.deepEqual(fullOnline.skippedChecks, []);

  // 4b) Rust Cargo.toml present but windows/deny.toml missing -> strict MUST fail (never ok=true/complete=true)
  const noDenyRepo = makeTempDir('gb-f07-no-deny-');
  t.after(() => rmSync(noDenyRepo, { recursive: true, force: true }));
  mkdirSync(join(noDenyRepo, 'windows', 'app'), { recursive: true });
  mkdirSync(join(noDenyRepo, 'windows', 'win-helper'), { recursive: true });
  mkdirSync(join(noDenyRepo, 'windows', 'app', 'src-tauri'), { recursive: true });
  writeFileSync(join(noDenyRepo, 'package.json'), '{}');
  writeFileSync(join(noDenyRepo, 'package-lock.json'), '{}');
  writeFileSync(join(noDenyRepo, 'windows', 'app', 'package.json'), '{}');
  writeFileSync(join(noDenyRepo, 'windows', 'app', 'package-lock.json'), '{}');
  writeFileSync(join(noDenyRepo, 'windows', 'win-helper', 'Cargo.toml'), '[package]\nname="win-helper"\n');
  writeFileSync(join(noDenyRepo, 'windows', 'app', 'src-tauri', 'Cargo.toml'), '[package]\nname="gravitybox-win"\n');
  const missingDenyRes = runDependencyAudit(noDenyRepo, {
    online: true,
    strict: true,
    requireExternal: true,
    spawnImpl: () => ({ status: 0, signal: null, error: null, stdout: makeCleanReport(), stderr: '' }),
  });
  assert.equal(missingDenyRes.ok, false, 'missing windows/deny.toml with Rust crates present must fail strict audit');
  assert.equal(missingDenyRes.complete, false);
  assert.equal(missingDenyRes.rustComplete, false);
  assert.ok(missingDenyRes.rustReports.some((r) => r.status === 'config_missing'));
  assert.ok(missingDenyRes.findings.some((f) => f.ruleId === 'dep-audit/deny-config-missing'));

  // 4c) Missing package-lock.json for an existing package.json -> strict MUST fail
  rmSync(join(noDenyRepo, 'windows', 'app', 'package-lock.json'));
  const missingLockRes = runDependencyAudit(noDenyRepo, {
    online: true,
    strict: true,
    requireExternal: false,
    spawnImpl: () => ({ status: 0, signal: null, error: null, stdout: makeCleanReport(), stderr: '' }),
  });
  assert.equal(missingLockRes.ok, false);
  assert.equal(missingLockRes.npmComplete, false);
  assert.ok(missingLockRes.findings.some((f) => f.ruleId === 'dep-audit/npm-lockfile-missing'));

  // 5) gate CLI --online parses cleanly and registry reports incomplete note honestly
  const { parseGateArgs } = await import('../tools/gate.mjs');
  assert.equal(parseGateArgs(['pr', '--online']).online, true);
  assert.equal(parseGateArgs(['pr']).online, false);
});
