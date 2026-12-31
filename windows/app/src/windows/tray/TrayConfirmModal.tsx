import { Modal } from '../../components/Modal';
import type { ConfirmDialogState } from '../../context/app-context-types';

export interface TrayConfirmModalProps {
  confirmDialog: ConfirmDialogState | null;
  maskText: (raw: string | undefined | null) => string;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function TrayConfirmModal({ confirmDialog, maskText, t }: TrayConfirmModalProps) {
  return (
    <Modal
      open={Boolean(confirmDialog)}
      onClose={() => confirmDialog?.resolve(false)}
      maxWidth={370}
      ariaLabelledBy="gb-tray-confirm-title"
    >
      {confirmDialog && (
        <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h4 id="gb-tray-confirm-title" style={{ margin: 0, fontSize: 14.5, fontWeight: 700 }}>
            {maskText(confirmDialog.title)}
          </h4>
          <div
            style={{
              fontSize: 12,
              color: 'var(--text-secondary)',
              lineHeight: 1.45,
              whiteSpace: 'pre-line',
            }}
          >
            {maskText(confirmDialog.body)}
          </div>
          <div className="gb-divider" />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="gb-btn gb-btn-sm" onClick={() => confirmDialog.resolve(false)}>
              {confirmDialog.cancelLabel || t('common.cancel')}
            </button>
            <button
              type="button"
              className={`gb-btn gb-btn-sm ${confirmDialog.danger ? 'gb-btn-danger' : 'gb-btn-primary'}`}
              onClick={() => confirmDialog.resolve(true)}
            >
              {confirmDialog.confirmLabel}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
