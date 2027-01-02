import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkReleaseConsistency, validateAcceptanceSummary } from '../tools/release-integrity.mjs';
import { buildSummary, collectAcceptance, updateAcceptance } from '../tools/update-acceptance.mjs';
import { normalizeRecordedValidationScope, recordedScopeFields } from '../tools/release-scope.mjs';
import { finalizeReleaseStamp } from '../tools/gate/release-stamp.mjs';
import { releaseDmgName } from '../tools/native-target.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeCompleteValidFixture(root, summaryOverride) {
  const v = '1.4.2';
  const digest = 'b'.repeat(64);
  const dmgSha = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const writeJson = (rel, body) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), JSON.stringify(body, null, 2));
  };
  writeJson('package.json', { version: v });
  writeJson('.cache/gate/verified-release.json', {
    version: v,
    digest,
    stage: 'build_verified',
    manualAcceptanceVerified: false,
    validationScopeMode: 'full',
    validationScope: { mode: 'full', targetAppVersions: ['2.41.2'], historicalUnverified: [] },
  });
  const buildInfoObj = {
    version: v,
    sourceDigest: digest,
    revision: digest.slice(0, 8),
  };
  for (const app of ['old', 'staged']) {
    writeJson(`${app}/Contents/Resources/build-info.json`, buildInfoObj);
  }
  const dmgName = releaseDmgName(v);
  mkdirSync(join(root, '成品'), { recursive: true });
  writeFileSync(join(root, '成品', dmgName), 'abc');
  writeFileSync(join(root, '成品', `${dmgName}.sha256`), `${dmgSha}  ${dmgName}\n`);

  const validSummary = {
    at: '2026-12-17T14:00:00.000+08:00',
    acceptanceStage: 'final_manual_verified',
    version: v,
    revision: digest.slice(0, 8),
    sourceDigest: digest,
    dmgSHA256: dmgSha,
    validationScope: { mode: 'full', targetAppVersions: ['2.41.2'], historicalUnverified: [] },
    buildInfo: { installed: buildInfoObj, staging: buildInfoObj },
    liveAcceptance: { verifiedBy: 'human', screenshots: ['ok.png'] },
    manualAcceptanceDmgSHA256: dmgSha,
    manualAcceptanceStatus: 'verified',
  };

  const finalSummary =
    typeof summaryOverride === 'function'
      ? summaryOverride(structuredClone(validSummary), { v, digest, dmgSha })
      : summaryOverride !== undefined
        ? summaryOverride
        : validSummary;

  if (finalSummary !== '__OMIT__') {
    writeJson('文档/当前版本验收摘要.json', finalSummary);
  }
  return { v, digest, dmgSha };
}

test('08: single-variable counterexample matrix rejects every invalid summary and accepts complete matching candidate', async (t) => {
  const cases = [
    ['missing-file', '__OMIT__', 'SUMMARY_MISSING'],
    ['null-summary', null, 'SUMMARY_INVALID'],
    ['array-summary', [], 'SUMMARY_INVALID'],
    ['empty-object', {}, 'SUMMARY_EMPTY'],
    [
      'missing-version',
      (s) => {
        delete s.version;
        return s;
      },
      'SUMMARY_VERSION_MISSING',
    ],
    [
      'empty-version',
      (s) => {
        s.version = '';
        return s;
      },
      'SUMMARY_VERSION_MISSING',
    ],
    [
      'old-version',
      (s) => {
        s.version = '1.4.1';
        return s;
      },
      'SUMMARY_VERSION_MISMATCH',
    ],
    [
      'missing-sourceDigest',
      (s) => {
        delete s.sourceDigest;
        return s;
      },
      'SUMMARY_SOURCE_MISSING',
    ],
    [
      'empty-sourceDigest',
      (s) => {
        s.sourceDigest = '';
        return s;
      },
      'SUMMARY_SOURCE_MISSING',
    ],
    [
      'wrong-sourceDigest',
      (s) => {
        s.sourceDigest = 'a'.repeat(64);
        s.revision = 'a'.repeat(8);
        return s;
      },
      'SUMMARY_SOURCE_STALE',
    ],
    [
      'missing-revision',
      (s) => {
        delete s.revision;
        return s;
      },
      'SUMMARY_REVISION_MISSING',
    ],
    [
      'empty-revision',
      (s) => {
        s.revision = '';
        return s;
      },
      'SUMMARY_REVISION_MISSING',
    ],
    [
      'revision-prefix-mismatch',
      (s) => {
        s.revision = 'deadbeef';
        return s;
      },
      'SUMMARY_REVISION_MISMATCH',
    ],
    [
      'missing-dmgSHA256',
      (s) => {
        delete s.dmgSHA256;
        return s;
      },
      'SUMMARY_DMG_MISSING',
    ],
    [
      'empty-dmgSHA256',
      (s) => {
        s.dmgSHA256 = '';
        return s;
      },
      'SUMMARY_DMG_MISSING',
    ],
    [
      'old-dmgSHA256',
      (s) => {
        s.dmgSHA256 = 'c'.repeat(64);
        return s;
      },
      'SUMMARY_DMG_MISMATCH',
    ],
    [
      'missing-buildInfo',
      (s) => {
        delete s.buildInfo;
        return s;
      },
      'SUMMARY_BUILD_INFO_MISSING',
    ],
    [
      'mismatched-buildInfo',
      (s) => {
        s.buildInfo.staging.version = '1.4.0';
        return s;
      },
      'SUMMARY_BUILD_INFO_MISMATCH',
    ],
    [
      'missing-scope',
      (s) => {
        delete s.validationScope;
        return s;
      },
      'SUMMARY_SCOPE_MISSING',
    ],
    [
      'mismatched-scope',
      (s) => {
        s.validationScope = { mode: 'targeted', targetAppVersions: ['2.41.2'] };
        return s;
      },
      'SUMMARY_SCOPE_MISMATCH',
    ],
    [
      'missing-manual-evidence',
      (s) => {
        delete s.liveAcceptance;
        delete s.manualAcceptanceStatus;
        delete s.manualAcceptanceDmgSHA256;
        return s;
      },
      'SUMMARY_MANUAL_ACCEPTANCE_MISSING',
    ],
    [
      'stale-manual-status',
      (s) => {
        s.manualAcceptanceStatus = 'stale';
        return s;
      },
      'SUMMARY_MANUAL_ACCEPTANCE_STALE',
    ],
    [
      'stale-manual-hash',
      (s) => {
        s.manualAcceptanceDmgSHA256 = '9'.repeat(64);
        return s;
      },
      'SUMMARY_MANUAL_ACCEPTANCE_STALE',
    ],
  ];

  for (const [label, override, expectedCode] of cases) {
    const root = makeTempDir(`gb-b4-08-${label}-`);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { digest } = makeCompleteValidFixture(root, override);
    const res = await checkReleaseConsistency({
      root,
      digest,
      strict: true,
      installedApp: join(root, 'old'),
      stagingApp: join(root, 'staged'),
    });
    assert.equal(res.ok, false, `${label}: strict check must reject`);
    assert.ok(
      res.warnings.some((w) => w.code === expectedCode),
      `${label}: expected diagnostic ${expectedCode}, got ${res.warnings.map((w) => w.code).join(',')}`,
    );
  }

  // Complete matching positive control passes with 0 warnings
  {
    const root = makeTempDir('gb-b4-08-valid-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { digest } = makeCompleteValidFixture(root);
    const res = await checkReleaseConsistency({
      root,
      digest,
      strict: true,
      installedApp: join(root, 'old'),
      stagingApp: join(root, 'staged'),
    });
    assert.equal(res.ok, true, `expected ok=true, got warnings: ${JSON.stringify(res.warnings)}`);
    assert.equal(res.warnings.length, 0);
  }
});

test('08: automated fields never inherit prior pass results on failed/missing retry, and manual evidence marks stale on new DMG', async (t) => {
  const root = makeTempDir('gb-b4-08-retry-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { dmgSha } = makeCompleteValidFixture(root);
  const out = join(root, '文档/当前版本验收摘要.json');

  // Existing summary had passed unit=100, browser=50, and manual acceptance bound to old DMG
  const oldDmgSha = '1'.repeat(64);
  const existing = {
    version: '1.4.2',
    dmgSHA256: oldDmgSha,
    liveAcceptance: { screenshots: ['old.png'] },
    manualAcceptanceDmgSHA256: oldDmgSha,
    manualAcceptanceStatus: 'verified',
    automated: {
      unitIntegrationTotal: 100,
      unitIntegrationPassed: 100,
      unitIntegrationFailed: 0,
      browserPassed: 50,
      dictionaryGates: ['2.41.2'],
      nativePageLayouts: 36,
    },
  };
  writeFileSync(out, JSON.stringify(existing, null, 2));

  // New run has NO automated logs yet (e.g., failed before producing logs) and a new DMG hash
  const updated = await updateAcceptance({
    root,
    out,
    dryRun: false,
    installedApp: join(root, 'old'),
    stagingApp: join(root, 'staged'),
    signatureProbe: async () => ({ available: false, strictVerified: false, identity: [] }),
  });
  assert.equal(updated.written, true);
  assert.equal(updated.summary.automated.unitIntegrationPassed, null, 'must not inherit prior unitIntegrationPassed');
  assert.equal(updated.summary.automated.browserPassed, null, 'must not inherit prior browserPassed');
  assert.equal(updated.summary.automated.dictionaryGates, undefined, 'must not inherit prior dictionaryGates');
  assert.equal(updated.summary.automated.nativePageLayouts, 36, 'non-auto manual layout metric preserved');
  assert.equal(updated.summary.dmgSHA256, dmgSha);
  assert.deepEqual(updated.summary.liveAcceptance, existing.liveAcceptance, 'old manual evidence preserved for audit');
  assert.equal(updated.summary.manualAcceptanceDmgSHA256, oldDmgSha);
  assert.equal(updated.summary.manualAcceptanceStatus, 'stale', 'new DMG must mark prior manual acceptance stale');
  assert.equal(updated.summary.acceptanceStage, 'manual_stale');

  // Verify buildSummary directly too
  const direct = buildSummary(existing, {
    at: '2026-12-17T15:00:00.000+08:00',
    version: '1.4.2',
    verifiedAt: null,
    digest: 'b'.repeat(64),
    dmg: '/tmp/x.dmg',
    dmgSHA256: dmgSha,
    installed: '/tmp/app',
    installedFilesVerified: 1,
    automated: {
      unitIntegrationTotal: null,
      unitIntegrationPassed: null,
      unitIntegrationFailed: null,
      unitIntegrationSkipped: null,
      browserPassed: null,
      dictionaryGates: [],
      dictionaryGateFailed: [],
    },
    signatures: {},
    buildInfo: { installed: null, staging: null },
  });
  assert.equal(direct.automated.unitIntegrationPassed, null);
  assert.equal(direct.manualAcceptanceStatus, 'stale');
});

test('08: first-time build (strict=false) issues build_verified stamp without historical stamp, while strict=true refuses to issue/refresh', async (t) => {
  const root = makeTempDir('gb-b4-08-firstbuild-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Minimal valid source tree for sourceDigest + native verified binary
  for (const name of ['src', 'runtime', 'native', 'tools', 'test', 'dict', 'ui-strings', 'assets', 'licenses']) {
    mkdirSync(join(root, name), { recursive: true });
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'gravitybox', version: '1.4.2' }));
  writeFileSync(join(root, 'package-lock.json'), '{}');
  writeFileSync(join(root, 'tsconfig.json'), '{}');
  writeFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'notices');
  mkdirSync(join(root, '.cache'), { recursive: true });
  writeFileSync(join(root, '.cache', 'GravityBox-native-verified'), 'fake-native-bin');

  const { sourceDigest, windowsSourceDigest, listCompiledScripts } = await import('../tools/release-integrity.mjs');
  for (const relScript of await listCompiledScripts(root)) {
    mkdirSync(join(root, 'dist', relScript, '..'), { recursive: true });
    writeFileSync(join(root, 'dist', relScript), '// synthetic');
  }
  const digest = await sourceDigest(root);
  const scope = { mode: 'all', targetAppVersions: ['2.41.2'], historicalUnverified: [] };
  const isolatedInstalledApp = join(root, 'isolated-not-installed', 'GravityBox.app');

  // Cross-platform release consistency check with isolated installedApp path (never reads host /Applications)
  const preCheck = await checkReleaseConsistency({
    root,
    digest,
    strict: true,
    installedApp: isolatedInstalledApp,
  });
  assert.equal(preCheck.ok, false);
  assert.ok(preCheck.warnings.some((w) => w.code === 'DMG_MISSING'));
  assert.ok(preCheck.warnings.some((w) => w.code === 'SUMMARY_MISSING'));

  await t.test('non-macOS fallback stamps build_verified without DMG consistency', async (st) => {
    if (process.platform === 'darwin') {
      st.skip('non-macOS fallback branch');
      return;
    }
    const initialWinDigest = process.platform === 'win32' ? await windowsSourceDigest(root) : null;
    const nonMacStamped = await finalizeReleaseStamp({
      root,
      version: '1.4.2',
      initialDigest: digest,
      initialWinDigest,
      strict: true,
      scope,
      installedApp: isolatedInstalledApp,
    });
    const written = JSON.parse(readFileSync(nonMacStamped.verifiedPath, 'utf8'));
    assert.equal(written.stage, 'build_verified', 'non-macOS platforms must never claim final_verified without DMG consistency');
    assert.equal(written.manualAcceptanceVerified, false);
    assert.equal(written.strictConsistency, false);
  });

  await t.test('macOS strict DMG consistency enforcement and first-build stamp', async (st) => {
    if (process.platform !== 'darwin') {
      st.skip('macOS-only DMG consistency enforcement');
      return;
    }

    // 1) strict=true with no historical stamp/DMG/summary must fail and NOT write verified-release.json
    await assert.rejects(
      () =>
        finalizeReleaseStamp({
          root,
          version: '1.4.2',
          initialDigest: digest,
          initialWinDigest: null,
          strict: true,
          scope,
          installedApp: isolatedInstalledApp,
        }),
      /发布一致性检查未通过/,
    );
    assert.equal(
      existsSync(join(root, '.cache/gate/verified-release.json')),
      false,
      'strict failure must not issue stamp',
    );

    // 2) First-time build (strict=false) succeeds and marks stage=build_verified, manualAcceptanceVerified=false
    const stamped = await finalizeReleaseStamp({
      root,
      version: '1.4.2',
      initialDigest: digest,
      initialWinDigest: null,
      strict: false,
      scope,
      nativeUiTypechecked: true,
      installedApp: isolatedInstalledApp,
    });
    assert.equal(existsSync(stamped.verifiedPath), true);
    const written = JSON.parse(readFileSync(stamped.verifiedPath, 'utf8'));
    assert.equal(written.stage, 'build_verified');
    assert.equal(written.manualAcceptanceVerified, false);
    assert.equal(written.strictConsistency, false);
    assert.deepEqual(written.nativeUi, {
      included: false,
      typechecked: true,
      command: 'npm run test:native-ui',
    });

    // 3) Even after first-time build stamp exists, strict=true still rejects (no summary/DMG) and does NOT overwrite stamp
    const stampBeforeStrict = readFileSync(stamped.verifiedPath, 'utf8');
    await assert.rejects(
      () =>
        finalizeReleaseStamp({
          root,
          version: '1.4.2',
          initialDigest: digest,
          initialWinDigest: null,
          strict: true,
          scope,
          installedApp: isolatedInstalledApp,
        }),
      /发布一致性检查未通过/,
    );
    assert.equal(
      readFileSync(stamped.verifiedPath, 'utf8'),
      stampBeforeStrict,
      'strict failure must not refresh existing stamp',
    );
  });
});

test('09: Audit-#7 & #8 regressions — failed/empty manual evidence never promoted; string targeted scope never degraded to full', async (t) => {
  const dmgSha = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const digest = 'b'.repeat(64);
  const collected = {
    at: '2026-12-18T12:00:00.000+08:00',
    version: '1.4.2',
    verifiedAt: '2026-12-18T11:50:00.000Z',
    digest,
    dmg: '/tmp/GravityBox-1.4.2-arm64.dmg',
    dmgSHA256: dmgSha,
    installed: '/tmp/GravityBox.app',
    installedFilesVerified: 10,
    validationScope: { mode: 'targeted', targetAppVersions: ['2.42.0'], historicalUnverified: ['2.41.2'] },
    automated: {
      unitIntegrationTotal: 10,
      unitIntegrationPassed: 10,
      unitIntegrationFailed: 0,
      unitIntegrationSkipped: 0,
      browserPassed: 46,
      dictionaryGates: ['2.42.0'],
      dictionaryGateFailed: [],
    },
    signatures: {},
    buildInfo: { installed: null, staging: null },
  };

  // #7A: liveAcceptance.passed=false with pending status & matching DMG hash MUST become failed, never verified
  const failedManual = buildSummary(
    {
      dmgSHA256: dmgSha,
      manualAcceptanceDmgSHA256: dmgSha,
      manualAcceptanceStatus: 'pending',
      liveAcceptance: { passed: false, verifiedBy: 'qa' },
    },
    collected,
  );
  assert.equal(failedManual.manualAcceptanceStatus, 'failed');
  assert.equal(failedManual.acceptanceStage, 'manual_failed');
  const failedWarnings = validateAcceptanceSummary(failedManual, {
    version: '1.4.2',
    currentDigest: digest,
    dmgHash: dmgSha,
  });
  assert.ok(failedWarnings.some((w) => w.code === 'SUMMARY_MANUAL_ACCEPTANCE_FAILED'));

  // #7B: empty rollback {} object MUST NOT count as manual evidence or become verified
  const emptyRollback = buildSummary(
    {
      dmgSHA256: dmgSha,
      manualAcceptanceDmgSHA256: dmgSha,
      manualAcceptanceStatus: 'pending',
      rollback: {},
    },
    collected,
  );
  assert.notEqual(emptyRollback.manualAcceptanceStatus, 'verified');
  assert.notEqual(emptyRollback.acceptanceStage, 'final_manual_verified');
  const emptyWarnings = validateAcceptanceSummary(emptyRollback, {
    version: '1.4.2',
    currentDigest: digest,
    dmgHash: dmgSha,
  });
  assert.ok(emptyWarnings.some((w) => w.code === 'SUMMARY_MANUAL_ACCEPTANCE_MISSING'));

  // #7C: pending valid manual evidence with same DMG hash MUST stay pending (auto-collection never promotes)
  const stillPending = buildSummary(
    {
      dmgSHA256: dmgSha,
      manualAcceptanceDmgSHA256: dmgSha,
      manualAcceptanceStatus: 'pending',
      liveAcceptance: { passed: true, screenshots: ['ok.png'] },
    },
    collected,
  );
  assert.equal(stillPending.manualAcceptanceStatus, 'pending');
  assert.equal(stillPending.acceptanceStage, 'package_verified');

  // #8: string validationScope from recordedScopeFields('targeted') round-trips through collectAcceptance & validateAcceptanceSummary
  const root = makeTempDir('gb-b4-09-scope-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.cache/gate'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'gravitybox', version: '1.4.2' }));
  const verifiedObj = {
    version: '1.4.2',
    digest,
    at: '2026-12-18T11:50:00.000Z',
    ...recordedScopeFields({
      mode: 'targeted',
      targetAppVersions: ['2.42.0'],
      historicalUnverified: ['2.41.2'],
    }),
  };
  writeFileSync(join(root, '.cache/gate/verified-release.json'), JSON.stringify(verifiedObj, null, 2));

  const collectedTargeted = await collectAcceptance({
    root,
    installedApp: join(root, 'missing.app'),
    stagingApp: join(root, 'missing-stage.app'),
    signatureProbe: async () => ({ available: false, strictVerified: false, identity: [] }),
  });
  assert.equal(collectedTargeted.validationScope.mode, 'targeted');
  assert.deepEqual(collectedTargeted.validationScope.targetAppVersions, ['2.42.0']);
  assert.deepEqual(collectedTargeted.validationScope.historicalUnverified, ['2.41.2']);

  // Claiming full summary against targeted verified-release.json MUST emit SUMMARY_SCOPE_MISMATCH
  const mismatchWarnings = validateAcceptanceSummary(
    {
      version: '1.4.2',
      sourceDigest: digest,
      revision: digest.slice(0, 8),
      dmgSHA256: dmgSha,
      validationScope: { mode: 'full', targetAppVersions: ['2.42.0'], historicalUnverified: [] },
      buildInfo: { installed: { version: '1.4.2', sourceDigest: digest, revision: digest.slice(0, 8) }, staging: null },
      liveAcceptance: { passed: true, screenshots: ['ok.png'] },
      manualAcceptanceDmgSHA256: dmgSha,
      manualAcceptanceStatus: 'verified',
    },
    { version: '1.4.2', currentDigest: digest, dmgHash: dmgSha, verified: verifiedObj },
  );
  assert.ok(mismatchWarnings.some((w) => w.code === 'SUMMARY_SCOPE_MISMATCH'));

  // Unknown scope format rejected by single parser
  assert.equal(normalizeRecordedValidationScope({ validationScope: 'partial' }).valid, false);
  assert.equal(
    normalizeRecordedValidationScope({
      validationScope: { mode: 'full', targetAppVersions: ['2.42.0'], historicalUnverified: ['2.41.2'] },
    }).valid,
    false,
  );
});
