import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, toApiError } from '../../lib/api/apiError';
import type { DeletedEntityState } from '../entity/deletedNotice';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { StoredEntry, StoredSourceRefs, WrappedStore } from '../../lib/storage/wrappedStore';
import {
  deleteTrade,
  loadPricedRequest,
  newTradeId,
  restoreTradeByUuid,
  saveTrade,
  type DeletedTrade,
  type OwnedEntitySpec,
} from '../../lib/storage/wrappedStoreTrades';
import { useTradeEditTracker, shouldPriceByReference } from '../../hooks/useTradeEditTracker';

/** What a page hands to Save: the form, the priced request and its trade-owned rows. */
export interface ProductSavePayload<R> {
  form: R;
  priced: Record<string, unknown>;
  owned?: OwnedEntitySpec[];
  sourceRefs?: StoredSourceRefs;
}

/** Thrown by a page's `build` for an input problem the user must fix. */
export class ProductInputError extends Error {}

export interface ProductEditorOptions<R> {
  store: WrappedStore<R>;
  /** Route param (`undefined` or `'new'` for a new trade). */
  routeId: string | undefined;
  /** List route, e.g. `/products/ir-swap`. */
  basePath: string;
  /** Key under which the record's `appGraph` names the priced row (`swapId`, …). */
  pricedIdKey: string;
  /** Default name when the user typed none. */
  deriveName: (form: R) => string;
  /** Put a saved trade into the form. `priced` is the request it prices by id. */
  hydrate: (entry: StoredEntry<R>, priced: Record<string, unknown> | null) => Promise<void> | void;
  /** Build what Save writes from the form; throw `ProductInputError` for input problems. */
  build: () => Promise<ProductSavePayload<R>>;
  /** Lower-case noun for messages ("swap", "CDS"). */
  thing?: string;
}

export type EditorStatus = 'loading' | 'notFound' | 'deleted' | 'ready';

/** The deleted trade at the page's address (status `deleted`). */
export interface DeletedTradeInfo {
  name: string;
  deletedAt: string | null;
  recordUuid: string;
}

export interface Banner {
  tone: 'success' | 'error' | 'info';
  message: string;
}

/** Location state a list page reads to offer "Restore" after a delete from the editor. */
export interface DeletedTradeState {
  deletedTrade: DeletedTrade;
  deleted?: DeletedEntityState;
}

/**
 * The lifecycle every product editor shares: open (loading / not found),
 * unsaved-change tracking and leave guard, Save, Save as, Delete, and
 * History restore. Pricing stays in the page; `pricedId` + `byReference`
 * tell it which arm to use.
 */
export function useProductEditor<R>(opts: ProductEditorOptions<R>) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const isNew = !opts.routeId || opts.routeId === 'new';
  /** "Duplicate": a new trade opened as a copy of this saved one (`/new?from=<id>`). */
  const duplicateOf = isNew ? searchParams.get('from') : null;
  const reserved = useRef<string>(newTradeId());
  const recordId = isNew ? reserved.current : (opts.routeId as string);

  const [status, setStatus] = useState<EditorStatus>(isNew ? 'ready' : 'loading');
  const [entry, setEntry] = useState<StoredEntry<R> | null>(null);
  const [deletedInfo, setDeletedInfo] = useState<DeletedTradeInfo | null>(null);
  const [name, setName] = useState('');
  const [savedName, setSavedName] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const leaveAllowed = useRef(false);
  const [historyTick, setHistoryTick] = useState(0);
  const [isSaved, setIsSaved] = useState(!isNew);
  const tracker = useTradeEditTracker();
  const { markClean } = tracker;

  // The latest page callbacks (they close over the page's current state).
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const pricedId = entry?.appId && isSaved ? entry.appId : null;
  const dirty = !isSaved || tracker.edited || name.trim() !== savedName.trim();
  const byReference = shouldPriceByReference(pricedId, tracker.edited);
  /** Navigate on purpose (after Save as, Delete): the leave guard lets it through. */
  const goTo = useCallback(
    (path: string, options?: { replace?: boolean; state?: unknown }) => {
      leaveAllowed.current = true;
      navigate(path, options);
      // The next edit on whatever page is shown guards again.
      setTimeout(() => {
        leaveAllowed.current = false;
      }, 0);
    },
    [navigate],
  );

  // The trade the form holds; a route change to another trade re-hydrates.
  const heldId = useRef<string | null>(null);

  const hydrateFrom = useCallback(async (next: StoredEntry<R>) => {
    const priced = await loadPricedRequest(optsRef.current.store, next);
    await optsRef.current.hydrate(next, priced);
    setEntry(next);
    const nextName = next.name || '';
    setName(nextName);
    setSavedName(nextName);
    setIsSaved(true);
    markClean();
  }, [markClean]);

  const findDeletedTrade = useCallback(async (id: string): Promise<DeletedTradeInfo | null> => {
    const store = optsRef.current.store;
    if (!store.findDeleted) return null;
    try {
      const hit = await store.findDeleted(id);
      if (!hit?.entry.recordUuid) return null;
      return {
        name: hit.entry.name || store.deriveName(hit.entry.request),
        deletedAt: hit.deletedAt,
        recordUuid: hit.entry.recordUuid,
      };
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (isNew) {
      if (heldId.current !== reserved.current) {
        heldId.current = reserved.current;
        if (!duplicateOf) {
          setStatus('ready');
          return;
        }
        // Duplicate: the form of the saved trade, as a new unsaved trade.
        setEntry(null);
        setIsSaved(false);
        setSavedName('');
        setStatus('loading');
        void (async () => {
          const source = await optsRef.current.store.getById(duplicateOf);
          if (heldId.current !== reserved.current) return;
          if (source) {
            const priced = await loadPricedRequest(optsRef.current.store, source);
            await optsRef.current.hydrate(source, priced);
            setName(source.name ? `${source.name} (copy)` : '');
          }
          setStatus('ready');
        })();
      }
      return;
    }
    const id = opts.routeId as string;
    if (heldId.current === id) return;
    heldId.current = id;
    setStatus('loading');
    void (async () => {
      // Opening a trade reads it fresh (it may have changed in another tab).
      optsRef.current.store.invalidate?.(id);
      const found = await optsRef.current.store.getById(id);
      // A newer route took over while this one loaded.
      if (heldId.current !== id) return;
      if (!found) {
        // A deleted trade keeps its address: offer Restore instead of "not found".
        const gone = await findDeletedTrade(id);
        if (heldId.current !== id) return;
        setDeletedInfo(gone);
        setStatus(gone ? 'deleted' : 'notFound');
        return;
      }
      setDeletedInfo(null);
      await hydrateFrom(found);
      if (heldId.current !== id) return;
      if (found.id !== id) {
        // Opened by its row id (a position, a search result): show the trade's own address.
        heldId.current = found.id;
        goTo(`${optsRef.current.basePath}/${encodeURIComponent(found.id)}${window.location.search}`, { replace: true });
      }
      setStatus('ready');
    })();
  }, [isNew, opts.routeId, hydrateFrom, duplicateOf, goTo]);

  const runSave = useCallback(
    async (options: { asNew?: boolean; nameOverride?: string; reasonOverride?: string } = {}): Promise<boolean> => {
      const o = optsRef.current;
      setError(null);
      let payload: ProductSavePayload<R>;
      try {
        payload = await o.build();
      } catch (err) {
        setError(new ApiError({ error: err instanceof Error ? err.message : String(err), code: 'client_error' }));
        return false;
      }
      const targetId = options.asNew ? newTradeId() : recordId;
      const typed = (options.nameOverride ?? name).trim();
      const displayName = typed || o.deriveName(payload.form);
      const changeReason = (options.reasonOverride ?? reason).trim() || undefined;
      setSaving(true);
      try {
        const res = await saveTrade(o.store, {
          recordId: targetId,
          name: displayName,
          form: payload.form,
          priced: payload.priced,
          owned: payload.owned,
          sourceRefs: payload.sourceRefs,
          pricedIdKey: o.pricedIdKey,
          changeReason,
        });
        if (!res.ok) {
          setError(new ApiError(res.envelope ?? { error: res.message, code: res.code }, res.code === 'version_mismatch' ? 412 : 0));
          return false;
        }
        setReason('');
        setHistoryTick(t => t + 1);
        setLastSavedAt(new Date());
        if (options.asNew || isNew) {
          heldId.current = targetId;
          setEntry(res.entry);
          setName(displayName);
          setSavedName(displayName);
          setIsSaved(true);
          markClean();
          goTo(`${o.basePath}/${targetId}`, { replace: !options.asNew });
        } else {
          setEntry(res.entry);
          setName(displayName);
          setSavedName(displayName);
          markClean();
        }
        return true;
      } finally {
        setSaving(false);
      }
    },
    [isNew, name, reason, recordId, goTo, markClean],
  );

  // History restore: load the version into the form, then save it, so the
  // screen, the stored trade and the price are the same version.
  const [pendingRestore, setPendingRestore] = useState<{ versionNo: number; resolve: (e: string | null) => void } | null>(null);
  useEffect(() => {
    if (!pendingRestore) return;
    const { versionNo, resolve } = pendingRestore;
    setPendingRestore(null);
    void runSave({ reasonOverride: `restored to v${versionNo}` }).then(ok => resolve(ok ? null : 'the restored version could not be saved'));
  }, [pendingRestore, runSave]);

  const restoreVersion = useCallback(
    async (payload: Record<string, unknown>, versionNo: number): Promise<string | null> => {
      if (!entry) return 'Nothing to restore';
      const row = (payload.request ?? {}) as Record<string, unknown>;
      const form = (row.request ?? null) as R | null;
      if (!form) return 'This version has no form to restore';
      const restored: StoredEntry<R> = {
        ...entry,
        name: typeof row.name === 'string' ? row.name : entry.name,
        request: form,
        priced: (row.priced as Record<string, unknown> | undefined) ?? entry.priced,
        sourceRefs: (row.sourceRefs as StoredSourceRefs | undefined) ?? entry.sourceRefs,
      };
      await optsRef.current.hydrate(restored, restored.priced ?? null);
      setName(restored.name || '');
      return new Promise<string | null>(resolve => setPendingRestore({ versionNo, resolve }));
    },
    [entry],
  );

  const remove = useCallback(async (): Promise<boolean> => {
    const o = optsRef.current;
    setSaving(true);
    try {
      const deleted = await deleteTrade(o.store, recordId);
      if (!deleted) {
        setError(new ApiError({ error: 'This trade is not saved.', code: 'not_found' }));
        return false;
      }
      markClean();
      const state: DeletedTradeState = {
        deletedTrade: deleted,
        deleted: { id: recordId, name: deleted.name, thing: o.thing ?? 'trade' },
      };
      goTo(o.basePath, { state });
      return true;
    } catch (err) {
      setError(toApiError(err));
      return false;
    } finally {
      setSaving(false);
    }
  }, [recordId, goTo, markClean]);

  /** Rename the saved trade (the form's unsaved edits stay unsaved). */
  const rename = useCallback(
    async (newName: string): Promise<boolean> => {
      const trimmed = newName.trim();
      if (!entry || !trimmed) return false;
      setSaving(true);
      setError(null);
      try {
        const changeReason = reason.trim() || undefined;
        await optsRef.current.store.save(entry.request, { id: entry.id, name: trimmed, ...(changeReason ? { changeReason } : {}) });
        const next = await optsRef.current.store.getById(entry.id);
        if (next) setEntry(next);
        setName(trimmed);
        setSavedName(trimmed);
        setReason('');
        setLastSavedAt(new Date());
        setHistoryTick(t => t + 1);
        return true;
      } catch (err) {
        setError(toApiError(err));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [entry, reason],
  );

  /** Discard unsaved edits: load the saved trade back into the form. */
  const revert = useCallback(() => {
    if (!entry) return;
    setError(null);
    void hydrateFrom(entry);
  }, [entry, hydrateFrom]);

  /** Read the trade again from the server (after a conflicting edit elsewhere). */
  const reload = useCallback(async () => {
    const id = entry?.id ?? (isNew ? null : (opts.routeId as string));
    if (!id) return;
    setError(null);
    optsRef.current.store.invalidate?.(id);
    const found = await optsRef.current.store.getById(id);
    if (!found) {
      setStatus('notFound');
      return;
    }
    await hydrateFrom(found);
    setStatus('ready');
  }, [entry, isNew, opts.routeId, hydrateFrom]);

  /** Undo the delete of the trade at this address and open it. Resolves an error message, or null. */
  const restoreDeleted = useCallback(async (): Promise<string | null> => {
    if (!deletedInfo || isNew) return 'Nothing to restore';
    const store = optsRef.current.store;
    const id = opts.routeId as string;
    const problem = await restoreTradeByUuid(store, deletedInfo.recordUuid);
    if (problem) return problem;
    store.invalidate?.(id);
    const found = (await store.getById(id)) ?? (await store.getByUuid(deletedInfo.recordUuid));
    if (!found) return 'The trade was restored but could not be read back. Reload the page.';
    heldId.current = id;
    await hydrateFrom(found);
    setDeletedInfo(null);
    setHistoryTick(t => t + 1);
    setStatus('ready');
    return null;
  }, [deletedInfo, isNew, opts.routeId, hydrateFrom]);

  return {
    store: opts.store,
    isNew,
    /** A new trade that starts from the defaults (not a duplicate): pages apply their new-trade defaults only then. */
    freshNew: isNew && !duplicateOf,
    recordId,
    status,
    entry,
    isSaved,
    name,
    setName,
    reason,
    setReason,
    saving,
    error,
    clearError: () => setError(null),
    lastSavedAt,
    leaveAllowed,
    rename,
    revert,
    reload,
    dirty,
    edited: tracker.edited,
    markEdited: tracker.markEdited,
    editCaptureProps: tracker.editCaptureProps,
    pricedId,
    byReference,
    save: () => runSave(),
    saveAs: (newName: string) => runSave({ asNew: true, nameOverride: newName }),
    remove,
    restoreVersion,
    deletedInfo,
    restoreDeleted,
    historyTick,
    recordUuid: entry?.recordUuid ?? null,
  };
}

export type ProductEditor<R> = ReturnType<typeof useProductEditor<R>>;
