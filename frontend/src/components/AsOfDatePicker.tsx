// Global As-Of date picker in the header: the pricing and quote-resolution
// date used across the portal.
import { useEffect, useState } from 'react';
import { useAsOfDate } from '../hooks/useAsOfDate';
import { resetAsOfToLatestData } from '../lib/asOfDate';
import { fetchLatestRealDate } from '../lib/latestRealDate';

export default function AsOfDatePicker({ compact = false }: { compact?: boolean }) {
  const { asOfDate, setAsOfDate } = useAsOfDate();
  const [latest, setLatest] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void fetchLatestRealDate().then(d => {
      if (alive) setLatest(d);
    });
    return () => {
      alive = false;
    };
  }, []);

  const onLatest = latest !== null && asOfDate === latest;

  return (
    <div className="flex items-center gap-1.5">
      <label htmlFor="global-as-of" className="text-xs font-medium whitespace-nowrap text-fg-muted" title="Valuation date for pricing and quote resolution on every page">
        As-Of
      </label>
      <input
        id="global-as-of"
        type="date"
        value={asOfDate}
        onChange={e => {
          // An emptied field is ignored (the date stays as it was).
          if (e.target.value) setAsOfDate(e.target.value);
        }}
        className={`rounded-md border bg-surface-sunken px-2 py-1 text-xs focus:border-accent focus:outline-none ${
          onLatest || latest === null ? 'border-line-strong text-fg' : 'border-accent font-medium text-accent'
        }`}
        title={latest ? `Latest market data: ${latest}` : 'Valuation date for pricing and quote resolution'}
        data-testid="global-as-of"
      />
      {!onLatest && latest !== null && !compact ? (
        <button
          type="button"
          onClick={() => void resetAsOfToLatestData()}
          className="whitespace-nowrap text-xs font-medium text-accent hover:text-accent-hover"
          title={`Go back to the latest date with market data (${latest}) and keep following new data`}
          data-testid="as-of-latest"
        >
          Latest data
        </button>
      ) : null}
    </div>
  );
}
