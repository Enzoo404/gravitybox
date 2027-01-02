export interface MaintenanceScanLike {
  retentionDays?: number;
}

export interface MaintenanceHeroView {
  primaryText: string;
  subtitleText: string;
  subtitleTone: 'muted' | 'warning';
}

export function resolveMaintenanceHeroView(params: {
  reachable: boolean;
  scan: MaintenanceScanLike | null;
  scanError: string | null;
  selectedBytes: number;
  formatBytes: (bytes: number) => string;
  maskText: (raw: string | undefined | null) => string;
  t: (key: string) => string;
}): MaintenanceHeroView {
  const { reachable, scan, scanError, selectedBytes, formatBytes, maskText, t } = params;
  const trimmedErr = (scanError ?? '').trim();
  if (!reachable && !scan) {
    return {
      primaryText: '—',
      subtitleText: t('maintenance.hero.waiting_service'),
      subtitleTone: 'warning',
    };
  }
  if (trimmedErr && !scan) {
    return {
      primaryText: t('maintenance.hero.scan_failed'),
      subtitleText: maskText(trimmedErr),
      subtitleTone: 'warning',
    };
  }
  if (trimmedErr && scan) {
    return {
      primaryText: formatBytes(selectedBytes),
      subtitleText: maskText(trimmedErr),
      subtitleTone: 'warning',
    };
  }
  if (!scan) {
    return {
      primaryText: t('maintenance.hero.scanning'),
      subtitleText: t('maintenance.simple.hero_subtitle'),
      subtitleTone: 'muted',
    };
  }
  if (!reachable) {
    return {
      primaryText: formatBytes(selectedBytes),
      subtitleText: t('maintenance.hero.waiting_service'),
      subtitleTone: 'warning',
    };
  }
  return {
    primaryText: formatBytes(selectedBytes),
    subtitleText: t('maintenance.simple.hero_subtitle'),
    subtitleTone: 'muted',
  };
}

export function canRunMaintenanceClean(params: {
  busy: boolean;
  reachable: boolean;
  scan: MaintenanceScanLike | null;
  scanError: string | null;
  retentionDays: number;
  selectedBytes: number;
  selectedScopesCount: number;
}): boolean {
  const { busy, reachable, scan, scanError, retentionDays, selectedBytes, selectedScopesCount } = params;
  if (busy || !reachable || !scan) return false;
  if ((scanError ?? '').trim()) return false;
  if (typeof scan.retentionDays === 'number' && scan.retentionDays !== retentionDays) return false;
  return selectedBytes > 0 && selectedScopesCount > 0;
}

export function canToggleMaintenanceScope(params: {
  busy: boolean;
  reachable: boolean;
  bytes: number;
}): boolean {
  return !params.busy && params.reachable && params.bytes > 0;
}

export function canRunMaintenanceRestore(params: {
  busy: boolean;
  reachable: boolean;
  hasRestorableSnapshot: boolean;
}): boolean {
  return !params.busy && params.reachable && params.hasRestorableSnapshot;
}
