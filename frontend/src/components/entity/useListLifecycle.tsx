import { useState } from 'react';
import Button from '../ui/Button';
import ErrorBanner from '../ui/ErrorBanner';
import Modal from '../ui/Modal';
import Notice from '../ui/Notice';
import { toApiError, type ApiError } from '../../lib/api/apiError';
import { useDeletedNotice } from './deletedNotice';
import { freeCopyName } from './names';
import type { EntityRowAction } from './EntityListPage';

interface ListLifecycleOptions<T> {
  /** Singular, lower case ("yield curve"). */
  thing: string;
  getId: (row: T) => string;
  getName: (row: T) => string;
  /** All current rows (to pick a free copy name). */
  rows: T[] | null;
  remove?: (row: T) => Promise<void>;
  restore?: (id: string) => Promise<unknown>;
  /** Create a copy under the given name. */
  duplicate?: (row: T, name: string) => Promise<unknown>;
  /** Names of what uses a row, listed in the delete dialog. */
  dependants?: (row: T) => Promise<string[]> | string[];
  export?: (row: T) => void;
  /** Called after any change, to reload the list. */
  onChanged: () => void;
}

/**
 * Row actions shared by every list (Duplicate with a free name, Export JSON,
 * Delete with a dialog naming dependants and a Restore notice), plus the
 * notices and dialog they render.
 */
export function useListLifecycle<T>(options: ListLifecycleOptions<T>) {
  const { thing, getId, getName, rows, onChanged } = options;
  const deleted = useDeletedNotice(options.restore, onChanged);
  const [confirming, setConfirming] = useState<{ row: T; users: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ error: ApiError; title: string } | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const actions: EntityRowAction<T>[] = [];
  if (options.duplicate) {
    const duplicate = options.duplicate;
    actions.push({
      label: 'Duplicate',
      testId: 'row-duplicate',
      onSelect: async row => {
        setError(null);
        setDone(null);
        const name = freeCopyName(getName(row), (rows ?? []).map(getName));
        try {
          await duplicate(row, name);
          setDone(`Created “${name}”.`);
          onChanged();
        } catch (err) {
          setError({ error: toApiError(err), title: 'Could not duplicate' });
        }
      },
    });
  }
  if (options.export) actions.push({ label: 'Export JSON', testId: 'row-export', onSelect: options.export });
  if (options.remove) {
    actions.push({
      label: 'Delete…',
      danger: true,
      testId: 'row-delete',
      onSelect: async row => {
        const users = options.dependants ? await options.dependants(row) : [];
        setConfirming({ row, users });
      },
    });
  }

  const confirmDelete = async () => {
    if (!confirming || !options.remove) return;
    const { row } = confirming;
    // Read the id before deleting: a store may forget it once the row is gone.
    const id = getId(row);
    const name = getName(row);
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      await options.remove(row);
      deleted.show({ id, name, thing });
      onChanged();
    } catch (err) {
      setError({ error: toApiError(err), title: 'Could not delete' });
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  };

  const notices = (
    <>
      {error ? <ErrorBanner error={error.error} thing={thing} title={error.title} onDismiss={() => setError(null)} /> : null}
      {deleted.notice}
      {done ? (
        <Notice onDismiss={() => setDone(null)} testId="list-done-notice">
          {done}
        </Notice>
      ) : null}
    </>
  );

  const dialog = confirming ? (
    <Modal
      title={`Delete ${thing}?`}
      onClose={() => setConfirming(null)}
      testId="row-delete-dialog"
      footer={
        <>
          <Button onClick={() => setConfirming(null)}>Cancel</Button>
          <Button variant="danger" onClick={() => void confirmDelete()} disabled={busy} data-testid="row-delete-confirm">
            {busy ? 'Deleting…' : 'Delete'}
          </Button>
        </>
      }
    >
      <p>
        “{getName(confirming.row)}” will be deleted.
        {options.restore ? ' You can restore it from the notice that follows.' : ''}
      </p>
      {confirming.users.length > 0 ? (
        <div className="mt-3 rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-warn" data-testid="row-delete-dependants">
          <p className="font-medium">It is used by:</p>
          <ul className="mt-1 list-disc pl-5">
            {confirming.users.map(u => (
              <li key={u}>{u}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </Modal>
  ) : null;

  return { actions, notices, dialog, showDeleted: deleted.show };
}
