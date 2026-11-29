import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

export interface MenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  testId?: string;
}

interface MenuProps {
  /** Content of the trigger button. */
  label: ReactNode;
  /** Accessible name when the trigger shows only an icon. */
  ariaLabel?: string;
  items: MenuItem[];
  align?: 'left' | 'right';
  triggerClassName?: string;
  testId?: string;
}

/**
 * A button that opens a list of actions. Keyboard: Enter/Space/ArrowDown
 * open it, arrows move, Escape closes and returns focus to the button.
 */
export default function Menu({ label, ariaLabel, items, align = 'right', triggerClassName, testId }: MenuProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    root.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!open) return;
    const entries = Array.from(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []);
    const at = entries.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      entries[(at + 1) % entries.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      entries[(at - 1 + entries.length) % entries.length]?.focus();
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  return (
    <div ref={root} className="relative inline-block" onKeyDown={onKeyDown} onClick={event => event.stopPropagation()}>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        onClick={() => setOpen(o => !o)}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        className={
          triggerClassName ??
          'inline-flex items-center justify-center rounded-lg border border-line-strong bg-surface-raised px-2.5 py-1.5 text-sm text-fg-secondary hover:bg-surface-hover hover:text-fg'
        }
        data-testid={testId}
      >
        {label}
      </button>
      {open ? (
        <div
          id={listId}
          role="menu"
          className={`absolute z-50 mt-1 min-w-[180px] rounded-lg border border-line bg-surface-raised py-1 shadow-xl ${align === 'right' ? 'right-0' : 'left-0'}`}
        >
          {items.map(item => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
              className={`block w-full px-3 py-1.5 text-left text-sm disabled:opacity-50 hover:bg-surface-hover focus:bg-surface-hover focus:outline-none ${item.danger ? 'text-error' : 'text-fg-secondary hover:text-fg'}`}
              data-testid={item.testId}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
