import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

interface ModalProps {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  /** Buttons row at the bottom. */
  footer?: ReactNode;
  /** 'dialog' is centred; 'drawer' slides from the right. */
  variant?: 'dialog' | 'drawer';
  width?: string;
  /** Element to focus on open (defaults to the first focusable control). */
  initialFocus?: React.RefObject<HTMLElement>;
  testId?: string;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The one modal: rendered in a portal, labelled by its title, closes on
 * Escape and on a click on the backdrop, keeps Tab inside, and returns focus
 * to the control that opened it.
 */
export default function Modal({ title, onClose, children, footer, variant = 'dialog', width, initialFocus, testId }: ModalProps) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const target = initialFocus?.current ?? panel.current?.querySelector<HTMLElement>(FOCUSABLE) ?? panel.current;
    target?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !panel.current) return;
      const items = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      opener?.focus?.();
    };
  }, []);

  const placement =
    variant === 'drawer'
      ? `fixed inset-y-0 right-0 flex h-full w-full ${width ?? 'sm:max-w-xl'} flex-col border-l border-line bg-surface-raised shadow-2xl`
      : `relative w-full ${width ?? 'max-w-lg'} max-h-[90vh] flex flex-col rounded-xl border border-line bg-surface-raised shadow-2xl`;

  return createPortal(
    <div
      className={`fixed inset-0 z-[60] flex ${variant === 'drawer' ? '' : 'items-center justify-center p-4'} bg-black/60`}
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className={placement} data-testid={testId}>
        <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
          <h2 id={titleId} className="text-base font-semibold text-fg">
            {title}
          </h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-xl leading-none text-fg-muted hover:text-fg">
            ×
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4 text-sm text-fg-secondary">{children}</div>
        {footer ? <div className="flex justify-end gap-2 border-t border-line px-5 py-3">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}
