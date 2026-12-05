import { Suspense, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { lazyWithRetry as lazy } from '../../lib/staleChunk';
import { useNavigate } from 'react-router-dom';
import BackLink from '../ui/BackLink';
import Button from '../ui/Button';
import ErrorBanner from '../ui/ErrorBanner';
import { isVersionConflict } from '../../lib/api/apiError';
import Menu, { type MenuItem } from '../ui/Menu';
import Modal from '../ui/Modal';
import PageShell, { type PageWidth } from '../ui/PageShell';
import HistoryPanel from '../products/HistoryPanel';
import LeaveGuard from './LeaveGuard';
import NotFoundState from './NotFoundState';
import { formatLocalTime, formatTimestamp } from '../../lib/time';

// Loaded when the tab opens (it brings the chart library).
const ValuationsPanel = lazy(() => import('../products/ValuationsPanel'));

/**
 * What the editor frame needs from an editor hook. `useEntityEditor`
 * (reference data) and `useProductEditor` (trades) both map onto it, so every
 * entity gets the same header bar, menu, dialogs, guard and states.
 */
/** A deleted entity found at the editor's address (status `deleted`). */
export interface DeletedAtAddress {
  name: string;
  deletedAt?: string | null;
  /** Undo the delete; resolves an error message, or null when restored (the editor then opens it). */
  restore: () => Promise<string | null>;
}

export interface EditorFrameController {
  status: 'loading' | 'ready' | 'notFound' | 'deleted' | 'error';
  /** Set with status `deleted`: what was deleted and how to bring it back. */
  deleted?: DeletedAtAddress | null;
  /** Lower-case noun: "yield curve", "swap". */
  thing: string;
  listPath: string;
  isNew: boolean;
  dirty: boolean;
  lastSavedAt: Date | null;
  /** Name as last saved ('' for a new entity). */
  savedName: string;
  name: string;
  setName: (name: string) => void;
  reason: string;
  setReason: (reason: string) => void;
  saving: boolean;
  save: () => void;
  /** Resolves true when the copy was saved (the dialog then closes). */
  saveAs: (name: string) => Promise<boolean>;
  rename?: (name: string) => Promise<boolean>;
  /** Discard unsaved changes (shown while dirty). */
  revert?: () => void;
  /** Delete; resolves true when deleted (the editor navigates away). */
  remove?: () => Promise<boolean>;
  /** Default text of the "Save as" dialog. */
  copyName?: (name: string) => string;
  error: unknown;
  clearError: () => void;
  reload: () => void;
  /** Problem with the form found before saving (shown above the form). */
  validation?: string | null;
  /** Set to true just before a deliberate navigation (after Save, Delete). */
  leaveAllowed: MutableRefObject<boolean>;
}

export interface EditorFrameHistory {
  entityPath: string;
  /** Server id of the saved row ('' or null hides the panel). */
  entityId: string | null;
  restoreKeys?: readonly string[];
  /** Replace the default restore (products load the version into the form and save it). */
  onRestore?: (payload: Record<string, unknown>, versionNo: number) => Promise<string | null>;
  onRestored?: () => void;
  refreshKey?: unknown;
}

/** The Valuations tab of a trade page (beside History). */
export interface EditorFrameValuations {
  /** Product API path, e.g. `/v1/swaps/ir`. */
  entityPath: string;
  /** Server id of the saved trade ('' or null hides the tab). */
  entityId: string | null;
  /** Change to refetch (the last Price). */
  refreshKey?: unknown;
  /** CSV file name stem. */
  fileStem?: string;
}

/**
 * Trade pages (every product editor) use the frame's trade variant: the status
 * reads New / Saved / Edited since save plus "Priced HH:MM", "Save as…" is a
 * button beside Save, and the ⋯ menu holds the trade actions in a fixed order
 * (Duplicate, Rename, Download JSON, Copy request id, View trace, History,
 * Discard changes, Delete).
 */
export interface TradeFrameActions {
  /** Open a copy of the trade as a new, unsaved trade. */
  onDuplicate?: () => void;
  /** Download the trade as JSON. */
  onDownload?: () => void;
  /** Request id of the last price call (Copy request id, View trace). */
  requestId?: string;
  /** When the shown result was priced. */
  pricedAt?: Date | null;
}

export interface EditorFrameProps {
  controller: EditorFrameController;
  /** Back link text, plural: "Yield curves". */
  listLabel: string;
  /** Heading noun, sentence case: "Yield curve". */
  kindLabel: string;
  subtitle?: ReactNode;
  width?: PageWidth;
  nameInHeader?: boolean;
  namePlaceholder?: string;
  /** Label of the name in the Save as / Rename dialog ("Name", "Index ID"). */
  nameLabel?: string;
  reasonField?: boolean;
  history?: EditorFrameHistory;
  /** Trade pages: a Valuations tab beside History. */
  valuations?: EditorFrameValuations;
  /** Adds "Export JSON" to the actions menu. */
  onExport?: () => void;
  extraActions?: ReactNode;
  extraMenuItems?: MenuItem[];
  /** Names of what uses this entity, listed in the delete dialog. */
  dependants?: () => Promise<string[]> | string[];
  /** Trade variant (product editors): see `TradeFrameActions`. */
  trade?: TradeFrameActions;
  children: ReactNode;
}

/**
 * The editor frame shared by every saved thing: back link, saved name as
 * title, status (not saved yet / unsaved changes / saved at), name and reason
 * inputs, Save, an actions menu (Save as, Rename, Export JSON, Discard
 * changes, Delete), errors with the API's details (and "Reload" after a
 * conflicting edit), History, loading / not-found states and the
 * unsaved-changes guard.
 */
export default function EditorFrame({
  controller: c,
  listLabel,
  kindLabel,
  subtitle,
  width = 'standard',
  nameInHeader = true,
  namePlaceholder,
  nameLabel = 'Name',
  reasonField = true,
  history,
  valuations,
  onExport,
  extraActions,
  extraMenuItems = [],
  dependants,
  trade,
  children,
}: EditorFrameProps) {
  const navigate = useNavigate();
  const historyRef = useRef<HTMLDivElement>(null);
  const [prompt, setPrompt] = useState<Prompt>(null);
  const [deleting, setDeleting] = useState<{ users: string[] } | null>(null);
  const [historyKey, setHistoryKey] = useState(0);
  const [bottomTab, setBottomTab] = useState<'history' | 'valuations'>('history');
  const heading = c.isNew ? `New ${c.thing}` : c.savedName || `Untitled ${c.thing}`;
  const back = <BackLink label={`Back to ${inSentence(listLabel)}`} to={c.listPath} />;

  if (c.status === 'loading') {
    return (
      <PageShell title={kindLabel} width={width}>
        <div className="mb-4">{back}</div>
        <div className="flex items-center gap-3 py-16 text-sm text-fg-muted" role="status">
          <span className="h-5 w-5 animate-spin rounded-full border-2 border-line border-t-accent" aria-hidden="true" />
          Loading {c.thing}…
        </div>
      </PageShell>
    );
  }
  if (c.status === 'notFound') {
    return (
      <PageShell title={`${kindLabel} not found`} width={width}>
        <NotFoundState
          title={`${kindLabel} not found`}
          message={`There is no ${c.thing} at this address. It may have been deleted, or the link is wrong.`}
          backTo={c.listPath}
          backLabel={`Back to ${inSentence(listLabel)}`}
        />
      </PageShell>
    );
  }
  if (c.status === 'deleted' && c.deleted) {
    return (
      <PageShell title={`${c.deleted.name || kindLabel} (deleted)`} width={width}>
        <DeletedState
          deleted={c.deleted}
          thing={c.thing}
          kindLabel={kindLabel}
          subtitle={subtitle}
          back={back}
          listLabel={inSentence(listLabel)}
        />
      </PageShell>
    );
  }
  if (c.status === 'error') {
    return (
      <PageShell title={kindLabel} width={width}>
        <div className="mb-4">{back}</div>
        <ErrorBanner error={c.error} thing={c.thing} title={`Could not load the ${c.thing}`} />
        <Button onClick={() => c.reload()}>Try again</Button>
      </PageShell>
    );
  }

  const openDelete = async () => {
    const users = dependants ? await dependants() : [];
    setDeleting({ users });
  };

  const copyName = c.copyName ?? defaultCopyName;
  const openSaveAs = () => setPrompt({ kind: 'saveAs', value: copyName(c.name || c.savedName) });
  const hasHistory = Boolean(history && history.entityId && !c.isNew);
  const hasValuations = Boolean(valuations && valuations.entityId && !c.isNew);
  const showTab = (tab: 'history' | 'valuations') => {
    setBottomTab(tab);
    // After the tab renders.
    setTimeout(() => historyRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  };
  const tradeMenu: MenuItem[] = trade
    ? [
        ...(trade.onDuplicate && !c.isNew ? [{ label: 'Duplicate', onSelect: trade.onDuplicate, testId: 'entity-duplicate' }] : []),
        ...(!c.isNew && c.rename ? [{ label: 'Rename…', onSelect: () => setPrompt({ kind: 'rename', value: c.savedName }), testId: 'entity-rename' }] : []),
        ...(trade.onDownload ? [{ label: 'Download JSON', onSelect: trade.onDownload, testId: 'entity-export' }] : []),
        {
          label: 'Copy request id',
          onSelect: () => void navigator.clipboard?.writeText(trade.requestId ?? ''),
          disabled: !trade.requestId,
          testId: 'entity-copy-request-id',
        },
        {
          label: 'View trace',
          onSelect: () => trade.requestId && navigate(`/investigate?request_id=${encodeURIComponent(trade.requestId)}`),
          disabled: !trade.requestId,
          testId: 'entity-view-trace',
        },
        {
          label: 'History',
          onSelect: () => showTab('history'),
          disabled: !hasHistory,
          testId: 'entity-history',
        },
        ...(valuations
          ? [{ label: 'Valuations', onSelect: () => showTab('valuations'), disabled: !hasValuations, testId: 'entity-valuations' }]
          : []),
        ...extraMenuItems,
        ...(c.dirty && c.revert && !c.isNew ? [{ label: 'Discard changes', onSelect: c.revert, testId: 'entity-discard' }] : []),
        ...(!c.isNew && c.remove ? [{ label: 'Delete…', onSelect: () => void openDelete(), danger: true, testId: 'entity-delete' }] : []),
      ]
    : [];
  const menuItems: MenuItem[] = trade ? tradeMenu : [
    { label: 'Save as…', onSelect: openSaveAs, testId: 'entity-save-as' },
    ...(!c.isNew && c.rename ? [{ label: 'Rename…', onSelect: () => setPrompt({ kind: 'rename', value: c.savedName }), testId: 'entity-rename' }] : []),
    ...(onExport ? [{ label: 'Export JSON', onSelect: onExport, testId: 'entity-export' }] : []),
    ...extraMenuItems,
    ...(c.dirty && c.revert && !c.isNew ? [{ label: 'Discard changes', onSelect: c.revert, testId: 'entity-discard' }] : []),
    ...(!c.isNew && c.remove ? [{ label: 'Delete…', onSelect: () => void openDelete(), danger: true, testId: 'entity-delete' }] : []),
  ];

  const statusChip = trade ? (
    c.isNew ? (
      <StatusChip tone="info">New</StatusChip>
    ) : c.dirty ? (
      <StatusChip tone="warn">Edited since save</StatusChip>
    ) : (
      <StatusChip tone="ok">{c.lastSavedAt ? `Saved ${formatLocalTime(c.lastSavedAt)}` : 'Saved'}</StatusChip>
    )
  ) : c.isNew ? (
    <StatusChip tone="info">Not saved yet</StatusChip>
  ) : c.dirty ? (
    <StatusChip tone="warn">Unsaved changes</StatusChip>
  ) : (
    <StatusChip tone="ok">{c.lastSavedAt ? `Saved ${formatLocalTime(c.lastSavedAt)}` : 'Saved'}</StatusChip>
  );

  return (
    <PageShell title={c.dirty ? `• ${heading}` : heading} width={width}>
      <LeaveGuard when={c.dirty} allowed={c.leaveAllowed} />
      <div className="mb-6">
        <div className="mb-2">{back}</div>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="break-words text-2xl font-semibold text-fg" data-testid="entity-title">
                {heading}
              </h1>
              <span data-testid="entity-status">{statusChip}</span>
              {trade?.pricedAt ? (
                <span data-testid="trade-priced-at">
                  <StatusChip tone="neutral">Priced {formatLocalTime(trade.pricedAt)}</StatusChip>
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-sm text-fg-muted">{subtitle ?? kindLabel}</p>
          </div>
          <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
            {nameInHeader ? (
              <input
                type="text"
                value={c.name}
                onChange={event => c.setName(event.target.value)}
                placeholder={namePlaceholder ?? `Name of the ${c.thing}`}
                aria-label="Name"
                className="w-full min-w-0 rounded-lg border border-line-strong bg-surface-sunken px-3 py-2 text-sm text-fg focus:border-accent focus:outline-none sm:w-auto sm:min-w-[220px]"
                data-testid="entity-name"
              />
            ) : null}
            {reasonField ? (
              <input
                type="text"
                value={c.reason}
                onChange={event => c.setReason(event.target.value)}
                placeholder="Reason for change (optional)"
                aria-label="Reason for change"
                className="w-full min-w-0 rounded-lg border border-line-strong bg-surface-sunken px-3 py-2 text-sm text-fg focus:border-accent focus:outline-none sm:w-auto sm:min-w-[200px]"
                data-testid="entity-reason"
              />
            ) : null}
            {extraActions}
            <Button variant="primary" onClick={() => c.save()} disabled={c.saving || (!c.dirty && !c.isNew)} data-testid="entity-save">
              {c.saving ? 'Saving…' : 'Save'}
            </Button>
            {trade ? (
              <Button onClick={openSaveAs} disabled={c.saving} data-testid="entity-save-as">
                Save as…
              </Button>
            ) : null}
            <Menu label="⋯" ariaLabel="More actions" items={menuItems} testId="entity-menu" />
          </div>
        </div>
      </div>

      {c.validation ? (
        <div role="alert" className="mb-4 rounded-lg border border-warn-line bg-warn-tint px-4 py-2 text-sm text-warn" data-testid="entity-validation">
          {c.validation}
        </div>
      ) : null}
      {c.error && !prompt ? (
        <ErrorBanner
          error={c.error}
          thing={c.thing}
          title="Could not save"
          onDismiss={c.clearError}
          action={
            isVersionConflict(c.error)
              ? {
                  label: 'Reload the latest version',
                  onClick: () => {
                    c.clearError();
                    c.reload();
                  },
                }
              : undefined
          }
        />
      ) : null}

      {children}

      {hasValuations && valuations ? (
        <div ref={historyRef} className="mt-8 flex scroll-mt-4 gap-1 border-b border-line" role="tablist" aria-label="Trade records" data-trade-edit-ignore>
          {(['history', 'valuations'] as const).map(t => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={bottomTab === t}
              onClick={() => setBottomTab(t)}
              disabled={t === 'history' && !hasHistory}
              className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${bottomTab === t ? 'border-accent text-fg' : 'border-transparent text-fg-muted hover:text-fg'}`}
              data-testid={`trade-tab-${t}`}
            >
              {t === 'history' ? 'History' : 'Valuations'}
            </button>
          ))}
        </div>
      ) : null}

      {hasValuations && valuations && bottomTab === 'valuations' ? (
        <div className="mt-4" data-trade-edit-ignore data-testid="entity-valuations-panel">
          <Suspense fallback={<p className="py-4 text-sm text-fg-muted">Loading valuations…</p>}>
            <ValuationsPanel
              entityPath={valuations.entityPath}
              entityId={valuations.entityId as string}
              refreshKey={valuations.refreshKey}
              fileStem={valuations.fileStem}
            />
          </Suspense>
        </div>
      ) : null}

      {history && history.entityId && !c.isNew && !(hasValuations && bottomTab === 'valuations') ? (
        <div ref={hasValuations ? undefined : historyRef} className={`${hasValuations ? 'mt-4' : 'mt-8'} scroll-mt-4`} data-trade-edit-ignore data-testid="entity-history-panel">
          <HistoryPanel
            entityPath={history.entityPath}
            entityId={history.entityId}
            restoreKeys={history.restoreKeys}
            onRestore={history.onRestore}
            refreshKey={`${historyKey}:${c.lastSavedAt?.getTime() ?? 0}:${String(history.refreshKey ?? '')}`}
            onRestored={() => {
              setHistoryKey(k => k + 1);
              history.onRestored?.();
            }}
          />
        </div>
      ) : null}

      {prompt ? (
        <NamePrompt
          title={prompt.kind === 'saveAs' ? `Save as a new ${c.thing}` : `Rename ${c.thing}`}
          confirmLabel={prompt.kind === 'saveAs' ? 'Save copy' : 'Rename'}
          initial={prompt.value}
          onCancel={() => {
            setPrompt(null);
            c.clearError();
          }}
          onConfirm={async name => {
            const ok = prompt.kind === 'saveAs' ? await c.saveAs(name) : await (c.rename?.(name) ?? Promise.resolve(false));
            if (ok) setPrompt(null);
            return ok;
          }}
          error={c.error ?? c.validation ?? null}
          thing={c.thing}
          label={nameLabel}
        />
      ) : null}
      {deleting ? (
        <Modal
          title={`Delete ${c.thing}?`}
          onClose={() => setDeleting(null)}
          testId="entity-delete-dialog"
          footer={
            <>
              <Button onClick={() => setDeleting(null)}>Cancel</Button>
              <Button
                variant="danger"
                onClick={async () => {
                  const ok = c.remove ? await c.remove() : false;
                  if (!ok) setDeleting(null);
                }}
                disabled={c.saving}
                data-testid="entity-delete-confirm"
              >
                {c.saving ? 'Deleting…' : 'Delete'}
              </Button>
            </>
          }
        >
          <p>
            “{c.savedName}” will be deleted. You can restore it from the list page (the notice after the delete, or “Recently deleted”), or
            by opening this page again.
          </p>
          {deleting.users.length > 0 ? (
            <div className="mt-3 rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-warn" data-testid="entity-delete-dependants">
              <p className="font-medium">It is used by:</p>
              <ul className="mt-1 list-disc pl-5">
                {deleting.users.map(u => (
                  <li key={u}>{u}</li>
                ))}
              </ul>
              <p className="mt-1">They will stop working until you point them at something else or restore this {c.thing}.</p>
            </div>
          ) : null}
        </Modal>
      ) : null}
    </PageShell>
  );
}

type Prompt = { kind: 'saveAs' | 'rename'; value: string } | null;

/**
 * The page of a deleted entity: its name, when it was deleted, and Restore
 * (as a button and in the ⋯ menu). Restoring opens it again in place.
 */
function DeletedState({
  deleted,
  thing,
  kindLabel,
  subtitle,
  back,
  listLabel,
}: {
  deleted: DeletedAtAddress;
  thing: string;
  kindLabel: string;
  subtitle?: ReactNode;
  back: ReactNode;
  listLabel: string;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const restore = async () => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const message = await deleted.restore();
      if (message) setProblem(message);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const when = deleted.deletedAt ? formatTimestamp(deleted.deletedAt) : null;
  return (
    <div data-testid="entity-deleted-state">
      <div className="mb-6">
        <div className="mb-2">{back}</div>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="break-words text-2xl font-semibold text-fg" data-testid="entity-title">
                {deleted.name || `Untitled ${thing}`}
              </h1>
              <span data-testid="entity-status">
                <StatusChip tone="warn">Deleted</StatusChip>
              </span>
            </div>
            <p className="mt-1 text-sm text-fg-muted">{subtitle ?? kindLabel}</p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="primary" onClick={() => void restore()} disabled={busy} data-testid="entity-restore">
              {busy ? 'Restoring…' : 'Restore'}
            </Button>
            <Menu
              label="⋯"
              ariaLabel="More actions"
              items={[{ label: 'Restore', onSelect: () => void restore(), disabled: busy, testId: 'entity-menu-restore' }]}
              testId="entity-menu"
            />
          </div>
        </div>
      </div>
      <div role="status" className="rounded-lg border border-warn-line bg-warn-tint px-4 py-3 text-sm text-warn" data-testid="entity-deleted-notice">
        This {thing} was deleted{when ? ` on ${when}` : ''}. Restore it to open, edit or price it again. It is also listed under
        “Recently deleted” on the {listLabel} page.
      </div>
      {problem ? (
        <div role="alert" className="mt-4 rounded-lg border border-error-line bg-error-tint px-4 py-2 text-sm text-error" data-testid="entity-restore-error">
          Could not restore: {problem}
        </div>
      ) : null}
    </div>
  );
}

/** A label inside a sentence: lower case, acronyms (CDS, IR, FX) kept. */
function inSentence(label: string): string {
  return label
    .split(' ')
    .map(w => (w.length > 1 && w === w.toUpperCase() ? w : w.toLowerCase()))
    .join(' ');
}

export function defaultCopyName(name: string): string {
  return name ? `${name} (copy)` : '';
}

function StatusChip({ tone, children }: { tone: 'ok' | 'warn' | 'info' | 'neutral'; children: ReactNode }) {
  const cls = {
    ok: 'border-ok-line bg-ok-tint text-ok',
    warn: 'border-warn-line bg-warn-tint text-warn',
    info: 'border-info-line bg-info-tint text-info',
    neutral: 'border-line-strong bg-surface-sunken text-fg-secondary',
  }[tone];
  return <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${cls}`}>{children}</span>;
}

function NamePrompt({
  title,
  confirmLabel,
  initial,
  onCancel,
  onConfirm,
  error,
  thing,
  label,
}: {
  label: string;
  title: string;
  confirmLabel: string;
  initial: string;
  onCancel: () => void;
  onConfirm: (name: string) => Promise<boolean>;
  error: unknown;
  thing: string;
}) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const submit = async () => {
    if (!value.trim() || busy) return;
    setBusy(true);
    await onConfirm(value);
    setBusy(false);
  };
  return (
    <Modal
      title={title}
      onClose={onCancel}
      initialFocus={input}
      testId="entity-name-dialog"
      footer={
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="primary" onClick={() => void submit()} disabled={!value.trim() || busy} data-testid="entity-name-dialog-confirm">
            {busy ? 'Saving…' : confirmLabel}
          </Button>
        </>
      }
    >
      <label className="block text-xs font-medium text-fg-muted" htmlFor="entity-name-dialog-input">
        {label}
      </label>
      <input
        id="entity-name-dialog-input"
        ref={input}
        value={value}
        onChange={event => setValue(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter') void submit();
        }}
        className="mt-1 w-full rounded-lg border border-line-strong bg-surface-sunken px-3 py-2 text-sm text-fg focus:border-accent focus:outline-none"
      />
      {error && !busy ? <ErrorBanner error={error} thing={thing} className="mt-3" /> : null}
    </Modal>
  );
}
