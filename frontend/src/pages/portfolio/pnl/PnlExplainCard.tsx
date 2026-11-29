// The explain of a report: the waterfall NPV A → legs → NPV B in the
// reporting currency (with the factor split when on), or in one trade
// currency (no factor split there, the per-currency totals); beside it the
// legs as a table that adds up (the cash settled between the dates is in the
// carry and leaves the positions: its own step), and with the factor split
// the factors (the market object, what changed, its P&L) and the cross term.
import { useMemo } from 'react';
import { Card } from '../../../components/ui/Field';
import {
  factorName,
  formatPnl,
  LEG_HELP,
  pnlOfSteps,
  stepLabel,
  waterfallSteps,
  type PnlFactor,
  type PnlReport,
} from '../../../lib/api/pnl';
import PnlWaterfall from './PnlWaterfall';

const INPUT = 'rounded-lg border border-line-strong bg-surface-sunken px-2.5 py-1.5 text-sm text-fg focus:border-accent focus:outline-none';
const CHANGE_LABEL: Record<string, string> = {
  changed: 'new version',
  added: 'only in B',
  removed: 'only in A',
  quotes_moved: 'quotes moved',
};

/** The currencies the waterfall can be drawn in: the reporting one (when it converts), then the trade currencies. */
export function waterfallCurrencies(r: PnlReport): string[] {
  const out: string[] = [];
  if (r.reporting_currency && r.waterfall && r.waterfall.length) out.push(r.reporting_currency);
  for (const c of Object.keys(r.totals?.by_currency ?? {}).sort()) if (!out.includes(c)) out.push(c);
  return out;
}

function FactorTable({ factors, crossTerm, missing, unit }: { factors: PnlFactor[]; crossTerm: number | null; missing: number; unit: string }) {
  return (
    <div className="mt-4">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-fg-muted">Market move by object</h3>
      <div className="overflow-x-auto rounded-lg border border-line">
        <table className="w-full text-sm" data-testid="pnl-factors">
          <thead>
            <tr className="border-b border-line bg-surface-sunken text-left text-xs font-semibold uppercase tracking-wide text-fg-muted">
              <th scope="col" className="px-3 py-2">Market object</th>
              <th scope="col" className="px-3 py-2">Change</th>
              <th scope="col" className="px-3 py-2 text-right">Version A → B</th>
              <th scope="col" className="px-3 py-2 text-right">Quotes moved</th>
              <th scope="col" className="px-3 py-2 text-right">P&L ({unit})</th>
            </tr>
          </thead>
          <tbody>
            {factors.map(f => (
              <tr key={f.key} className="border-b border-line-subtle last:border-0" data-testid="pnl-factor-row">
                <td className="px-3 py-2 text-fg">
                  {factorName(f)} <span className="text-[11px] text-fg-muted">{f.kind.replace(/_/g, ' ')}</span>
                </td>
                <td className="px-3 py-2 text-xs text-fg-secondary">{CHANGE_LABEL[f.change] ?? f.change}</td>
                <td className="px-3 py-2 text-right font-mono text-xs text-fg-secondary">
                  {f.version_a ?? '—'} → {f.version_b ?? '—'}
                </td>
                <td className="px-3 py-2 text-right tabular-nums text-fg-secondary">{(f.quotes_moved ?? 0).toLocaleString('en-US')}</td>
                <td className="px-3 py-2 text-right font-mono text-xs text-fg">{formatPnl(f.pnl)}</td>
              </tr>
            ))}
            <tr className="bg-surface-sunken/40" data-testid="pnl-factor-cross">
              <td className="px-3 py-2 text-fg-secondary" colSpan={4} title={LEG_HELP.cross_term}>
                Cross term (the objects together{missing ? `, and ${missing.toLocaleString('en-US')} lines that could not be revalued for one change` : ''})
              </td>
              <td className="px-3 py-2 text-right font-mono text-xs text-fg">{formatPnl(crossTerm)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function PnlExplainCard({ report, currency, onCurrency }: { report: PnlReport; currency: string | null; onCurrency: (c: string) => void }) {
  const choices = useMemo(() => waterfallCurrencies(report), [report]);
  const chosen = currency && choices.includes(currency) ? currency : (choices[0] ?? null);
  const steps = useMemo(() => (chosen ? waterfallSteps(report, chosen) : null), [report, chosen]);
  const isReporting = chosen !== null && chosen === report.reporting_currency && !!report.waterfall?.length;
  const factors = isReporting ? (report.explain?.factors ?? []) : [];
  const legRows = (steps ?? []).filter(s => s.step !== 'npv_a' && s.step !== 'npv_b');
  const npvA = steps?.[0]?.value ?? null;
  const npvB = steps?.[steps.length - 1]?.value ?? null;
  const move = npvA !== null && npvB !== null ? npvB - npvA : null;
  const legSum = legRows.reduce((s, x) => s + (x.value ?? 0), 0);
  // The P&L leaves out the unpriced leg (trades without a value in A or B) and the cash settled: they move the NPVs, they are not P&L.
  const pnl = pnlOfSteps(steps ?? []);
  const unpriced = legRows.find(x => x.step === 'unpriced')?.value ?? 0;
  const cashSettled = legRows.find(x => x.step === 'cash_settled')?.value ?? null;
  const cash = isReporting ? (report.explain?.cash ?? null) : chosen ? (report.totals?.by_currency?.[chosen]?.cash ?? null) : null;
  const cashUnknown = report.counts?.cash_not_available ?? 0;

  return (
    <Card
      title="Explain"
      description="NPV A to NPV B, leg by leg. Carry: snapshot A’s market at B’s date plus the cash settled in between; market: snapshot B’s market against it, on the trades common to both runs."
      actions={
        choices.length > 1 ? (
          <label className="flex items-center gap-2 text-xs text-fg-muted">
            Currency
            <select value={chosen ?? ''} onChange={e => onCurrency(e.target.value)} className={INPUT} data-testid="pnl-waterfall-currency">
              {choices.map(c => (
                <option key={c} value={c}>
                  {c}
                  {c === report.reporting_currency && isReporting ? ' (book)' : c === report.reporting_currency ? '' : ' (trades in it)'}
                </option>
              ))}
            </select>
          </label>
        ) : null
      }
    >
      {!chosen || !steps ? (
        <p className="text-sm text-fg-muted">No explain.</p>
      ) : (
        <>
          {!isReporting && report.reporting_currency ? (
            <p className="mb-2 text-xs text-fg-muted" data-testid="pnl-waterfall-ccy-note">
              The trades in {chosen}, in {chosen}
              {report.fx_missing ? ` (no rate to ${report.reporting_currency} in snapshot B)` : ''}
              {report.explain_by_factor ? '; the factor split is in the book currency only' : ''}.
            </p>
          ) : null}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
            <PnlWaterfall steps={steps} factors={factors} currency={chosen} revision={`${report.id}|${chosen}`} />
            <div className="overflow-x-auto rounded-lg border border-line self-start">
              <table className="w-full text-sm" data-testid="pnl-legs">
                <tbody>
                  <tr className="border-b border-line bg-surface-sunken/40">
                    <th scope="row" className="px-3 py-1.5 text-left font-medium text-fg-secondary">
                      NPV A
                    </th>
                    <td className="px-3 py-1.5 text-right font-mono text-xs text-fg">{formatPnl(npvA).replace(/^\+/, '')}</td>
                  </tr>
                  {legRows.map(s => (
                    <tr key={s.step} className="border-b border-line-subtle" data-testid="pnl-leg-row" data-step={s.step}>
                      <th scope="row" className="px-3 py-1.5 text-left font-normal text-fg-secondary" title={LEG_HELP[s.step]}>
                        {stepLabel(s.step, factors)}
                      </th>
                      <td className={`px-3 py-1.5 text-right font-mono text-xs ${(s.value ?? 0) < 0 ? 'text-error' : (s.value ?? 0) > 0 ? 'text-ok' : 'text-fg-muted'}`}>{formatPnl(s.value)}</td>
                    </tr>
                  ))}
                  <tr className="border-b border-line bg-surface-sunken/40">
                    <th scope="row" className="px-3 py-1.5 text-left font-medium text-fg-secondary">
                      NPV B
                    </th>
                    <td className="px-3 py-1.5 text-right font-mono text-xs text-fg">{formatPnl(npvB).replace(/^\+/, '')}</td>
                  </tr>
                  <tr className="border-b border-line-subtle">
                    <th scope="row" className="px-3 py-1.5 text-left font-semibold text-fg" title="The explained and trade-set legs: everything but the cash settled and the unpriced leg.">
                      P&L ({chosen})
                    </th>
                    <td className={`px-3 py-1.5 text-right font-mono text-xs font-semibold ${pnl < 0 ? 'text-error' : pnl > 0 ? 'text-ok' : 'text-fg'}`} data-testid="pnl-legs-pnl">
                      {formatPnl(pnl)}
                    </td>
                  </tr>
                  {cash !== null ? (
                    <tr className="border-b border-line-subtle" data-testid="pnl-legs-cash">
                      <th scope="row" className="px-3 py-1.5 pl-6 text-left font-normal text-fg-muted" title={LEG_HELP.cash}>
                        of which cash received (in the carry)
                      </th>
                      <td className="px-3 py-1.5 text-right font-mono text-xs text-fg-secondary">{formatPnl(cash)}</td>
                    </tr>
                  ) : null}
                  <tr>
                    <th scope="row" className="px-3 py-1.5 text-left font-normal text-fg-muted" title="NPV B − NPV A = the P&L − the cash settled + the unpriced leg">
                      NPV B − NPV A
                    </th>
                    <td
                      className="px-3 py-1.5 text-right font-mono text-xs text-fg-secondary"
                      data-testid="pnl-legs-total"
                      data-check={move === null ? '' : Math.abs(move - legSum) <= Math.max(1e-6, Math.abs(move) * 1e-9) ? 'adds-up' : 'off'}
                      title={unpriced || cashSettled ? `${formatPnl(pnl)} P&L${cashSettled ? ` ${formatPnl(cashSettled)} cash settled` : ''}${unpriced ? ` ${formatPnl(unpriced)} unpriced` : ''}` : undefined}
                    >
                      {formatPnl(move)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          {cashUnknown ? (
            <p className="mt-2 text-xs text-fg-muted" data-testid="pnl-cash-not-available">
              Cash not known for {cashUnknown.toLocaleString('en-US')} common {cashUnknown === 1 ? 'trade' : 'trades'} (CDS, inflation swaps and equity options report no flows): their
              carry leaves out what they settled.
            </p>
          ) : null}
          {report.explain_by_factor && (report.explain?.factors ?? []).length ? (
            <>
              <FactorTable
                factors={report.explain?.factors ?? []}
                crossTerm={report.explain?.cross_term ?? null}
                missing={report.explain?.factor_lines_missing ?? 0}
                unit={report.reporting_currency ?? 'book currency'}
              />
              {report.fx_missing ? (
                <p className="mt-2 text-xs text-warn">The factor amounts are in {report.reporting_currency}: without an FX rate for every trade currency they are not computed.</p>
              ) : null}
            </>
          ) : null}
          {report.explain_by_factor && !(report.explain?.factors ?? []).length ? (
            <p className="mt-3 text-xs text-fg-muted">Factor split: no market object changed between the snapshots.</p>
          ) : null}
        </>
      )}
    </Card>
  );
}
