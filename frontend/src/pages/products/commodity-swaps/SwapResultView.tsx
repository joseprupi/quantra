// The result of a commodity swap price: flows per leg (with the pricing days
// of a period fetched on demand), the deltas per contract month / spot date,
// and the build status of every curve the price used.
import { Fragment, memo, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import Plot from 'react-plotly.js';
import { PLOT_CONFIG } from '../../market-data/vol-workbench/plotRevision';
import { curveBuildCards, groupQuoteDeltas, quoteDeltaLabel, sourceLabelOf, type QuoteDelta } from '../../../lib/api/commodities';
import type { CommodityCurveUsed, CommodityFlow, CommodityObservation, CommodityPriceDelta, CommoditySwapPriceResponse, ResolvedPriceQuote } from '../../../lib/api/commodities';
import { ACCENT_LIGHT, axis, baseLayout } from '../../market-data/commodities/chartStyle';
import { FragilityBadge } from '../../market-data/commodities/BuildReport';

const n2 = (v: number | null | undefined, digits = 2) =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const n4 = (v: number | null | undefined) => n2(v, 4);

export function deltaLabel(d: CommodityPriceDelta): string {
  if (d.contract_id) return `${d.contract_id} ${d.month ?? ''}`.trim();
  if (d.spot_id) return `${d.spot_id} ${d.date ?? ''}`.trim();
  return d.month ?? d.date ?? '—';
}

export const DeltasChart = memo(function DeltasChart({ deltas, revision }: { deltas: CommodityPriceDelta[]; revision: string }) {
  const data = useMemo(
    () => [
      {
        type: 'bar',
        x: deltas.map(deltaLabel),
        y: deltas.map(d => d.delta),
        marker: { color: deltas.map(d => (d.delta < 0 ? '#93c5fd' : ACCENT_LIGHT)) },
        hovertemplate: '%{x}<br>delta %{y:,.2f}<extra></extra>',
      },
    ],
    [deltas],
  );
  const layout = useMemo(
    () => baseLayout(260, { uirevision: revision, showlegend: false, margin: { l: 70, r: 12, t: 12, b: 90 }, xaxis: axis('', { type: 'category', tickangle: -40, automargin: true }), yaxis: axis('NPV change per unit price') }),
    [revision],
  );
  if (deltas.length === 0) return <p className="text-xs text-fg-muted">No deltas: no floating price is read.</p>;
  return (
    <div data-testid="deltas-chart" data-bars={deltas.length}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
    </div>
  );
});

/**
 * The NPV change per unit change of each INPUT quote of the curves built for
 * this price (engine `quote_deltas`): one bar chart per curve, its direct
 * prices / basis quotes by month or date, then its average quotes.
 */
export const QuoteDeltasCharts = memo(function QuoteDeltasCharts({ deltas, revision }: { deltas: QuoteDelta[]; revision: string }) {
  const groups = useMemo(() => groupQuoteDeltas(deltas), [deltas]);
  if (groups.length === 0) return <p className="text-xs text-fg-muted" data-testid="quote-deltas-empty">No quote deltas: no curve was built from quotes for this price.</p>;
  return (
    <div className="space-y-4" data-testid="quote-deltas" data-groups={groups.length}>
      {groups.map(g => (
        <div key={g.key} data-testid={`quote-deltas-${g.curveId}`}>
          <p className="mb-1 text-xs text-fg-secondary">
            {g.href ? (
              <Link to={g.href} className="text-accent hover:underline">
                {g.name}
              </Link>
            ) : (
              g.name
            )}
            <span className="text-fg-muted"> · {g.deltas.length} input{g.deltas.length === 1 ? '' : 's'}</span>
          </p>
          <QuoteDeltaBars deltas={g.deltas} revision={`${revision}-${g.key}`} />
        </div>
      ))}
    </div>
  );
});

function QuoteDeltaBars({ deltas, revision }: { deltas: QuoteDelta[]; revision: string }) {
  const data = useMemo(
    () => [
      {
        type: 'bar',
        x: deltas.map(quoteDeltaLabel),
        y: deltas.map(d => d.delta),
        customdata: deltas.map(d => d.quote_id ?? ''),
        marker: { color: deltas.map(d => (typeof d.average_quote === 'number' ? '#c4b5fd' : d.delta < 0 ? '#93c5fd' : ACCENT_LIGHT)) },
        hovertemplate: '%{x}<br>delta %{y:,.2f}<br>%{customdata}<extra></extra>',
      },
    ],
    [deltas],
  );
  const layout = useMemo(
    () => baseLayout(220, { uirevision: revision, showlegend: false, margin: { l: 70, r: 12, t: 8, b: 80 }, xaxis: axis('', { type: 'category', tickangle: -40, automargin: true }), yaxis: axis('NPV change per unit quote') }),
    [revision],
  );
  return (
    <div data-testid="quote-deltas-chart" data-bars={deltas.length}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
    </div>
  );
}

const TONE = { ok: 'border-ok-line', warn: 'border-warn-line', error: 'border-error-line' } as const;

/** One card per curve or spot price built for this price: status, max repricing difference, fragility, link. */
export function CurveBuildCardsView({ response }: { response: CommoditySwapPriceResponse }) {
  const cards = curveBuildCards(response);
  if (cards.length === 0) return null;
  return (
    <div className="grid gap-3 sm:grid-cols-2" data-testid="curve-build-cards" data-count={cards.length}>
      {cards.map(c => (
        <div key={c.key} className={`rounded-lg border bg-surface-sunken p-3 text-xs ${c.status === 'Unique' ? TONE.ok : TONE.warn}`} data-testid="curve-build-card" data-status={c.status}>
          <p className="text-fg-muted">
            {c.kind === 'spot' ? 'Spot price' : c.role === 'base' ? 'Commodity curve (base)' : 'Commodity curve'}
          </p>
          <p className="mb-2 font-medium text-fg">
            {c.href ? (
              <Link to={c.href} className="text-accent hover:underline" data-testid="curve-build-link">
                {c.name}
              </Link>
            ) : (
              c.name
            )}
          </p>
          <dl className="grid grid-cols-2 gap-x-2 gap-y-1">
            <dt className="text-fg-muted">Status</dt>
            <dd data-testid="curve-build-status">
              {c.status}
              {c.rule ? <span className="text-fg-muted"> · {c.rule}</span> : null}
            </dd>
            <dt className="text-fg-muted" title="Largest |repriced − quoted| over the average quotes.">Max repricing diff.</dt>
            <dd className="font-mono">{typeof c.maxRepricingDifference === 'number' ? (c.maxRepricingDifference === 0 ? '0' : c.maxRepricingDifference.toExponential(2)) : '—'}</dd>
            <dt className="text-fg-muted">Fragility</dt>
            <dd>
              <FragilityBadge value={c.maxSensitivity} />
            </dd>
          </dl>
        </div>
      ))}
    </div>
  );
}

/** "14 prices read from market data on 2026-11-13", with the list on demand. */
export function ResolvedQuotesSummary({ quotes, testId }: { quotes: ResolvedPriceQuote[]; testId: string }) {
  if (quotes.length === 0) return null;
  const dates = [...new Set(quotes.map(q => q.date))].sort();
  const when = dates.length === 1 ? `on ${dates[0]}` : `on ${dates[0]} to ${dates[dates.length - 1]}`;
  return (
    <details className="mt-1" data-testid={testId} data-count={quotes.length}>
      <summary className="cursor-pointer select-none text-fg-secondary">
        {quotes.length} price{quotes.length === 1 ? '' : 's'} read from market data {when}
      </summary>
      <div className="mt-1 max-w-full overflow-x-auto">
      <table className="w-full whitespace-nowrap text-[11px]" aria-label="Prices read from market data">
        <tbody>
          {quotes.map((q, i) => (
            <tr key={i} className="border-t border-line-subtle">
              <td className="py-0.5 pr-2 text-fg-muted">{q.month ?? (q.average_quote !== null && q.average_quote !== undefined ? `avg ${q.average_quote + 1}` : q.field)}</td>
              <td className="py-0.5 pr-2 font-mono">{q.quote_id}</td>
              <td className="py-0.5 pr-2 text-right font-mono">{n4(q.value)}</td>
              <td className="py-0.5 pr-2">{q.date}</td>
              <td className="py-0.5 text-fg-muted">{sourceLabelOf(q) ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </details>
  );
}

export function CurvesUsed({ response }: { response: CommoditySwapPriceResponse }) {
  const rows: Array<{ kind: string; name: string; href?: string; report?: CommodityCurveUsed['report']; extra?: string; resolved?: ResolvedPriceQuote[] }> = [
    ...response.commodity_curves.map(c => ({
      kind: c.role === 'base' ? 'Commodity curve (base)' : 'Commodity curve',
      name: c.name,
      href: c.commodity_curve_id ? `/commodity-curves/${c.commodity_curve_id}` : undefined,
      report: c.report,
      extra: `${c.contract_id} · ${c.currency}${c.unit ? `/${c.unit}` : ''}${c.base_contract_id ? ` · basis to ${c.base_contract_id}` : ''}`,
      resolved: c.resolved_quotes ?? [],
    })),
    ...response.spot_prices.map(s => ({ kind: s.report ? 'Spot price (built)' : 'Spot price', name: s.name, href: s.spot_price_id ? `/commodity-spot-prices/${s.spot_price_id}` : undefined, report: s.report ?? undefined, extra: `${s.currency}${s.unit ? `/${s.unit}` : ''}` })),
    ...response.discount_curves.map(d => ({ kind: 'Discount curve', name: d.name, href: d.curve_id ? `/curves/${d.curve_id}` : undefined, extra: d.currency ?? undefined })),
  ];
  return (
    <table className="w-full text-xs" aria-label="Market data used" data-testid="curves-used">
      <thead>
        <tr className="text-left text-fg-muted">
          <th className="pb-1 font-medium">Input</th>
          <th className="pb-1 font-medium">Build</th>
          <th className="pb-1 font-medium">Fragility</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} className="border-t border-line-subtle align-top">
            <td className="py-1.5 pr-2">
              <span className="text-fg-muted">{r.kind}</span>{' '}
              {r.href ? (
                <Link to={r.href} className="text-accent hover:underline">
                  {r.name}
                </Link>
              ) : (
                r.name
              )}
              {r.extra ? <span className="block text-fg-muted">{r.extra}</span> : null}
              {r.resolved?.length ? <ResolvedQuotesSummary quotes={r.resolved} testId={`resolved-quotes-${i}`} /> : null}
            </td>
            <td className="py-1.5 pr-2 text-fg-secondary">{r.report ? `${r.report.status}${r.report.rule ? ` · ${r.report.rule}` : ''}` : '—'}</td>
            <td className="py-1.5">{r.report ? <FragilityBadge value={r.report.max_sensitivity} /> : '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function FlowsTable({
  flows,
  legIndex,
  observations,
  onExpand,
  loadingKey,
  obsError,
}: {
  flows: CommodityFlow[];
  legIndex: number;
  /** Pricing days per `${leg}:${flow}`, once fetched. */
  observations: Map<string, CommodityObservation[]>;
  onExpand: (key: string) => void;
  loadingKey: string | null;
  obsError: string | null;
}) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs" aria-label={`Leg ${legIndex + 1} flows`} data-testid={`flows-leg${legIndex + 1}`}>
        <thead>
          <tr className="text-right text-fg-muted">
            <th className="pb-2 text-left font-medium">Period</th>
            <th className="pb-2 text-left font-medium">Payment</th>
            <th className="pb-2 font-medium" title="Pricing days (realised so far)">Days</th>
            <th className="pb-2 font-medium" title="Realised / expected average">Average</th>
            <th className="pb-2 font-medium">Quantity</th>
            <th className="pb-2 font-medium">Amount</th>
            <th className="pb-2 font-medium">Discount</th>
            <th className="pb-2 font-medium">PV</th>
          </tr>
        </thead>
        <tbody>
          {flows.map((f, i) => {
            const key = `${legIndex}:${i}`;
            const isOpen = open === key;
            const obs = observations.get(key) ?? f.observations ?? null;
            return (
              <Fragment key={key}>
                <tr className="border-t border-line-subtle text-right font-mono">
                  <td className="py-1 pr-2 text-left">
                    <button
                      type="button"
                      className="text-left text-accent hover:underline"
                      aria-expanded={isOpen}
                      onClick={() => {
                        setOpen(isOpen ? null : key);
                        if (!isOpen && !obs) onExpand(key);
                      }}
                      data-testid={`flow-expand-${legIndex + 1}-${i}`}
                    >
                      {isOpen ? '▾' : '▸'} {f.start_date} → {f.end_date}
                    </button>
                  </td>
                  <td className="py-1 pr-2 text-left">{f.payment_date}</td>
                  <td className="py-1 pr-2">
                    {f.pricing_days}
                    {f.realised_days ? <span className="text-fg-muted"> ({f.realised_days})</span> : null}
                  </td>
                  <td className="py-1 pr-2" title={`realised ${n4(f.realised_average)} · expected ${n4(f.expected_average)}${f.spread ? ` · spread ${n4(f.spread)}` : ''}`}>
                    {f.price !== null && f.price !== undefined ? n4(f.price) : n4(f.average)}
                  </td>
                  <td className="py-1 pr-2">{n2(f.quantity, 0)}</td>
                  <td className="py-1 pr-2">{n2(f.amount)}</td>
                  <td className="py-1 pr-2">{f.discount.toFixed(6)}</td>
                  <td className="py-1">{n2(f.present_value)}</td>
                </tr>
                {isOpen ? (
                  <tr className="bg-surface-sunken">
                    <td colSpan={8} className="px-3 py-2">
                      {loadingKey === key ? (
                        <p className="text-fg-muted">Loading the pricing days…</p>
                      ) : obsError && !obs ? (
                        <p className="text-error">{obsError}</p>
                      ) : obs && obs.length > 0 ? (
                        <table className="w-full max-w-xl text-xs" aria-label="Pricing days" data-testid={`observations-${legIndex + 1}-${i}`}>
                          <thead>
                            <tr className="text-left text-fg-muted">
                              <th className="font-medium">Date</th>
                              <th className="font-medium">Contract month</th>
                              <th className="text-right font-medium">Price</th>
                              <th className="pl-3 font-medium">From</th>
                            </tr>
                          </thead>
                          <tbody>
                            {obs.map((o, k) => (
                              <tr key={k} className="font-mono">
                                <td>{o.date}</td>
                                <td>{o.contract_month ?? '—'}</td>
                                <td className="text-right">{n4(o.price)}</td>
                                <td className={`pl-3 font-sans ${o.source === 'Fixing' ? 'text-fg-muted' : 'text-fg-secondary'}`}>{o.source}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      ) : (
                        <p className="text-fg-muted">No pricing days in this period (a fixed price).</p>
                      )}
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
