import { defaultAntigravityInstallDirs, isPathUnder, normalizePathForCompare } from './paths.js';
import type {
  Win32AppProcess,
  WindowsDetachedDaemonKind,
  WindowsProcessClassification,
} from './win32-helper-types.js';

function windowsExeBasenameLower(exePath: string, cmdLine: string): string {
  const norm = normalizePathForCompare(exePath || '', 'win32');
  if (norm) {
    const slash = norm.lastIndexOf('/');
    return slash >= 0 ? norm.slice(slash + 1) : norm;
  }
  const trimmed = cmdLine.trim();
  if (!trimmed) return '';
  const firstToken = trimmed.startsWith('"')
    ? trimmed.slice(1, Math.max(1, trimmed.indexOf('"', 1)))
    : (trimmed.split(/\s+/)[0] ?? '');
  const normTok = normalizePathForCompare(firstToken, 'win32');
  const slash = normTok.lastIndexOf('/');
  return slash >= 0 ? normTok.slice(slash + 1) : normTok;
}

const WINDOWS_INSIDERS_PATH_RE = /\/antigravity(?:\s*-\s*|\s+)insiders(?:\/|$)/i;
const WINDOWS_INSIDERS_EXE_RE = /^antigravity(?:\s*-\s*|\s+)insiders\.exe$/i;

/**
 * Classify Windows Antigravity processes using the same isolation contract as macOS:
 * - Excludes `chrome_crashpad_handler.exe`
 * - Flags any Insiders executable under Insiders roots
 * - Distinguishes live UI / browser helpers from detached background daemons (`language_server` / `sidecar`)
 */
export function classifyWindowsProcesses(
  processes: Win32AppProcess[],
  stableAppPath: string,
  installDirs: string[] = defaultAntigravityInstallDirs(),
): WindowsProcessClassification {
  const cleanDir = (dir: string) => dir.replace(/[\\/]+$/, '');
  const stableRoots = Array.from(new Set([
    stableAppPath,
    ...installDirs.map((dir) => `${cleanDir(dir)}\\Antigravity`),
  ].filter(Boolean)));
  const insidersRoots = Array.from(new Set(
    installDirs.flatMap((dir) => {
      const base = cleanDir(dir);
      return [
        `${base}\\Antigravity - Insiders`,
        `${base}\\Antigravity Insiders`,
        `${base}\\Antigravity-Insiders`,
      ];
    }),
  ));
  const isInsidersProcess = (proc: Win32AppProcess, exeName: string): boolean => {
    if (insidersRoots.some((root) => isPathUnder(proc.exePath, root, 'win32'))) return true;
    const normExe = normalizePathForCompare(proc.exePath, 'win32');
    return WINDOWS_INSIDERS_PATH_RE.test(normExe) || WINDOWS_INSIDERS_EXE_RE.test(exeName);
  };

  const byPid = new Map<number, Win32AppProcess>();
  const uiRootPids = new Set<number>();
  for (const proc of processes) {
    byPid.set(proc.pid, proc);
    const exeName = windowsExeBasenameLower(proc.exePath, proc.cmdLine);
    if (proc.role === 'crashpad' || exeName === 'chrome_crashpad_handler.exe') continue;
    if (isInsidersProcess(proc, exeName)) continue;
    if (proc.role === 'ui' || (proc.role === undefined && exeName === 'antigravity.exe')) {
      uiRootPids.add(proc.pid);
    }
  }

  const hasUiAncestor = (proc: Win32AppProcess): boolean => {
    if (typeof proc.ppid !== 'number' || proc.ppid <= 0) return false;
    const visited = new Set<number>([proc.pid]);
    let cur = proc.ppid;
    while (cur > 0 && !visited.has(cur)) {
      if (uiRootPids.has(cur)) return true;
      visited.add(cur);
      const parent = byPid.get(cur);
      if (!parent || typeof parent.ppid !== 'number' || parent.ppid <= 0) break;
      cur = parent.ppid;
    }
    return false;
  };

  let uiRunning = false;
  let insidersRunning = false;
  const detachedDaemons: WindowsProcessClassification['detachedDaemons'] = [];

  for (const proc of processes) {
    const exeName = windowsExeBasenameLower(proc.exePath, proc.cmdLine);
    if (
      proc.role === 'crashpad' ||
      exeName === 'chrome_crashpad_handler.exe' ||
      exeName === 'chrome_crashpad_handler'
    ) {
      continue;
    }
    if (isInsidersProcess(proc, exeName)) {
      insidersRunning = true;
      continue;
    }
    const matchesStable = stableRoots.some((root) => isPathUnder(proc.exePath, root, 'win32'));
    if (!matchesStable && proc.role === undefined) {
      continue;
    }

    if (proc.role === 'detached_daemon') {
      const kind: WindowsDetachedDaemonKind = exeName.includes('language_server') ? 'language_server' : 'sidecar';
      detachedDaemons.push({
        pid: proc.pid,
        ppid: proc.ppid ?? 0,
        kind,
        exePath: proc.exePath,
        cmdLine: proc.cmdLine,
      });
      continue;
    }

    if (proc.role === 'ui') {
      uiRunning = true;
      continue;
    }

    const isLsExe = exeName.startsWith('language_server');
    const isSidecarCmd =
      proc.cmdLine.includes('sidecar_sdk') && !/--type=(renderer|gpu-process|utility|zygote|broker|ppapi)\b/i.test(proc.cmdLine);
    if (proc.role === undefined && (isLsExe || isSidecarCmd)) {
      const attachedToUi = typeof proc.ppid === 'number' && proc.ppid > 0
        ? hasUiAncestor(proc)
        : uiRootPids.size > 0;
      if (!attachedToUi) {
        detachedDaemons.push({
          pid: proc.pid,
          ppid: proc.ppid ?? 0,
          kind: isLsExe ? 'language_server' : 'sidecar',
          exePath: proc.exePath,
          cmdLine: proc.cmdLine,
        });
        continue;
      }
    }

    uiRunning = true;
  }

  const presentKinds = new Set(detachedDaemons.map((d) => d.kind));
  const detachedDaemonKinds: WindowsDetachedDaemonKind[] = (['language_server', 'sidecar'] as const).filter((k) =>
    presentKinds.has(k),
  );

  return {
    uiRunning,
    insidersRunning,
    detachedDaemons,
    detachedDaemonKinds,
  };
}
