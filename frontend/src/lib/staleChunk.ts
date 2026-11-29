/**
 * Recovery from stale code-split chunks after a redeploy.
 *
 * Every build gives the lazily loaded pages new content-hashed file names
 * (assets/CurvesList-<hash>.js). A tab opened before a redeploy still runs the
 * old entry script, which asks for chunk names the server no longer has, and
 * the dynamic import fails. The fix is to reload the page once: the fresh
 * index.html points at the new chunks. A sessionStorage guard keyed by the
 * failing URL makes sure a chunk that keeps failing never reload-loops; the
 * second failure shows a message with a Reload button instead.
 */
import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

const GUARD_PREFIX = 'quantra:chunk-reload:';

const CHUNK_ERROR_PATTERNS: RegExp[] = [
  /Failed to fetch dynamically imported module/i, // Chrome, Edge
  /Importing a module script failed/i, // Safari
  /error loading dynamically imported module/i, // Firefox
  /Unable to preload CSS/i, // Vite CSS preload
  /Loading (CSS )?chunk [\w-]+ failed/i, // webpack-style ChunkLoadError
];

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as { message: unknown }).message;
    if (typeof m === 'string') return m;
  }
  return '';
}

/** True when `err` is a failed load of a code-split chunk (dynamic import or preload). */
export function isChunkLoadError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && err.name === 'ChunkLoadError') return true;
  const msg = errorMessage(err);
  return CHUNK_ERROR_PATTERNS.some((re) => re.test(msg));
}

/** The URL named in a chunk-load error, or a stable fallback key when there is none. */
export function chunkErrorKey(err: unknown): string {
  const msg = errorMessage(err);
  const url = msg.match(/(https?:\/\/\S+|\/\S+\.(?:m?js|css))/);
  return url ? url[1].replace(/[.,;:)]+$/, '') : msg || 'unknown-chunk';
}

/**
 * Reload the page once for this failing chunk. Returns true when a reload was
 * triggered, false when this chunk already caused a reload in this session
 * (the caller should then show the "new version" message).
 */
export function reloadOnceForChunk(
  key: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeSessionStorage(),
  reload: () => void = () => window.location.reload(),
): boolean {
  const guard = GUARD_PREFIX + key;
  try {
    if (!storage) return false;
    if (storage.getItem(guard)) return false;
    storage.setItem(guard, String(Date.now()));
  } catch {
    // Storage blocked: without a guard a reload could loop, so do not reload.
    return false;
  }
  reload();
  return true;
}

/** True when this chunk already triggered its one reload in this session. */
export function hasReloadedForChunk(
  key: string,
  storage: Pick<Storage, 'getItem'> | null = safeSessionStorage(),
): boolean {
  try {
    return !storage || storage.getItem(GUARD_PREFIX + key) !== null;
  } catch {
    return true;
  }
}

function safeSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Run an import factory, retrying once after `delayMs` when the first attempt fails to load. */
export async function importWithRetry<T>(factory: () => Promise<T>, delayMs = 500): Promise<T> {
  try {
    return await factory();
  } catch (err) {
    if (!isChunkLoadError(err)) throw err;
    await sleep(delayMs);
    return factory();
  }
}

/** React.lazy with one retry after 500 ms before the route error boundary sees the failure. */
export function lazyWithRetry<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(() => importWithRetry(factory));
}

/**
 * Vite fires `vite:preloadError` on window when a chunk preload fails. Reload
 * once (guarded); on a repeat failure let the error reach the route error
 * boundary, which shows the "new version" message.
 */
export function installPreloadErrorHandler(target: Window = window): void {
  target.addEventListener('vite:preloadError', (event) => {
    const payload = (event as Event & { payload?: unknown }).payload;
    if (reloadOnceForChunk(chunkErrorKey(payload))) event.preventDefault();
  });
}
