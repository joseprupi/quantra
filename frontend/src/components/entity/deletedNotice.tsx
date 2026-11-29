import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Notice from '../ui/Notice';
import ErrorBanner from '../ui/ErrorBanner';
import { toApiError, type ApiError } from '../../lib/api/apiError';

/** Router state an editor leaves on the list page after a delete. */
export interface DeletedEntityState {
  id: string;
  name: string;
  thing: string;
}

/**
 * The list page's "Deleted X. Restore" notice. Reads what an editor left in
 * the router state (or what the list itself deleted, via `show`), offers
 * Restore while the page is open, and clears the router state so a reload
 * does not show it again.
 */
export function useDeletedNotice(restore?: (id: string) => Promise<unknown>, onRestored?: () => void) {
  const location = useLocation();
  const navigate = useNavigate();
  const [deleted, setDeleted] = useState<DeletedEntityState | null>(
    () => ((location.state as { deleted?: DeletedEntityState } | null)?.deleted ?? null),
  );
  const [restored, setRestored] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    if ((location.state as { deleted?: unknown } | null)?.deleted) {
      navigate(location.pathname + location.search, { replace: true, state: null });
    }
    // Only on arrival.
  }, []);

  const show = (entry: DeletedEntityState) => {
    setRestored(null);
    setError(null);
    setDeleted(entry);
  };

  const doRestore = async () => {
    if (!deleted || !restore) return;
    setBusy(true);
    setError(null);
    try {
      await restore(deleted.id);
      setRestored(deleted.name);
      setDeleted(null);
      onRestored?.();
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const notice = (
    <>
      {error ? <ErrorBanner error={error} thing={deleted?.thing} title="Could not restore" onDismiss={() => setError(null)} /> : null}
      {deleted ? (
        <Notice
          testId="deleted-notice"
          action={restore ? { label: 'Restore', onClick: () => void doRestore(), busy, busyLabel: 'Restoring…' } : undefined}
          onDismiss={() => setDeleted(null)}
        >
          Deleted “{deleted.name}”.
        </Notice>
      ) : null}
      {restored ? (
        <Notice testId="restored-notice" onDismiss={() => setRestored(null)}>
          Restored “{restored}”.
        </Notice>
      ) : null}
    </>
  );

  return { notice, show, deleted };
}
