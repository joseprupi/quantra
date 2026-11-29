// Commodity curve editor: a futures contract (months with last trade dates,
// past fixings), today's quotes (month prices, average-price quotes) and the
// build settings. Every valid edit is built live on the engine (nothing is
// stored by a build); the chart shows how each month was obtained and the
// report how well the quotes determine the strip.
import { useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { EntityEditorShell, stableStringify, useEntityEditor } from '../../../components/entity';
import Button from '../../../components/ui/Button';
import NumberField from '../../../components/ui/NumberField';
import { Card, Field, compactInputClass, inputClass } from '../../../components/ui/Field';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import { downloadJson, slugFileName } from '../../../lib/download';
import { CURRENCIES } from '../../../lib/types';
import {
  BUILD_RULES,
  COMMODITY_CURVES_PATH,
  CURVE_INTERPOLATIONS,
  type BuildRefusal,
} from '../../../lib/api/commodities';
import { commodityCurveAdapter, dependentNames } from './adapters';
import AverageQuotes, { type AverageRowState } from './AverageQuotes';
import BuildReport, { FragilityBadge, reportSentence } from './BuildReport';
import { CurveChart } from './CurveChart';
import { calendarOptions } from './conventions';
import { basisPriceClashes, buildBlocker, curveBodyFromForm, isLinked, parseHolidays, type CommodityCurveForm } from './curveForm';
import BasisCard, { useStoredCommodityCurves } from './BasisCard';
import QuoteSheet from './QuoteSheet';
import { useRateCurves } from './RateCurvePicker';
import { buildStateLine, useLiveBuild, type LiveBuildState } from './useLiveBuild';
import { useCommoditySeries } from './useCommoditySeries';
import { linkMaps, type LinkContext } from './links';
import { BASIS_REASONS, listWords, monthName, refusalTargets } from './refusal';

type Update = (update: (f: CommodityCurveForm) => CommodityCurveForm) => void;

export default function CommodityCurveEditor() {
  const { id } = useParams();
  const editor = useEntityEditor(commodityCurveAdapter, id);
  return (
    <EntityEditorShell<CommodityCurveForm>
      editor={editor}
      listLabel="Commodity curves"
      kindLabel="Commodity curve"
      subtitle="Futures month prices built from a quote sheet and average-price quotes"
      width="full"
      history={{ entityPath: COMMODITY_CURVES_PATH, restoreKeys: ['name', 'currency', 'unit', 'as_of_date', 'contract', 'average_quotes', 'rule', 'interpolation', 'extrapolate_flat', 'basis'] }}
      onExport={f => downloadJson(slugFileName(f.name || f.contractId || 'commodity-curve'), [curveBodyFromForm(f)])}
      dependants={f => dependentNames(COMMODITY_CURVES_PATH, f.id)}
      namePlaceholder="Name, e.g. Crude futures 13 Nov"
    >
      {draft => <CurveFields key={editor.revision} form={draft} onChange={editor.setDraft} />}
    </EntityEditorShell>
  );
}

function CurveFields({ form, onChange }: { form: CommodityCurveForm; onChange: Update }) {
  const set = (patch: Partial<CommodityCurveForm>) => onChange(f => ({ ...f, ...patch }));
  const curves = useRateCurves();
  const blocker = buildBlocker(form);
  const body = useMemo(() => (blocker ? null : curveBodyFromForm(form)), [form, blocker]);
  const key = useMemo(() => (body ? stableStringify(body) : ''), [body]);
  const build = useLiveBuild(body, key, form.id);
  const stored = useStoredCommodityCurves();
  const curveName = useMemo(() => {
    const byId = new Map(stored.rows.map(c => [c.id, c.name]));
    return (ref: string) => byId.get(ref) ?? (ref === form.id ? form.name || 'this curve' : ref);
  }, [stored.rows, form.id, form.name]);
  const baseName = form.basis.enabled ? stored.rows.find(c => c.id === form.basis.baseCurveId)?.name : undefined;
  const targets = useMemo(() => refusalTargets(build.refusal, { ...form, curveName }), [build.refusal, form, curveName]);
  const [holidayText, setHolidayText] = useState(form.holidays.join('\n'));
  const holidayParse = parseHolidays(holidayText);

  const averageStates = useMemo(() => {
    const m = new Map<number, AverageRowState>(targets.averageStates);
    if (build.result && !build.stale) {
      (build.result.report.average_quotes ?? []).forEach((q, i) => m.set(i, { ...(m.get(i) ?? {}), report: q }));
    }
    return m;
  }, [targets.averageStates, build.result, build.stale]);

  const revision = `commodity-curve-${form.id ?? 'draft'}`;
  const series = useCommoditySeries(form.as_of_date, form.currency, form.contractId);
  const links: LinkContext = useMemo(
    () => ({ series, currency: form.currency, contract: form.contractId, ...linkMaps(build.result && !build.stale ? build.result.resolved_quotes : null, build.missing) }),
    [series, form.currency, form.contractId, build.result, build.stale, build.missing],
  );

  return (
    <div className="grid gap-6 xl:grid-cols-2">
      <div className="space-y-6">
        <Card title="Contract">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Currency" htmlFor="cc-currency" required hint="A label: no conversion is done.">
              <input id="cc-currency" list="cc-currencies" value={form.currency} onChange={e => set({ currency: e.target.value.toUpperCase() })} className={inputClass} data-testid="cc-currency" />
              <datalist id="cc-currencies">
                {CURRENCIES.map(c => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </Field>
            <Field label="Unit" htmlFor="cc-unit" hint="A label, e.g. bbl, MMBtu, t.">
              <input id="cc-unit" value={form.unit} onChange={e => set({ unit: e.target.value })} className={inputClass} data-testid="cc-unit" />
            </Field>
            <Field label="As-of date" htmlFor="cc-asof" required hint="The date the quotes are for.">
              <input id="cc-asof" type="date" value={form.as_of_date} onChange={e => set({ as_of_date: e.target.value })} className={inputClass} data-testid="cc-asof" />
            </Field>
            <Field label="Contract id" htmlFor="cc-contract" required hint="The contract code swaps refer to.">
              <input id="cc-contract" value={form.contractId} onChange={e => set({ contractId: e.target.value })} className={`${inputClass} font-mono`} placeholder="e.g. SYN_CL" data-testid="cc-contract" />
            </Field>
            <Field label="Pricing calendar" htmlFor="cc-calendar" required>
              <select id="cc-calendar" value={form.pricingCalendar} onChange={e => set({ pricingCalendar: e.target.value })} className={inputClass} data-testid="cc-calendar">
                {calendarOptions(form.pricingCalendar).map(c => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </Field>
            <Field
              label="Own holidays"
              htmlFor="cc-holidays"
              hint={holidayParse.invalid.length ? undefined : `${form.holidays.length} non-pricing day${form.holidays.length === 1 ? '' : 's'} on top of the calendar.`}
              error={holidayParse.invalid.length ? `Not a date: ${holidayParse.invalid.slice(0, 3).join(', ')}` : null}
            >
              <textarea
                id="cc-holidays"
                rows={2}
                value={holidayText}
                onChange={e => {
                  setHolidayText(e.target.value);
                  const parsed = parseHolidays(e.target.value);
                  if (parsed.invalid.length === 0) set({ holidays: parsed.dates });
                }}
                className={`${inputClass} font-mono text-xs`}
                placeholder="2026-11-26, 2026-12-25"
              />
            </Field>
          </div>
        </Card>

        <Card title="Quote sheet" description="One row per contract month: today's futures price, or empty to have it built.">
          <QuoteSheet
            months={form.months}
            asOf={form.as_of_date}
            pricingCalendar={form.pricingCalendar}
            holidays={form.holidays}
            onChange={update => onChange(f => ({ ...f, months: update(f.months) }))}
            notes={targets.monthNotes}
            highlighted={targets.highlightedMonths}
            links={links}
            averages={form.averages}
            onAveragesChange={update => onChange(f => ({ ...f, averages: update(f.averages) }))}
          />
        </Card>

        <BasisCard
          form={form}
          onChange={update => onChange(f => ({ ...f, basis: update(f.basis) }))}
          curves={stored}
          notes={targets.basisNotes}
          message={targets.basisMessage}
          clashes={basisPriceClashes(form)}
        />

        <Card title="Average quotes" description="Fixed prices of average swaps on the contract, solved together with the month prices.">
          <AverageQuotes
            rows={form.averages}
            onChange={update => onChange(f => ({ ...f, averages: update(f.averages) }))}
            states={averageStates}
            currency={form.currency}
            curves={curves}
            asOf={form.as_of_date}
            onSetPrice={(i, price) => onChange(f => ({ ...f, averages: f.averages.map((a, k) => (k === i ? { ...a, price, quoteId: undefined } : a)) }))}
            links={links}
            basis={form.basis.enabled ? { baseName } : null}
          />
        </Card>

        <FixingsCard form={form} onChange={onChange} />

        <Card title="Build settings">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field
              label="Rule"
              htmlFor="cc-rule"
              hint="Needed when the quotes leave months open."
              error={targets.settingsField === 'rule' ? targets.lead : null}
            >
              <select id="cc-rule" value={form.rule} onChange={e => set({ rule: e.target.value as CommodityCurveForm['rule'] })} className={inputClass} data-testid="cc-rule">
                <option value="">None</option>
                {BUILD_RULES.map(r => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </Field>
            <Field
              label="Interpolation"
              htmlFor="cc-interp"
              hint="Fills live months no quote touches."
              error={targets.settingsField === 'interpolation' ? targets.lead : null}
            >
              <select id="cc-interp" value={form.interpolation} onChange={e => set({ interpolation: e.target.value })} className={inputClass} data-testid="cc-interpolation">
                <option value="">None</option>
                {CURVE_INTERPOLATIONS.map(r => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Beyond the quotes" htmlFor="cc-extrap" error={targets.settingsField === 'extrapolate_flat' ? targets.lead : null}>
              <label className="flex h-[38px] items-center gap-2 text-sm text-fg-secondary">
                <input id="cc-extrap" type="checkbox" checked={form.extrapolateFlat} onChange={e => set({ extrapolateFlat: e.target.checked })} data-testid="cc-extrapolate" />
                Hold the nearest quote flat
              </label>
            </Field>
          </div>
        </Card>
      </div>

      <div className="space-y-6 xl:sticky xl:top-4 xl:self-start">
        <BuildPanel form={form} build={build} blocker={blocker} revision={revision} topRefusal={targets.top} lead={targets.lead} onRule={rule => set({ rule })} baseName={baseName} curveName={curveName} />
      </div>
    </div>
  );
}

function BuildPanel({
  form,
  build,
  blocker,
  revision,
  topRefusal,
  lead,
  onRule,
  baseName,
  curveName,
}: {
  form: CommodityCurveForm;
  build: LiveBuildState;
  blocker: string | null;
  revision: string;
  topRefusal: boolean;
  lead: string | null;
  onRule: (rule: 'Flat' | 'Smooth') => void;
  baseName?: string;
  curveName?: (ref: string) => string;
}) {
  const r = build.refusal;
  const buildState = buildStateLine(build, !!blocker);
  const linkedCount = form.months.filter(isLinked).length + form.averages.filter(isLinked).length;
  const readCount = build.result && !build.stale ? (build.result.resolved_quotes ?? []).length : 0;
  const chartResult = build.result ?? build.ruleOptions?.find(o => o.result)?.result ?? null;
  const chartStale = build.result ? build.stale : false;
  return (
    <Card
      title="Built curve"
      actions={
        <span className="flex items-center gap-2">
          {linkedCount > 0 ? (
            <Button size="sm" variant="ghost" onClick={build.refresh} disabled={build.building || !!blocker} title="Build again, reading the linked series from market data" data-testid="reread-market-data">
              Read market data again
            </Button>
          ) : null}
          <span className={`text-xs ${buildState.tone}`} data-testid="build-state" data-state={buildState.state} aria-live="polite">
            {buildState.text}
          </span>
        </span>
      }
    >
      <p className="mb-3 text-xs text-fg-muted">
        Built on every change; nothing is saved by a build.
        {linkedCount > 0 ? (
          <span data-testid="linked-summary">
            {' '}
            {linkedCount} price{linkedCount === 1 ? '' : 's'} linked to market data, read at {form.as_of_date}
            {readCount ? ` (${readCount} read in this build)` : ''}.
          </span>
        ) : null}
      </p>
      {blocker ? (
        <p className="mb-3 rounded-lg border border-line bg-surface-sunken px-3 py-2 text-xs text-fg-secondary" data-testid="build-blocker">
          Not built yet: {blocker}
        </p>
      ) : null}
      {r ? (
        <div role="alert" className="mb-3 rounded-lg border border-error-line bg-error-tint px-3 py-2 text-sm text-error" data-testid="build-refusal" data-reason={r.reason}>
          <p className="font-medium" data-testid="build-refusal-lead">{lead ?? r.message}</p>
          {!topRefusal && r.reason !== 'RuleRequired' ? (
            <p className="mt-1 text-xs text-fg-muted">Shown on the {r.reason === 'QuoteConflict' ? 'quote' : r.field?.startsWith('basis') || BASIS_REASONS.has(r.reason) ? 'basis card' : 'row or setting'} it is about.</p>
          ) : null}
          <p className="mt-1 text-[11px] text-fg-muted" data-testid="build-refusal-engine">Engine message: {r.message}</p>
        </div>
      ) : null}
      {build.error && build.missing ? (
        <div role="alert" className="mb-3 rounded-lg border border-error-line bg-error-tint px-3 py-2 text-sm text-error" data-testid="build-missing-quotes">
          <p className="font-medium">
            {build.missing.length} linked price{build.missing.length === 1 ? ' has' : 's have'} no usable value in market data at {form.as_of_date}; shown on the row
            {build.missing.length === 1 ? '' : 's'}. Add the value in the Quote Book, or type the price instead.
          </p>
          <p className="mt-1 text-[11px] text-fg-muted">{build.error.message}</p>
          {build.error.requestId ? <p className="mt-0.5 font-mono text-[11px] text-fg-muted">Request id {build.error.requestId}</p> : null}
        </div>
      ) : build.error ? (
        <ErrorBanner error={build.error} title="Build failed" />
      ) : null}
      {r?.reason === 'RuleRequired' ? <RuleChoice refusal={r} build={build} onRule={onRule} /> : null}
      {build.stale && build.result ? (
        <p className="mb-2 text-xs text-warn" data-testid="build-stale">
          Stale: the last good build is shown dimmed; the current inputs were not built.
        </p>
      ) : null}
      <div className="min-h-[340px]">
        {chartResult ? (
          <CurveChart
            result={chartResult}
            averages={form.averages}
            stale={chartStale}
            ruleOptions={build.ruleOptions}
            revision={revision}
            unit={form.unit}
            currency={form.currency}
            baseName={baseName}
          />
        ) : (
          <div className="flex h-[340px] items-center justify-center rounded-lg border border-dashed border-line-strong text-sm text-fg-muted">
            {build.building ? 'Building…' : 'The built strip appears here.'}
          </div>
        )}
      </div>
      {build.result ? (
        <div className="mt-4">
          <BuildReport report={build.result.report} averages={form.averages} stale={build.stale} revision={revision} baseName={baseName} ownId={form.id} curveName={curveName} bases={build.result.bases ?? []} basisInputs={form.basis.enabled ? form.basis.quotes.map(q => q.month) : undefined} />
        </div>
      ) : null}
    </Card>
  );
}

function RuleChoice({ refusal, build, onRule }: { refusal: BuildRefusal; build: LiveBuildState; onRule: (rule: 'Flat' | 'Smooth') => void }) {
  return (
    <div className="mb-3 rounded-lg border border-warn-line bg-warn-tint p-3 text-sm" data-testid="rule-choice">
      <p className="text-warn">
        Not determined by the quotes: {monthsWords(refusal.months) || '—'}. Choose how to set them; both are drawn on the chart.
      </p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {(build.ruleOptions ?? []).map(o => (
          <div key={o.rule} className="rounded-md border border-line bg-surface-raised p-2" data-testid={`rule-option-${o.rule}`}>
            <p className="text-xs font-medium text-fg">
              {o.rule === 'Flat' ? 'Flat: months read by the same quotes share one price' : 'Smooth: the least-curved strip that reprices every quote'}
            </p>
            {o.result ? (
              <p className="mt-1 text-xs text-fg-muted">
                {reportSentence(o.result.report)}. <FragilityBadge value={o.result.report.max_sensitivity} />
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

function FixingsCard({ form, onChange }: { form: CommodityCurveForm; onChange: Update }) {
  const setFix = (i: number, patch: Partial<CommodityCurveForm['fixings'][number]>) =>
    onChange(f => ({ ...f, fixings: f.fixings.map((x, k) => (k === i ? { ...x, ...patch } : x)) }));
  return (
    <details className="rounded-xl border border-line bg-surface-raised p-5" data-testid="fixings-section">
      <summary className="cursor-pointer select-none text-sm font-semibold text-fg">
        Fixings <span className="font-normal text-fg-muted">({form.fixings.length}: past daily settlements, read for pricing days before the as-of)</span>
      </summary>
      <div className="mt-4">
        <Button size="sm" onClick={() => onChange(f => ({ ...f, fixings: [...f.fixings, { month: f.months[0]?.month ?? '', date: '', value: 0 }] }))}>
          + Add fixing
        </Button>
        {form.fixings.length > 0 ? (
          <table className="mt-3 w-full text-sm" aria-label="Fixings">
            <thead>
              <tr className="text-left text-xs text-fg-muted">
                <th className="pb-2 font-medium">Contract month</th>
                <th className="pb-2 font-medium">Date</th>
                <th className="pb-2 text-right font-medium">Settlement</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {form.fixings.map((x, i) => (
                <tr key={i} className="border-t border-line-subtle">
                  <td className="py-1 pr-2">
                    <input value={x.month} onChange={e => setFix(i, { month: e.target.value })} className={`${compactInputClass} font-mono`} aria-label={`Fixing month ${i + 1}`} />
                  </td>
                  <td className="py-1 pr-2">
                    <input type="date" value={x.date} onChange={e => setFix(i, { date: e.target.value })} className={compactInputClass} aria-label={`Fixing date ${i + 1}`} />
                  </td>
                  <td className="py-1 pr-2">
                    <NumberField size="sm" value={x.value} onChange={v => v !== null && setFix(i, { value: v })} aria-label={`Fixing value ${i + 1}`} />
                  </td>
                  <td className="py-1 text-right">
                    <Button size="sm" variant="ghost" onClick={() => onChange(f => ({ ...f, fixings: f.fixings.filter((_, k) => k !== i) }))}>
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>
    </details>
  );
}


const monthsWords = (months: string[]) => listWords(months.map(monthName));
