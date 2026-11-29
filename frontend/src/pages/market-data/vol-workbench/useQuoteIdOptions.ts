import { useEffect, useState } from 'react';
import { listSeries } from '../../../lib/api/orchestrator';

/**
 * Quote ids a vol cell can link to: the market-data series catalog (the
 * orchestrator resolves linked cells from it at the pricing as-of date).
 */
export function useQuoteIdOptions(): string[] {
  const [quoteIdOptions, setQuoteIdOptions] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    listSeries()
      .then((resp) => {
        if (cancelled || !resp.ok) return;
        const ids = (resp.data.series || []).map((s) => s.canonical_id).filter(Boolean);
        setQuoteIdOptions(Array.from(new Set(ids)).sort());
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return quoteIdOptions;
}
