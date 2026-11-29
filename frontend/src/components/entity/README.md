# Entity pages: one lifecycle for every saved thing

Every entity the portal saves (curves, curve sets, credit curves, indices,
vol surfaces, models, option sheets, market-data series, products) behaves the
same way. This folder holds the parts that make it so.

## The contract

**List page** (`EntityListPage`)
- Title and one-line purpose; toolbar: search, filters, count, Import/Export, `+ New <thing>`.
- One table, sortable columns, the first column links to the editor; a click anywhere on the row opens it.
- A `⋯` menu per row (always visible, keyboard reachable): Duplicate, Export JSON, Delete….
- Loading, empty (with the New action) and error (with the API's message, details and request id) states.

**Editor** (`EntityEditorShell` + `useEntityEditor`)
- Own URL: `/<things>/new` for a draft, `/<things>/<id>` for a saved entity. Reload and browser Back restore it.
- "New" writes nothing to the server. The entity is created by the first Save, and the URL then becomes `/<things>/<id>`.
- Header bar: back link, the saved name as the title, a status chip (Not saved yet / Unsaved changes / Saved hh:mm), the name input, an optional reason for change, Save, and a `⋯` menu with Save as…, Rename…, Export JSON, Discard changes, Delete….
- Explicit Save only; no autosave. "Unsaved changes" is computed by comparing values, so typing a value back clears it.
- Leaving with unsaved changes asks first (in-app navigation and browser reload/close).
- Delete asks in a dialog that names what uses the entity, then returns to the list, which shows "Deleted X. Restore".
- History panel (view, diff, restore a version) for saved entities; a restore re-reads the entity into the form.
- Errors show the API's message, field details and request id. A name clash reads "A <thing> named X already exists".
- Unknown or deleted ids show a "not found" state with a link back to the list.

## Adopting it

```tsx
const adapter: EntityAdapter<MyForm> = {
  thing: 'credit curve',
  listPath: '/credit-curves',
  editorPath: id => `/credit-curves/${id}`,
  getId: f => f.id, getName: f => f.name, setName: (f, name) => ({ ...f, name }),
  load: id => api.get(id).then(toForm),       // resolve null when not found
  blank: () => emptyForm(),                   // nothing is written here
  create: (f, { reason }) => api.create(fromForm(f), { changeReason: reason }).then(toForm),
  update: (f, _saved, { reason }) => api.patch(f.id, fromForm(f), { changeReason: reason }).then(toForm),
  remove: f => api.delete(f.id),
  restore: id => api.restore(id),
  validate: f => (f.name.trim() ? null : 'Enter a name.'),
};

export default function CreditCurveEditor() {
  const { id } = useParams();
  const editor = useEntityEditor(adapter, id);
  return (
    <EntityEditorShell editor={editor} listLabel="Credit curves" kindLabel="Credit curve"
      history={{ entityPath: '/v1/credit-curves' }} onExport={downloadJson}>
      {draft => <MyForm value={draft} onChange={editor.setDraft} />}
    </EntityEditorShell>
  );
}
```

On the list page, `useListLifecycle` gives the row actions (Duplicate with a
free "(copy N)" name, Export, Delete with dependants and Restore), the
notices and the delete dialog:

```tsx
const lc = useListLifecycle({ thing: 'credit curve', getId, getName, rows,
  remove, restore, duplicate, dependants, onChanged: reload });
<EntityListPage … rowActions={lc.actions} notices={lc.notices} />
{lc.dialog}
```

Numbers in forms use `components/ui/NumberField` (rates in percent, spreads
in basis points, the stored value is the API's decimal).

`LeaveGuard` blocks in-app navigation only under a data router
(`createBrowserRouter`, which the app uses); in tests under a plain
`MemoryRouter` it still guards reload/close.
