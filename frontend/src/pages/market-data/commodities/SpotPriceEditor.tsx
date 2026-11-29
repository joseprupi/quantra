// Spot price editor: name, currency, unit, as-of, calendar and holidays, how
// the forward points are read, the points (pasted or typed; a point without a
// price is built), average-price quotes on the spot, past fixings, and a
// Build panel: every valid edit with something to build is sent to the engine
// (debounced, nothing stored), the built points are drawn by source with the
// report, and "Use built points" copies them into the draft. A spot with every
// point priced and no quote shows the plain points chart.
import { memo, useCallback, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import Plot from 'react-plotly.js';
import { EntityEditorShell, stableStringify, useEntityEditor } from '../../../components/entity';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import Button from '../../../components/ui/Button';
import NumberField from '../../../components/ui/NumberField';
import { Card, Field, compactInputClass, inputClass } from '../../../components/ui/Field';
import { PLOT_CONFIG } from '../vol-workbench/plotRevision';
import { downloadJson, slugFileName } from '../../../lib/download';
import { CURRENCIES } from '../../../lib/types';
import {
  BUILD_RULES,
  COMMODITY_SPOT_PRICES_PATH,
  SPOT_INTERPOLATIONS,
  buildCommoditySpotPrice,
  type BuildRefusal,
  type BuiltSpotBase,
  type SpotBuildResponse,
  type SpotPriceBody4,
} from '../../../lib/api/commodities';
import { dependentNames, spotPriceAdapter } from './adapters';
import AverageQuotes, { type AverageRowState } from './AverageQuotes';
import BuildReport, { FragilityBadge, reportSentence } from './BuildReport';
import { ACCENT_LIGHT, MUTED, SOURCE_STYLE, axis, baseLayout } from './chartStyle';
import { calendarOptions } from './conventions';
import { parseHolidays } from './curveForm';
import type { RowNote } from './QuoteSheet';
import { useRateCurves } from './RateCurvePicker';
import SpotBuildChart from './SpotBuildChart';
import SpotBasisCard, { useStoredSpotPrices } from './SpotBasisCard';
import {
  mergeDated,
  parseDatedPaste,
  readSpot,
  spotBasisClashes,
  spotBlocker,
  spotBodyFromForm,
  spotNeedsBuild,
  spotReportAsCurveReport,
  withBuiltPoints,
  type SpotInterpolation,
  type SpotPriceForm,
} from './spotForm';
import { refusalDates, spotRefusalTargets } from './spotRefusal';
import { buildStateLine, useLiveBuildWith, type BuildRunner, type LiveBuildState } from './useLiveBuild';
import { listWords } from './refusal';

type Update = (update: (f: SpotPriceForm) => SpotPriceForm) => void;

export default function SpotPriceEditor() {
  const { id } = useParams();
  const editor = useEntityEditor(spotPriceAdapter, id);
  return (
    <EntityEditorShell<SpotPriceForm>
      editor={editor}
      listLabel="Spot prices"
      kindLabel="Spot price"
      subtitle="Spot assessment with forward prices by date, typed or built from average quotes"
      width="full"
      history={{ entityPath: COMMODITY_SPOT_PRICES_PATH, restoreKeys: ['name', 'currency', 'unit', 'as_of_date', 'pricing_calendar', 'pricing_holidays', 'interpolation', 'extrapolate_flat', 'points', 'fixings', 'average_quotes', 'rule', 'basis'] }}
      onExport={f => downloadJson(slugFileName(f.name || 'spot-price'), [spotBodyFromForm(f)])}
      dependants={f => dependentNames(COMMODITY_SPOT_PRICES_PATH, f.id)}
      namePlaceholder="Name, e.g. Crude spot assessment"
    >
      {draft => <SpotFields key={editor.revision} form={draft} onChange={editor.setDraft} />}
    </EntityEditorShell>
  );
}

const DAY = 86_400_000;
const toT = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

const SpotChart = memo(function SpotChart({ form }: { form: SpotPriceForm }) {
  const pts = useMemo(
    () =>
      form.points
        .filter(p => p.price !== null && /^\d{4}-\d{2}-\d{2}$/.test(p.date))
        .map(p => ({ date: p.date, t: toT(p.date), price: p.price as number }))
        .sort((a, b) => a.t - b.t),
    [form.points],
  );
  const data = useMemo(() => {
    if (pts.length === 0) return [];
    const from = Math.min(pts[0].t, toT(form.as_of_date) || pts[0].t) - 15 * DAY;
    const to = pts[pts.length - 1].t + 30 * DAY;
    const xs: string[] = [];
    const ys: Array<number | null> = [];
    for (let t = from; t <= to; t += DAY) {
      xs.push(new Date(t).toISOString().slice(0, 10));
      ys.push(readSpot(pts, t, form.interpolation, form.extrapolateFlat));
    }
    const fixings = form.fixings.filter(f => f.value !== null && /^\d{4}-\d{2}-\d{2}$/.test(f.date));
    return [
      { type: 'scatter', mode: 'lines', name: `${form.interpolation}${form.extrapolateFlat ? ', flat beyond' : ''}`, x: xs, y: ys, line: { color: MUTED, width: 1.5, shape: 'linear' }, hoverinfo: 'skip', connectgaps: false },
      { type: 'scatter', mode: 'markers', name: 'Forward points', x: pts.map(p => p.date), y: pts.map(p => p.price), marker: { color: ACCENT_LIGHT, size: 8 }, hovertemplate: '%{x|%Y-%m-%d}<br>%{y:.4f}<extra></extra>' },
      ...(fixings.length
        ? [{ type: 'scatter', mode: 'markers', name: 'Fixings', x: fixings.map(f => f.date), y: fixings.map(f => f.value), marker: { color: '#93c5fd', size: 6, symbol: 'x' }, hovertemplate: 'fixing %{x|%Y-%m-%d}<br>%{y:.4f}<extra></extra>' }]
        : []),
    ];
  }, [pts, form.interpolation, form.extrapolateFlat, form.fixings, form.as_of_date]);
  const layout = useMemo(
    () => baseLayout(300, { uirevision: `spot-${form.id ?? 'draft'}`, margin: { l: 56, r: 12, t: 12, b: 44 }, legend: { orientation: 'h', y: -0.38, font: { size: 10, color: '#c2cbe0' } }, xaxis: axis('Date', { type: 'date' }), yaxis: axis(`Price${form.currency ? ` (${form.currency}${form.unit ? `/${form.unit}` : ''})` : ''}`) }),
    [form.id, form.currency, form.unit],
  );
  if (pts.length === 0) return <p className="text-xs text-fg-muted">Add forward points to see them here.</p>;
  return (
    <div data-testid="spot-chart" data-points={pts.length}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
      <p className="mt-1 text-[11px] text-fg-muted">The line shows how the points are read between dates (drawn by the portal for display; pricing reads them in the engine).</p>
    </div>
  );
});

function DatedTable({
  label,
  valueLabel,
  rows,
  onChange,
  testId,
}: {
  label: string;
  valueLabel: string;
  rows: Array<{ date: string; value: number | null }>;
  onChange: (rows: Array<{ date: string; value: number | null }>) => void;
  testId: string;
}) {
  const [pasteOpen, setPasteOpen] = useState(false);
  const [text, setText] = useState('');
  const parsed = text.trim() ? parseDatedPaste(text) : null;
  return (
    <div data-testid={testId}>
      <div className="mb-2 flex gap-2">
        <Button size="sm" onClick={() => setPasteOpen(v => !v)} data-testid={`${testId}-paste-open`}>
          Paste from a spreadsheet
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onChange([...rows, { date: '', value: null }])}>
          + Add {label}
        </Button>
      </div>
      {pasteOpen ? (
        <div className="mb-3 rounded-lg border border-line bg-surface-sunken p-3">
          <p className="mb-2 text-xs text-fg-muted">
            One <code>date, {valueLabel.toLowerCase()}</code> per line (tab or comma separated); a date already in the table is replaced.
          </p>
          <textarea value={text} onChange={e => setText(e.target.value)} rows={5} className={`${inputClass} font-mono text-xs`} aria-label={`Pasted ${label}s`} data-testid={`${testId}-paste-text`} />
          {parsed ? (
            <p className="mt-1 text-xs text-fg-muted">
              {parsed.rows.length} read{parsed.skipped.length ? `; lines not understood: ${parsed.skipped.join(', ')}` : ''}.
            </p>
          ) : null}
          <Button
            size="sm"
            variant="primary"
            className="mt-2"
            disabled={!parsed || parsed.rows.length === 0}
            data-testid={`${testId}-paste-apply`}
            onClick={() => {
              onChange(mergeDated(rows, parsed!.rows.map(r => ({ date: r.date, value: r.value }))));
              setText('');
              setPasteOpen(false);
            }}
          >
            Apply
          </Button>
        </div>
      ) : null}
      {rows.length > 0 ? (
        <div className="max-h-[360px] overflow-auto">
          <table className="w-full text-sm" aria-label={`${label}s`}>
            <thead className="sticky top-0 bg-surface-raised">
              <tr className="text-left text-xs text-fg-muted">
                <th className="pb-2 font-medium">Date</th>
                <th className="pb-2 text-right font-medium">{valueLabel}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i} className="border-t border-line-subtle">
                  <td className="py-1 pr-2">
                    <input type="date" value={r.date} onChange={e => onChange(rows.map((x, k) => (k === i ? { ...x, date: e.target.value } : x)))} className={compactInputClass} aria-label={`${label} date ${i + 1}`} />
                  </td>
                  <td className="py-1 pr-2">
                    <NumberField size="sm" value={r.value} onChange={v => onChange(rows.map((x, k) => (k === i ? { ...x, value: v } : x)))} aria-label={`${label} ${valueLabel.toLowerCase()} ${i + 1}`} />
                  </td>
                  <td className="py-1 text-right">
                    <Button size="sm" variant="ghost" onClick={() => onChange(rows.filter((_, k) => k !== i))}>
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

/** A stored spot's id goes with the edited body (the body is built, the id names it). */
const spotRunner = (id?: string | null): BuildRunner<SpotPriceBody4, SpotBuildResponse> => (body, signal) =>
  buildCommoditySpotPrice({ commodity_spot_price: body as never, ...(id ? { commodity_spot_price_id: id } : {}), include_details: true }, { signal });

/** The spot bases built with a basis spot (engine .4; nearest base first). */
export const spotBasesOf = (res: SpotBuildResponse | null | undefined): BuiltSpotBase[] => {
  const list = (res as { bases?: unknown } | null | undefined)?.bases;
  return Array.isArray(list) ? (list as BuiltSpotBase[]) : [];
};

const TONE_TEXT = { error: 'text-error', warn: 'text-warn', info: 'text-info' } as const;
const fmt = (v: number) => String(Number(v.toFixed(6)));

/** The forward points: date, price (empty = to be built) and, after a build, the built price and how it was obtained. */
function PointsTable({
  form,
  onChange,
  built,
  notes,
  highlighted,
}: {
  form: SpotPriceForm;
  onChange: (points: SpotPriceForm['points']) => void;
  built: Map<string, { price: number; source: string }> | null;
  notes: Map<number, RowNote>;
  highlighted: Set<string>;
}) {
  const [pasteOpen, setPasteOpen] = useState(false);
  const [text, setText] = useState('');
  const parsed = text.trim() ? parseDatedPaste(text, true) : null;
  const rows = form.points;
  const set = (i: number, patch: Partial<SpotPriceForm['points'][number]>) => onChange(rows.map((x, k) => (k === i ? { ...x, ...patch } : x)));
  const empty = rows.filter(r => r.price === null).length;
  return (
    <div data-testid="spot-points">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => setPasteOpen(v => !v)} data-testid="spot-points-paste-open">
          Paste from a spreadsheet
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onChange([...rows, { date: '', price: null }])} data-testid="spot-add-point">
          + Add point
        </Button>
        {empty ? (
          <span className="text-xs text-fg-muted" data-testid="spot-points-to-build">
            {empty} point{empty === 1 ? '' : 's'} to be built
          </span>
        ) : null}
      </div>
      {pasteOpen ? (
        <div className="mb-3 rounded-lg border border-line bg-surface-sunken p-3">
          <p className="mb-2 text-xs text-fg-muted">
            One <code>date, price</code> per line (tab or comma separated). A date alone, or an empty price, is a point to be built. A date already in the table is replaced.
          </p>
          <textarea value={text} onChange={e => setText(e.target.value)} rows={5} className={`${inputClass} font-mono text-xs`} aria-label="Pasted points" data-testid="spot-points-paste-text" />
          {parsed ? (
            <p className="mt-1 text-xs text-fg-muted">
              {parsed.rows.length} read{parsed.skipped.length ? `; lines not understood: ${parsed.skipped.join(', ')}` : ''}.
            </p>
          ) : null}
          <Button
            size="sm"
            variant="primary"
            className="mt-2"
            disabled={!parsed || parsed.rows.length === 0}
            data-testid="spot-points-paste-apply"
            onClick={() => {
              onChange(mergeDated(rows, parsed!.rows.map(r => ({ date: r.date, price: r.value }))));
              setText('');
              setPasteOpen(false);
            }}
          >
            Apply
          </Button>
        </div>
      ) : null}
      {rows.length > 0 ? (
        <div className="max-h-[420px] overflow-auto">
          <table className="w-full text-sm" aria-label="Forward points">
            <thead className="sticky top-0 bg-surface-raised">
              <tr className="text-left text-xs text-fg-muted">
                <th className="pb-2 font-medium">Date</th>
                <th className="pb-2 text-right font-medium">Price</th>
                <th className="pb-2 text-right font-medium">Built</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const note = notes.get(i);
                const b = built?.get(r.date);
                const tone = note ? 'bg-error-tint' : highlighted.has(r.date) ? 'bg-info-tint' : '';
                return (
                  <PointRow key={i} note={note}>
                    <tr className={`border-t border-line-subtle ${tone}`} data-testid={`spot-point-${i}`} data-highlighted={highlighted.has(r.date) ? 'yes' : 'no'}>
                      <td className="py-1 pr-2">
                        <input type="date" value={r.date} onChange={e => set(i, { date: e.target.value })} className={compactInputClass} aria-label={`point date ${i + 1}`} />
                      </td>
                      <td className="py-1 pr-2">
                        <NumberField size="sm" value={r.price} onChange={v => set(i, { price: v })} placeholder="to be built" aria-label={`point price ${i + 1}`} data-testid={`spot-point-price-${i}`} />
                      </td>
                      <td className="whitespace-nowrap py-1 pr-2 text-right font-mono text-xs" data-testid={`spot-point-built-${i}`}>
                        {b ? (
                          <>
                            <span className="text-fg">{fmt(b.price)}</span>{' '}
                            <span className="font-sans" style={{ color: SOURCE_STYLE[b.source as keyof typeof SOURCE_STYLE]?.color }}>
                              {b.source}
                            </span>
                          </>
                        ) : (
                          <span className="text-fg-muted">—</span>
                        )}
                      </td>
                      <td className="py-1 text-right">
                        <Button size="sm" variant="ghost" onClick={() => onChange(rows.filter((_, k) => k !== i))} aria-label={`Remove point ${i + 1}`}>
                          Remove
                        </Button>
                      </td>
                    </tr>
                  </PointRow>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

function PointRow({ note, children }: { note?: RowNote; children: React.ReactNode }) {
  return (
    <>
      {children}
      {note ? (
        <tr>
          <td colSpan={4} className={`pb-2 text-xs ${TONE_TEXT[note.tone]}`} role="alert" data-testid="spot-point-note">
            {note.text}
          </td>
        </tr>
      ) : null}
    </>
  );
}

function SpotFields({ form, onChange }: { form: SpotPriceForm; onChange: Update }) {
  const set = (patch: Partial<SpotPriceForm>) => onChange(f => ({ ...f, ...patch }));
  const [holidayText, setHolidayText] = useState(form.holidays.join('\n'));
  const holidayParse = parseHolidays(holidayText);
  const curves = useRateCurves();
  const needsBuild = spotNeedsBuild(form);
  const blocker = spotBlocker(form);
  const body = useMemo(() => (needsBuild && !blocker ? spotBodyFromForm(form) : null), [form, needsBuild, blocker]);
  const key = useMemo(() => (body ? stableStringify(body) : ''), [body]);
  const build = useLiveBuildWith(body, form.id ? `${form.id}|${key}` : key, spotRunner(form.id));
  const spots = useStoredSpotPrices();
  const spotName = useMemo(() => {
    const byId = new Map(spots.rows.map(x => [x.id, x.name]));
    return (ref: string) => byId.get(ref) ?? (ref === form.id ? form.name || 'this spot price' : undefined);
  }, [spots.rows, form.id, form.name]);
  const baseSpot = form.basis.enabled ? spots.rows.find(x => x.id === form.basis.baseSpotId) : undefined;
  const targets = useMemo(() => spotRefusalTargets(build.refusal, { ...form, spotName }), [build.refusal, form, spotName]);
  const fresh = build.result && !build.stale ? build.result : null;
  const built = useMemo(() => (fresh ? new Map((fresh.report.points ?? []).map(p => [p.date, { price: p.price, source: p.source }])) : null), [fresh]);
  const averageStates = useMemo(() => {
    const m = new Map<number, AverageRowState>(targets.averageStates);
    if (fresh) (fresh.report.average_quotes ?? []).forEach((q, i) => m.set(i, { ...(m.get(i) ?? {}), report: { ...q, weights: null } }));
    return m;
  }, [targets.averageStates, fresh]);
  const [usedNotice, setUsedNotice] = useState<string | null>(null);
  const useBuilt = useCallback(() => {
    if (!fresh) return;
    const { filled } = withBuiltPoints(form, fresh);
    onChange(f => withBuiltPoints(f, fresh).form);
    setUsedNotice(`Built prices copied into the points${filled ? ` (${filled} filled)` : ''}. Save to keep them; the average quotes stay and reprice as redundant.`);
  }, [fresh, form, onChange]);

  return (
    <div className="grid gap-6 xl:grid-cols-2">
      <div className="space-y-6">
        <Card title="Spot price">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Currency" htmlFor="sp-currency" required hint="A label: no conversion is done.">
              <input id="sp-currency" list="sp-currencies" value={form.currency} onChange={e => set({ currency: e.target.value.toUpperCase() })} className={inputClass} data-testid="sp-currency" />
              <datalist id="sp-currencies">
                {CURRENCIES.map(c => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </Field>
            <Field label="Unit" htmlFor="sp-unit">
              <input id="sp-unit" value={form.unit} onChange={e => set({ unit: e.target.value })} className={inputClass} data-testid="sp-unit" />
            </Field>
            <Field label="As-of date" htmlFor="sp-asof" required hint="The date the forward prices are for.">
              <input id="sp-asof" type="date" value={form.as_of_date} onChange={e => set({ as_of_date: e.target.value })} className={inputClass} data-testid="sp-asof" />
            </Field>
            <Field label="Pricing calendar" htmlFor="sp-calendar" required>
              <select id="sp-calendar" value={form.pricingCalendar} onChange={e => set({ pricingCalendar: e.target.value })} className={inputClass}>
                {calendarOptions(form.pricingCalendar).map(c => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </Field>
            <Field label="Interpolation" htmlFor="sp-interp" hint="How the points are read between dates (also by the average quotes and the fill).">
              <select id="sp-interp" value={form.interpolation} onChange={e => set({ interpolation: e.target.value as SpotInterpolation })} className={inputClass} data-testid="sp-interpolation">
                {SPOT_INTERPOLATIONS.map(i => (
                  <option key={i}>{i}</option>
                ))}
              </select>
            </Field>
            <Field label="Beyond the points" htmlFor="sp-extrap">
              <label className="flex h-[38px] items-center gap-2 text-sm text-fg-secondary">
                <input id="sp-extrap" type="checkbox" checked={form.extrapolateFlat} onChange={e => set({ extrapolateFlat: e.target.checked })} data-testid="sp-extrapolate" />
                Hold the nearest point flat
              </label>
            </Field>
            <Field
              label="Own holidays"
              htmlFor="sp-holidays"
              className="sm:col-span-3"
              hint={`${form.holidays.length} non-pricing day${form.holidays.length === 1 ? '' : 's'} on top of the calendar.`}
              error={holidayParse.invalid.length ? `Not a date: ${holidayParse.invalid.slice(0, 3).join(', ')}` : null}
            >
              <textarea
                id="sp-holidays"
                rows={2}
                value={holidayText}
                onChange={e => {
                  setHolidayText(e.target.value);
                  const p = parseHolidays(e.target.value);
                  if (p.invalid.length === 0) set({ holidays: p.dates });
                }}
                className={`${inputClass} font-mono text-xs`}
              />
            </Field>
          </div>
        </Card>
        <Card title="Forward points" description="The forward price for each date; leave a price empty to have it built from the average quotes.">
          <PointsTable form={form} onChange={points => set({ points })} built={built} notes={targets.pointNotes} highlighted={targets.highlightedDates} />
        </Card>
        <SpotBasisCard
          form={form}
          onChange={update => onChange(f => ({ ...f, basis: update(f.basis) }))}
          spots={spots}
          notes={targets.basisNotes}
          message={targets.basisMessage}
          clashes={spotBasisClashes(form)}
        />
        <Card title="Average quotes" description="Fixed prices of average swaps on the spot, solved together with the point prices. The spot's interpolation reads the points: no nearby or roll.">
          <AverageQuotes
            rows={form.averages}
            onChange={update => onChange(f => ({ ...f, averages: update(f.averages) }))}
            states={averageStates}
            currency={form.currency}
            curves={curves}
            asOf={form.as_of_date}
            onSetPrice={(i, price) => onChange(f => ({ ...f, averages: f.averages.map((a, k) => (k === i ? { ...a, price, quoteId: undefined } : a)) }))}
            spot
            basis={form.basis.enabled ? { baseName: baseSpot?.name } : null}
          />
        </Card>
        <Card title="Build settings">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Rule" htmlFor="sp-rule" hint="Needed when the quotes leave points open." error={targets.ruleField ? targets.lead : null}>
              <select id="sp-rule" value={form.rule} onChange={e => set({ rule: e.target.value as SpotPriceForm['rule'] })} className={inputClass} data-testid="sp-rule">
                <option value="">None</option>
                {BUILD_RULES.map(r => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </Field>
            <p className="text-xs text-fg-muted sm:col-span-2 sm:self-center">
              Smooth compares the points by slope on the date axis (unevenly spaced points are fine). The interpolation and the flat setting above are the spot&apos;s own.
            </p>
          </div>
        </Card>
        <details className="rounded-xl border border-line bg-surface-raised p-5">
          <summary className="cursor-pointer select-none text-sm font-semibold text-fg">
            Fixings <span className="font-normal text-fg-muted">({form.fixings.length}: past assessments, read for pricing days before the as-of)</span>
          </summary>
          <div className="mt-4">
            <DatedTable label="fixing" valueLabel="Value" rows={form.fixings} onChange={rows => set({ fixings: rows })} testId="spot-fixings" />
          </div>
        </details>
      </div>
      <div className="space-y-6 xl:sticky xl:top-4 xl:self-start">
        {needsBuild ? (
          <SpotBuildPanel
            form={form}
            build={build}
            blocker={blocker}
            topRefusal={targets.top}
            lead={targets.lead}
            onRule={rule => set({ rule })}
            onUseBuilt={useBuilt}
            usedNotice={usedNotice}
            onDismissNotice={() => setUsedNotice(null)}
            spotName={spotName}
            baseSpot={baseSpot}
          />
        ) : (
          <Card title="Points" className="h-fit">
            {usedNotice ? (
              <p className="mb-2 text-xs text-ok" data-testid="spot-used-built">
                {usedNotice}
              </p>
            ) : null}
            <SpotChart form={form} />
            <p className="mt-2 text-xs text-fg-muted" data-testid="spot-nothing-to-build">
              Every point has a price and there is no average quote: nothing to build. Leave a price empty, or add an average quote, to build points.
            </p>
          </Card>
        )}
      </div>
    </div>
  );
}

function SpotBuildPanel({
  form,
  build,
  blocker,
  topRefusal,
  lead,
  onRule,
  onUseBuilt,
  usedNotice,
  onDismissNotice,
  spotName,
  baseSpot,
}: {
  form: SpotPriceForm;
  build: LiveBuildState<SpotBuildResponse>;
  blocker: string | null;
  topRefusal: boolean;
  lead: string | null;
  onRule: (rule: 'Flat' | 'Smooth') => void;
  onUseBuilt: () => void;
  usedNotice: string | null;
  onDismissNotice: () => void;
  spotName?: (ref: string) => string | undefined;
  /** The stored base spot price (basis spots), drawn when the build does not return it. */
  baseSpot?: { name: string; interpolation: string; extrapolate_flat: boolean; points: Array<{ date: string; price?: number | null }> };
}) {
  const r = build.refusal;
  const state = buildStateLine(build, !!blocker);
  const chartResult = build.result ?? build.ruleOptions?.find(o => o.result)?.result ?? null;
  const fresh = build.result && !build.stale ? build.result : null;
  const priceUnit = [form.currency, form.unit ? `/${form.unit}` : ''].join('').trim();
  const revision = `spot-build-${form.id ?? 'draft'}`;
  const curveReport = useMemo(() => (build.result ? spotReportAsCurveReport(build.result.report) : null), [build.result]);
  const toFill = form.points.filter(p => p.price === null).length;
  return (
    <Card
      title="Built points"
      actions={
        <span className={`text-xs ${state.tone}`} data-testid="build-state" data-state={state.state} aria-live="polite">
          {state.text}
        </span>
      }
    >
      <p className="mb-3 text-xs text-fg-muted">Built on every change; nothing is saved by a build.</p>
      {blocker ? (
        <p className="mb-3 rounded-lg border border-line bg-surface-sunken px-3 py-2 text-xs text-fg-secondary" data-testid="build-blocker">
          Not built yet: {blocker}
        </p>
      ) : null}
      {r ? (
        <div role="alert" className="mb-3 rounded-lg border border-error-line bg-error-tint px-3 py-2 text-sm text-error" data-testid="build-refusal" data-reason={r.reason}>
          <p className="font-medium" data-testid="build-refusal-lead">
            {lead ?? r.message}
          </p>
          {!topRefusal && r.reason !== 'RuleRequired' ? <p className="mt-1 text-xs text-fg-muted">Shown on the {r.reason === 'QuoteConflict' ? 'quote' : 'point or quote'} it is about.</p> : null}
          <p className="mt-1 text-[11px] text-fg-muted" data-testid="build-refusal-engine">
            Engine message: {r.message}
          </p>
        </div>
      ) : build.error ? (
        <ErrorBanner error={build.error} title="Build failed" />
      ) : null}
      {r?.reason === 'RuleRequired' ? <SpotRuleChoice refusal={r} build={build} onRule={onRule} /> : null}
      {build.stale && build.result ? (
        <p className="mb-2 text-xs text-warn" data-testid="build-stale">
          Stale: the last good build is shown dimmed; the current inputs were not built.
        </p>
      ) : null}
      {usedNotice ? (
        <p className="mb-2 text-xs text-ok" data-testid="spot-used-built">
          {usedNotice}{' '}
          <button type="button" className="underline" onClick={onDismissNotice}>
            Dismiss
          </button>
        </p>
      ) : null}
      <div className="min-h-[340px]">
        {chartResult ? (
          <SpotBuildChart
            result={chartResult}
            averages={form.averages}
            stale={build.result ? build.stale : false}
            ruleOptions={build.ruleOptions}
            revision={revision}
            interpolation={form.interpolation}
            extrapolateFlat={form.extrapolateFlat}
            asOf={form.as_of_date}
            priceUnit={priceUnit}
            base={baseLine(chartResult, baseSpot, form.basis.enabled)}
          />
        ) : (
          <div className="flex h-[340px] items-center justify-center rounded-lg border border-dashed border-line-strong text-sm text-fg-muted">{build.building ? 'Building…' : 'The built points appear here.'}</div>
        )}
      </div>
      {fresh ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="primary"
            onClick={onUseBuilt}
            disabled={toFill === 0 || form.basis.enabled}
            data-testid="use-built-points"
            title="Copy every built price into the points table (the draft); save to keep them."
          >
            Use built points
          </Button>
          <span className="text-xs text-fg-muted" data-testid="use-built-note">
            {form.basis.enabled
              ? 'A basis spot keeps its basis quotes: a swap builds it with its base in the same call, so nothing needs copying.'
              : toFill
                ? `Fills the ${toFill} empty point${toFill === 1 ? '' : 's'} with the built prices, so a swap can read them.`
                : 'Every point already has a price.'}
          </span>
        </div>
      ) : null}
      {curveReport ? (
        <div className="mt-4">
          <BuildReport
            report={curveReport}
            averages={form.averages}
            stale={build.stale}
            revision={revision}
            noun="point"
            baseName={baseSpot?.name}
            ownId={form.id}
            curveName={spotName}
            bases={spotBasesOf(build.result).map(b => ({ commodity_curve_id: b.commodity_spot_price_id, name: b.name }))}
            basisInputs={form.basis.enabled ? form.basis.quotes.map(q => q.date) : undefined}
          />
        </div>
      ) : null}
    </Card>
  );
}

/** The base spot drawn under a basis spot's build: the base built in the same call when returned, else the stored base. */
function baseLine(
  result: SpotBuildResponse,
  stored: { name: string; interpolation: string; extrapolate_flat: boolean; points: Array<{ date: string; price?: number | null }> } | undefined,
  enabled: boolean,
): { name: string; interpolation: SpotInterpolation; extrapolateFlat: boolean; points: Array<{ date: string; price: number }> } | null {
  if (!enabled) return null;
  const built = spotBasesOf(result)[0];
  const spot = built?.spot;
  const src = spot ? { name: built.name ?? spot.id, interpolation: spot.interpolation, extrapolate_flat: !!spot.extrapolate_flat, points: spot.points } : stored;
  if (!src) return null;
  const points = src.points.filter((p): p is { date: string; price: number } => typeof p.price === 'number');
  if (points.length === 0) return null;
  const interp = (['Linear', 'BackwardFlat', 'ForwardFlat'] as const).find(i => i === src.interpolation) ?? 'Linear';
  return { name: src.name, interpolation: interp, extrapolateFlat: src.extrapolate_flat, points };
}

function SpotRuleChoice({ refusal, build, onRule }: { refusal: BuildRefusal; build: LiveBuildState<SpotBuildResponse>; onRule: (rule: 'Flat' | 'Smooth') => void }) {
  const dates = refusalDates(refusal);
  return (
    <div className="mb-3 rounded-lg border border-warn-line bg-warn-tint p-3 text-sm" data-testid="rule-choice">
      <p className="text-warn">
        Not determined by the quotes: {dates.length ? listWords(dates) : '—'}. Choose how to set them; both are drawn on the chart.
      </p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {(build.ruleOptions ?? []).map(o => (
          <div key={o.rule} className="rounded-md border border-line bg-surface-raised p-2" data-testid={`rule-option-${o.rule}`}>
            <p className="text-xs font-medium text-fg">{o.rule === 'Flat' ? 'Flat: points read by the same quotes share one price' : 'Smooth: the least-curved points (by slope on the date axis) that reprice every quote'}</p>
            {o.result ? (
              <p className="mt-1 text-xs text-fg-muted">
                {reportSentence(spotReportAsCurveReport(o.result.report), 'point')}. <FragilityBadge value={o.result.report.max_sensitivity} />
              </p>
            ) : (
              <p className="mt-1 text-xs text-error">{o.refusal?.message ?? o.error?.message ?? 'Not built.'}</p>
            )}
            <Button size="sm" variant="primary" className="mt-2" disabled={!o.result} onClick={() => onRule(o.rule)} data-testid={`use-rule-${o.rule}`}>
              Use {o.rule}
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}
