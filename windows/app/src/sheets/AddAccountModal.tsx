import { useEffect, useRef, useState } from 'react';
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
  const { t, locale, config, appInfo, status, accounts, activeAccountId, refreshAll, showToast, askConfirm, maskText } = useApp();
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
    if (!open) {
      oauthGenerationRef.current += 1;
      activeOauthSessionIdRef.current = null;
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
      activeOauthSessionIdRef.current = null;
      stopPolling();
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [open]);

  const handleSaveCurrent = async () => {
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
        setImportMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [importMenuOpen]);

  useEffect(() => {
    if (!open) setImportMenuOpen(false);
  }, [open]);

  const handleImport = async (directory: boolean) => {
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
        const reason = skipped[0]?.reason ?? (locale === 'en' ? 'No account records found' : '未找到任何账号记录');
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
        const reason = skipped[0]?.reason ?? (locale === 'en' ? 'No account records found' : '未找到任何账号记录');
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
    if (accounts.length === 0) return;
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
    if (chosenIds.length === 0) return;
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
        throw new Error(locale === 'en' ? 'Unable to locate GravityBox config folder' : '无法定位 GravityBox 配置目录');
      }
      await openFolder(dir);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const invalidOAuthUrlMsg =
    locale === 'en'
      ? 'Invalid Google OAuth authorization link.'
      : '无效的 Google OAuth 授权链接。';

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
      setErrorMsg(locale === 'en' ? 'Failed to copy authorization link' : '复制授权链接失败');
    }
  };

  const handleOAuthBegin = async () => {
    const gen = ++oauthGenerationRef.current;
    activeOauthSessionIdRef.current = null;
    stopPolling();
    setErrorMsg('');
    setStatusMsg(locale === 'en' ? 'Opening Google sign-in…' : '正在打开 Google 授权登录…');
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
      setStatusMsg(
        locale === 'en'
          ? 'Complete Google sign-in in your browser…'
          : '请在浏览器中完成 Google 授权登录…',
      );

      try {
        await openExternalUrl(authUrl);
      } catch (openErr) {
        if (!mountedRef.current || !openRef.current || oauthGenerationRef.current !== gen) return;
        setErrorMsg(
          locale === 'en'
            ? `Could not open browser automatically (${openErr instanceof Error ? openErr.message : String(openErr)}). Use "Reopen Browser" or "Copy Auth Link" below.`
            : `未能自动拉起浏览器（${openErr instanceof Error ? openErr.message : String(openErr)}），请使用下方「重新打开浏览器」或「复制授权链接」。`,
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
            setStatusMsg(locale === 'en' ? 'Exchanging Google authorization...' : '正在交换 Google 授权凭据...');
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
      <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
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
              {locale === 'en'
                ? 'Recommended (no OAuth setup needed): sign in to the target Google account in Antigravity, then click Save Current Account to store it.'
                : '多账号推荐方式（无需配置 OAuth）：先在 Antigravity 登录目标 Google 账号，再点「保存当前账号」一键收入。'}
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
            disabled={busy}
            onClick={handleSaveCurrent}
          >
            {t('add_account.save_current')}
          </button>
        </div>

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
                  disabled={busy}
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
                disabled={busy || accounts.length === 0}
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
                {locale === 'en' ? 'Google Browser Sign-In (Optional)' : 'Google 浏览器授权（可选）'}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.45 }}>
                {oauthConfigured
                  ? locale === 'en'
                    ? 'Authorize an additional Google account directly in your browser without switching Antigravity first.'
                    : '直接在浏览器中完成 Google 授权并保存，无需先在 Antigravity 内切换登录。'
                  : t('oauth.err.missing_client.win')}
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, flexShrink: 0 }}>
              {oauthConfigured ? (
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  disabled={busy}
                  onClick={handleOAuthBegin}
                >
                  {locale === 'en' ? 'Sign In with Google' : 'Google 授权登录'}
                </button>
              ) : (
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  disabled={busy}
                  onClick={() => void handleOpenConfigDir()}
                >
                  <FolderOpen size={12} />
                  <span>{locale === 'en' ? 'Open Config Folder' : '打开配置目录'}</span>
                </button>
              )}
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={busy}
                onClick={() => setShowManualToken((v) => !v)}
              >
                <KeyRound size={12} />
                <span>{locale === 'en' ? 'Manual Token' : '手动 Token'}</span>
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
                {locale === 'en'
                  ? 'Waiting for Google browser authorization callback. If the browser did not open, reopen or copy the link:'
                  : '正在等待浏览器完成 Google 授权回调；若浏览器未自动弹出，可重新打开或复制授权链接：'}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  onClick={() => void handleReopenOAuthUrl()}
                >
                  <ExternalLink size={12} />
                  <span>{locale === 'en' ? 'Reopen Browser' : '重新打开浏览器'}</span>
                </button>
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  onClick={() => void handleCopyOAuthUrl()}
                >
                  {copiedAuthUrl ? <Check size={12} /> : <Copy size={12} />}
                  <span>
                    {copiedAuthUrl
                      ? locale === 'en'
                        ? 'Copied'
                        : '已复制'
                      : locale === 'en'
                      ? 'Copy Auth Link'
                      : '复制授权链接'}
                  </span>
                </button>
              </div>
            </div>
          )}

          {showManualToken && (
            <div style={{ display: 'flex', gap: 8, paddingTop: 6, borderTop: '1px solid var(--divider)' }}>
              <input
                type="password"
                className="gb-input"
                style={{ flex: 1 }}
                placeholder={locale === 'en' ? 'Paste Google Refresh Token (1//...)' : '粘贴 Google Refresh Token（1//...）'}
                value={refreshToken}
                disabled={busy}
                onChange={(e) => setRefreshToken(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleAddRefreshToken();
                }}
              />
              <button
                type="button"
                className="gb-btn gb-btn-primary gb-btn-sm"
                disabled={busy || !refreshToken.trim()}
                onClick={handleAddRefreshToken}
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

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
          <button
            type="button"
            className="gb-btn"
            disabled={busy && !oauthSessionId}
            onClick={handleCancelOAuthOrClose}
          >
            {t('common.cancel')}
          </button>
        </div>
      </div>
    </Modal>

      <Modal
        open={exportPickerOpen}
        onClose={() => setExportPickerOpen(false)}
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
              const identity = displayAccountIdentity(rawName, acc.email, locale, Boolean(config.privacyMaskAccounts));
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
            <button
              type="button"
              className="gb-btn"
              onClick={() => setExportPickerOpen(false)}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="gb-btn gb-btn-danger"
              disabled={validSelectedExportIds.length === 0}
              onClick={() => void handleConfirmExport()}
            >
              {validSelectedExportIds.length > 0
                ? t('accounts.export.confirm_action_count', { count: validSelectedExportIds.length })
                : t('accounts.export.confirm_action')}
            </button>
          </div>
        </div>
      </Modal>
    </>
  );
}
