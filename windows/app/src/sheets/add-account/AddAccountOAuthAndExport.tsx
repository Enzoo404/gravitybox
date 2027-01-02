import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  FilePlus2,
  FolderOpen,
  Globe,
  KeyRound,
  Loader2,
  Search,
} from 'lucide-react';
import { Modal } from '../../components/Modal';
import { displayAccountIdentity } from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import type { AccountRecord } from '../../lib/types';
import { canOpenConfigDirOffline } from '../../pages/accounts/accounts-offline-helpers';

export interface AddAccountBackupAndOAuthProps {
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  maskText: (raw: string | undefined | null) => string;
  locale: ResolvedLocale;
  privacyMaskAccounts: boolean;
  accounts: AccountRecord[];
  activeAccountId: string;
  rawCurrentEmail: string;
  busy: boolean;
  reachable?: boolean;
  hasStateDir?: boolean;
  importMenuOpen: boolean;
  setImportMenuOpen: Dispatch<SetStateAction<boolean>>;
  importMenuRef: RefObject<HTMLDivElement | null>;
  oauthConfigured: boolean;
  oauthSessionId: string | null;
  oauthAuthUrl: string | null;
  copiedAuthUrl: boolean;
  showManualToken: boolean;
  setShowManualToken: Dispatch<SetStateAction<boolean>>;
  refreshToken: string;
  setRefreshToken: (v: string) => void;
  statusMsg: string;
  errorMsg: string;
  exportPickerOpen: boolean;
  setExportPickerOpen: (open: boolean) => void;
  validSelectedExportIds: string[];
  setSelectedExportIds: (ids: string[]) => void;
  toggleExportAccount: (id: string) => void;
  handleImport: (directory: boolean) => Promise<void>;
  handleAutoScanLocal: () => Promise<void>;
  handleExport: () => void;
  handleConfirmExport: () => Promise<void>;
  handleOAuthBegin: () => Promise<void>;
  handleOpenConfigDir: () => Promise<void>;
  handleReopenOAuthUrl: () => Promise<void>;
  handleCopyOAuthUrl: () => Promise<void>;
  handleAddRefreshToken: () => Promise<void>;
  handleCancelOAuthOrClose: () => Promise<void>;
}

export function AddAccountBackupAndOAuth({
  t,
  maskText,
  accounts,
  busy,
  reachable = true,
  hasStateDir = false,
  importMenuOpen,
  setImportMenuOpen,
  importMenuRef,
  oauthConfigured,
  oauthSessionId,
  oauthAuthUrl,
  copiedAuthUrl,
  showManualToken,
  setShowManualToken,
  refreshToken,
  setRefreshToken,
  statusMsg,
  errorMsg,
  handleImport,
  handleAutoScanLocal,
  handleExport,
  handleOAuthBegin,
  handleOpenConfigDir,
  handleReopenOAuthUrl,
  handleCopyOAuthUrl,
  handleAddRefreshToken,
}: Omit<
  AddAccountBackupAndOAuthProps,
  | 'locale'
  | 'privacyMaskAccounts'
  | 'activeAccountId'
  | 'rawCurrentEmail'
  | 'exportPickerOpen'
  | 'setExportPickerOpen'
  | 'validSelectedExportIds'
  | 'setSelectedExportIds'
  | 'toggleExportAccount'
  | 'handleConfirmExport'
>) {
  const manualTokenInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!showManualToken) return;
    const raf = window.requestAnimationFrame(() => {
      const input = manualTokenInputRef.current;
      if (!input) return;
      input.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      input.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [showManualToken]);
  return (
    <>
      {/* Backup & Transfer (Apple Inset Grouped Card: Import pull-down + inset divider + Export) */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', paddingLeft: 4 }}>
          {t('add_account.transfer_section')}
        </div>
        <div className="gb-card" style={{ padding: 13, display: 'flex', flexDirection: 'column', gap: 0 }}>
          {/* Row 1: Import */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              className="gb-icon-badge"
              style={{ background: 'var(--blue-soft)', border: '0.5px solid var(--blue-border)', color: 'var(--blue)' }}
            >
              <FilePlus2 size={15} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('add_account.import_json_title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('add_account.import_json_sub')}
              </div>
            </div>
            <div ref={importMenuRef} style={{ position: 'relative', flexShrink: 0 }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                style={{ minWidth: 108, justifyContent: 'center', gap: 5 }}
                aria-haspopup="menu"
                aria-expanded={importMenuOpen}
                aria-label={t('add_account.import_json_title')}
                disabled={busy || !reachable}
                onClick={() => setImportMenuOpen((v) => !v)}
              >
                <span>{t('add_account.import_menu_btn')}</span>
                <ChevronDown size={12} style={{ opacity: 0.75 }} />
              </button>
              {importMenuOpen && (
                <div
                  role="menu"
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 5px)',
                    right: 0,
                    minWidth: 196,
                    padding: 4,
                    borderRadius: 10,
                    background: 'var(--card-elevated)',
                    border: '1px solid var(--border-strong)',
                    boxShadow: '0 10px 28px rgba(0, 0, 0, 0.22)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                    zIndex: 60,
                  }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-btn gb-btn-sm"
                    style={{
                      width: '100%',
                      justifyContent: 'flex-start',
                      gap: 8,
                      border: 'none',
                      background: 'transparent',
                      boxShadow: 'none',
                      padding: '6px 9px',
                    }}
                    onClick={() => {
                      setImportMenuOpen(false);
                      void handleImport(false);
                    }}
                  >
                    <FilePlus2 size={13} style={{ opacity: 0.78 }} />
                    <span>{t('add_account.import_json_btn')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-btn gb-btn-sm"
                    style={{
                      width: '100%',
                      justifyContent: 'flex-start',
                      gap: 8,
                      border: 'none',
                      background: 'transparent',
                      boxShadow: 'none',
                      padding: '6px 9px',
                    }}
                    onClick={() => {
                      setImportMenuOpen(false);
                      void handleImport(true);
                    }}
                  >
                    <FolderOpen size={13} style={{ opacity: 0.78 }} />
                    <span>{t('add_account.import_folder_btn')}</span>
                  </button>
                  <div className="gb-divider" style={{ margin: '3px 6px' }} />
                  <button
                    type="button"
                    role="menuitem"
                    aria-label={t('add_account.auto_scan_a11y')}
                    className="gb-btn gb-btn-sm"
                    style={{
                      width: '100%',
                      justifyContent: 'flex-start',
                      gap: 8,
                      border: 'none',
                      background: 'transparent',
                      boxShadow: 'none',
                      padding: '6px 9px',
                    }}
                    onClick={() => {
                      setImportMenuOpen(false);
                      void handleAutoScanLocal();
                    }}
                  >
                    <Search size={13} style={{ opacity: 0.78 }} />
                    <span>{t('add_account.auto_scan_btn')}</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="gb-divider" style={{ margin: '11px 0 11px 42px' }} />

          {/* Row 2: Export backup JSON */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              className="gb-icon-badge"
              style={{ background: 'var(--blue-soft)', border: '0.5px solid var(--blue-border)', color: 'var(--blue)' }}
            >
              <Download size={15} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('add_account.export_title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {accounts.length > 0
                  ? t('add_account.export_sub', { count: accounts.length })
                  : t('add_account.export_sub_empty')}
              </div>
            </div>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              style={{ minWidth: 108, justifyContent: 'center' }}
              disabled={busy || !reachable || accounts.length === 0}
              onClick={handleExport}
            >
              {t('add_account.export_btn')}
            </button>
          </div>
        </div>
      </div>

      {/* Card 4: Google OAuth & Manual Refresh Token */}
      <div className="gb-card" style={{ padding: 13, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <div
            className="gb-icon-badge"
            style={{ background: 'var(--blue-soft)', border: '0.5px solid var(--blue-border)', color: 'var(--blue)', marginTop: 1 }}
          >
            <Globe size={15} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600 }}>
              {t('add_account.oauth.title')}
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.45 }}>
              {oauthConfigured
                ? t('add_account.oauth.subtitle')
                : t('oauth.err.missing_client.win')}
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, flexShrink: 0 }}>
            {oauthConfigured ? (
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={busy || !reachable}
                onClick={() => void handleOAuthBegin()}
              >
                {t('add_account.oauth.sign_in_btn')}
              </button>
            ) : (
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={!canOpenConfigDirOffline({ reachable, busy, hasStateDir })}
                onClick={() => void handleOpenConfigDir()}
              >
                <FolderOpen size={12} />
                <span>{t('add_account.oauth.open_config_btn')}</span>
              </button>
            )}
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={busy || !reachable}
              onClick={() => setShowManualToken((v) => !v)}
            >
              <KeyRound size={12} />
              <span>{t('add_account.oauth.manual_token_btn')}</span>
            </button>
          </div>
        </div>

        {oauthSessionId && oauthAuthUrl && (
          <div
            className="gb-subcard"
            style={{
              padding: '9px 11px',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.4 }}>
              {t('add_account.oauth.waiting_callback')}
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                onClick={() => void handleReopenOAuthUrl()}
              >
                <ExternalLink size={12} />
                <span>{t('add_account.oauth.reopen_browser_btn')}</span>
              </button>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                onClick={() => void handleCopyOAuthUrl()}
              >
                {copiedAuthUrl ? <Check size={12} /> : <Copy size={12} />}
                <span>
                  {copiedAuthUrl ? t('common.copied') : t('add_account.oauth.copy_link_btn')}
                </span>
              </button>
            </div>
          </div>
        )}

        {showManualToken && (
          <div style={{ display: 'flex', gap: 8, paddingTop: 6, borderTop: '1px solid var(--divider)' }}>
            <input
              ref={manualTokenInputRef}
              type="password"
              className="gb-input"
              style={{ flex: 1 }}
              aria-label={t('add_account.oauth.manual_token_btn')}
              placeholder={t('add_account.oauth.manual_token_placeholder')}
              value={refreshToken}
              disabled={busy || !reachable}
              onChange={(e) => setRefreshToken(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && reachable) void handleAddRefreshToken();
              }}
            />
            <button
              type="button"
              className="gb-btn gb-btn-primary gb-btn-sm"
              disabled={busy || !reachable || !refreshToken.trim()}
              onClick={() => void handleAddRefreshToken()}
            >
              {t('common.save')}
            </button>
          </div>
        )}
      </div>

      {(statusMsg || errorMsg) && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontSize: 12,
            color: errorMsg ? 'var(--danger)' : 'var(--text-secondary)',
            padding: '2px 2px 0',
          }}
        >
          {busy && <Loader2 size={14} className="gb-spin" style={{ color: 'var(--blue)', flexShrink: 0 }} />}
          <span>{maskText(errorMsg || statusMsg)}</span>
        </div>
      )}
    </>
  );
}

export function ExportAccountPickerModal({
  open,
  onClose,
  t,
  locale,
  privacyMaskAccounts,
  reachable = true,
  accounts,
  activeAccountId,
  rawCurrentEmail,
  validSelectedExportIds,
  setSelectedExportIds,
  toggleExportAccount,
  handleConfirmExport,
}: {
  open: boolean;
  onClose: () => void;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  locale: ResolvedLocale;
  privacyMaskAccounts: boolean;
  reachable?: boolean;
  accounts: AccountRecord[];
  activeAccountId: string;
  rawCurrentEmail: string;
  validSelectedExportIds: string[];
  setSelectedExportIds: (ids: string[]) => void;
  toggleExportAccount: (id: string) => void;
  handleConfirmExport: () => Promise<void>;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      maxWidth={430}
      ariaLabelledBy="gb-export-picker-title"
    >
      <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
        <h3 id="gb-export-picker-title" style={{ margin: 0, fontSize: 15.5, fontWeight: 700, lineHeight: 1.35 }}>
          {t('accounts.export.confirm_title')}
        </h3>
        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
          {t('accounts.export.confirm_body')}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)' }}>
            {t('accounts.export.select_title', {
              selected: validSelectedExportIds.length,
              total: accounts.length,
            })}
          </span>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={validSelectedExportIds.length >= accounts.length}
              onClick={() => setSelectedExportIds(accounts.map((acc) => acc.id))}
            >
              {t('accounts.export.select_all')}
            </button>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={validSelectedExportIds.length === 0}
              onClick={() => setSelectedExportIds([])}
            >
              {t('accounts.export.select_none')}
            </button>
          </div>
        </div>

        <div
          style={{
            maxHeight: 200,
            overflowY: 'auto',
            border: '1px solid var(--border)',
            borderRadius: 8,
            background: 'var(--surface-muted)',
            padding: '6px 8px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          {accounts.map((acc) => {
            const checked = validSelectedExportIds.includes(acc.id);
            const customLabel = typeof acc.custom_label === 'string' ? acc.custom_label.trim() : '';
            const rawName = customLabel || acc.name;
            const identity = displayAccountIdentity(rawName, acc.email, locale, privacyMaskAccounts);
            const isActive =
              (Boolean(activeAccountId) && acc.id === activeAccountId) ||
              (Boolean(rawCurrentEmail) && acc.email.toLowerCase() === rawCurrentEmail.toLowerCase());
            const labelText =
              identity.name && identity.email && identity.name.toLowerCase() !== identity.email.toLowerCase()
                ? locale === 'en'
                  ? `${identity.name} (${identity.email})`
                  : `${identity.name}（${identity.email}）`
                : identity.email || identity.name || acc.id;
            return (
              <label
                key={acc.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '4px 4px',
                  borderRadius: 6,
                  cursor: 'pointer',
                  fontSize: 12.5,
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  style={{ accentColor: 'var(--blue)' }}
                  onChange={() => toggleExportAccount(acc.id)}
                />
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={labelText}
                >
                  {labelText}
                </span>
                {isActive && (
                  <span style={{ fontSize: 11, color: 'var(--blue)', fontWeight: 500, flexShrink: 0 }}>
                    {t('accounts.export.current_tag')}
                  </span>
                )}
              </label>
            );
          })}
        </div>

        <div className="gb-divider" />

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="gb-btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="gb-btn gb-btn-danger"
            disabled={!reachable || validSelectedExportIds.length === 0}
            onClick={() => void handleConfirmExport()}
          >
            {validSelectedExportIds.length > 0
              ? t('accounts.export.confirm_action_count', { count: validSelectedExportIds.length })
              : t('accounts.export.confirm_action')}
          </button>
        </div>
      </div>
    </Modal>
  );
}
