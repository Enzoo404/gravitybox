import { AccountsListSection } from './accounts/AccountsListSection';
import { resolveAccountsOfflineMode } from './accounts/accounts-offline-helpers';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Gauge,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Server,
  SlidersHorizontal,
} from 'lucide-react';
import { ToggleSwitch } from '../components/ToggleSwitch';
import { useAccountsState, useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import {
  displayAccountIdentity,
  formatDetachedDaemonKinds,
  maskEmailsInText,
} from '../lib/format';
import {
  classifyCloseAntigravityFailure,
  inspectAntigravityProcessState,
} from '../lib/process-preflight';
import {
  monitoredModelDisplayName,
} from '../lib/quota';
import {
  fuseAccountWithSshHosts,
  normalizeAndSortSshHosts,
  partitionSshHostsByAccount,
} from '../lib/ssh';
import { backendRequest, launchAntigravity } from '../lib/tauri';
import type { AccountRecord } from '../lib/types';
import { AccountPolicyModal } from '../sheets/AccountPolicyModal';
import { AddAccountModal } from '../sheets/AddAccountModal';
import { RenameAccountModal } from '../sheets/RenameAccountModal';

export function AccountsPage() {
  const { t, locale, isDark, config, maskText } = useAppShell();
  const { reachable, reconnecting, sshEnvironments, remoteSyncing } = useLiveStatus();
  const {
    accounts,
    activeAccountId,
    hasPendingSwitch,
    autoSwitchConfig,
    autoSwitchPreview,
    quotaRefreshing,
    refreshingAccountIds,
    switchingAccount,
  } = useAccountsState();
  const {
    updateConfig,
    fetchAccounts,
    fetchAutoSwitch,
    refreshAllQuotas,
    refreshSingleAccountQuota,
    refreshRemoteEnvironments,
    closeAntigravitySafely,
    interactiveSwitchAccount,
    reconnectBackend,
    showToast,
    askConfirm,
  } = useAppActions();

  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ id: string; email: string; name?: string } | null>(null);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const prevCollapsedPrefRef = useRef<boolean | null>(null);
  const knownAccountIdsRef = useRef<Set<string>>(new Set());

  // VC-P2-35: Only bulk-reset collapse state when config.accountsCollapsed flips; keep manually expanded cards when accounts change
  useEffect(() => {
    const pref = Boolean(config.accountsCollapsed);
    const currentIds = new Set(accounts.map((a) => a.id));
    if (prevCollapsedPrefRef.current !== pref) {
      prevCollapsedPrefRef.current = pref;
      knownAccountIdsRef.current = currentIds;
      setCollapsedIds(pref ? new Set(currentIds) : new Set());
      return;
    }
    setCollapsedIds((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (currentIds.has(id) || id.startsWith('ssh:')) next.add(id);
      }
      if (pref) {
        for (const a of accounts) {
          if (!knownAccountIdsRef.current.has(a.id)) next.add(a.id);
        }
      }
      knownAccountIdsRef.current = currentIds;
      return next;
    });
  }, [config.accountsCollapsed, accounts]);

  useEffect(() => {
    if (!openMenuId) return;
    const activeMenuId = openMenuId;
    const onDocClick = (e: MouseEvent) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
        setOpenMenuId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpenMenuId(null);
        const trigger = document.querySelector<HTMLButtonElement>(
          `[data-account-menu-trigger="${CSS.escape(activeMenuId)}"]`,
        );
        trigger?.focus();
      }
    };
    document.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [openMenuId]);

  useEffect(() => {
    if (!reachable) {
      setOpenMenuId(null);
      setDragId(null);
      setDragOverId(null);
    }
  }, [reachable]);

  const allCollapsed = accounts.length > 0 && accounts.every((a) => collapsedIds.has(a.id));

  const toggleAllCollapse = () => {
    const nextCollapsed = !allCollapsed;
    setCollapsedIds(nextCollapsed ? new Set(accounts.map((a) => a.id)) : new Set());
    void updateConfig({ accountsCollapsed: nextCollapsed });
  };

  const toggleSingleCollapse = (id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleToggleAutoSwitch = async (enabled: boolean) => {
    if (!reachable || policyBusy) return;
    setPolicyBusy(true);
    try {
      await backendRequest({ command: 'auto_switch_set', config: { enabled } });
      await fetchAutoSwitch();
      showToast(enabled ? t('accounts.smart_switch.enabled_msg') : t('accounts.smart_switch.disabled_msg'));
    } catch (err) {
      showToast(
        t('accounts.smart_switch.save_failed', { error: err instanceof Error ? err.message : String(err) }),
        true,
      );
    } finally {
      setPolicyBusy(false);
    }
  };

  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [reordering, setReordering] = useState(false);

  const handleRollback = async () => {
    if (!reachable || rollbackBusy) return;
    setRollbackBusy(true);
    try {
    const procState = await inspectAntigravityProcessState({ allowPreflightFailure: true });
    if (procState.insidersRunning) {
      showToast(t('assistant_account.insiders_running'), true);
      return;
    }

    const { uiRunning: hasUiRunning, detachedCount, detachedKinds, detachedPids, needClose, detachedOnly } = procState;
    const kindsLabel = formatDetachedDaemonKinds(detachedKinds, t, locale);

    const confirmed = await askConfirm({
      title: t('accounts.rollback.confirm_title'),
      body: detachedOnly
        ? t('accounts.rollback.detached_confirm_body', { count: detachedCount, kinds: kindsLabel })
        : t('accounts.rollback.confirm_body'),
      confirmLabel: detachedOnly
        ? t('accounts.rollback.detached_confirm_action')
        : t('accounts.rollback.confirm_action'),
      danger: true,
    });
    if (!confirmed) return;

    if (needClose) {
      const outcome = await closeAntigravitySafely(18_000, 'switch', detachedOnly).catch(() => ({
        closed: false,
        reason: 'error',
      }));
      if (!outcome.closed) {
        const notice = classifyCloseAntigravityFailure({
          reason: outcome.reason,
          context: 'rollback',
          detachedOnly,
          kindsLabel,
          detachedPids,
          t,
        });
        showToast(notice.message, notice.isError);
        return;
      }
    }

    try {
      try {
        const res = await backendRequest<{
          message?: string;
          partial?: boolean;
          cliPending?: number;
          cliExternalConflicts?: number;
        }>({ command: 'account_switch_rollback' });
        const isPartial =
          res?.partial === true || (res?.cliPending ?? 0) > 0 || (res?.cliExternalConflicts ?? 0) > 0;
        showToast(res?.message || t('accounts.rollback.restored'), isPartial);
      } finally {
        if (hasUiRunning) {
          await launchAntigravity().catch((e) => {
            showToast(
              t('assistant.relaunch_failed', { detail: e instanceof Error ? e.message : String(e) }),
              true,
            );
          });
        }
      }
      await fetchAccounts();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
    } finally {
      setRollbackBusy(false);
    }
  };

  const handleReorder = async (ids: string[]) => {
    if (!reachable || reordering) return;
    setReordering(true);
    try {
      await backendRequest({ command: 'account_reorder', ids });
      await fetchAccounts();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setReordering(false);
    }
  };

  const handleMove = async (id: string, delta: number) => {
    if (!reachable) return;
    const idx = accounts.findIndex((a) => a.id === id);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= accounts.length) return;
    if (id === activeAccountId || accounts[targetIdx].id === activeAccountId) return;
    const ids = accounts.map((a) => a.id);
    [ids[idx], ids[targetIdx]] = [ids[targetIdx], ids[idx]];
    setOpenMenuId(null);
    await handleReorder(ids);
  };

  const handleDropReorder = async (sourceId: string, targetId: string) => {
    setDragId(null);
    setDragOverId(null);
    if (!reachable || !sourceId || !targetId || sourceId === targetId) return;
    if (sourceId === activeAccountId || targetId === activeAccountId) return;
    const ids = accounts.map((a) => a.id);
    const from = ids.indexOf(sourceId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved);
    await handleReorder(ids);
  };

  const handleDelete = async (acc: AccountRecord) => {
    setOpenMenuId(null);
    if (!reachable) return;
    if (acc.id === activeAccountId) {
      showToast(t('accounts.delete.cannot_active'), true);
      return;
    }
    const maskedEmail = displayAccountIdentity(acc.name, acc.email, locale, Boolean(config.privacyMaskAccounts)).email;
    const confirmed = await askConfirm({
      title: t('accounts.delete.confirm_title'),
      body: t('accounts.delete.confirm_body', { email: maskedEmail || acc.email }),
      confirmLabel: t('accounts.delete.confirm_action'),
      danger: true,
    });
    if (!confirmed) return;
    try {
      const delRes = await backendRequest<{
        recoveryPurge?: { status?: string; pending?: boolean; message?: string };
      }>({ command: 'account_delete', id: acc.id });
      const purgePending =
        delRes?.recoveryPurge?.pending === true || delRes?.recoveryPurge?.status === 'pending';
      if (purgePending) {
        showToast(
          delRes.recoveryPurge?.message || t('accounts.delete.success_recovery_pending'),
          true,
        );
      } else {
        showToast(t('accounts.delete.success'));
      }
      await fetchAccounts();
    } catch (err) {
      showToast(
        t('accounts.delete.failed', { error: err instanceof Error ? err.message : String(err) }),
        true,
      );
    }
  };

  const recommendedId =
    autoSwitchConfig.enabled && autoSwitchPreview?.shouldSwitch
      ? (autoSwitchPreview.account?.id ?? autoSwitchPreview.bestCandidate?.id ?? null)
      : null;

  const monitoredLabel = monitoredModelDisplayName(autoSwitchConfig.monitored_model, locale, accounts);

  const masked = Boolean(config.privacyMaskAccounts);

  const previewReason = useMemo(() => {
    const raw = autoSwitchPreview?.reason || t('accounts.smart_switch.best_current');
    if (!masked || !autoSwitchPreview?.reason) return raw;
    const knownEmails = [
      autoSwitchPreview.account?.email,
      autoSwitchPreview.bestCandidate?.email,
      autoSwitchPreview.currentAccount?.email,
      ...accounts.map((a) => a.email),
    ];
    return maskEmailsInText(raw, knownEmails, true);
  }, [accounts, autoSwitchPreview, masked, t]);

  const privacyActionTitle = masked
    ? t('accounts.privacy.show')
    : t('accounts.privacy.hide');
  const privacyLabel = `${privacyActionTitle} (Ctrl+Shift+M)`;

  const normalizedSshHosts = useMemo(
    () => normalizeAndSortSshHosts(sshEnvironments, t('ssh.remote_fallback'), { masked, locale }),
    [locale, masked, sshEnvironments, t],
  );

  // VC-P2-33: Merge matched SSH hosts onto local account cards; keep only unmanaged SSH hosts in bottom read-only section
  const { sshByLocalId, unmanagedSshHosts } = useMemo(
    () => partitionSshHostsByAccount(normalizedSshHosts, accounts),
    [accounts, normalizedSshHosts],
  );

  const staleAccountsCount = useMemo(
    () =>
      accounts.filter((a) => {
        const { fused } = fuseAccountWithSshHosts(a, sshByLocalId.get(a.id), locale);
        const sg = fused.staleGroups ?? fused.stale_groups;
        return Array.isArray(sg) && sg.length > 0;
      }).length,
    [accounts, locale, sshByLocalId],
  );

  const offlineMode = resolveAccountsOfflineMode({ reachable, accountCount: accounts.length });

  return (
    <div className="gb-page-inner gb-fade-in">
      {/* Page Header */}
      <div className="gb-page-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <h1 className="gb-page-title">{t('accounts.title')}</h1>
          <button
            type="button"
            className="gb-btn gb-privacy-eye-btn gb-icon-btn"
            style={{
              width: 26,
              height: 26,
            }}
            aria-label={privacyLabel}
            aria-pressed={masked}
            title={privacyLabel}
            onClick={() => void updateConfig({ privacyMaskAccounts: !masked })}
          >
            <span key={masked ? 'off' : 'on'} className="gb-privacy-eye-glyph">
              {masked ? <EyeOff size={14} /> : <Eye size={14} />}
            </span>
          </button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {accounts.length > 0 && (
            <button type="button" className="gb-btn gb-btn-sm" onClick={toggleAllCollapse}>
              {allCollapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
              <span>{allCollapsed ? t('accounts.expand_all') : t('accounts.collapse_all')}</span>
            </button>
          )}
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={!reachable || quotaRefreshing}
            onClick={() => void refreshAllQuotas()}
          >
            <RotateCw size={12} className={quotaRefreshing ? 'gb-spin' : undefined} />
            <span>{t('common.refresh_quota')}</span>
          </button>
          <button
            type="button"
            className="gb-btn gb-btn-primary gb-btn-sm"
            disabled={!reachable}
            onClick={() => {
              if (!reachable) return;
              setAddOpen(true);
            }}
          >
            <span>{t('accounts.manage_btn')}</span>
          </button>
        </div>
      </div>

      {offlineMode === 'offline_cached' && (
        <div
          className="gb-card"
          data-testid="win-accounts-offline-banner"
          style={{
            padding: '10px 14px',
            border: '1px solid color-mix(in srgb, var(--warning) 30%, transparent)',
            background: 'color-mix(in srgb, var(--warning) 8%, transparent)',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <AlertTriangle size={15} style={{ color: 'var(--warning)', flexShrink: 0 }} />
          <span style={{ flex: 1, fontSize: 12.5, color: 'var(--warning)' }}>
            {t('menu_panel.usage.service_offline')}
          </span>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            data-testid="win-accounts-reconnect-btn"
            disabled={reconnecting}
            onClick={() => void reconnectBackend()}
          >
            {t('common.reconnect')}
          </button>
        </div>
      )}

      {/* Pending Switch Recovery Banner */}
      {hasPendingSwitch && (
        <div
          className="gb-card"
          style={{
            padding: '10px 14px',
            border: '1px solid var(--blue-border)',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <RotateCcw size={16} style={{ color: 'var(--blue)', flexShrink: 0 }} />
          <span style={{ flex: 1, fontSize: 12.5 }}>{t('accounts.pending_recovery')}</span>
          <button
            type="button"
            className="gb-btn gb-btn-primary gb-btn-sm"
            disabled={!reachable || rollbackBusy || switchingAccount}
            onClick={() => void handleRollback()}
          >
            {t('accounts.rollback_btn')}
          </button>
        </div>
      )}

      {/* Standby Advisor Policy Card */}
      <div
        className="gb-card"
        style={{
          padding: 14,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          borderColor: autoSwitchConfig.enabled ? 'var(--blue-border)' : undefined,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
          <div
            className={`gb-icon-well ${autoSwitchConfig.enabled ? 'gb-icon-well--blue' : 'gb-icon-well--slate'}`}
            style={{ width: 28, height: 28, borderRadius: 7.5 }}
          >
            <RefreshCw size={14} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t('accounts.smart_switch.title')}</span>
              <span className={`gb-pill ${autoSwitchConfig.enabled ? 'gb-pill-blue' : 'gb-pill-neutral'}`}>
                {autoSwitchConfig.enabled
                  ? t('accounts.smart_switch.enabled_badge', { threshold: autoSwitchConfig.reserve_percentage })
                  : t('accounts.smart_switch.disabled')}
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
              {autoSwitchConfig.enabled
                ? t('accounts.smart_switch.subtitle', {
                    monitored: monitoredLabel,
                    threshold: autoSwitchConfig.reserve_percentage,
                    min: autoSwitchConfig.candidate_min_percentage,
                  })
                : t('accounts.smart_switch.subtitle_inactive')}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={!reachable}
              onClick={() => {
                if (!reachable) return;
                setPolicyOpen(true);
              }}
            >
              <SlidersHorizontal size={12} />
              <span>{t('accounts.smart_switch.config_btn')}</span>
            </button>
            <ToggleSwitch
              checked={autoSwitchConfig.enabled}
              disabled={!reachable || policyBusy}
              onChange={(next) => void handleToggleAutoSwitch(next)}
              ariaLabel={t('accounts.smart_switch.a11y')}
            />
          </div>
        </div>

        {accounts.length > 0 && autoSwitchConfig.enabled && autoSwitchPreview && (
          <>
            <div className="gb-divider" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <Gauge size={14} style={{ color: 'var(--blue)', flexShrink: 0 }} />
              <span style={{ flex: 1, fontSize: 12, color: 'var(--text-secondary)' }}>
                {previewReason}
              </span>
              {autoSwitchPreview.shouldSwitch && recommendedId && recommendedId !== activeAccountId && (
                <button
                  type="button"
                  className="gb-btn gb-btn-primary gb-btn-sm"
                  disabled={!reachable || switchingAccount}
                  onClick={() => {
                    if (!reachable) return;
                    const target = accounts.find((a) => a.id === recommendedId);
                    if (target) void interactiveSwitchAccount(target);
                  }}
                >
                  {t('accounts.switch_recommended_btn')}
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {/* Stale quota groups summary banner (VC-P2-33) */}
      {staleAccountsCount > 0 && (
        <div
          className="gb-subcard"
          style={{
            padding: '8px 12px',
            fontSize: 11.5,
            color: 'var(--warning)',
          }}
        >
          {t('accounts.stale.summary_banner', { count: staleAccountsCount })}
        </div>
      )}

      {/* SSH Local-Only Scope Notice (v1.2.0) */}
      {normalizedSshHosts.length > 0 && (
        <div
          className="gb-subcard"
          style={{
            padding: '8px 12px',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontSize: 11.5,
            color: 'var(--text-secondary)',
          }}
        >
          <Server size={13} style={{ color: 'var(--blue)', flexShrink: 0 }} />
          <span>{t('accounts.ssh.local_only_banner')}</span>
        </div>
      )}

      <AccountsListSection
        accounts={accounts}
        activeAccountId={activeAccountId}
        recommendedId={recommendedId}
        collapsedIds={collapsedIds}
        refreshingAccountIds={refreshingAccountIds}
        sshByLocalId={sshByLocalId}
        unmanagedSshHosts={unmanagedSshHosts}
        dragId={dragId}
        dragOverId={dragOverId}
        openMenuId={openMenuId}
        menuContainerRef={menuContainerRef}
        reachable={reachable}
        reconnecting={reconnecting}
        onReconnect={() => void reconnectBackend()}
        switchingAccount={switchingAccount}
        quotaRefreshing={quotaRefreshing}
        remoteSyncing={remoteSyncing}
        masked={masked}
        locale={locale}
        isDark={isDark}
        t={t}
        maskText={maskText}
        setAddOpen={setAddOpen}
        setDragId={setDragId}
        setDragOverId={setDragOverId}
        setOpenMenuId={setOpenMenuId}
        setRenameTarget={setRenameTarget}
        toggleSingleCollapse={toggleSingleCollapse}
        handleDropReorder={handleDropReorder}
        handleMove={handleMove}
        handleDelete={handleDelete}
        interactiveSwitchAccount={interactiveSwitchAccount}
        refreshSingleAccountQuota={refreshSingleAccountQuota}
        refreshRemoteEnvironments={refreshRemoteEnvironments}
      />

      <AddAccountModal open={addOpen} onClose={() => setAddOpen(false)} />
      <AccountPolicyModal open={policyOpen} onClose={() => setPolicyOpen(false)} />
      <RenameAccountModal account={renameTarget} onClose={() => setRenameTarget(null)} />
    </div>
  );
}
