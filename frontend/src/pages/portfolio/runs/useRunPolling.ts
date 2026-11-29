// A run read once, then every second while it is queued or running (plain
// polling, no websocket). Stops when the run finishes or the page unmounts.
import { useCallback, useEffect, useRef, useState } from 'react';
import { unwrapResult } from '../../../lib/api/apiError';
import { getRun, isActive, type RunResponse } from '../../../lib/api/runs';

export const POLL_MS = 1000;

export interface RunPolling {
  run: RunResponse | null;
  /** True when the run does not exist (404). */
  notFound: boolean;
  error: unknown;
  /** Re-read now (after Cancel). */
  refresh: () => void;
  /** Replace the run with a response the caller already has (the Cancel answer). */
  setRun: (run: RunResponse) => void;
}

export function useRunPolling(id: string | undefined, pollMs: number = POLL_MS): RunPolling {
  const [run, setRunState] = useState<RunResponse | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastActive = useRef(false);

  useEffect(() => {
    setRunState(null);
    setNotFound(false);
    setError(null);
  }, [id]);

  useEffect(() => {
    if (!id) return;
    let live = true;
    (async () => {
      const res = await getRun(id, { quiet: true });
      if (!live) return;
      if (!res.ok && res.httpStatus === 404) {
        setNotFound(true);
        return;
      }
      try {
        const next = unwrapResult(res);
        setRunState(next);
        setError(null);
        lastActive.current = isActive(next.status);
        if (isActive(next.status)) timer.current = setTimeout(() => live && setTick(t => t + 1), pollMs);
      } catch (err) {
        setError(err);
        // Keep polling through a transient failure while the run was running.
        if (lastActive.current) timer.current = setTimeout(() => live && setTick(t => t + 1), pollMs * 3);
      }
    })();
    return () => {
      live = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [id, tick, pollMs]);

  const refresh = useCallback(() => setTick(t => t + 1), []);
  const setRun = useCallback((next: RunResponse) => {
    setRunState(next);
    lastActive.current = isActive(next.status);
  }, []);
  return { run, notFound, error, refresh, setRun };
}
