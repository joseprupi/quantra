// Book editor on the shared entity frame: name, parent book, reporting
// currency, description, History; once saved, the book's positions.
// `/portfolio/books/new?parent=<id>` opens a draft sub-book.
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { EntityEditorShell, useEntityEditor, type EntityAdapter } from '../../components/entity';
import { Card, Field, inputClass } from '../../components/ui/Field';
import { unwrapResult } from '../../lib/api/apiError';
import { BOOKS_PATH, books, descendantIds, flattenBookTree, type BookBody, type BookNode, type BookResponse } from '../../lib/api/portfolio';
import { downloadJson, slugFileName } from '../../lib/download';
import { CURRENCIES } from '../../lib/types';
import ValueBookDialog, { type ValueBookTarget } from './ValueBookDialog';
import SensitivitiesDialog, { type SensitivityTarget } from './SensitivitiesDialog';
import { BookDiagnostics } from '../../components/portfolio/BookBlocks';
import { useShowTechnicalDetails } from '../../lib/portfolio/technicalDetails';
import BookDeleteDialog, { type BookDeleteTarget } from './BookDeleteDialog';
import { deleteTargetOf } from './BooksPage';
import PositionsPanel from './PositionsPanel';
import { useBookTree } from './useBookTree';

export interface BookForm {
  id?: string;
  name: string;
  parent_book_id: string;
  currency: string;
  description: string;
  /** Valued every evening on the end-of-day snapshot. */
  eod: boolean;
}

export function bookFormFromApi(b: BookResponse): BookForm {
  return {
    id: b.id,
    name: b.name,
    parent_book_id: b.parent_book_id ?? '',
    currency: b.currency,
    description: b.description ?? '',
    eod: !!b.eod,
  };
}

export function bookBodyFromForm(f: BookForm): BookBody {
  return {
    name: f.name.trim(),
    parent_book_id: f.parent_book_id || null,
    currency: f.currency,
    description: f.description.trim() || null,
    eod: f.eod,
  };
}

export const bookAdapter: EntityAdapter<BookForm> = {
  thing: 'book',
  listPath: '/portfolio/books',
  editorPath: id => `/portfolio/books/${id}`,
  getId: f => f.id,
  getName: f => f.name,
  setName: (f, name) => ({ ...f, name }),
  async load(id) {
    const res = await books.get(id);
    if (!res.ok && res.httpStatus === 404) return null;
    return bookFormFromApi(unwrapResult(res));
  },
  blank: () => ({ name: '', parent_book_id: '', currency: 'EUR', description: '', eod: false }),
  prepareCopy: (f, name) => ({ ...f, id: undefined, name }),
  async create(f, { reason }) {
    return bookFormFromApi(unwrapResult(await books.create(bookBodyFromForm(f), { changeReason: reason })));
  },
  async update(f, _saved, { reason }) {
    return bookFormFromApi(unwrapResult(await books.patch(f.id!, bookBodyFromForm(f), { changeReason: reason })));
  },
  restore: async id => unwrapResult(await books.restore(id)),
  validate: f => {
    if (!f.name.trim()) return 'Enter a name.';
    if (!/^[A-Z]{3}$/.test(f.currency)) return 'Choose the reporting currency.';
    if (f.id && f.parent_book_id === f.id) return 'A book cannot be its own parent.';
    return null;
  },
  comparable: f => bookBodyFromForm(f),
};

function BookFields({
  form,
  onChange,
  tree,
}: {
  form: BookForm;
  onChange: (update: (f: BookForm) => BookForm) => void;
  tree: BookNode[];
}) {
  const excluded = useMemo(() => (form.id ? descendantIds(tree, form.id) : new Set<string>()), [tree, form.id]);
  const options = flattenBookTree(tree);
  const currencies = CURRENCIES.includes(form.currency) ? CURRENCIES : [form.currency, ...CURRENCIES];
  return (
    <Card title="Book">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Parent book" htmlFor="book-parent" hint="Leave empty for a top-level book (a desk).">
          <select
            id="book-parent"
            value={form.parent_book_id}
            onChange={e => onChange(f => ({ ...f, parent_book_id: e.target.value }))}
            className={inputClass}
            data-testid="book-parent"
          >
            <option value="">— none (top level) —</option>
            {options.map(n => (
              <option key={n.book.id} value={n.book.id} disabled={excluded.has(n.book.id)}>
                {`${' '.repeat(n.depth)}${n.book.name}${excluded.has(n.book.id) ? (n.book.id === form.id ? ' (this book)' : ' (below this book)') : ''}`}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Reporting currency" htmlFor="book-currency" required>
          <select
            id="book-currency"
            value={form.currency}
            onChange={e => onChange(f => ({ ...f, currency: e.target.value }))}
            className={inputClass}
            data-testid="book-currency"
          >
            {currencies.map(c => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Description" htmlFor="book-description" className="sm:col-span-2">
          <textarea
            id="book-description"
            value={form.description}
            onChange={e => onChange(f => ({ ...f, description: e.target.value }))}
            rows={2}
            className={inputClass}
            placeholder="What the book holds, who runs it"
          />
        </Field>
        <label className="flex items-start gap-2 text-sm text-fg sm:col-span-2">
          <input
            type="checkbox"
            checked={form.eod}
            onChange={e => onChange(f => ({ ...f, eod: e.target.checked }))}
            className="mt-0.5"
            data-testid="book-eod"
          />
          <span>
            Value at end of day
            <span className="block text-xs text-fg-muted">
              Every evening, after the end-of-day snapshot, a valuation run of this book and the books below it is queued (Portfolio → Runs).
            </span>
          </span>
        </label>
      </div>
    </Card>
  );
}

export default function BookEditor() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [technical] = useShowTechnicalDetails();
  const editor = useEntityEditor(bookAdapter, id);
  const { nodes, reload: reloadTree } = useBookTree();
  const [deleting, setDeleting] = useState<BookDeleteTarget | null>(null);
  const [valuing, setValuing] = useState<ValueBookTarget | null>(null);
  const [sensing, setSensing] = useState<SensitivityTarget | null>(null);
  const parentParam = params.get('parent');

  useEffect(() => {
    if (editor.isNew && parentParam && editor.draft && !editor.draft.parent_book_id) {
      editor.setDraft(f => ({ ...f, parent_book_id: parentParam }), { asBaseline: true });
    }
  }, [editor.isNew, parentParam, editor.draft?.parent_book_id]);

  const savedId = editor.saved?.id;
  const node = savedId ? flattenBookTree(nodes ?? []).find(n => n.book.id === savedId) : undefined;

  return (
    <>
      <EntityEditorShell<BookForm>
        editor={editor}
        listLabel="Books"
        kindLabel="Book"
        subtitle="A book holds positions in saved trades and can sit under another book"
        history={{ entityPath: BOOKS_PATH, restoreKeys: ['name', 'parent_book_id', 'currency', 'description', 'eod'] }}
        onExport={f => downloadJson(slugFileName(f.name || 'book'), [bookBodyFromForm(f)])}
        namePlaceholder="Name, e.g. Rates desk"
        extraMenuItems={
          savedId
            ? [
                {
                  label: 'Value book…',
                  testId: 'book-value',
                  onSelect: () =>
                    setValuing({ id: savedId, name: editor.saved?.name ?? '', positions: node?.totalPositions ?? null, hasSubBooks: (node?.children.length ?? 0) > 0 }),
                },
                {
                  label: 'Sensitivities…',
                  testId: 'book-sensitivities',
                  onSelect: () => setSensing({ id: savedId, name: editor.saved?.name ?? '', positions: node?.totalPositions ?? null }),
                },
                { label: 'Runs of this book', onSelect: () => navigate(`/portfolio/runs?book=${encodeURIComponent(savedId)}`) },
                {
                  label: 'Delete…',
                  danger: true,
                  testId: 'book-delete',
                  onSelect: () =>
                    setDeleting(
                      node
                        ? deleteTargetOf(node)
                        : { id: savedId, name: editor.saved?.name ?? '', positions: 0, subBooks: 0, subPositions: 0 },
                    ),
                },
              ]
            : []
        }
      >
        {draft => (
          <div className="space-y-6">
            <BookFields key={editor.revision} form={draft} onChange={editor.setDraft} tree={nodes ?? []} />
            {savedId ? (
              <>
                <PositionsPanel bookId={savedId} bookName={draft.name} onChanged={() => void reloadTree()} />
                {technical ? <BookDiagnostics bookId={savedId} /> : null}
              </>
            ) : (
              <p className="text-sm text-fg-muted">Save the book to add positions.</p>
            )}
          </div>
        )}
      </EntityEditorShell>
      {valuing ? <ValueBookDialog book={valuing} onClose={() => setValuing(null)} /> : null}
      {sensing ? <SensitivitiesDialog book={sensing} onClose={() => setSensing(null)} /> : null}
      {deleting ? (
        <BookDeleteDialog
          target={deleting}
          onCancel={() => setDeleting(null)}
          onDeleted={() => {
            editor.leaveAllowed.current = true;
            navigate('/portfolio/books', { state: { deleted: { id: deleting.id, name: deleting.name, thing: 'book' } } });
          }}
        />
      ) : null}
    </>
  );
}
