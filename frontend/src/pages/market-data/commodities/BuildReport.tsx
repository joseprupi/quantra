// The build report in words, the fragility figure and, on demand, the
// month × quote sensitivity heatmap. Numbers are the engine's.
import { memo, useMemo, useState } from 'react';
import Plot from 'react-plotly.js';
import { PLOT_CONFIG } from '../../market-data/vol-workbench/plotRevision';
import { sensitivityCurve, type CommodityCurveReport, type QuoteSensitivity4, type ReportMonth3 } from '../../../lib/api/commodities';
import { DIVERGING, FRAGILITY_HELP, HEATMAP_TEXT_CELLS, axis, baseLayout, formatCell, fragilityLabel } from './chartStyle';
import type { AverageRow } from './curveForm';
import { periodLabel } from './curveForm';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a built row is: a contract month, or a spot point (by date). */
export type ReportNoun = 'month' | 'point';

/** The report as a sentence: "5 quotes, 5 months determined, 1 quote redundant". */
export function reportSentence(report: CommodityCurveReport, noun: ReportNoun = 'month'): string {
  const months = report.months ?? [];
  const determined = months.filter(m => m.source === 'Quoted' || m.source === 'Solved' || m.source === 'Basis').length;
  const assumed = months.filter(m => m.source === 'Assumed').length;
  const filled = months.filter(m => m.source === 'Interpolated' || m.source === 'Extrapolated').length;
  const redundant = (report.average_quotes ?? []).filter(q => q.status === 'Redundant').length;
  const basis = months.filter(m => m.source === 'Basis').length;
  const parts = [plural(report.equations, 'quote'), `${plural(determined, noun)} determined${basis > 0 ? ` (${basis} from basis quotes)` : ''}`];
  if (assumed > 0) parts.push(`${plural(assumed, noun)} set by the rule${report.rule ? ` (${report.rule})` : ''}`);
  if (filled > 0) parts.push(`${plural(filled, noun)} filled`);
  if (redundant > 0) parts.push(`${plural(redundant, 'quote')} redundant`);
  return parts.join(', ');
}

export function formatSensitivity(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  return a >= 1000 ? Math.round(v).toLocaleString('en-US') : a >= 10 ? v.toFixed(1) : v.toFixed(3);
}

const TONE_CLASS = { ok: 'text-ok border-ok-line bg-ok-tint', warn: 'text-warn border-warn-line bg-warn-tint', error: 'text-error border-error-line bg-error-tint' } as const;

export function FragilityBadge({ value }: { value: number | null | undefined }) {
  const f = fragilityLabel(value);
  if (!f) return <span className="text-xs text-fg-muted">—</span>;
  return (
    <span title={FRAGILITY_HELP} className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs ${TONE_CLASS[f.tone]}`} data-testid="fragility-badge" data-fragility={f.label}>
      <span className="font-mono">{formatSensitivity(value)}</span>
      <span>{f.label}</span>
    </span>
  );
}

/** Who a sensitivity's input belongs to (this curve or a base). */
export interface SensitivityContext {
  ownId?: string | null;
  curveName?: (id: string) => string | undefined;
  bases?: Array<{ commodity_curve_id?: string | null; name?: string | null }>;
  /** This curve's basis-quote months / dates: those direct inputs are bases, not futures prices. */
  basisInputs?: Set<string>;
}

/** One input of a built row's sensitivities, labelled, with the curve it belongs to. */
export interface SensitivityInput {
  key: string;
  label: string;
  curve: { own: boolean; key: string; label: string };
  value: number;
}

/** The inputs of one month / point, in the engine's order (own inputs first, then the bases'). */
export function sensitivityInputs(sens: QuoteSensitivity4[], averages: AverageRow[], noun: ReportNoun, ctx: SensitivityContext = {}): SensitivityInput[] {
  const firstCurve = sens.length ? (sens[0].curve ?? null) : null;
  return sens.map(s => {
    const curve = sensitivityCurve(s, { ownId: ctx.ownId, firstCurve, names: ctx.curveName, bases: ctx.bases });
    const what = s.month
      ? `${s.month} ${curve.own && ctx.basisInputs?.has(s.month) ? 'basis' : noun === 'point' ? 'price' : curve.own ? 'futures' : 'price'}`
      : s.date
        ? `${s.date} price`
        : `Avg ${(s.average_quote ?? 0) + 1}${curve.own && averages[s.average_quote ?? -1] ? ` ${periodLabel(averages[s.average_quote!])}` : ''}`;
    const inputKey = s.month ? `m:${s.month}` : s.date ? `d:${s.date}` : `a:${s.average_quote}`;
    return { key: `${curve.key}|${inputKey}`, label: curve.own ? what : `${curve.label}: ${what}`, curve, value: s.value };
  });
}

/** Column labels of the sensitivity matrix: the direct quotes, then the average quotes; a base's inputs named with the base. */
export function sensitivityMatrix(report: CommodityCurveReport, averages: AverageRow[], noun: ReportNoun = 'month', ctx: SensitivityContext = {}): { rows: string[]; cols: string[]; z: Array<Array<number | null>> } {
  const months = (report.months ?? []).filter(m => (m.sensitivities ?? []).length > 0);
  const colKeys: string[] = [];
  const colLabels: string[] = [];
  const perRow = months.map(m => sensitivityInputs((m.sensitivities ?? []) as QuoteSensitivity4[], averages, noun, ctx));
  for (const inputs of perRow) {
    for (const x of inputs) {
      if (!colKeys.includes(x.key)) {
        colKeys.push(x.key);
        colLabels.push(x.label);
      }
    }
  }
  const z = perRow.map(inputs => {
    const byKey = new Map(inputs.map(x => [x.key, x.value]));
    return colKeys.map(k => (byKey.has(k) ? byKey.get(k)! : null));
  });
  return { rows: months.map(m => m.month), cols: colLabels, z };
}

/** The sensitivities as a table: row, input, the curve the input belongs to (bases' inputs on basis builds), value. */
export function SensitivityTable({ report, averages, noun, ctx }: { report: CommodityCurveReport; averages: AverageRow[]; noun: ReportNoun; ctx: SensitivityContext }) {
  const rows = (report.months ?? [])
    .filter(m => (m.sensitivities ?? []).length > 0)
    .flatMap(m => sensitivityInputs((m.sensitivities ?? []) as QuoteSensitivity4[], averages, noun, ctx).map(x => ({ row: m.month, ...x })));
  const baseInputs = rows.filter(r => !r.curve.own).length;
  if (rows.length === 0) return <p className="text-xs text-fg-muted">No {noun} carries sensitivities in this build.</p>;
  return (
    <div className="max-h-[360px] overflow-auto" data-testid="sensitivity-table" data-rows={rows.length} data-base-inputs={baseInputs}>
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-surface-raised">
          <tr className="text-left text-fg-muted">
            <th className="pb-1.5 font-medium">{noun === 'point' ? 'Point' : 'Month'}</th>
            <th className="pb-1.5 font-medium">Input</th>
            <th className="pb-1.5 font-medium">Curve</th>
            <th className="pb-1.5 text-right font-medium">d price / d input</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-line-subtle" data-own={r.curve.own ? 'yes' : 'no'}>
              <td className="py-0.5 pr-2 font-mono">{r.row}</td>
              <td className="py-0.5 pr-2">{r.curve.own ? r.label : r.label.slice(r.curve.label.length + 2)}</td>
              <td className={`py-0.5 pr-2 ${r.curve.own ? 'text-fg-muted' : 'text-fg-secondary'}`} data-testid="sensitivity-curve">
                {r.curve.label}
              </td>
              <td className="py-0.5 text-right font-mono">{formatSensitivity(r.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {baseInputs > 0 ? <p className="mt-1 text-[11px] text-fg-muted">Rows on a base are the base&apos;s own inputs, read through the base (the engine moves each one and rebuilds the chain).</p> : null}
    </div>
  );
}

const SensitivityHeatmap = memo(function SensitivityHeatmap({ report, averages, revision, noun, ctx }: { report: CommodityCurveReport; averages: AverageRow[]; revision: string; noun: ReportNoun; ctx: SensitivityContext }) {
  const m = useMemo(() => sensitivityMatrix(report, averages, noun, ctx), [report, averages, noun, ctx]);
  const bound = useMemo(() => Math.max(1e-12, ...m.z.flat().map(v => (v === null ? 0 : Math.abs(v)))), [m]);
  const cells = m.rows.length * m.cols.length;
  const withText = cells <= HEATMAP_TEXT_CELLS;
  const data = useMemo(
    () => [
      {
        type: 'heatmap',
        x: m.cols,
        y: m.rows,
        z: m.z,
        zmin: -bound,
        zmax: bound,
        zmid: 0,
        colorscale: DIVERGING,
        xgap: 1,
        ygap: 1,
        ...(withText ? { text: m.z.map(r => r.map(v => (v === null ? '' : formatCell(v)))), texttemplate: '%{text}', textfont: { size: 10, color: '#f4f7fc' } } : {}),
        colorbar: { tickfont: { size: 10, color: '#c2cbe0' }, thickness: 10, title: { text: 'd price / d quote', side: 'right', font: { size: 10, color: '#99a6c0' } } },
        hovertemplate: `${noun} %{y}<br>quote %{x}<br>d price / d quote %{z:.4g}<extra></extra>`,
      },
    ],
    [m, bound, withText],
  );
  const layout = useMemo(
    () =>
      baseLayout(Math.max(220, 24 * m.rows.length + 90), {
        uirevision: revision,
        margin: { l: 70, r: 12, t: 12, b: 90 },
        xaxis: axis('Quote', { tickangle: -40, automargin: true }),
        yaxis: axis(noun === 'point' ? 'Point' : 'Month', { autorange: 'reversed', type: 'category' }),
      }),
    [m.rows.length, revision, noun],
  );
  if (m.rows.length === 0) return <p className="text-xs text-fg-muted">No {noun} carries sensitivities in this build.</p>;
  return (
    <div data-testid="sensitivity-heatmap" data-rows={m.rows.length} data-cols={m.cols.length} data-cell-text={withText ? 'yes' : 'no'}>
      <p className="mb-1 text-[11px] text-fg-muted">
        Change of each built {noun} (row) per unit change of one quote (column). Blue below 0, grey at 0, red above 0; blank = the quote does not read that month.
        {withText ? '' : ' Hover a cell for its value.'}
      </p>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
    </div>
  );
});

/** True when the report is a basis contract's (its months carry a base price). */
export const isBasisReport = (report: CommodityCurveReport): boolean => (report.months ?? []).some(m => typeof (m as ReportMonth3).base_price === 'number');

const f4 = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(4) : '—');

/** A basis contract's months: price = base price + basis. */
export function BasisMonthsTable({ report, baseName }: { report: CommodityCurveReport; baseName?: string }) {
  const months = (report.months ?? []) as ReportMonth3[];
  return (
    <div className="max-h-[320px] overflow-auto" data-testid="basis-months-table">
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-surface-raised">
          <tr className="text-left text-fg-muted">
            <th className="pb-1.5 font-medium">Month</th>
            <th className="pb-1.5 font-medium">Source</th>
            <th className="pb-1.5 text-right font-medium" title={baseName ? `Read from ${baseName}` : undefined}>
              Base price
            </th>
            <th className="pb-1.5 text-right font-medium">Basis</th>
            <th className="pb-1.5 text-right font-medium">Price</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {months.map(m => (
            <tr key={m.month} className="border-t border-line-subtle" data-testid={`basis-month-${m.month}`}>
              <td className="py-1 pr-2">{m.month}</td>
              <td className="py-1 pr-2 font-sans text-fg-secondary">{m.source}</td>
              <td className="py-1 pr-2 text-right">{f4(m.base_price)}</td>
              <td className="py-1 pr-2 text-right">{f4(m.basis)}</td>
              <td className="py-1 text-right text-fg">{f4(m.price)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-1 text-[11px] text-fg-muted">Price = base price + basis{baseName ? ` (base: ${baseName})` : ''}.</p>
    </div>
  );
}

export default function BuildReport({
  report,
  averages,
  stale,
  revision,
  noun = 'month',
  baseName,
  ownId,
  curveName,
  bases,
  basisInputs,
}: {
  report: CommodityCurveReport;
  averages: AverageRow[];
  stale: boolean;
  revision: string;
  noun?: ReportNoun;
  /** The base contract's name (basis contracts). */
  baseName?: string;
  /** For the sensitivities' curve column: this entity's id, names by id, the bases built with it. */
  ownId?: string | null;
  curveName?: (id: string) => string | undefined;
  bases?: Array<{ commodity_curve_id?: string | null; name?: string | null }>;
  /** This curve's basis-quote months (contracts) or dates (spot prices). */
  basisInputs?: string[];
}) {
  const [showSens, setShowSens] = useState(false);
  const [sensView, setSensView] = useState<'heatmap' | 'table'>('heatmap');
  const basisKey = (basisInputs ?? []).join('|');
  const ctx = useMemo<SensitivityContext>(() => ({ ownId, curveName, bases, basisInputs: new Set(basisKey ? basisKey.split('|') : []) }), [ownId, curveName, bases, basisKey]);
  return (
    <div className={stale ? 'opacity-60' : ''} data-testid="build-report">
      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <div className="rounded-lg bg-surface-sunken p-3">
          <dt className="text-xs text-fg-muted">Status</dt>
          <dd className="mt-0.5 font-medium text-fg" data-testid="build-status">
            {report.status}
            {report.rule ? <span className="text-fg-muted"> · {report.rule}</span> : null}
          </dd>
        </div>
        <div className="rounded-lg bg-surface-sunken p-3" title="Unknowns: months (or points) the quotes touch. Equations: direct prices plus average quotes. Rank: independent equations.">
          <dt className="text-xs text-fg-muted">Unknowns / equations / rank</dt>
          <dd className="mt-0.5 font-mono text-fg" data-testid="build-counts">
            {report.unknowns} / {report.equations} / {report.rank}
          </dd>
        </div>
        <div className="rounded-lg bg-surface-sunken p-3" title="Largest |repriced − quoted| over the average quotes.">
          <dt className="text-xs text-fg-muted">Max repricing difference</dt>
          <dd className="mt-0.5 font-mono text-fg" data-testid="build-max-diff">
            {report.max_repricing_difference === 0 ? '0' : report.max_repricing_difference.toExponential(2)}
          </dd>
        </div>
        <div className="rounded-lg bg-surface-sunken p-3">
          <dt className="text-xs text-fg-muted" title={FRAGILITY_HELP}>
            Fragility (max sensitivity)
          </dt>
          <dd className="mt-1">
            <FragilityBadge value={report.max_sensitivity} />
          </dd>
        </div>
      </dl>
      <p className="mt-3 text-sm text-fg-secondary" data-testid="build-sentence">
        {reportSentence(report, noun)}.
      </p>
      {isBasisReport(report) ? (
        <div className="mt-3">
          <BasisMonthsTable report={report} baseName={baseName} />
        </div>
      ) : null}
      <div className="mt-3">
        <button
          type="button"
          onClick={() => setShowSens(v => !v)}
          className="rounded-md border border-line-strong px-2.5 py-1 text-xs text-fg-secondary hover:bg-surface-sunken"
          aria-expanded={showSens}
          data-testid="show-sensitivities"
        >
          {showSens ? 'Hide sensitivities' : 'Show sensitivities'}
        </button>
      </div>
      {showSens ? (
        <div className="mt-3">
          <div className="mb-2 flex gap-1 text-xs" role="radiogroup" aria-label="Sensitivities view">
            {(['heatmap', 'table'] as const).map(v => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={sensView === v}
                onClick={() => setSensView(v)}
                className={`rounded-md px-2.5 py-1 ${sensView === v ? 'bg-accent text-accent-fg' : 'border border-line-strong text-fg-secondary hover:bg-surface-sunken'}`}
                data-testid={`sensitivities-view-${v}`}
              >
                {v === 'heatmap' ? 'Heatmap' : 'Table'}
              </button>
            ))}
          </div>
          {sensView === 'heatmap' ? (
            <SensitivityHeatmap report={report} averages={averages} revision={revision} noun={noun} ctx={ctx} />
          ) : (
            <SensitivityTable report={report} averages={averages} noun={noun} ctx={ctx} />
          )}
        </div>
      ) : null}
    </div>
  );
}
