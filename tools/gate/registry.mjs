import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildGovernanceGates } from './registry-governance.mjs';
import { buildNodeGates } from './registry-node.mjs';
import { buildPlatformGates } from './registry-platform.mjs';
import { classifyChangedFiles } from './scope.mjs';

export { finalizeReleaseStamp } from './release-stamp.mjs';

const MANAGED_JS_RE =
  /^(?:src|runtime|tools|test|windows\/app\/src|windows\/app\/scripts|windows\/tools)\/.*\.(?:ts|tsx|js|mjs)$/;

/**
 * 声明式全仓门禁注册表（commit / push / pr / release 唯一真源）。
 */
export function buildGateRegistry() {
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';

  return [...buildGovernanceGates(), ...buildNodeGates({ isMac, isWin }), ...buildPlatformGates({ isMac, isWin })];
}

export function buildPushContext(root, changedFiles, { addedFiles = [], checkDiffFormat = false } = {}) {
  const scope = classifyChangedFiles(changedFiles);
  const onlyDocs =
    scope.docs &&
    !scope.coreTs &&
    !scope.runtime &&
    !scope.native &&
    !scope.windows &&
    !scope.toolsOrTests &&
    !scope.unknown;
  const needsBackendTests = Boolean(
    scope.coreTs ||
      scope.runtime ||
      scope.toolsOrTests ||
      scope.winJsTools ||
      scope.unknown ||
      changedFiles.length === 0,
  );
  const changedManagedJs = changedFiles.filter((f) => MANAGED_JS_RE.test(f) && existsSync(join(root, f)));
  const addedManagedJs = addedFiles.filter((f) => MANAGED_JS_RE.test(f) && existsSync(join(root, f)));
  const formatTargets = checkDiffFormat ? changedManagedJs : addedManagedJs;
  return { scope, onlyDocs, needsBackendTests, changedManagedJs, addedManagedJs, formatTargets };
}
