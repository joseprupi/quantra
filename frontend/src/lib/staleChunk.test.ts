import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chunkErrorKey,
  hasReloadedForChunk,
  importWithRetry,
  installPreloadErrorHandler,
  isChunkLoadError,
  reloadOnceForChunk,
} from './staleChunk';

const URL_A = 'https://app.quantra.io/assets/CurvesList-Ab12Cd.js';

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => (m.has(k) ? (m.get(k) as string) : null),
    setItem: (k: string, v: string) => void m.set(k, v),
  };
}

describe('isChunkLoadError', () => {
  it.each([
    new TypeError(`Failed to fetch dynamically imported module: ${URL_A}`),
    new TypeError('Importing a module script failed.'),
    new TypeError(`error loading dynamically imported module: ${URL_A}`),
    new Error('Unable to preload CSS for /assets/index-x.css'),
    Object.assign(new Error('Loading chunk 42 failed.'), { name: 'ChunkLoadError' }),
  ])('recognises %s', (err) => {
    expect(isChunkLoadError(err)).toBe(true);
  });

  it.each([
    new Error('Network error'),
    new TypeError("Cannot read properties of undefined (reading 'x')"),
    null,
    undefined,
    { status: 404, statusText: 'Not Found' },
  ])('ignores %s', (err) => {
    expect(isChunkLoadError(err)).toBe(false);
  });
});

describe('chunkErrorKey', () => {
  it('uses the failing URL', () => {
    expect(chunkErrorKey(new TypeError(`Failed to fetch dynamically imported module: ${URL_A}`))).toBe(URL_A);
  });
  it('falls back to the message', () => {
    expect(chunkErrorKey(new TypeError('Importing a module script failed.'))).toBe(
      'Importing a module script failed.',
    );
  });
});

describe('reloadOnceForChunk', () => {
  it('reloads the first time and never again for the same chunk', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    expect(hasReloadedForChunk(URL_A, storage)).toBe(false);
    expect(reloadOnceForChunk(URL_A, storage, reload)).toBe(true);
    expect(hasReloadedForChunk(URL_A, storage)).toBe(true);
    expect(reloadOnceForChunk(URL_A, storage, reload)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('keys the guard by chunk', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    reloadOnceForChunk(URL_A, storage, reload);
    expect(reloadOnceForChunk('https://app.quantra.io/assets/Home-Zz9.js', storage, reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does not reload when storage is unavailable (no guard, no loop)', () => {
    const reload = vi.fn();
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(reloadOnceForChunk(URL_A, broken, reload)).toBe(false);
    expect(reloadOnceForChunk(URL_A, null, reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('importWithRetry', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries a chunk failure once after 500 ms', async () => {
    vi.useFakeTimers();
    const factory = vi
      .fn()
      .mockRejectedValueOnce(new TypeError(`Failed to fetch dynamically imported module: ${URL_A}`))
      .mockResolvedValueOnce({ default: 'ok' });
    const p = importWithRetry(factory);
    await vi.advanceTimersByTimeAsync(499);
    expect(factory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toEqual({ default: 'ok' });
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('gives up after the retry', async () => {
    const err = new TypeError(`Failed to fetch dynamically imported module: ${URL_A}`);
    const factory = vi.fn().mockRejectedValue(err);
    await expect(importWithRetry(factory, 0)).rejects.toBe(err);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('does not retry other errors', async () => {
    const err = new Error('boom');
    const factory = vi.fn().mockRejectedValue(err);
    await expect(importWithRetry(factory, 0)).rejects.toBe(err);
    expect(factory).toHaveBeenCalledTimes(1);
  });
});

describe('installPreloadErrorHandler', () => {
  it('prevents the default and reloads once, then lets the error through', () => {
    const target = new EventTarget() as unknown as Window;
    const key = 'https://app.quantra.io/assets/Preload-Q1.js';
    window.sessionStorage.removeItem(`quantra:chunk-reload:${key}`);
    const reload = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, reload } });
    try {
      installPreloadErrorHandler(target);
      const fire = () => {
        const ev = new Event('vite:preloadError', { cancelable: true }) as Event & { payload?: unknown };
        ev.payload = new TypeError(`Failed to fetch dynamically imported module: ${key}`);
        target.dispatchEvent(ev);
        return ev.defaultPrevented;
      };
      expect(fire()).toBe(true);
      expect(fire()).toBe(false);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });
});
