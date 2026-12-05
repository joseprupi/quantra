import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, useParams } from 'react-router-dom';
import EntityEditorShell from './EntityEditorShell';
import EntityListPage from './EntityListPage';
import { useEntityEditor, type EntityAdapter } from './useEntityEditor';
import { useListLifecycle } from './useListLifecycle';
import { freeCopyName } from './names';
import { ApiError } from '../../lib/api/apiError';

vi.mock('../Header', () => ({ default: () => <div data-testid="header" /> }));
vi.mock('../products/HistoryPanel', () => ({ default: () => <div data-testid="history" /> }));

interface Thing {
  id?: string;
  name: string;
  rate: number;
}

/** An in-memory server with soft delete. */
function makeServer(initial: Thing[] = []) {
  const rows = new Map<string, Thing & { deleted?: boolean }>();
  initial.forEach(t => rows.set(t.id as string, { ...t }));
  let seq = 100;
  const nameTaken = (name: string, except?: string) =>
    [...rows.values()].some(r => !r.deleted && r.name === name && r.id !== except);
  const conflict = (name: string) =>
    new ApiError({ code: 'name_conflict', error: `Cannot restore thing: another live row already uses name "${name}".` }, 409);
  const api = {
    list: async () => [...rows.values()].filter(r => !r.deleted).map(r => ({ ...r })),
    get: async (id: string) => {
      const r = rows.get(id);
      return r && !r.deleted ? { ...r } : null;
    },
    create: vi.fn(async (t: Thing) => {
      if (nameTaken(t.name)) throw conflict(t.name);
      const id = `id${seq++}`;
      rows.set(id, { ...t, id });
      return { ...t, id };
    }),
    update: vi.fn(async (t: Thing) => {
      if (nameTaken(t.name, t.id)) throw conflict(t.name);
      rows.set(t.id as string, { ...t });
      return { ...t };
    }),
    remove: vi.fn(async (id: string) => {
      const r = rows.get(id);
      if (r) r.deleted = true;
    }),
    restore: vi.fn(async (id: string) => {
      const r = rows.get(id);
      if (r) r.deleted = false;
    }),
    rows,
  };
  return api;
}

type Server = ReturnType<typeof makeServer>;

function adapterFor(server: Server): EntityAdapter<Thing> {
  return {
    thing: 'thing',
    listPath: '/things',
    editorPath: id => `/things/${id}`,
    getId: t => t.id,
    getName: t => t.name,
    setName: (t, name) => ({ ...t, name }),
    load: id => server.get(id),
    blank: () => ({ name: '', rate: 0.02 }),
    create: t => server.create(t),
    update: t => server.update(t),
    remove: t => server.remove(t.id as string),
    restore: id => server.restore(id),
    findDeleted: async id => {
      const r = server.rows.get(id);
      return r?.deleted ? { name: r.name, deletedAt: '2026-12-01T10:00:00Z' } : null;
    },
    validate: t => (t.name.trim() ? null : 'Enter a name.'),
  };
}

function Editor({ server }: { server: Server }) {
  const { id } = useParams();
  const editor = useEntityEditor(adapterFor(server), id);
  return (
    <EntityEditorShell editor={editor} listLabel="Things" kindLabel="Thing" history={{ entityPath: '/v1/things' }}>
      {draft => (
        <label>
          Rate
          <input
            aria-label="rate"
            value={String(draft.rate)}
            onChange={e => editor.setDraft(d => ({ ...d, rate: Number(e.target.value) }))}
          />
        </label>
      )}
    </EntityEditorShell>
  );
}

function List({ server }: { server: Server }) {
  const [rows, setRows] = React.useState<Thing[] | null>(null);
  const reload = React.useCallback(() => {
    void server.list().then(setRows);
  }, [server]);
  React.useEffect(reload, [reload]);
  const lc = useListLifecycle<Thing>({
    thing: 'thing',
    getId: t => t.id as string,
    getName: t => t.name,
    rows,
    remove: t => server.remove(t.id as string),
    restore: id => server.restore(id),
    duplicate: (t, name) => server.create({ name, rate: t.rate }),
    dependants: t => (t.name === 'Used' ? ['Set A'] : []),
    onChanged: reload,
  });
  return (
    <>
      <EntityListPage<Thing>
        title="Things"
        items={rows}
        getId={t => t.id as string}
        getName={t => t.name}
        columns={[
          { key: 'name', header: 'Name', render: t => t.name, sortValue: t => t.name },
          { key: 'rate', header: 'Rate', render: t => String(t.rate), sortValue: t => t.rate, align: 'right' },
        ]}
        rowHref={t => `/things/${t.id}`}
        rowActions={lc.actions}
        notices={lc.notices}
        newLabel="New thing"
        newTo="/things/new"
        noun={['thing', 'things']}
      />
      {lc.dialog}
    </>
  );
}



function renderApp(server: Server, path: string) {
  const router = createMemoryRouter(
    [
      { path: '/things', element: <List server={server} /> },
      { path: '/things/new', element: <Editor server={server} /> },
      { path: '/things/:id', element: <Editor server={server} /> },
      { path: '/elsewhere', element: <p>Elsewhere</p> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

afterEach(cleanup);

describe('entity editor lifecycle', () => {
  it('New writes nothing until Save, then opens the saved entity at its own URL', async () => {
    const server = makeServer();
    const user = userEvent.setup();
    const router = renderApp(server, '/things/new');
    expect(await screen.findByText('New thing')).toBeTruthy();
    expect(screen.getByTestId('entity-status').textContent).toMatch(/Not saved/);
    expect(server.create).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('entity-save'));
    expect(screen.getByTestId('entity-validation').textContent).toMatch(/Enter a name/);
    await user.type(screen.getByTestId('entity-name'), 'Alpha');
    expect(server.create).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('entity-save'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/things/id100'));
    expect(await screen.findByTestId('entity-title')).toHaveTextContent('Alpha');
    expect(screen.getByTestId('entity-status').textContent).toMatch(/Saved/);
    expect(server.create).toHaveBeenCalledTimes(1);
  });

  it('tracks unsaved changes by value and guards in-app navigation', async () => {
    const server = makeServer([{ id: 'a', name: 'Alpha', rate: 1 }]);
    const user = userEvent.setup();
    const router = renderApp(server, '/things/a');
    await screen.findByTestId('entity-title');
    expect((screen.getByTestId('entity-save') as HTMLButtonElement).disabled).toBe(true);
    await user.clear(screen.getByLabelText('rate'));
    await user.type(screen.getByLabelText('rate'), '2');
    expect(screen.getByTestId('entity-status').textContent).toMatch(/Unsaved/);
    // Typing back the saved value clears the marker.
    await user.clear(screen.getByLabelText('rate'));
    await user.type(screen.getByLabelText('rate'), '1');
    expect(screen.getByTestId('entity-status').textContent).not.toMatch(/Unsaved/);
    await user.type(screen.getByLabelText('rate'), '5');
    await router.navigate('/elsewhere');
    expect(await screen.findByText('Discard unsaved changes?')).toBeTruthy();
    await user.click(screen.getByText('Stay'));
    expect(router.state.location.pathname).toBe('/things/a');
    await router.navigate('/elsewhere');
    await user.click(await screen.findByText('Leave without saving'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/elsewhere'));
  });

  it('shows a name clash as a sentence about the name, not about "restore"', async () => {
    const server = makeServer([
      { id: 'a', name: 'Alpha', rate: 1 },
      { id: 'b', name: 'Beta', rate: 1 },
    ]);
    const user = userEvent.setup();
    renderApp(server, '/things/b');
    await screen.findByTestId('entity-title');
    await user.clear(screen.getByTestId('entity-name'));
    await user.type(screen.getByTestId('entity-name'), 'Alpha');
    await user.click(screen.getByTestId('entity-save'));
    const banner = await screen.findByTestId('error-banner');
    expect(banner.textContent).toMatch(/A thing named “Alpha” already exists/);
    expect(banner.textContent).not.toMatch(/restore/i);
    expect(screen.getByTestId('entity-title').textContent).toBe('Beta');
  });

  it('rename saves only the name; save as creates a copy and opens it', async () => {
    const server = makeServer([{ id: 'a', name: 'Alpha', rate: 1 }]);
    const user = userEvent.setup();
    const router = renderApp(server, '/things/a');
    await screen.findByTestId('entity-title');
    await user.type(screen.getByLabelText('rate'), '9');
    await user.click(screen.getByTestId('entity-menu'));
    await user.click(screen.getByTestId('entity-rename'));
    const input = within(screen.getByTestId('entity-name-dialog')).getByRole('textbox');
    await user.clear(input);
    await user.type(input, 'Alpha 2{Enter}');
    await waitFor(() => expect(screen.getByTestId('entity-title').textContent).toBe('Alpha 2'));
    expect(server.rows.get('a')).toMatchObject({ name: 'Alpha 2', rate: 1 });
    expect(screen.getByTestId('entity-status').textContent).toMatch(/Unsaved/);

    await user.click(screen.getByTestId('entity-menu'));
    await user.click(screen.getByTestId('entity-save-as'));
    await user.click(screen.getByTestId('entity-name-dialog-confirm'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/things/id100'));
    expect(server.rows.get('id100')).toMatchObject({ name: 'Alpha 2 (copy)', rate: 19 });
    expect(server.rows.get('a')).toMatchObject({ rate: 1 });
  });

  it('delete returns to the list, which offers Restore', async () => {
    const server = makeServer([{ id: 'a', name: 'Alpha', rate: 1 }]);
    const user = userEvent.setup();
    const router = renderApp(server, '/things/a');
    await screen.findByTestId('entity-title');
    await user.click(screen.getByTestId('entity-menu'));
    await user.click(screen.getByTestId('entity-delete'));
    await user.click(screen.getByTestId('entity-delete-confirm'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/things'));
    expect((await screen.findByTestId('deleted-notice')).textContent).toMatch(/Deleted “Alpha”/);
    expect(screen.queryByText('Alpha', { selector: 'a' })).toBeNull();
    await user.click(screen.getByText('Restore'));
    expect(await screen.findByTestId('restored-notice')).toBeTruthy();
    expect(await screen.findByText('Alpha', { selector: 'a' })).toBeTruthy();
  });

  it('a deleted entity keeps its page: it says so and Restore (button or menu) opens it again', async () => {
    const server = makeServer([
      { id: 'a', name: 'Alpha', rate: 1 },
      { id: 'b', name: 'Beta', rate: 2 },
    ]);
    server.rows.get('a')!.deleted = true;
    server.rows.get('b')!.deleted = true;
    const user = userEvent.setup();
    renderApp(server, '/things/a');
    const state = await screen.findByTestId('entity-deleted-state');
    expect(screen.getByTestId('entity-title')).toHaveTextContent('Alpha');
    expect(screen.getByTestId('entity-status')).toHaveTextContent('Deleted');
    expect(within(state).getByTestId('entity-deleted-notice')).toHaveTextContent(/This thing was deleted on .*Restore it/);
    expect(screen.queryByTestId('not-found')).toBeNull();
    await user.click(screen.getByTestId('entity-restore'));
    expect(server.restore).toHaveBeenCalledWith('a');
    expect(await screen.findByLabelText('rate')).toHaveValue('1');
    expect(screen.queryByTestId('entity-deleted-state')).toBeNull();
    expect(screen.getByTestId('entity-status')).not.toHaveTextContent('Deleted');

    cleanup();
    renderApp(server, '/things/b');
    await screen.findByTestId('entity-deleted-state');
    await user.click(screen.getByTestId('entity-menu'));
    await user.click(screen.getByTestId('entity-menu-restore'));
    expect(await screen.findByLabelText('rate')).toHaveValue('2');
    expect(server.rows.get('b')!.deleted).toBe(false);
  });

  it('unknown id shows a not-found state with the way back', async () => {
    renderApp(makeServer(), '/things/nope');
    expect(await screen.findByTestId('not-found')).toHaveTextContent('Thing not found');
    expect(screen.getByText('Back to things')).toBeTruthy();
  });
});

describe('entity list', () => {
  it('searches, counts, sorts, and duplicates with a free name', async () => {
    const server = makeServer([
      { id: 'a', name: 'Alpha', rate: 2 },
      { id: 'b', name: 'Beta', rate: 1 },
      { id: 'c', name: 'Alpha (copy)', rate: 3 },
    ]);
    const user = userEvent.setup();
    renderApp(server, '/things');
    await screen.findAllByTestId('entity-list-row');
    expect(screen.getByTestId('entity-list-count').textContent).toBe('3 things');
    await user.type(screen.getByTestId('entity-list-search'), 'alp');
    expect(screen.getByTestId('entity-list-count').textContent).toBe('2 of 3 things');
    await user.clear(screen.getByTestId('entity-list-search'));
    await user.click(screen.getByRole('button', { name: /Rate/ }));
    const names = screen.getAllByTestId('entity-list-row').map(r => r.querySelector('a')?.textContent);
    expect(names).toEqual(['Beta', 'Alpha', 'Alpha (copy)']);
    await user.click(screen.getByRole('button', { name: 'Actions for Alpha' }));
    await user.click(screen.getByTestId('row-duplicate'));
    expect(await screen.findByTestId('list-done-notice')).toHaveTextContent('Alpha (copy 2)');
  });

  it('delete names what uses the entity before deleting', async () => {
    const server = makeServer([{ id: 'u', name: 'Used', rate: 1 }]);
    const user = userEvent.setup();
    renderApp(server, '/things');
    await screen.findAllByTestId('entity-list-row');
    await user.click(screen.getByRole('button', { name: 'Actions for Used' }));
    await user.click(screen.getByTestId('row-delete'));
    expect(await screen.findByTestId('row-delete-dependants')).toHaveTextContent('Set A');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('row-delete-dialog')).toBeNull());
    expect(server.remove).not.toHaveBeenCalled();
  });
});

describe('freeCopyName', () => {
  it('skips taken names and does not stack suffixes', () => {
    expect(freeCopyName('X', [])).toBe('X (copy)');
    expect(freeCopyName('X', ['X (copy)'])).toBe('X (copy 2)');
    expect(freeCopyName('X (copy)', ['X (copy)', 'X (copy 2)'])).toBe('X (copy 3)');
  });
});
