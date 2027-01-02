import { AddAccountBackupAndOAuth, ExportAccountPickerModal } from './add-account/AddAccountOAuthAndExport';
import { useEffect, useRef, useState } from 'react';
import {
  UserCheck,
  UserPlus,
} from 'lucide-react';
import { Modal } from '../components/Modal';
import { useApp } from '../context/AppContext';
import { displayAccountIdentity } from '../lib/format';
import {
  backendRequest,
  getAppInfo,
  openExternalUrl,
  openFolder,
  pickImportJsonFiles,
  pickSaveJsonPath,
} from '../lib/tauri';
import { pollBackendTaskUntilDone, type BackendTaskItem } from '../lib/task-polling';

type OAuthLoginPhase =
  | 'waiting'
  | 'exchanging'
  | 'saving'
  | 'succeeded'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired';

interface OAuthBeginReply {
  id?: string;
  url?: string;
  authUrl?: string;
}

interface OAuthStatusReply {
  id?: string;
  phase?: OAuthLoginPhase | string;
  state?: string;
  status?: string;
  error?: string;
  message?: string;
  expiresAt?: number;
}

/**
 * Strictly validate that an OAuth authorization URL targets Google's HTTPS OAuth endpoint
 * before passing it to the OS browser launcher or exposing copy/reopen fallback actions.
 */
function isSafeGoogleOAuthUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'accounts.google.com' &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function AddAccountModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { t, locale, config, appInfo, reachable, status, accounts, activeAccountId, refreshAll, showToast, askConfirm, maskText } = useApp();
  const [busy, setBusy] = useState(false);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const [exportPickerOpen, setExportPickerOpen] = useState(false);
  const [selectedExportIds, setSelectedExportIds] = useState<string[]>([]);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [showManualToken, setShowManualToken] = useState(false);
  const [refreshToken, setRefreshToken] = useState('');
  const [oauthSessionId, setOauthSessionId] = useState<string | null>(null);
  const [oauthAuthUrl, setOauthAuthUrl] = useState('');
  const [copiedAuthUrl, setCopiedAuthUrl] = useState(false);
  const importMenuRef = useRef<HTMLDivElement | null>(null);
  const pollRef = useRef<number | null>(null);
  const oauthGenerationRef = useRef(0);
  const activeOauthSessionIdRef = useRef<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const rawCurrentEmail = (status.liveAccountEmail || status.activeAccountEmail || '').trim();
  const currentEmail = rawCurrentEmail
    ? displayAccountIdentity(undefined, rawCurrentEmail, locale, Boolean(config.privacyMaskAccounts)).email
    : '';
  const oauthConfigured = status.oauthClientConfigured === true;

  const stopPolling = (expectedTimerId?: number) => {
    if (expectedTimerId !== undefined && pollRef.current !== expectedTimerId) {
      return;
    }
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  useEffect(() => {
    const cancelActiveOauthIfNeeded = () => {
      const pendingId = activeOauthSessionIdRef.current;
      activeOauthSessionIdRef.current = null;
      if (pendingId) {
        void backendRequest({ command: 'account_oauth_cancel', id: pendingId }).catch(() => {});
      }
    };
    if (!open) {
      oauthGenerationRef.current += 1;
      cancelActiveOauthIfNeeded();
      stopPolling();
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setBusy(false);
      setExportPickerOpen(false);
      setSelectedExportIds([]);
      setStatusMsg('');
      setErrorMsg('');
      setShowManualToken(false);
      setRefreshToken('');
      setOauthSessionId(null);
      setOauthAuthUrl('');
      setCopiedAuthUrl(false);
    }
    return () => {
      oauthGenerationRef.current += 1;
      cancelActiveOauthIfNeeded();
      stopPolling();
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [open]);

  const handleSaveCurrent = async () => {
    if (!reachable || busy) return;
    setErrorMsg('');
    setStatusMsg(t('add_account.status.reading_current'));
    setBusy(true);
    try {
      await backendRequest({ command: 'account_save_current' });
      await refreshAll(true);
      showToast(t('oauth.msg.succeeded'));
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setStatusMsg('');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!importMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (importMenuRef.current && !importMenuRef.current.contains(e.target as Node)) {
        setImportMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setImportMenuOpen(false);
        const trigger = importMenuRef.current?.querySelector<HTMLButtonElement>('button');
        trigger?.focus();
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [importMenuOpen]);

  useEffect(() => {
    if (!open || !reachable) setImportMenuOpen(false);
  }, [open, reachable]);

  const handleImport = async (directory: boolean) => {
    if (!reachable || busy) return;
    setErrorMsg('');
    const paths = await pickImportJsonFiles(t('add_account.import_panel_title'), directory);
    if (paths.length === 0) return;
    setStatusMsg(t('add_account.status.importing_json'));
    setBusy(true);
    try {
      const res = await backendRequest<{
        imported?: number;
        updated?: number;
        skipped?: Array<{ reason?: string }>;
        expiredWithoutRefreshConfig?: number;
      }>({ command: 'account_import_json', paths });
      const imported = res.imported ?? 0;
      const updated = res.updated ?? 0;
      const skipped = res.skipped ?? [];
      if (imported + updated === 0) {
        const reason = skipped[0]?.reason ?? t('add_account.import.no_records');
        setErrorMsg(t('add_account.import.none_imported', { skipped: Math.max(1, skipped.length), reason }));
        setStatusMsg('');
        return;
      }
      let msg = t('add_account.import.success_summary', { imported, updated });
      if (skipped.length > 0) {
        msg += t('add_account.import.skipped_suffix', { skipped: skipped.length });
      }
      showToast(msg);
      await refreshAll(true);
      onClose();
      if ((res.expiredWithoutRefreshConfig ?? 0) > 0) {
        await askConfirm({
          title: t('add_account.import.expired_notice_title'),
          body: t('add_account.import.expired_notice_body', {
            total: imported + updated,
            expired: res.expiredWithoutRefreshConfig ?? 0,
          }),
          confirmLabel: t('common.ok'),
        });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setStatusMsg('');
    } finally {
      setBusy(false);
    }
  };

  const handleAutoScanLocal = async () => {
    if (!reachable || busy) return;
    setErrorMsg('');
    setStatusMsg(t('add_account.status.scanning_local'));
    setBusy(true);
    try {
      const probe = await backendRequest<{
        found?: boolean;
        displayPaths?: string[];
        scanToken?: string;
      }>({
        command: 'account_import_local_scan',
        dryRun: true,
      });
      if (!probe.found || !Array.isArray(probe.displayPaths) || probe.displayPaths.length === 0) {
        setErrorMsg(t('add_account.scan.not_found'));
        setStatusMsg('');
        return;
      }
      setStatusMsg('');
      const pathLines = probe.displayPaths.map((p) => `• ${p}`).join('\n');
      const confirmed = await askConfirm({
        title: t('add_account.scan.confirm_title'),
        body: t('add_account.scan.confirm_body', { paths: pathLines }),
        confirmLabel: t('add_account.scan.confirm_action'),
      });
      if (!confirmed) return;

      setStatusMsg(t('add_account.status.importing_json'));
      const res = await backendRequest<{
        found?: boolean;
        imported?: number;
        updated?: number;
        skipped?: Array<{ reason?: string }>;
        expiredWithoutRefreshConfig?: number;
      }>({
        command: 'account_import_local_scan',
        ...(probe.scanToken ? { scanToken: probe.scanToken } : {}),
      });
      if (res.found === false) {
        setErrorMsg(t('add_account.scan.not_found'));
        setStatusMsg('');
        return;
      }
      const imported = res.imported ?? 0;
      const updated = res.updated ?? 0;
      const skipped = res.skipped ?? [];
      if (imported + updated === 0) {
        const reason = skipped[0]?.reason ?? t('add_account.import.no_records');
        setErrorMsg(t('add_account.import.none_imported', { skipped: Math.max(1, skipped.length), reason }));
        setStatusMsg('');
        return;
      }
      let msg = t('add_account.import.success_summary', { imported, updated });
      if (skipped.length > 0) {
        msg += t('add_account.import.skipped_suffix', { skipped: skipped.length });
      }
      showToast(msg);
      await refreshAll(true);
      onClose();
      if ((res.expiredWithoutRefreshConfig ?? 0) > 0) {
        await askConfirm({
          title: t('add_account.import.expired_notice_title'),
          body: t('add_account.import.expired_notice_body', {
            total: imported + updated,
            expired: res.expiredWithoutRefreshConfig ?? 0,
          }),
          confirmLabel: t('common.ok'),
        });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setStatusMsg('');
    } finally {
      setBusy(false);
    }
  };

  const validSelectedExportIds = accounts
    .map((acc) => acc.id)
    .filter((id) => selectedExportIds.includes(id));

  const handleExport = () => {
    if (!reachable || busy || accounts.length === 0) return;
    setSelectedExportIds(accounts.map((acc) => acc.id));
    setExportPickerOpen(true);
  };

  const toggleExportAccount = (id: string) => {
    setSelectedExportIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleConfirmExport = async () => {
    const chosenIds = validSelectedExportIds;
    if (!reachable || chosenIds.length === 0) return;
    setExportPickerOpen(false);

    const now = new Date();
    const tag = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const targetPath = await pickSaveJsonPath(
      t('accounts.export.panel_title'),
      `gravitybox-accounts-backup-${tag}.json`,
    );
    if (!targetPath) return;

    setErrorMsg('');
    setStatusMsg(t('add_account.status.exporting_json'));
    setBusy(true);
    try {
      const res = await backendRequest<{ ok?: boolean; count?: number }>({
        command: 'account_export_backup',
        path: targetPath,
        confirmed: true,
        accountIds: chosenIds,
      });
      if (res.ok === false || (typeof res.count === 'number' && res.count <= 0)) {
        throw new Error(t('assistant.action_incomplete'));
      }
      const exportedCount = typeof res.count === 'number' ? res.count : chosenIds.length;
      const fileName = targetPath.split(/[\\/]/).pop() ?? targetPath;
      showToast(t('accounts.export.success', { count: exportedCount, name: fileName }));
      onClose();
    } catch (err) {
      setErrorMsg(t('accounts.export.failed', { error: err instanceof Error ? err.message : String(err) }));
      setStatusMsg('');
    } finally {
      setBusy(false);
    }
  };

  const handleOpenConfigDir = async () => {
    setErrorMsg('');
    try {
      const dir = appInfo?.stateDir || (await getAppInfo()).stateDir;
      if (!dir) {
        throw new Error(t('add_account.err.config_dir_missing'));
      }
      await openFolder(dir);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const invalidOAuthUrlMsg = t('add_account.oauth.invalid_link');

  const handleReopenOAuthUrl = async () => {
    if (!oauthAuthUrl || !isSafeGoogleOAuthUrl(oauthAuthUrl)) {
      setErrorMsg(invalidOAuthUrlMsg);
      return;
    }
    setErrorMsg('');
    try {
      await openExternalUrl(oauthAuthUrl);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyOAuthUrl = async () => {
    if (!oauthAuthUrl || !isSafeGoogleOAuthUrl(oauthAuthUrl)) {
      setErrorMsg(invalidOAuthUrlMsg);
      return;
    }
    try {
      await navigator.clipboard.writeText(oauthAuthUrl);
      setCopiedAuthUrl(true);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedAuthUrl(false), 2000);
    } catch {
      setErrorMsg(t('add_account.oauth.copy_failed'));
    }
  };

  const handleOAuthBegin = async () => {
    if (!reachable || busy) return;
    const gen = ++oauthGenerationRef.current;
    activeOauthSessionIdRef.current = null;
    stopPolling();
    setErrorMsg('');
    setStatusMsg(t('add_account.oauth.opening'));
    setBusy(true);
    try {
      const res = await backendRequest<OAuthBeginReply>({
        command: 'account_oauth_begin',
      });
      const authUrl = (res.authUrl || res.url || '').trim();
      const id = (res.id || '').trim();
      if (!mountedRef.current || !openRef.current || oauthGenerationRef.current !== gen) {
        if (id) {
          void backendRequest({ command: 'account_oauth_cancel', id }).catch(() => {});
        }
        return;
      }
      if (!authUrl || !id || !isSafeGoogleOAuthUrl(authUrl)) {
        throw new Error(invalidOAuthUrlMsg);
      }
      activeOauthSessionIdRef.current = id;
      setOauthSessionId(id);
      setOauthAuthUrl(authUrl);
      setCopiedAuthUrl(false);
      setStatusMsg(t('add_account.oauth.complete_in_browser'));

      try {
        await openExternalUrl(authUrl);
      } catch (openErr) {
        if (!mountedRef.current || !openRef.current || oauthGenerationRef.current !== gen) return;
        setErrorMsg(
          t('add_account.oauth.open_browser_failed', {
            detail: openErr instanceof Error ? openErr.message : String(openErr),
          }),
        );
      }
      if (!mountedRef.current || !openRef.current || oauthGenerationRef.current !== gen) return;

      stopPolling();
      let consecutiveErrors = 0;
      let pollInFlight = false;
      const isCurrentSession = () =>
        mountedRef.current &&
        openRef.current &&
        oauthGenerationRef.current === gen &&
        activeOauthSessionIdRef.current === id;

      let timerId = 0;
      timerId = window.setInterval(async () => {
        if (!isCurrentSession()) {
          stopPolling(timerId);
          return;
        }
        if (pollInFlight) return;
        pollInFlight = true;
        try {
          const st = await backendRequest<OAuthStatusReply>({
            command: 'account_oauth_status',
            id,
          });
          if (!isCurrentSession()) {
            stopPolling(timerId);
            return;
          }
          consecutiveErrors = 0;
          const phase = st.phase || st.state || st.status || '';
          if (phase === 'exchanging') {
            setStatusMsg(t('add_account.oauth.exchanging'));
          } else if (phase === 'saving') {
            setStatusMsg(t('oauth.err.saving_in_progress'));
          } else if (phase === 'succeeded' || phase === 'completed') {
            stopPolling(timerId);
            activeOauthSessionIdRef.current = null;
            setOauthSessionId(null);
            setOauthAuthUrl('');
            setBusy(false);
            showToast(st.message || t('oauth.msg.succeeded'));
            await refreshAll(true);
            if (mountedRef.current && openRef.current && oauthGenerationRef.current === gen) {
              onClose();
            }
          } else if (phase === 'failed' || phase === 'cancelled' || phase === 'expired') {
            stopPolling(timerId);
            activeOauthSessionIdRef.current = null;
            setOauthSessionId(null);
            setOauthAuthUrl('');
            setBusy(false);
            setStatusMsg('');
            setErrorMsg(st.error || st.message || t('oauth.err.incomplete'));
          }
        } catch (pollErr) {
          if (!isCurrentSession()) {
            stopPolling(timerId);
            return;
          }
          consecutiveErrors += 1;
          if (consecutiveErrors >= 6) {
            stopPolling(timerId);
            activeOauthSessionIdRef.current = null;
            setOauthSessionId(null);
            setOauthAuthUrl('');
            setBusy(false);
            setStatusMsg('');
            setErrorMsg(pollErr instanceof Error ? pollErr.message : t('oauth.err.incomplete'));
          }
        } finally {
          pollInFlight = false;
        }
      }, 900);
      pollRef.current = timerId;
    } catch (err) {
      if (!mountedRef.current || oauthGenerationRef.current !== gen) return;
      activeOauthSessionIdRef.current = null;
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setStatusMsg('');
      setOauthSessionId(null);
      setOauthAuthUrl('');
      setBusy(false);
    }
  };

  const handleCancelOAuthOrClose = async () => {
    const activeId = activeOauthSessionIdRef.current || oauthSessionId;
    if (activeId) {
      oauthGenerationRef.current += 1;
      activeOauthSessionIdRef.current = null;
      stopPolling();
      setOauthSessionId(null);
      setOauthAuthUrl('');
      setCopiedAuthUrl(false);
      setBusy(false);
      setExportPickerOpen(false);
      setSelectedExportIds([]);
      setStatusMsg('');
      await backendRequest({ command: 'account_oauth_cancel', id: activeId }).catch(() => {});
      return;
    }
    if (!busy) onClose();
  };

  const handleAddRefreshToken = async () => {
    if (!reachable || busy) return;
    const token = refreshToken.trim();
    if (!token) {
      setErrorMsg(t('accounts.err.invalid_refresh_token'));
      return;
    }
    setErrorMsg('');
    setStatusMsg(t('oauth.err.saving_in_progress'));
    setBusy(true);
    try {
      const start = await backendRequest<{ taskId?: string }>({
        command: 'account_add_token_start',
        refreshToken: token,
      });
      if (!mountedRef.current || !openRef.current) return;
      const taskId = typeof start?.taskId === 'string' ? start.taskId.trim() : '';
      if (!taskId) {
        throw new Error(t('assistant.action_incomplete'));
      }
      const outcome = await pollBackendTaskUntilDone({
        taskId,
        fetchTaskList: () =>
          backendRequest<{ tasks?: BackendTaskItem[] }>({ command: 'task_list' }).catch(() => null),
        isActive: () => mountedRef.current && openRef.current,
        timeoutMs: 30_000,
        pollIntervalMs: 400,
        maxMissingPolls: 5,
        messages: {
          incomplete: t('assistant.action_incomplete'),
          partialFallback: t('assistant.action_incomplete'),
          interruptedFallback: t('assistant.action_incomplete'),
          missing: t('assistant.action_incomplete'),
          timeout: t('backend.error.reply_timeout'),
        },
      });
      if (!mountedRef.current || !openRef.current || outcome.status === 'aborted') return;
      if (outcome.status !== 'succeeded') {
        throw new Error(outcome.message || t('assistant.action_incomplete'));
      }
      if (outcome.message) {
        showToast(outcome.message);
      }
      await refreshAll(true);
      if (!mountedRef.current || !openRef.current) return;
      setRefreshToken('');
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setStatusMsg('');
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  return (
    <>
      <Modal open={open} onClose={handleCancelOAuthOrClose} maxWidth={520} ariaLabelledBy="gb-add-account-title">
      <div style={{ display: 'flex', flexDirection: 'column', maxHeight: 'calc(100vh - 36px)', minHeight: 0 }}>
        <div style={{ padding: '18px 20px 10px', display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
          <div
            className="gb-icon-badge"
            style={{
              width: 32,
              height: 32,
              background: 'var(--blue-soft)',
              border: '0.5px solid var(--blue-border)',
              color: 'var(--blue)',
            }}
          >
            <UserPlus size={16} />
          </div>
          <h3 id="gb-add-account-title" style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{t('add_account.title')}</h3>
        </div>

        <div style={{ padding: '2px 20px 12px', display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto', flex: 1, minHeight: 0 }}>

        {/* Card 1: Save current active Antigravity account (recommended multi-account workflow) */}
        <div className="gb-card" style={{ padding: 13, display: 'flex', alignItems: 'center', gap: 12 }}>
          <div
            className="gb-icon-badge"
            style={{ background: 'var(--blue-soft)', border: '0.5px solid var(--blue-border)', color: 'var(--blue)' }}
          >
            <UserCheck size={15} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600 }}>{t('add_account.current_card_title')}</div>
            <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.45 }}>
              {t('add_account.current_recommended_sub')}
            </div>
            {currentEmail && (
              <div
                className="selectable"
                style={{
                  fontSize: 11.5,
                  color: 'var(--text-secondary)',
                  marginTop: 3,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {currentEmail}
              </div>
            )}
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-primary"
            style={{ minWidth: 108, justifyContent: 'center' }}
            disabled={busy || !reachable}
            onClick={handleSaveCurrent}
          >
            {t('add_account.save_current')}
          </button>
        </div>

        <AddAccountBackupAndOAuth
          t={t}
          maskText={maskText}
          accounts={accounts}
          busy={busy}
          reachable={reachable}
          hasStateDir={Boolean(appInfo?.stateDir)}
          importMenuOpen={importMenuOpen}
          setImportMenuOpen={setImportMenuOpen}
          importMenuRef={importMenuRef}
          oauthConfigured={oauthConfigured}
          oauthSessionId={oauthSessionId}
          oauthAuthUrl={oauthAuthUrl}
          copiedAuthUrl={copiedAuthUrl}
          showManualToken={showManualToken}
          setShowManualToken={setShowManualToken}
          refreshToken={refreshToken}
          setRefreshToken={setRefreshToken}
          statusMsg={statusMsg}
          errorMsg={errorMsg}
          handleImport={handleImport}
          handleAutoScanLocal={handleAutoScanLocal}
          handleExport={handleExport}
          handleOAuthBegin={handleOAuthBegin}
          handleOpenConfigDir={handleOpenConfigDir}
          handleReopenOAuthUrl={handleReopenOAuthUrl}
          handleCopyOAuthUrl={handleCopyOAuthUrl}
          handleAddRefreshToken={handleAddRefreshToken}
          handleCancelOAuthOrClose={handleCancelOAuthOrClose}
        />
        </div>

        <div
          style={{
            padding: '10px 20px 16px',
            borderTop: '1px solid var(--divider)',
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            className="gb-btn"
            disabled={busy && !oauthSessionId}
            onClick={() => void handleCancelOAuthOrClose()}
          >
            {t('common.cancel')}
          </button>
        </div>
      </div>
    </Modal>

      <ExportAccountPickerModal
        open={exportPickerOpen}
        onClose={() => setExportPickerOpen(false)}
        t={t}
        locale={locale}
        privacyMaskAccounts={Boolean(config.privacyMaskAccounts)}
        reachable={reachable}
        accounts={accounts}
        activeAccountId={activeAccountId}
        rawCurrentEmail={rawCurrentEmail}
        validSelectedExportIds={validSelectedExportIds}
        setSelectedExportIds={setSelectedExportIds}
        toggleExportAccount={toggleExportAccount}
        handleConfirmExport={handleConfirmExport}
      />
    </>
  );
}
