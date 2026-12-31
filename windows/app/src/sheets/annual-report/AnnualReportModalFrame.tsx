import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from '../../components/Modal';

export interface AnnualReportModalFrameProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}

export function AnnualReportModalFrame({ open, title, onClose, children }: AnnualReportModalFrameProps) {
  if (!open) return null;

  const modalNode = (
    <Modal open={open} onClose={onClose} maxWidth={448} ariaLabelledBy="gb-annual-report-title">
      <span
        id="gb-annual-report-title"
        style={{
          position: 'absolute',
          width: 1,
          height: 1,
          overflow: 'hidden',
          clip: 'rect(0 0 0 0)',
        }}
      >
        {title}
      </span>
      <div style={{ width: '100%', height: 'min(680px, calc(100vh - 28px))', overflow: 'hidden' }}>{children}</div>
    </Modal>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
