import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const openModalStack: string[] = [];
const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function syncBackgroundModalLock(locked: boolean): void {
  const rootEl = document.getElementById('root') as (HTMLElement & { inert?: boolean }) | null;
  if (rootEl) {
    rootEl.inert = locked;
    if (locked) {
      rootEl.setAttribute('aria-hidden', 'true');
    } else {
      rootEl.removeAttribute('aria-hidden');
    }
  }
  const scrollables = document.querySelectorAll<HTMLElement>('.gb-page-scroll, .gb-tray-content');
  for (const el of scrollables) {
    if (locked) {
      el.dataset.modalScrollLock = '1';
    } else {
      delete el.dataset.modalScrollLock;
    }
  }
}

export function Modal({
  open,
  onClose,
  dismissible = true,
  maxWidth = 540,
  ariaLabelledBy,
  ariaLabel,
  children,
}: {
  open: boolean;
  onClose: () => void;
  dismissible?: boolean;
  maxWidth?: number;
  ariaLabelledBy?: string;
  ariaLabel?: string;
  children: ReactNode;
}) {
  const modalId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  // PE-02: Store onClose in a ref so inline arrow callbacks never re-trigger the focus effect
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;

  useEffect(() => {
    if (!open) return;
    openModalStack.push(modalId);
    syncBackgroundModalLock(true);
    prevFocusRef.current = document.activeElement as HTMLElement | null;

    const raf = window.requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel) return;
      if (!panel.contains(document.activeElement)) {
        const preferred = panel.querySelector<HTMLElement>('[data-autofocus]:not([disabled]), [data-update-primary]:not([disabled])');
        const first = preferred ?? panel.querySelector<HTMLElement>(FOCUSABLE);
        (first ?? panel).focus();
      }
    });

    const onKey = (e: KeyboardEvent) => {
      if (openModalStack[openModalStack.length - 1] !== modalId) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (dismissibleRef.current) {
          onCloseRef.current();
        }
        return;
      }
      if (e.key === 'Tab' && panelRef.current) {
        const nodes = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
          (el) => el.offsetParent !== null || el === document.activeElement,
        );
        if (nodes.length === 0) {
          e.preventDefault();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || active === panelRef.current || !panelRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (!active || active === last || !panelRef.current.contains(active)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', onKey);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey);
      const idx = openModalStack.lastIndexOf(modalId);
      if (idx >= 0) openModalStack.splice(idx, 1);
      if (openModalStack.length === 0) {
        syncBackgroundModalLock(false);
      }
      const prev = prevFocusRef.current;
      if (prev && prev.isConnected) {
        prev.focus?.();
      }
    };
  }, [open, modalId]);

  if (!open) return null;

  const modalNode = (
    <div
      className="gb-modal-overlay"
      onMouseDown={(e) => {
        if (
          dismissibleRef.current &&
          e.target === e.currentTarget &&
          openModalStack[openModalStack.length - 1] === modalId
        ) {
          onCloseRef.current();
        }
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="gb-modal-panel"
        style={{ maxWidth, outline: 'none' }}
        role="dialog"
        aria-modal="true"
        aria-labelledby={ariaLabelledBy}
        aria-label={ariaLabel}
      >
        {children}
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body
    ? createPortal(modalNode, document.body)
    : modalNode;
}
