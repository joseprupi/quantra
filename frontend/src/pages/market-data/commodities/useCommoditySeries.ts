// The commodity price series of the market-data catalogue, for the link
// pickers of a commodity curve: every series with asset class COMMOD and field
// PRICE, the ones of the curve's own contract and currency first, each with
// its value at the curve's as-of date when the market-data read service
// answers (display only: the build reads the value itself).
import { useEffect, useMemo, useState } from 'react';
import { listSeries, type MarketDataSeries } from '../../../lib/api/orchestrator';
import { getMdBackendSettings, resolveCatalogValuesAt } from '../../../lib/marketDataBackend';

export interface CommoditySeriesOption {
  id: string;
  currency: string;
  /** Contract id (the series family). */
  contract: string;
  /** `FUT` (a contract month) or `AVG` (an average quote). */
  instrument: string;
  /** Month / period of the series (`2027-01`, `2027Q2`, `2028`). */
  period: string;
  description?: string;
  /** Latest value on or before the as-of date (display only). */
  value?: number;
  valueDate?: string;
}

export interface CommoditySeriesState {
  /** Matching currency and contract first, then the rest, each by id. */
  options: CommoditySeriesOption[];
  ids: Set<string>;
  loading: boolean;
  error: string | null;
  /** Re-read the catalogue (after a series was created in the Quote Book). */
  reload: () => void;
}

export const isCommodityPriceSeries = (s: Pick<MarketDataSeries, 'asset_class' | 'field'>): boolean =>
  (s.asset_class ?? '').toUpperCase() === 'COMMOD' && (s.field ?? '').toUpperCase() === 'PRICE';

/** Order: same currency and contract, then same contract, then the rest; by id inside each group. */
export function orderSeries(options: CommoditySeriesOption[], currency: string, contractId: string): CommoditySeriesOption[] {
  const ccy = currency.trim().toUpperCase();
  const contract = contractId.trim().toUpperCase();
  const rank = (o: CommoditySeriesOption) => (o.contract === contract ? (o.currency === ccy ? 0 : 1) : 2);
  return [...options].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

export function useCommoditySeries(asOf: string, currency: string, contractId: string): CommoditySeriesState {
  const [raw, setRaw] = useState<CommoditySeriesOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    (async () => {
      const res = await listSeries();
      if (!alive) return;
      if (!res.ok) {
        setRaw([]);
        setError(res.envelope.error || 'The market-data catalogue could not be read.');
        setLoading(false);
        return;
      }
      const rows = res.data.series.filter(isCommodityPriceSeries);
      let options: CommoditySeriesOption[] = rows.map(s => ({
        id: s.canonical_id,
        currency: (s.currency ?? '').toUpperCase(),
        contract: (s.family ?? '').toUpperCase(),
        instrument: (s.instrument ?? '').toUpperCase(),
        period: s.tenor ?? '',
        description: s.description ?? undefined,
      }));
      setError(null);
      if (asOf && options.length) {
        try {
          const values = await resolveCatalogValuesAt(getMdBackendSettings().baseUrl, options.map(o => o.id), asOf);
          const byId = new Map(values.map(v => [v.canonical_id, v]));
          options = options.map(o => {
            const v = byId.get(o.id);
            return v?.found && v.value !== null ? { ...o, value: v.value, valueDate: v.resolved_as_of?.slice(0, 10) } : o;
          });
        } catch {
          // Values are a convenience in the picker; the build reads them anyway.
        }
      }
      if (!alive) return;
      setRaw(options);
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [asOf, nonce]);

  const options = useMemo(() => orderSeries(raw, currency, contractId), [raw, currency, contractId]);
  const ids = useMemo(() => new Set(raw.map(o => o.id)), [raw]);
  return { options, ids, loading, error, reload: () => setNonce(n => n + 1) };
}
