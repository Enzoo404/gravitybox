import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react';
import { Check, ChevronDown, CircleUserRound, Layers } from 'lucide-react';
import type { NormalizedSshEnv } from '../lib/ssh';

export interface ScopeDropdownMenuTestIds {
  trigger?: string;
  menu?: string;
  envAll?: string;
  envLocal?: string;
  envHost?: (hostId: string) => string;
  accountAll?: string;
  account?: (accountId: string) => string;
}

export interface ScopeDropdownMenuProps {
  menuRef: RefObject<HTMLDivElement | null>;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  triggerLabel: string;
  triggerActive: boolean;
  triggerLabelMaxWidth?: number;
  ariaLabel?: string;
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  hasSsh: boolean;
  showAccountSection: boolean;
  normalizedSshHosts: NormalizedSshEnv[];
  environmentId: string;
  onSelectEnvironment: (id: string) => void;
  envShareTextById: Map<string, string>;
  accountId: string;
  onSelectAccount: (id: string) => void;
  accountOptions: Array<{ id: string; label: string }>;
  formatHostLabel: (host: NormalizedSshEnv) => string;
  groupSshHosts?: boolean;
  envFooter?: ReactNode;
  testIds?: ScopeDropdownMenuTestIds;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function ScopeDropdownMenu({
  menuRef,
  triggerRef,
  triggerLabel,
  triggerActive,
  triggerLabelMaxWidth,
  ariaLabel,
  open,
  setOpen,
  hasSsh,
  showAccountSection,
  normalizedSshHosts,
  environmentId,
  onSelectEnvironment,
  envShareTextById,
  accountId,
  onSelectAccount,
  accountOptions,
  formatHostLabel,
  groupSshHosts = false,
  envFooter,
  testIds,
  t,
}: ScopeDropdownMenuProps) {
  const onlineHosts = open ? normalizedSshHosts.filter((h) => h.state === 'online' || h.state === 'auth_expired') : [];
  const offlineHosts = open ? normalizedSshHosts.filter((h) => h.state !== 'online' && h.state !== 'auth_expired') : [];

  const renderHostButton = (host: NormalizedSshEnv) => {
    const isSelected = environmentId === host.id;
    const label = formatHostLabel(host);
    const shareText = envShareTextById.get(host.id);
    return (
      <button
        key={host.id}
        type="button"
        role="menuitemradio"
        aria-checked={isSelected}
        data-testid={testIds?.envHost ? testIds.envHost(host.id) : undefined}
        className={`gb-usage-scope-item${isSelected ? ' is-selected' : ''}`}
        onClick={() => {
          onSelectEnvironment(host.id);
          setOpen(false);
        }}
      >
        <span className="gb-usage-scope-item-main">
          <span className="gb-usage-scope-item-check">{isSelected && <Check size={12} />}</span>
          <span className="gb-usage-scope-item-label">{label}</span>
        </span>
        {shareText && <span className="gb-usage-scope-item-meta tabular">{shareText}</span>}
      </button>
    );
  };

  return (
    <div ref={menuRef} style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        type="button"
        data-testid={testIds?.trigger}
        className={`gb-usage-pill-trigger${triggerActive ? ' is-active' : ''}`}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        {hasSsh ? (
          <Layers size={12.5} className="gb-usage-pill-icon" />
        ) : (
          <CircleUserRound size={12.5} className="gb-usage-pill-icon" />
        )}
        <span
          style={
            triggerLabelMaxWidth !== undefined
              ? { maxWidth: triggerLabelMaxWidth, overflow: 'hidden', textOverflow: 'ellipsis' }
              : undefined
          }
        >
          {triggerLabel}
        </span>
        <ChevronDown size={11.5} className="gb-usage-pill-chevron" />
      </button>

      {open && (
        <div role="menu" className="gb-dropdown gb-usage-scope-menu" data-testid={testIds?.menu}>
          {hasSsh && (
            <>
              {showAccountSection && (
                <div className="gb-usage-scope-section">{t('usage.scope.section.environment')}</div>
              )}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={environmentId === 'all'}
                data-testid={testIds?.envAll}
                className={`gb-usage-scope-item${environmentId === 'all' ? ' is-selected' : ''}`}
                onClick={() => {
                  onSelectEnvironment('all');
                  setOpen(false);
                }}
              >
                <span className="gb-usage-scope-item-main">
                  <span className="gb-usage-scope-item-check">{environmentId === 'all' && <Check size={12} />}</span>
                  <span className="gb-usage-scope-item-label">{t('ssh.scope.all')}</span>
                </span>
                {(envShareTextById.has('local') || normalizedSshHosts.length > 0) && (
                  <span className="gb-usage-scope-item-meta tabular">100%</span>
                )}
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={environmentId === 'local'}
                data-testid={testIds?.envLocal}
                className={`gb-usage-scope-item${environmentId === 'local' ? ' is-selected' : ''}`}
                onClick={() => {
                  onSelectEnvironment('local');
                  setOpen(false);
                }}
              >
                <span className="gb-usage-scope-item-main">
                  <span className="gb-usage-scope-item-check">{environmentId === 'local' && <Check size={12} />}</span>
                  <span className="gb-usage-scope-item-label">{t('ssh.scope.local')}</span>
                </span>
                {envShareTextById.get('local') && (
                  <span className="gb-usage-scope-item-meta tabular">{envShareTextById.get('local')}</span>
                )}
              </button>
              {groupSshHosts ? (
                <>
                  {onlineHosts.length > 0 && (
                    <>
                      <div className="gb-usage-scope-divider" />
                      <div className="gb-usage-scope-section">{t('ssh.picker.group.online')}</div>
                      {onlineHosts.map(renderHostButton)}
                    </>
                  )}
                  {offlineHosts.length > 0 && (
                    <>
                      <div className="gb-usage-scope-divider" />
                      <div className="gb-usage-scope-section">{t('ssh.picker.group.offline')}</div>
                      {offlineHosts.map(renderHostButton)}
                    </>
                  )}
                </>
              ) : (
                [...onlineHosts, ...offlineHosts].map(renderHostButton)
              )}
              {envFooter}
              {showAccountSection && <div className="gb-usage-scope-divider" />}
            </>
          )}

          {showAccountSection && (
            <>
              {hasSsh && <div className="gb-usage-scope-section">{t('usage.scope.section.account')}</div>}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={accountId === 'all'}
                data-testid={testIds?.accountAll}
                className={`gb-usage-scope-item${accountId === 'all' ? ' is-selected' : ''}`}
                onClick={() => {
                  onSelectAccount('all');
                  setOpen(false);
                }}
              >
                <span className="gb-usage-scope-item-main">
                  <span className="gb-usage-scope-item-check">{accountId === 'all' && <Check size={12} />}</span>
                  <span className="gb-usage-scope-item-label">{t('usage.account.all')}</span>
                </span>
              </button>
              {accountOptions.map((acc) => {
                const isSelected = accountId === acc.id;
                return (
                  <button
                    key={acc.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    data-testid={testIds?.account ? testIds.account(acc.id) : undefined}
                    className={`gb-usage-scope-item${isSelected ? ' is-selected' : ''}`}
                    onClick={() => {
                      onSelectAccount(acc.id);
                      setOpen(false);
                    }}
                  >
                    <span className="gb-usage-scope-item-main">
                      <span className="gb-usage-scope-item-check">{isSelected && <Check size={12} />}</span>
                      <span className="gb-usage-scope-item-label">{acc.label}</span>
                    </span>
                  </button>
                );
              })}
            </>
          )}
        </div>
      )}
    </div>
  );
}
