// The explain as a waterfall: NPV A, then every leg as a floating bar from
// the running total (carry, market or one bar per factor and the cross term,
// new, removed, amended, residual, unpriced), then NPV B. The legs are tiny
// next to the NPVs, so the value axis spans the running totals between A and
// B and says so when it does not start at 0. Gains, losses and the two NPVs
// have their own colour and each bar carries its signed value, so the chart
// reads without colour too.
import { memo, useMemo } from 'react';
import Plot from 'react-plotly.js';
import { PLOT_CONFIG } from '../../market-data/vol-workbench/plotRevision';
import { AXIS_LINE, INK, MUTED, axis, baseLayout } from '../../market-data/commodities/chartStyle';
import { formatCompact, formatPnl, LEG_HELP, waterfallBars, waterfallRange, type PnlFactor, type WaterfallStep } from '../../../lib/api/pnl';

/** Theme status tokens: --ok-text (gain), --error-text (loss); totals in the portal's slate. */
export const GAIN = '#6ee7b7';
export const LOSS = '#fca5a5';
export const TOTAL = '#5b6b88';

export interface PnlWaterfallProps {
  steps: WaterfallStep[];
  factors?: PnlFactor[];
  currency: string;
  /** Key for zoom persistence (report id + currency). */
  revision: string;
}

const PnlWaterfall = memo(function PnlWaterfall({ steps, factors = [], currency, revision }: PnlWaterfallProps) {
  // Legs with no effect stay out of the chart (they are in the table beside it).
  const shownSteps = useMemo(() => steps.filter((s, i) => i === 0 || i === steps.length - 1 || (s.value ?? 0) !== 0), [steps]);
  const hidden = useMemo(() => waterfallBars(steps, factors).filter((b, i) => i > 0 && i < steps.length - 1 && b.value === 0), [steps, factors]);
  const bars = useMemo(() => waterfallBars(shownSteps, factors), [shownSteps, factors]);
  const { range, fromZero } = useMemo(() => waterfallRange(bars), [bars]);
  const data = useMemo(
    () => [
      {
        type: 'waterfall',
        orientation: 'v',
        x: bars.map(b => b.label),
        y: bars.map(b => b.value),
        measure: bars.map(b => b.measure),
        text: bars.map(b => (b.measure === 'relative' ? formatCompact(b.value) : formatCompact(b.value).replace(/^\+/, ''))),
        textposition: 'outside',
        textfont: { size: 10, color: INK },
        cliponaxis: false,
        customdata: bars.map(b => [
          b.measure === 'relative' ? formatPnl(b.value) : formatPnl(b.value).replace(/^\+/, ''),
          formatPnl(b.end).replace(/^\+/, ''),
          LEG_HELP[b.step] ?? (b.step.startsWith('factor:') ? 'Market move from this change alone (the carry revaluation with only it at B).' : ''),
        ]),
        hovertemplate: `<b>%{x}</b><br>%{customdata[0]} ${currency}<br>running total %{customdata[1]} ${currency}<br><span style="font-size:10px">%{customdata[2]}</span><extra></extra>`,
        connector: { line: { color: AXIS_LINE, width: 1, dash: 'dot' } },
        increasing: { marker: { color: GAIN } },
        decreasing: { marker: { color: LOSS } },
        totals: { marker: { color: TOTAL } },
      },
    ],
    [bars, currency],
  );
  const layout = useMemo(
    () =>
      baseLayout(360, {
        uirevision: revision,
        showlegend: false,
        margin: { l: 72, r: 16, t: 24, b: 72 },
        xaxis: axis('', { type: 'category', tickangle: bars.length > 9 ? -30 : 0, automargin: true }),
        yaxis: axis(`${currency}${fromZero ? '' : ' (axis does not start at 0)'}`, { range, tickformat: '~s', zeroline: true }),
      }),
    [bars.length, currency, fromZero, range, revision],
  );
  if (!bars.length) return <p className="text-xs text-fg-muted">No explain to chart.</p>;
  return (
    <div data-testid="pnl-waterfall" data-bars={bars.length} data-steps={bars.map(b => b.step).join(',')} data-from-zero={fromZero ? 'yes' : 'no'}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
      <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-fg-muted">
        <span className="flex items-center gap-1">
          <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: GAIN }} aria-hidden="true" /> gain
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: LOSS }} aria-hidden="true" /> loss
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: TOTAL }} aria-hidden="true" /> NPV
        </span>
        {!fromZero ? <span style={{ color: MUTED }}>The value axis spans A to B and does not start at 0: the NPV bars are cut.</span> : null}
        {hidden.length ? <span data-testid="pnl-waterfall-zero">No effect: {hidden.map(b => b.label).join(', ')}.</span> : null}
      </p>
    </div>
  );
});

export default PnlWaterfall;
