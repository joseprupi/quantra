// One price of a commodity curve (a contract month or an average quote): a
// typed value by default (a plain number input, as quick as before), or, one
// click away, a link to a market-data series. A linked row shows the series id
// and, after a build, the value read with its date; a missing or stale value
// shows on the row with "Type a value instead". Market data is never written
// from here: a series that does not exist is created in the Quote Book.
import { useRef } from 'react';
import { Link } from 'react-router-dom';
import NumberField from '../../../components/ui/NumberField';
import { compactInputClass } from '../../../components/ui/Field';
import { sourceLabelOf, type MissingLinkedQuote, type ResolvedPriceQuote } from '../../../lib/api/commodities';
import type { CommoditySeriesOption } from './useCommoditySeries';

export interface LinkedPriceChange {
  price: number | null;
  /** `undefined` = typed value; a string = linked (`''` = series not chosen yet). */
  quoteId: string | undefined;
}

const fmtValue = (v: number) => String(Number(v.toPrecision(12)));

/**
 * What a row remembers while it is edited (this editing session only, never
 * saved): the value typed on it, the series it was linked to and the value
 * last read from that series. Switching between typed and linked uses it so
 * neither side is lost.
 */
export interface RowMemory {
  typed?: number | null;
  link?: string;
  read?: number;
}

/** Remember what the row holds now (and the value the last build read for its link). */
export function remember(mem: RowMemory, row: LinkedPriceChange, read?: { quoteId: string; value: number }): RowMemory {
  const next = { ...mem };
  if (row.quoteId === undefined) {
    if (row.price !== null) next.typed = row.price;
  } else if (row.quoteId) {
    next.link = row.quoteId;
    if (read && read.quoteId === row.quoteId) next.read = read.value;
  }
  return next;
}

/** Linked → typed: the value typed earlier on this row, else the value last read, else empty. */
export function toTyped(mem: RowMemory): LinkedPriceChange {
  return { price: mem.typed ?? mem.read ?? null, quoteId: undefined };
}

/** Typed → linked: the series the row had before, else the naming-rule id when it exists, else none picked yet. */
export function toLinked(mem: RowMemory, proposedId: string | null | undefined, known: Set<string>): LinkedPriceChange {
  return { price: null, quoteId: mem.link ?? (proposedId && known.has(proposedId) ? proposedId : '') };
}

/** The Quote Book's new-series form, prefilled for a commodity price series. */
export function newSeriesHref(quoteId: string): string {
  const params = new URLSearchParams({ new: quoteId, asset_class: 'COMMOD', units: 'price' });
  const ccy = quoteId.split('.')[0];
  if (/^[A-Z]{3}$/.test(ccy)) params.set('currency', ccy);
  return `/quote-book?${params.toString()}`;
}

/** The row's message for a link without a value at the as-of date. */
export function missingText(m: MissingLinkedQuote): string {
  if (m.reason === 'stale') {
    return `The latest value of ${m.quoteId} is from ${m.latestAsOf ?? 'an earlier date'}, too old for ${m.asOf ?? 'the as-of date'}.`;
  }
  return `Market data has no value of ${m.quoteId} at ${m.asOf ?? 'the as-of date'}.`;
}

export default function LinkedPrice({
  label,
  testId,
  price,
  quoteId,
  onChange,
  series,
  seriesKnown,
  seriesLoading,
  proposedId,
  resolved,
  missing,
  placeholder,
  contract,
}: {
  /** Accessible name of the price ("Price 2027-01", "Average price 2"). */
  label: string;
  testId: string;
  price: number | null;
  quoteId: string | undefined;
  onChange: (next: LinkedPriceChange) => void;
  /** Commodity price series, the row's contract first. */
  series: CommoditySeriesOption[];
  /** Ids in the catalogue (to say when a linked series does not exist). */
  seriesKnown: Set<string>;
  seriesLoading: boolean;
  /** The id by the naming rule, preselected when it exists. */
  proposedId?: string | null;
  /** The value the last build read for this row. */
  resolved?: ResolvedPriceQuote;
  /** The last build found no value for this row. */
  missing?: MissingLinkedQuote;
  placeholder?: string;
  /** The curve's contract id (its series are listed first). */
  contract: string;
}) {
  const linked = quoteId !== undefined;
  const memory = useRef<RowMemory>({});
  memory.current = remember(memory.current, { price, quoteId }, resolved ? { quoteId: resolved.quote_id, value: resolved.value } : undefined);

  if (!linked) {
    return (
      <div className="flex items-start gap-1">
        <div className="min-w-0 flex-1">
          <NumberField size="sm" value={price} onChange={v => onChange({ price: v, quoteId: undefined })} placeholder={placeholder} aria-label={label} data-testid={testId} />
        </div>
        <button
          type="button"
          className="shrink-0 rounded-md px-1.5 py-1 text-[11px] text-fg-muted hover:bg-surface-hover hover:text-fg"
          onClick={() => onChange(toLinked(memory.current, proposedId, seriesKnown))}
          title="Value | Linked series: read this price from a market-data series instead"
          aria-label={`Link ${label} to a market-data series`}
          data-testid={`${testId}-link`}
        >
          Link
        </button>
      </div>
    );
  }

  const exists = !!quoteId && seriesKnown.has(quoteId);
  const typeInstead = () => onChange(toTyped(memory.current));
  const inCatalogue = series.some(o => o.id === quoteId);
  const own = contract.trim().toUpperCase();
  const groupOf = (o: CommoditySeriesOption) => (own && o.contract === own ? `Contract ${own}` : 'Other commodity price series');
  const groups = new Map<string, CommoditySeriesOption[]>();
  for (const o of series) groups.set(groupOf(o), [...(groups.get(groupOf(o)) ?? []), o]);

  return (
    <div className="space-y-1" data-testid={`${testId}-linked`} data-quote-id={quoteId}>
      <div className="flex items-start gap-1">
        <select
          value={quoteId}
          onChange={e => onChange({ price: null, quoteId: e.target.value })}
          className={`${compactInputClass} min-w-0 flex-1 font-mono`}
          aria-label={`Series for ${label}`}
          title={quoteId || 'Choose a market-data series'}
          data-testid={`${testId}-series`}
        >
          <option value="">{seriesLoading ? 'Loading series…' : '— Choose a series —'}</option>
          {quoteId && !inCatalogue ? <option value={quoteId}>{quoteId} (not in market data)</option> : null}
          {[...groups.entries()].map(([group, items]) => (
            <optgroup key={group} label={group}>
              {items.map(o => (
                <option key={o.id} value={o.id}>
                  {o.id}
                  {o.value !== undefined ? ` = ${fmtValue(o.value)}${o.valueDate ? ` (${o.valueDate})` : ''}` : ''}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <button
          type="button"
          className="shrink-0 rounded-md px-1.5 py-1 text-[11px] text-fg-muted hover:bg-surface-hover hover:text-fg"
          onClick={typeInstead}
          title="Value | Linked series: type the price instead of reading it"
          aria-label={`Type ${label} instead of the link`}
          data-testid={`${testId}-unlink`}
        >
          Value
        </button>
      </div>
      {quoteId && !seriesLoading && !exists ? (
        <div className="text-[11px] text-warn" role={missing ? 'alert' : undefined} data-testid={`${testId}-no-series`}>
          <p>
            This series does not exist in market data.{' '}
            <Link to={newSeriesHref(quoteId)} className="underline" data-testid={`${testId}-create-series`}>
              Create it in the Quote Book
            </Link>
            , or type the price.
          </p>
          <button type="button" className="mt-0.5 font-medium underline" onClick={typeInstead} data-testid={`${testId}-type-instead`}>
            Type a value instead
          </button>
        </div>
      ) : missing ? (
        <div className="text-[11px] text-error" role="alert" data-testid={`${testId}-missing`}>
          <p>{missingText(missing)}</p>
          <button type="button" className="mt-0.5 font-medium underline" onClick={typeInstead} data-testid={`${testId}-type-instead`}>
            Type a value instead
          </button>
        </div>
      ) : resolved && resolved.quote_id === quoteId ? (
        <p className="text-[11px] text-fg-muted" data-testid={`${testId}-resolved`}>
          read <span className="font-mono text-fg-secondary">{fmtValue(resolved.value)}</span> on {resolved.date}
          {sourceLabelOf(resolved) ? ` · ${sourceLabelOf(resolved)}` : ''}
        </p>
      ) : null}
    </div>
  );
}
