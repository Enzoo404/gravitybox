import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { checkLatestGitHubRelease } from '../dist/main.js';

test('9-04: checkLatestGitHubRelease 区分仅含 macOS 资产与含完整 Windows x64 资产的 Release', async () => {
  const macOnlyFetch = async () =>
    new Response(
      JSON.stringify({
        tag_name: 'v9.9.9',
        html_url: 'https://github.com/Enzoo404/gravitybox/releases/tag/v9.9.9',
        published_at: '2026-12-01T00:00:00Z',
        draft: false,
        prerelease: false,
        assets: [
          { name: 'GravityBox-9.9.9-arm64.dmg' },
          { name: 'GravityBox-9.9.9-arm64.dmg.sha256' },
          { name: 'release-manifest.json' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  const macOnlyRes = await checkLatestGitHubRelease({ fetchImpl: macOnlyFetch, currentVersion: '1.3.1', webProbe: false });
  assert.equal(macOnlyRes.ok, true);
  assert.equal(macOnlyRes.hasUpdate, true);
  assert.equal(macOnlyRes.windowsAssetAvailable, false, '仅有 macOS 资产时必须标记 windowsAssetAvailable=false');

  const dualPlatformFetch = async () =>
    new Response(
      JSON.stringify({
        tag_name: 'v9.9.9',
        html_url: 'https://github.com/Enzoo404/gravitybox/releases/tag/v9.9.9',
        published_at: '2026-12-01T00:00:00Z',
        draft: false,
        prerelease: false,
        assets: [
          { name: 'GravityBox-9.9.9-arm64.dmg' },
          { name: 'GravityBox-9.9.9-arm64.dmg.sha256' },
          { name: 'GravityBox-9.9.9-win-x64.zip' },
          { name: 'GravityBox-9.9.9-win-x64.zip.sha256' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  const dualRes = await checkLatestGitHubRelease({ fetchImpl: dualPlatformFetch, currentVersion: '1.3.1', webProbe: false });
  assert.equal(dualRes.ok, true);
  assert.equal(dualRes.windowsAssetAvailable, true, '含配对 Windows ZIP 与 .sha256 时必须标记 windowsAssetAvailable=true');
});

test('9-03: NSIS 安装脚本先展开到同卷暂存目录并验哨兵再原子切换，绝不先删旧 resources', async () => {
  const nsi = await readFile(new URL('../tools/gravitybox-win.nsi', import.meta.url), 'utf8');
  const stageIdx = nsi.indexOf('CreateDirectory "$INSTDIR\\.gb-upgrade-stage"');
  const backupIdx = nsi.indexOf('Rename "$INSTDIR\\resources" "$INSTDIR\\.gb-upgrade-backup\\resources"');
  const promoteIdx = nsi.indexOf('Rename "$INSTDIR\\.gb-upgrade-stage\\resources" "$INSTDIR\\resources"');
  assert.ok(stageIdx > 0, '必须先创建同卷暂存目录');
  assert.ok(backupIdx > stageIdx, '必须先完成暂存展开与校验，再备份旧 resources');
  assert.ok(promoteIdx > backupIdx, '必须在备份旧 resources 后再迁入新 resources');
  assert.equal(nsi.includes('RMDir /r "$INSTDIR\\resources"\n  ${EndIf}\n\n  SetOutPath "$INSTDIR"'), false);
});

test('9-05: Windows starPrompt 在 localStorage 不可用时隐藏更新弹窗 Star 提示', async () => {
  const src = await readFile(new URL('../windows/app/src/lib/starPrompt.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('isStarPromptStorageAvailable'));
  assert.ok(src.includes('if (dismissed || !isStarPromptStorageAvailable()) return false;'));
});
