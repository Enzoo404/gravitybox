import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { resolveCockpitAccountsPaths } from '../dist/account-backup.js';
import { AccountsManager } from '../dist/accounts.js';

test('account-backup: 从 antigravity-cockpit 目录/索引自动探测并批量导入账号且零凭据泄露', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gb-cockpit-import-'));
  try {
    const fakeHome = join(root, 'home');
    const stateDir = join(root, 'state');
    const cockpitRoot = join(fakeHome, '.antigravity_cockpit');
    const cockpitAccountsDir = join(cockpitRoot, 'accounts');
    mkdirSync(cockpitAccountsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    writeFileSync(
      join(cockpitRoot, 'accounts.json'),
      JSON.stringify({
        accounts: [{ id: 'acc-1', email: 'cockpit-demo@example.test', name: 'Cockpit Demo' }],
        current_account_id: 'acc-1',
      })
    );
    writeFileSync(
      join(cockpitAccountsDir, 'acc-1.json'),
      JSON.stringify({
        id: 'acc-1',
        email: 'cockpit-demo@example.test',
        name: 'Cockpit Demo',
        token: {
          access_token: 'TEST_COCKPIT_ACCESS_PLACEHOLDER',
          refresh_token: 'TEST_COCKPIT_REFRESH_PLACEHOLDER',
          expiry_timestamp: 1800000000,
          email: 'cockpit-demo@example.test',
        },
      })
    );

    const emptyHome = join(root, 'empty-home');
    mkdirSync(emptyHome, { recursive: true });
    const manager = new AccountsManager(stateDir);

    const notFound = await manager.importAccountsFromCockpit(emptyHome);
    assert.equal(notFound.found, false);
    assert.equal(notFound.imported, 0);

    // 传入根目录或 accounts.json 也能智能展开到 accounts/ 子目录
    const viaIndexFile = await resolveCockpitAccountsPaths(fakeHome, [join(cockpitRoot, 'accounts.json')], {});
    assert.deepEqual(viaIndexFile.resolvedPaths, [cockpitAccountsDir]);

    const importedRes = await manager.importAccountsFromCockpit(fakeHome);
    assert.equal(importedRes.found, true);
    assert.equal(importedRes.imported, 1);
    assert.equal(importedRes.updated, 0);
    const list = await manager.loadIndex();
    assert.equal(list.accounts.some((a) => a.email === 'cockpit-demo@example.test'), true);
    const rawResp = JSON.stringify(importedRes);
    assert.equal(rawResp.includes('TEST_COCKPIT_REFRESH_PLACEHOLDER'), false);
    assert.equal(rawResp.includes('TEST_COCKPIT_ACCESS_PLACEHOLDER'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
