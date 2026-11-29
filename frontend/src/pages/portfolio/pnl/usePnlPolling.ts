// A P&L report read once, then every second while it is queued or running.
// Stops when it is done or failed, or the page unmounts.
import { useCallback, useEffect, useRef, useState } from 'react';
import { unwrapResult } from '../../../lib/api/apiError';
import { getPnlReport, isReportActive, type PnlReport } from '../../../lib/api/pnl';

export const PNL_POLL_MS = 1000;

export function usePnlPolling(id: string | undefined, pollMs: number = PNL_POLL_MS) {
  const [report, setReport] = useState<PnlReport | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastActive = useRef(false);

  useEffect(() => {
    setReport(null);
    setNotFound(false);
    setError(null);
  }, [id]);

  useEffect(() => {
    if (!id) return;
    let live = true;
    (async () => {
      const res = await getPnlReport(id, { quiet: true });
      if (!live) return;
      if (!res.ok && res.httpStatus === 404) {
        setNotFound(true);
        return;
      }
      try {
        const next = unwrapResult(res);
        setReport(next);
        setError(null);
        lastActive.current = isReportActive(next.status);
        if (lastActive.current) timer.current = setTimeout(() => live && setTick(t => t + 1), pollMs);
      } catch (err) {
        setError(err);
        if (lastActive.current) timer.current = setTimeout(() => live && setTick(t => t + 1), pollMs * 3);
      }
    })();
    return () => {
      live = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [id, tick, pollMs]);

  const refresh = useCallback(() => setTick(t => t + 1), []);
  return { report, notFound, error, refresh };
}
