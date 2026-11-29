import { Link } from 'react-router-dom';
import { buttonClass } from '../ui/Button';

interface NotFoundStateProps {
  title: string;
  message: string;
  backTo: string;
  backLabel: string;
}

/** The one "not found" state: a title, why, and the way back. */
export default function NotFoundState({ title, message, backTo, backLabel }: NotFoundStateProps) {
  return (
    <div className="mx-auto max-w-xl py-16 text-center" data-testid="not-found">
      <p className="text-sm font-medium uppercase tracking-wide text-fg-muted">Not found</p>
      <h1 className="mt-2 text-2xl font-semibold text-fg">{title}</h1>
      <p className="mt-3 text-sm text-fg-secondary">{message}</p>
      <Link to={backTo} className={buttonClass('primary', 'md', 'mt-6')}>
        {backLabel}
      </Link>
    </div>
  );
}
