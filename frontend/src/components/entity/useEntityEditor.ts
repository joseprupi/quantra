import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ApiError, toApiError } from '../../lib/api/apiError';
import { stableStringify } from './stableStringify';
import type { DeletedEntityState } from './deletedNotice';

/**
 * Everything the shared editor needs to know about one entity type.
 * `T` is the page's own form model; the adapter converts it to and from the API.
 */
export interface EntityAdapter<T> {
  /** Singular, lower case, for messages: "yield curve", "curve set". */
  thing: string;
  /** List route ("/yield-curves"). */
  listPath: string;
  /** Editor route for a saved entity ("/yield-curves/<id>"). */
  editorPath(id: string): string;
  /** Server id of a saved entity (undefined for a draft). */
  getId(entity: T): string | undefined;
  getName(entity: T): string;
  setName(entity: T, name: string): T;
  /** Load one entity; resolve null when it does not exist (or was deleted). */
  load(id: string): Promise<T | null>;
  /** A new, unsaved draft. Nothing is written to the server. */
  blank(): T | Promise<T>;
  /** Create a new entity from a draft; resolve the saved entity (with its id). */
  create(draft: T, options: SaveOptions): Promise<T>;
  /** Save the draft over an existing entity. */
  update(draft: T, saved: T, options: SaveOptions): Promise<T>;
  /** Delete (soft delete on the server). */
  remove?(saved: T): Promise<void>;
  /** Undo a delete; used by the list's Restore notice and the page of a deleted entity. */
  restore?(id: string): Promise<unknown>;
  /**
   * When `load` finds nothing: the deleted entity at this id, if any (with
   * `restore`, the page then offers Restore instead of "not found").
   * See `deletedFromVersions`.
   */
  findDeleted?(id: string): Promise<DeletedEntityInfo | null>;
  /** Client checks before saving; return a message to block the save. */
  validate?(draft: T): string | null;
  /** What counts for "unsaved changes" (default: the whole entity). */
  comparable?(entity: T): unknown;
  /** Name proposed by "Save as" (default "<name> (copy)"). */
  copyName?(name: string, existingNames?: string[]): string;
  /**
   * The draft "Save as" creates (default: the draft with the new name).
   * Entities keyed by a business id give the copy a free id here.
   */
  prepareCopy?(draft: T, name: string): T;
}

/** A soft-deleted entity found at an editor's address. */
export interface DeletedEntityInfo {
  name: string;
  deletedAt: string | null;
}

export interface SaveOptions {
  /** Optional "reason for change", recorded in the entity's history. */
  reason?: string;
}

export type EditorStatus = 'loading' | 'ready' | 'notFound' | 'deleted' | 'error';

export interface EntityEditor<T> {
  adapter: EntityAdapter<T>;
  status: EditorStatus;
  /** The form model being edited (null until loaded). */
  draft: T | null;
  /**
   * Change the draft. `asBaseline` also makes the result the reference for
   * "unsaved changes" (for an editor body that reports its initial state).
   */
  setDraft(next: T | ((previous: T) => T), options?: { asBaseline?: boolean }): void;
  /** Increments whenever the draft is replaced from outside (load, reload, discard): remount bodies that keep their own state. */
  revision: number;
  /** The last saved version (null for a new entity). */
  saved: T | null;
  isNew: boolean;
  dirty: boolean;
  saving: boolean;
  /** Last error (load or save); render with <ErrorBanner>. */
  error: ApiError | null;
  clearError(): void;
  /** Message from `validate`, shown next to Save. */
  validation: string | null;
  reason: string;
  setReason(reason: string): void;
  lastSavedAt: Date | null;
  /** Save the draft (create or update). Resolves the saved entity, or null on failure. */
  save(): Promise<T | null>;
  /** Create a copy of the draft under another name and open it. */
  saveAs(name: string): Promise<T | null>;
  /** Save only a new name on the saved entity (other edits stay unsaved). */
  rename(name: string): Promise<T | null>;
  /** Delete and go back to the list, which offers Restore. */
  remove(): Promise<boolean>;
  /** Re-read the entity from the server (after a history restore). */
  reload(): Promise<void>;
  /** With status `deleted`: what was deleted at this address. */
  deleted: DeletedEntityInfo | null;
  /** Undo the delete of the entity at this address and open it; resolves an error message, or null. */
  restoreDeleted(): Promise<string | null>;
  /** Accept an entity as the new saved state (and draft). */
  acceptSaved(entity: T): void;
  /** Discard unsaved edits. */
  revert(): void;
  /** Call before navigating away on purpose after a save (skips the leave guard once). */
  allowLeave(): void;
  /** True while a deliberate navigation is in progress. */
  leaveAllowed: React.MutableRefObject<boolean>;
}

interface LocationState {
  /** An entity handed over by the page that just created it (avoids a reload). */
  entity?: unknown;
}

const isNewId = (id: string | undefined) => !id || id === 'new';

/**
 * The lifecycle of one entity editor: load by id (or start a blank draft),
 * track unsaved changes by value, save explicitly, rename, save as, delete
 * with a Restore notice on the list, re-read after a history restore.
 */
export function useEntityEditor<T>(adapter: EntityAdapter<T>, id: string | undefined): EntityEditor<T> {
  const navigate = useNavigate();
  const location = useLocation();
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;

  const [status, setStatus] = useState<EditorStatus>('loading');
  const [draft, setDraftState] = useState<T | null>(null);
  const [saved, setSaved] = useState<T | null>(null);
  const [baseline, setBaseline] = useState<T | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [validation, setValidation] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [revision, setRevision] = useState(0);
  const [deleted, setDeleted] = useState<DeletedEntityInfo | null>(null);
  const draftRef = useRef<T | null>(null);
  const leaveAllowed = useRef(false);
  const loadedId = useRef<string | null>(null);
  const handedOver = (location.state as LocationState | null)?.entity as T | undefined;

  const load = useCallback(async () => {
    const a = adapterRef.current;
    setError(null);
    setValidation(null);
    leaveAllowed.current = false;
    if (isNewId(id)) {
      setStatus('loading');
      const blank = await a.blank();
      setDraftState(blank);
      setBaseline(blank);
      setRevision(r => r + 1);
      setSaved(null);
      setStatus('ready');
      return;
    }
    if (handedOver && a.getId(handedOver) === id) {
      // Use it once: browser history keeps router state across reloads, and a
      // reload must read the server, not this snapshot.
      navigate(location.pathname + location.search, { replace: true, state: null });
      setDraftState(handedOver);
      setBaseline(handedOver);
      setRevision(r => r + 1);
      setSaved(handedOver);
      setLastSavedAt(new Date());
      loadedId.current = id ?? null;
      setStatus('ready');
      return;
    }
    // A re-read of the entity already on screen (after a History restore or a
    // conflict) keeps the page mounted instead of flashing the loading state.
    if (loadedId.current !== id) setStatus('loading');
    // A deleted entity keeps its address: offer Restore instead of "not found".
    const notFound = async () => {
      let gone: DeletedEntityInfo | null = null;
      if (a.findDeleted && a.restore) {
        try {
          gone = await a.findDeleted(id as string);
        } catch {
          gone = null;
        }
      }
      setDeleted(gone);
      setStatus(gone ? 'deleted' : 'notFound');
    };
    setDeleted(null);
    try {
      const entity = await a.load(id as string);
      if (entity === null) {
        await notFound();
        return;
      }
      setDraftState(entity);
      setBaseline(entity);
      setRevision(r => r + 1);
      setSaved(entity);
      loadedId.current = id ?? null;
      setStatus('ready');
    } catch (err) {
      const apiError = toApiError(err);
      if (apiError.httpStatus === 404 || apiError.code.endsWith('not_found')) {
        await notFound();
        return;
      }
      setError(apiError);
      setStatus('error');
    }
    // `handedOver` is read once per id on purpose.
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const comparable = useCallback((entity: T | null) => {
    if (entity === null) return '';
    const a = adapterRef.current;
    const value = a.comparable ? a.comparable(entity) : entity;
    // Timestamps change on every save and are not edits.
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const { createdAt: _a, updatedAt: _b, created_at: _c, updated_at: _d, ...rest } = value as Record<string, unknown>;
      void _a;
      void _b;
      void _c;
      void _d;
      return stableStringify(rest);
    }
    return stableStringify(value);
  }, []);

  const baselineKey = useMemo(() => comparable(baseline), [baseline, comparable]);
  const draftKey = useMemo(() => comparable(draft), [draft, comparable]);
  const dirty = status === 'ready' && draft !== null && draftKey !== baselineKey;

  draftRef.current = draft;
  const setDraft = useCallback((next: T | ((previous: T) => T), options?: { asBaseline?: boolean }) => {
    const previous = draftRef.current;
    if (previous === null) return;
    const value = typeof next === 'function' ? (next as (p: T) => T)(previous) : next;
    draftRef.current = value;
    setDraftState(value);
    if (options?.asBaseline) setBaseline(value);
    else setValidation(null);
  }, []);

  const acceptSaved = useCallback((entity: T) => {
    setSaved(entity);
    setBaseline(entity);
    setDraftState(entity);
    setLastSavedAt(new Date());
  }, []);

  const goTo = useCallback(
    (path: string, state?: unknown, replace = false) => {
      leaveAllowed.current = true;
      navigate(path, { replace, state });
    },
    [navigate],
  );

  const save = useCallback(async (): Promise<T | null> => {
    const a = adapterRef.current;
    if (!draft || saving) return null;
    const problem = a.validate?.(draft) ?? null;
    if (problem) {
      setValidation(problem);
      return null;
    }
    setSaving(true);
    setError(null);
    try {
      const options = { reason: reason.trim() || undefined };
      const result = saved ? await a.update(draft, saved, options) : await a.create(draft, options);
      acceptSaved(result);
      setReason('');
      const newId = a.getId(result);
      if (!saved && newId) goTo(a.editorPath(newId), { entity: result }, true);
      return result;
    } catch (err) {
      setError(toApiError(err));
      return null;
    } finally {
      setSaving(false);
    }
  }, [draft, saved, saving, reason, acceptSaved, goTo]);

  const saveAs = useCallback(
    async (name: string): Promise<T | null> => {
      const a = adapterRef.current;
      if (!draft || saving) return null;
      const copy = a.prepareCopy ? a.prepareCopy(draft, name.trim()) : a.setName(draft, name.trim());
      const problem = a.validate?.(copy) ?? null;
      if (problem) {
        setValidation(problem);
        return null;
      }
      setSaving(true);
      setError(null);
      try {
        const result = await a.create(copy, { reason: reason.trim() || undefined });
        const newId = a.getId(result);
        setReason('');
        if (newId) goTo(a.editorPath(newId), { entity: result });
        return result;
      } catch (err) {
        setError(toApiError(err));
        return null;
      } finally {
        setSaving(false);
      }
    },
    [draft, saving, reason, goTo],
  );

  const rename = useCallback(
    async (name: string): Promise<T | null> => {
      const a = adapterRef.current;
      const trimmed = name.trim();
      if (!trimmed) {
        setValidation('Enter a name.');
        return null;
      }
      if (!saved) {
        setDraft(previous => a.setName(previous, trimmed));
        return null;
      }
      setSaving(true);
      setError(null);
      try {
        const result = await a.update(a.setName(saved, trimmed), saved, { reason: reason.trim() || undefined });
        setSaved(result);
        setBaseline(result);
        setDraftState(previous => (previous ? a.setName(previous, a.getName(result)) : result));
        setLastSavedAt(new Date());
        setReason('');
        return result;
      } catch (err) {
        setError(toApiError(err));
        return null;
      } finally {
        setSaving(false);
      }
    },
    [saved, reason, setDraft],
  );

  const remove = useCallback(async (): Promise<boolean> => {
    const a = adapterRef.current;
    if (!saved || !a.remove) return false;
    setSaving(true);
    setError(null);
    try {
      await a.remove(saved);
      const deleted: DeletedEntityState = {
        id: a.getId(saved) ?? '',
        name: a.getName(saved),
        thing: a.thing,
      };
      goTo(a.listPath, { deleted });
      return true;
    } catch (err) {
      setError(toApiError(err));
      return false;
    } finally {
      setSaving(false);
    }
  }, [saved, goTo]);

  const restoreDeleted = useCallback(async (): Promise<string | null> => {
    const a = adapterRef.current;
    if (!a.restore || isNewId(id)) return 'Nothing to restore';
    try {
      await a.restore(id as string);
    } catch (err) {
      return toApiError(err).message || 'The restore failed';
    }
    await load();
    return null;
  }, [id, load]);

  const revert = useCallback(() => {
    setDraftState(baseline);
    setValidation(null);
    setRevision(r => r + 1);
  }, [baseline]);

  return {
    adapter,
    status,
    draft,
    setDraft,
    revision,
    saved,
    isNew: saved === null,
    dirty,
    saving,
    error,
    clearError: () => setError(null),
    validation,
    reason,
    setReason,
    lastSavedAt,
    save,
    saveAs,
    rename,
    remove,
    reload: load,
    deleted,
    restoreDeleted,
    acceptSaved,
    revert,
    allowLeave: () => {
      leaveAllowed.current = true;
    },
    leaveAllowed,
  };
}
