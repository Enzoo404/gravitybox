import type { Dispatch, RefObject, SetStateAction } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  MoreHorizontal,
  Pencil,
  RotateCw,
  Trash2,
  UserPlus,
} from 'lucide-react';
import { QuotaGroupsGrid } from '../../components/QuotaBar';
import { TierBadge } from '../../components/TierBadge';
import {
  displayAccountIdentity,
  formatShortDateTime,
  normalizeTier,
} from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import { formatCollapsedQuotaSummary, parseQuotaContract } from '../../lib/quota';
import {
  fuseAccountWithSshHosts,
  sshStateI18nKey,
  sshStatePillClass,
  type NormalizedSshEnv,
} from '../../lib/ssh';
import type { AccountRecord } from '../../lib/types';

export interface AccountsListSectionProps {
  accounts: AccountRecord[];
  activeAccountId: string;
  recommendedId: string | null;
  collapsedIds: Set<string>;
  refreshingAccountIds: Set<string>;
  sshByLocalId: Map<string, NormalizedSshEnv[]>;
  unmanagedSshHosts: NormalizedSshEnv[];
  dragId: string | null;
  dragOverId: string | null;
  openMenuId: string | null;
  menuContainerRef: RefObject<HTMLDivElement | null>;
  reachable: boolean;
  reconnecting?: boolean;
  onReconnect?: () => void;
  switchingAccount: boolean;
  quotaRefreshing: boolean;
  remoteSyncing: boolean;
  masked: boolean;
  locale: ResolvedLocale;
  isDark: boolean;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  maskText: (raw: string | undefined | null) => string;
  setAddOpen: (open: boolean) => void;
  setDragId: (id: string | null) => void;
  setDragOverId: Dispatch<SetStateAction<string | null>>;
  setOpenMenuId: Dispatch<SetStateAction<string | null>>;
  setRenameTarget: (target: { id: string; email: string; name?: string } | null) => void;
  toggleSingleCollapse: (id: string) => void;
  handleDropReorder: (sourceId: string, targetId: string) => Promise<void>;
  handleMove: (id: string, delta: number) => Promise<void>;
  handleDelete: (acc: AccountRecord) => Promise<void>;
  interactiveSwitchAccount: (acc: AccountRecord) => Promise<void>;
  refreshSingleAccountQuota: (id: string) => Promise<void>;
  refreshRemoteEnvironments: (envId?: string) => Promise<void>;
}

export function AccountsListSection({
  accounts,
  activeAccountId,
  recommendedId,
  collapsedIds,
  refreshingAccountIds,
  sshByLocalId,
  unmanagedSshHosts,
  dragId,
  dragOverId,
  openMenuId,
  menuContainerRef,
  reachable,
  reconnecting,
  onReconnect,
  switchingAccount,
  quotaRefreshing,
  remoteSyncing,
  masked,
  locale,
  isDark,
  t,
  maskText,
  setAddOpen,
  setDragId,
  setDragOverId,
  setOpenMenuId,
  setRenameTarget,
  toggleSingleCollapse,
  handleDropReorder,
  handleMove,
  handleDelete,
  interactiveSwitchAccount,
  refreshSingleAccountQuota,
  refreshRemoteEnvironments,
}: AccountsListSectionProps) {
  return (
    <>
      {/* Accounts List */}
      {accounts.length === 0 ? (
        <div
          className="gb-card"
          style={{
            padding: '44px 20px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            textAlign: 'center',
            gap: 8,
          }}
        >
          <UserPlus size={32} style={{ color: 'var(--text-secondary)', opacity: 0.7 }} />
          <div style={{ fontSize: 15, fontWeight: 600 }}>
            {reachable ? t('accounts.empty.title') : t('menu_panel.usage.service_offline')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            {reachable ? t('accounts.empty.subtitle') : t('assistant_account.service_not_ready')}
          </div>
          {reachable ? (
            <button
              type="button"
              className="gb-btn gb-btn-primary"
              style={{ marginTop: 8 }}
              onClick={() => setAddOpen(true)}
            >
              {t('accounts.add_btn')}
            </button>
          ) : onReconnect ? (
            <button
              type="button"
              className="gb-btn gb-btn-primary"
              data-testid="win-accounts-reconnect-btn"
              style={{ marginTop: 8 }}
              disabled={Boolean(reconnecting)}
              onClick={onReconnect}
            >
              {t('common.reconnect')}
            </button>
          ) : null}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {accounts.map((acc, index) => {
            const matchedHosts = sshByLocalId.get(acc.id);
            const { fused: effectiveAcc, quotaFromHost } = fuseAccountWithSshHosts(acc, matchedHosts, locale);
            const isActive = acc.id === activeAccountId;
            const isCollapsed = collapsedIds.has(acc.id);
            const isRecommended = acc.id === recommendedId && !isActive;
            const isRefreshing = refreshingAccountIds.has(acc.id);
            const canSwitch = !isActive && !acc.disabled && !acc.validation_blocked;
            const identity = displayAccountIdentity(effectiveAcc.name, effectiveAcc.email, locale, masked);
            const displayName = identity.name;
            const displayEmail = identity.email;
            const tier = normalizeTier(effectiveAcc.subscription_tier, locale);
            const contract = parseQuotaContract(effectiveAcc as Record<string, unknown>, locale);
            const updatedTs = Number(
              effectiveAcc.quota_last_updated ??
                effectiveAcc.quotaLastUpdated ??
                (effectiveAcc.quota as { last_updated?: number } | null)?.last_updated ??
                0,
            );
            const needsAuth = effectiveAcc.credentialReadiness?.state === 'needs_authorization';

            return (
              <div
                key={acc.id}
                draggable={!isActive && reachable}
                onDragStart={() => !isActive && reachable && setDragId(acc.id)}
                onDragOver={(e) => {
                  if (!isActive && reachable && dragId && dragId !== acc.id) {
                    e.preventDefault();
                    setDragOverId(acc.id);
                  }
                }}
                onDragLeave={() => setDragOverId((cur) => (cur === acc.id ? null : cur))}
                onDrop={(e) => {
                  e.preventDefault();
                  if (reachable && dragId) void handleDropReorder(dragId, acc.id);
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setDragOverId(null);
                }}
                className={`gb-card gb-card-interactive ${isActive ? 'gb-card-active' : ''}`}
                style={{
                  padding: 16,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 11,
                  outline: dragOverId === acc.id ? '2px dashed var(--blue)' : undefined,
                  opacity: dragId === acc.id ? 0.6 : 1,
                }}
              >
                {/* Header Row */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flexWrap: 'wrap' }}>
                      <span
                        style={{
                          fontSize: 15,
                          fontWeight: 700,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {displayName}
                      </span>
                      <TierBadge tier={tier} />
                      {isRecommended && (
                        <span className="gb-pill gb-pill-success">{t('accounts.badge.recommended')}</span>
                      )}
                      {(sshByLocalId.get(acc.id) ?? []).map((matchedHost) => (
                        <span
                          key={matchedHost.id || matchedHost.hostLabel}
                          className={`gb-pill gb-pill-truncate ${sshStatePillClass(matchedHost.state)}`}
                          title={`${matchedHost.hostLabel} · ${t(sshStateI18nKey(matchedHost.state))}`}
                        >
                          <span className="gb-ellipsis-text">
                            {t('ssh.context.remote', { host: matchedHost.hostLabel })}
                          </span>
                        </span>
                      ))}
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: '2px 8px',
                        marginTop: 2,
                        fontSize: 11.5,
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <span
                        className="selectable"
                        style={{
                          minWidth: 120,
                          flex: '1 1 auto',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {displayEmail}
                      </span>
                      {isCollapsed && (
                        <span
                          className="tabular"
                          style={{
                            color: 'var(--pill-neutral-text)',
                            fontWeight: 500,
                            maxWidth: '100%',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {formatCollapsedQuotaSummary(contract, locale)}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Card Actions */}
                  <div
                    style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0, position: 'relative' }}
                    ref={openMenuId === acc.id ? menuContainerRef : undefined}
                  >
                    {canSwitch && (
                      <button
                        type="button"
                        className="gb-btn gb-btn-sm"
                        disabled={!reachable || switchingAccount}
                        onClick={() => void interactiveSwitchAccount(acc)}
                      >
                        {t('accounts.switch_btn')}
                      </button>
                    )}

                    {isRefreshing && (
                      <span className="gb-pill gb-pill-blue">
                        <RotateCw size={10} className="gb-spin" />
                      </span>
                    )}

                    <button
                      type="button"
                      className="gb-btn gb-btn-ghost gb-icon-btn"
                      data-account-menu-trigger={acc.id}
                      aria-haspopup="menu"
                      aria-expanded={openMenuId === acc.id}
                      disabled={!reachable}
                      onClick={() => {
                        if (!reachable) return;
                        setOpenMenuId((cur) => (cur === acc.id ? null : acc.id));
                      }}
                      aria-label={t('accounts.a11y.actions', { account: displayName || displayEmail })}
                    >
                      <MoreHorizontal size={15} />
                    </button>

                    <button
                      type="button"
                      className="gb-btn gb-btn-ghost gb-icon-btn"
                      onClick={() => toggleSingleCollapse(acc.id)}
                      aria-label={
                        isCollapsed
                          ? t('accounts.a11y.expand_details', { account: displayName || displayEmail })
                          : t('accounts.a11y.collapse_details', { account: displayName || displayEmail })
                      }
                    >
                      {isCollapsed ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
                    </button>

                    {/* Actions Dropdown */}
                    {openMenuId === acc.id && (
                      <div className="gb-dropdown">
                        <button
                          type="button"
                          className="gb-dropdown-item"
                          disabled={!reachable || quotaRefreshing || isRefreshing}
                          onClick={() => {
                            setOpenMenuId(null);
                            void refreshSingleAccountQuota(acc.id);
                          }}
                        >
                          <RotateCw size={13} />
                          <span>{isRefreshing ? t('accounts.menu.refreshing') : t('common.refresh_quota')}</span>
                        </button>
                        <div className="gb-dropdown-sep" />
                        <button
                          type="button"
                          className="gb-dropdown-item"
                          disabled={!reachable}
                          onClick={() => {
                            setOpenMenuId(null);
                            if (!reachable) return;
                            setRenameTarget({ id: acc.id, email: acc.email, name: acc.name });
                          }}
                        >
                          <Pencil size={13} />
                          <span>{t('accounts.menu.rename')}</span>
                        </button>
                        <button
                          type="button"
                          className="gb-dropdown-item"
                          disabled={
                            !reachable ||
                            isActive ||
                            index <= (accounts.some((a) => a.id === activeAccountId) ? 1 : 0)
                          }
                          onClick={() => void handleMove(acc.id, -1)}
                        >
                          <ArrowUp size={13} />
                          <span>{t('accounts.menu.move_up')}</span>
                        </button>
                        <button
                          type="button"
                          className="gb-dropdown-item"
                          disabled={!reachable || isActive || index >= accounts.length - 1}
                          onClick={() => void handleMove(acc.id, 1)}
                        >
                          <ArrowDown size={13} />
                          <span>{t('accounts.menu.move_down')}</span>
                        </button>
                        <div className="gb-dropdown-sep" />
                        <button
                          type="button"
                          className="gb-dropdown-item danger"
                          disabled={!reachable || isActive}
                          onClick={() => void handleDelete(acc)}
                        >
                          <Trash2 size={13} />
                          <span>{t('accounts.menu.remove')}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Expanded Quota Details */}
                {!isCollapsed && (
                  <>
                    <div className="gb-divider" />
                    {contract.displayGroups.length > 0 ? (
                      <QuotaGroupsGrid
                        coreGroups={contract.coreGroups}
                        standaloneGroups={contract.standaloneGroups}
                        locale={locale}
                        isDark={isDark}
                      />
                    ) : (
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        {t('menu_panel.quota.no_record')}
                      </div>
                    )}

                    {needsAuth && (
                      <div style={{ fontSize: 11.5, color: 'var(--warning)' }}>
                        {t('accounts.auth_warning')}
                      </div>
                    )}

                    {effectiveAcc.quota_refresh_error && (
                      <div style={{ fontSize: 11.5, color: 'var(--warning)' }}>
                        {maskText(effectiveAcc.quota_refresh_error)}
                      </div>
                    )}

                    {(updatedTs > 0 || quotaFromHost) && (
                      <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        {[
                          updatedTs > 0
                            ? contract.standbyMode === 'snapshot_cooldown_elapsed'
                              ? t('accounts.standby.reset_passed')
                              : contract.standbyMode === 'snapshot_cooling'
                              ? t('accounts.standby.recorded_at', { time: formatShortDateTime(updatedTs) })
                              : t('accounts.updated_at', { time: formatShortDateTime(updatedTs) })
                            : '',
                          quotaFromHost ? t('accounts.ssh.quota_from_remote', { host: quotaFromHost }) : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Remote SSH Unmanaged Accounts (Read-Only, VC-P2-33) */}
      {unmanagedSshHosts.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <span style={{ fontSize: 13.5, fontWeight: 700 }}>{t('accounts.ssh.remote_section_title')}</span>
                <span className="gb-pill gb-pill-neutral">
                  {t('accounts.ssh.remote_section_count', { count: unmanagedSshHosts.length })}
                </span>
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('accounts.ssh.remote_section_subtitle')}
              </div>
            </div>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={!reachable || remoteSyncing}
              onClick={() => void refreshRemoteEnvironments()}
            >
              <RotateCw size={12} className={remoteSyncing ? 'gb-spin' : undefined} />
              <span>{t('common.refresh')}</span>
            </button>
          </div>

          {unmanagedSshHosts.map((host) => {
            const remoteCardKey = `ssh:${host.id || host.hostLabel}`;
            const remoteCollapsed = collapsedIds.has(remoteCardKey);
            const remoteContract = parseQuotaContract(host.raw as Record<string, unknown>, locale, { compact: true });
            const remoteTier = normalizeTier(host.tier, locale);
            const remoteIdentity = displayAccountIdentity(host.name, host.email, locale, masked);
            return (
              <div
                key={host.id || host.hostLabel}
                className="gb-card"
                style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 9 }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 14, fontWeight: 700 }}>
                        {host.email || host.name ? remoteIdentity.name : host.hostLabel}
                      </span>
                      {host.tier && <TierBadge tier={remoteTier} />}
                      <span
                        className={`gb-pill gb-pill-truncate ${sshStatePillClass(host.state)}`}
                        title={host.hostLabel}
                      >
                        <span className="gb-ellipsis-text">
                          {t('accounts.ssh.used_on_host', { host: host.hostLabel })} · {t(sshStateI18nKey(host.state))}
                        </span>
                      </span>
                      <span className="gb-pill gb-pill-neutral">{t('accounts.ssh.remote_section_readonly_note')}</span>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: '2px 8px',
                        fontSize: 11.5,
                        color: 'var(--text-secondary)',
                        marginTop: 2,
                      }}
                    >
                      <span>
                        {[
                          host.email ? remoteIdentity.email : '',
                          host.windowCount > 0 ? t('accounts.ssh.remote_window_count', { count: host.windowCount }) : '',
                          t('accounts.ssh.remote_readonly_hint'),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                      {remoteCollapsed && (
                        <span className="tabular" style={{ color: 'var(--pill-neutral-text)', fontWeight: 500 }}>
                          {formatCollapsedQuotaSummary(remoteContract, locale)}
                        </span>
                      )}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="gb-btn gb-btn-sm"
                      disabled={!reachable || remoteSyncing}
                      onClick={() => void refreshRemoteEnvironments(host.id)}
                    >
                      <RotateCw size={11.5} className={remoteSyncing ? 'gb-spin' : undefined} />
                      <span>{t('common.refresh')}</span>
                    </button>
                    <button
                      type="button"
                      className="gb-btn gb-btn-ghost gb-icon-btn"
                      onClick={() => toggleSingleCollapse(remoteCardKey)}
                      aria-label={
                        remoteCollapsed
                          ? t('accounts.a11y.expand_details', { account: host.hostLabel })
                          : t('accounts.a11y.collapse_details', { account: host.hostLabel })
                      }
                    >
                      {remoteCollapsed ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
                    </button>
                  </div>
                </div>

                {!remoteCollapsed && (
                  <>
                    {remoteContract.displayGroups.length > 0 && (
                      <>
                        <div className="gb-divider" />
                        <QuotaGroupsGrid
                          coreGroups={remoteContract.coreGroups}
                          standaloneGroups={remoteContract.standaloneGroups}
                          locale={locale}
                          isDark={isDark}
                          compact
                        />
                      </>
                    )}

                    {host.lastError && (
                      <div style={{ fontSize: 11, color: 'var(--warning)' }}>{maskText(host.lastError)}</div>
                    )}

                    {host.quotaLastUpdated > 0 && (
                      <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        {t('accounts.ssh.quota_from_remote', { host: host.hostLabel })} ·{' '}
                        {t('accounts.updated_at', { time: formatShortDateTime(host.quotaLastUpdated) })}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
