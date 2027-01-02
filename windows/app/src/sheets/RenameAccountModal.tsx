import { useEffect, useState } from 'react';
import { Modal } from '../components/Modal';
import { useApp } from '../context/AppContext';
import { displayAccountIdentity } from '../lib/format';
import { backendRequest } from '../lib/tauri';

export function RenameAccountModal({
  account,
  onClose,
}: {
  account: { id: string; email: string; name?: string } | null;
  onClose: () => void;
}) {
  const { t, locale, config, reachable, fetchAccounts, showToast } = useApp();
  const [name, setName] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  const masked = Boolean(config.privacyMaskAccounts);

  useEffect(() => {
    setDirty(false);
    setName(account?.name ?? '');
  }, [account]);

  const inputValue = masked && !dirty ? '' : name;
  const maskedPlaceholder =
    masked && account
      ? displayAccountIdentity(account.name, account.email, locale, true).name ||
        t('accounts.rename.placeholder')
      : t('accounts.rename.placeholder');
  const trimmed = name.trim();
  const canSave =
    Boolean(account) &&
    (!masked || dirty) &&
    trimmed.length <= 80 &&
    trimmed !== (account?.name ?? '').trim();

  const handleSave = async () => {
    if (!reachable || !account || !canSave || saving) return;
    setSaving(true);
    try {
      await backendRequest({ command: 'account_rename', id: account.id, name: trimmed });
      await fetchAccounts();
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={Boolean(account)}
      onClose={() => {
        if (!saving) onClose();
      }}
      maxWidth={390}
      ariaLabelledBy="gb-rename-account-title"
    >
      <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div>
          <h3 id="gb-rename-account-title" style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>
            {t('accounts.rename.title')}
          </h3>
          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 3 }}>
            {account
              ? displayAccountIdentity(account.name, account.email, locale, masked).email
              : ''}
          </div>
        </div>
        <input
          type="text"
          className="gb-input"
          style={{ width: '100%', height: 32 }}
          aria-label={t('accounts.rename.a11y')}
          maxLength={80}
          placeholder={maskedPlaceholder}
          value={inputValue}
          disabled={saving}
          autoFocus
          onChange={(e) => {
            setDirty(true);
            setName(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && reachable && canSave) void handleSave();
          }}
        />
        <div className="gb-divider" />
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="gb-btn" disabled={saving} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="gb-btn gb-btn-primary"
            disabled={!reachable || !canSave || saving}
            onClick={handleSave}
          >
            {t('common.save')}
          </button>
        </div>
      </div>
    </Modal>
  );
}
