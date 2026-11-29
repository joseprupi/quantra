// Delete a book. An empty book is deleted as is; a book that holds positions
// or sub-books offers the choice the API makes: keep it (the API refuses with
// `book_not_empty`) or delete the book with its sub-books and positions.
import { useState } from 'react';
import Button from '../../components/ui/Button';
import ErrorBanner from '../../components/ui/ErrorBanner';
import Modal from '../../components/ui/Modal';
import { unwrapResult } from '../../lib/api/apiError';
import { deleteBook } from '../../lib/api/portfolio';

export interface BookDeleteTarget {
  id: string;
  name: string;
  /** Positions held directly. */
  positions: number;
  /** Books below it (all levels). */
  subBooks: number;
  /** Positions in the sub-books. */
  subPositions: number;
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

export default function BookDeleteDialog({
  target,
  onCancel,
  onDeleted,
}: {
  target: BookDeleteTarget;
  onCancel: () => void;
  onDeleted: (cascade: boolean) => void;
}) {
  const empty = target.positions === 0 && target.subBooks === 0;
  const [cascade, setCascade] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      unwrapResult(await deleteBook(target.id, { cascade: !empty && cascade }));
      onDeleted(!empty && cascade);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const contents = [
    target.positions > 0 ? plural(target.positions, 'position', 'positions') : null,
    target.subBooks > 0 ? plural(target.subBooks, 'sub-book', 'sub-books') : null,
    target.subPositions > 0 ? `${plural(target.subPositions, 'position', 'positions')} in the sub-books` : null,
  ].filter(Boolean);

  return (
    <Modal
      title={`Delete book “${target.name}”?`}
      onClose={onCancel}
      testId="book-delete-dialog"
      footer={
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="danger" onClick={() => void confirm()} disabled={busy || (!empty && !cascade)} data-testid="book-delete-confirm">
            {busy ? 'Deleting…' : !empty && cascade ? 'Delete book and contents' : 'Delete book'}
          </Button>
        </>
      }
    >
      {error ? <ErrorBanner error={error} thing="book" title="Could not delete" /> : null}
      {empty ? (
        <p>The book is empty. It can be restored from the list afterwards.</p>
      ) : (
        <div className="space-y-3">
          <p>
            This book holds {contents.join(', ')}. A book that is not empty is only deleted together with what it holds.
          </p>
          <fieldset className="space-y-2">
            <legend className="sr-only">What to delete</legend>
            <label className="flex items-start gap-2">
              <input type="radio" name="book-delete-mode" checked={!cascade} onChange={() => setCascade(false)} className="mt-0.5" />
              <span>Keep it. Move or remove the positions and sub-books first.</span>
            </label>
            <label className="flex items-start gap-2">
              <input type="radio" name="book-delete-mode" checked={cascade} onChange={() => setCascade(true)} className="mt-0.5" data-testid="book-delete-cascade" />
              <span>Delete the book, its sub-books and their positions. The trades themselves are not deleted.</span>
            </label>
          </fieldset>
        </div>
      )}
    </Modal>
  );
}
