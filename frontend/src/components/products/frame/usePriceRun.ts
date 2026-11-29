// The state of a trade page's price run: loading, the result or the error,
// the run's timing and request id, and when it was priced. Pages call
// `start()` before the request and `finish(...)` with the response.
import { useCallback, useState } from 'react';
import type { PricingErrorInfo } from '../../../lib/quantra-types';

export interface PriceRunState<T> {
  loading: boolean;
  result: T | null;
  error: string | null;
  errorInfo?: PricingErrorInfo;
  durationMs?: number;
  requestId?: string;
  pricedAt: Date | null;
  /** The request body of the last successful call. */
  request?: unknown;
}

export interface PriceRun<T> extends PriceRunState<T> {
  start: () => void;
  finish: (outcome: { result?: T | null; error?: string | null; errorInfo?: PricingErrorInfo; durationMs?: number; requestId?: string; request?: unknown }) => void;
  /** An error before any request was sent (an input problem). */
  fail: (message: string) => void;
  /** Forget the shown result (a different trade was loaded). */
  reset: () => void;
}

const EMPTY = { loading: false, result: null, error: null, errorInfo: undefined, pricedAt: null };

export function usePriceRun<T>(): PriceRun<T> {
  const [s, setS] = useState<PriceRunState<T>>(EMPTY);
  const start = useCallback(() => setS(prev => ({ ...prev, loading: true, result: null, error: null, errorInfo: undefined })), []);
  const finish = useCallback<PriceRun<T>['finish']>(
    o =>
      setS({
        loading: false,
        result: o.result ?? null,
        error: o.error ?? null,
        errorInfo: o.errorInfo,
        durationMs: o.durationMs,
        requestId: o.requestId,
        pricedAt: o.result ? new Date() : null,
        request: o.result ? o.request : undefined,
      }),
    [],
  );
  const fail = useCallback((message: string) => setS(prev => ({ ...prev, loading: false, result: null, error: message, errorInfo: undefined })), []);
  const reset = useCallback(() => setS(EMPTY), []);
  return { ...s, start, finish, fail, reset };
}
