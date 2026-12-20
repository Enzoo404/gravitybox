import type { AccountRecord, EnvironmentNode } from '../lib/types';
import type { AppContextValue } from './app-context-types';

export function selectArbitratedEnvironments(
  status: AppContextValue['status'],
  dashboard: AppContextValue['dashboard'],
): EnvironmentNode[] {
  const statusEnvs = Array.isArray(status.environments) ? status.environments : null;
  const dashEnvs = Array.isArray(dashboard?.environments) ? dashboard.environments : null;
  let raw: EnvironmentNode[] | undefined;
  if (statusEnvs && dashEnvs) {
    const statusInst = status.environmentsInstanceId;
    const dashInst = dashboard?.environmentsInstanceId;
    if (statusInst && dashInst && statusInst !== dashInst) {
      raw = statusEnvs;
    } else {
      const statusRev = Number(status.environmentsRevision ?? -1);
      const dashRev = Number(dashboard?.environmentsRevision ?? -1);
      raw = Number.isFinite(statusRev) && Number.isFinite(dashRev) && dashRev > statusRev ? dashEnvs : statusEnvs;
    }
  } else {
    raw = statusEnvs ?? dashEnvs ?? dashboard?.remoteSessions ?? status.remoteSessions ?? [];
  }
  return Array.isArray(raw) ? raw : [];
}

export function filterSshEnvironments(environments: readonly EnvironmentNode[]): EnvironmentNode[] {
  return environments.filter((env) => {
    const id = String(env.environmentId ?? env.id ?? '').trim();
    const kind = String(env.kind ?? '')
      .trim()
      .toLowerCase();
    return kind === 'ssh' || id.startsWith('ssh:') || id.startsWith('host:');
  });
}

export function collectKnownEmails(params: {
  statusActiveAccountEmail?: string | null;
  statusLiveAccountEmail?: string | null;
  dashboardActiveEmail?: string | null;
  accounts: readonly AccountRecord[];
  sshEnvironments: readonly EnvironmentNode[];
}): string[] {
  const set = new Set<string>();
  const push = (raw: unknown) => {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (s) set.add(s);
  };
  push(params.statusActiveAccountEmail);
  push(params.statusLiveAccountEmail);
  push(params.dashboardActiveEmail);
  for (const acc of params.accounts) {
    push(acc.email);
  }
  for (const env of params.sshEnvironments) {
    const rec = env as Record<string, unknown>;
    const quotaObj = rec.quota && typeof rec.quota === 'object' ? (rec.quota as Record<string, unknown>) : null;
    push(rec.accountEmail);
    push(rec.account_email);
    push(env.email);
    push(quotaObj?.email);
  }
  return Array.from(set);
}

export function resolveActiveAccountId(
  accounts: readonly AccountRecord[],
  accountsPayload: AppContextValue['accountsPayload'],
  liveAccountEmail?: string | null,
): string {
  const liveEmail = (liveAccountEmail ?? '').trim().toLowerCase();
  if (liveEmail) {
    const matched = accounts.find((a) => a.email.toLowerCase() === liveEmail);
    if (matched) return matched.id;
  }
  return accountsPayload?.activeId ?? accountsPayload?.currentAccountId ?? '';
}
