import { ReactNode } from 'react';
import { EntityIcon, renderEntityIcon } from './entityUi';

interface PanelPlaceholderProps {
  title: string;
  description: string;
  icon?: EntityIcon;
  actionLabel?: string;
  onAction?: () => void;
  children?: ReactNode;
  compact?: boolean;
}

export default function PanelPlaceholder({
  title,
  description,
  icon = 'placeholder',
  actionLabel,
  onAction,
  children,
  compact = false,
}: PanelPlaceholderProps) {
  return (
    <div className={`bg-surface-raised border border-line rounded-xl text-center ${compact ? 'p-4' : 'p-6'}`}>
      <div className={`mx-auto text-fg-disabled ${compact ? 'mb-3' : 'mb-4'}`}>
        {renderEntityIcon(icon, compact ? 'w-10 h-10' : 'w-12 h-12')}
      </div>
      <h3 className={`${compact ? 'text-base' : 'text-lg'} font-medium text-fg mb-2`}>{title}</h3>
      <p className={`text-fg-muted ${actionLabel || children ? 'mb-4' : ''}`}>{description}</p>
      {actionLabel && onAction ? (
        <button
          type="button"
          onClick={onAction}
          className="px-4 py-2 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover transition-colors"
        >
          {actionLabel}
        </button>
      ) : null}
      {children}
    </div>
  );
}
