// Step 2: implied forwards and dividend yields (POST /v1/calibrate-implied-forwards).
// Per expiry the engine's forward, implied dividend yield, implied funding
// spread, fit residuals and every dropped line with its reason; "Save
// dividend curve" stores the returned curve (one POST /v1/curves).
import { Fragment, useEffect, useState } from 'react';
import { formStyles } from '../../../../components/ui/formStyles';
import type { ApiErrorEnvelope } from '../../../../lib/api/types';
import { refreshCurves } from '../../../../lib/storage/curves';
import { buildForwardsRequest, calibrateForwards, saveDividendCurve, type MarketSelection } from './equityVolApi';
import { droppedByReason, forwardsCounts } from './mapping';
import type { ForwardsResponse } from './types';
import { ErrorBox, RunButton, StepCard, fmt, pct, useLongCall } from './ui';

export default function ForwardsPanel({
  market,
  marketFields,
  result,
  onResult,
  savedCurveId,
  onSavedCurve,
}: {
  /** null until a sheet is loaded and a discounting curve picked. */
  market: (() => Promise<MarketSelection>) | null;
  marketFields: React.ReactNode;
  result: ForwardsResponse | null;
  onResult: (r: ForwardsResponse | null) => void;
  savedCurveId: string | null;
  onSavedCurve: (id: string) => void;
}) {
  const call = useLongCall();
  const [error, setError] = useState<ApiErrorEnvelope | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [curveName, setCurveName] = useState('');
  useEffect(() => setCurveName(result?.dividend_curve?.name ?? ''), [result]);

  const run = async () => {
    if (!market) return;
    setError(null);
    setMessage(null);
    try {
      const body = buildForwardsRequest(await market());
      const res = await call.run((signal) => calibrateForwards(body, signal));
      if (!res.ok) {
        setError(res.envelope);
        return;
      }
      onResult(res.data);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };

  const save = async () => {
    if (!result?.dividend_curve) return;
    setSaving(true);
    setError(null);
    const res = await saveDividendCurve({ ...result.dividend_curve, name: curveName.trim() || result.dividend_curve.name });
    setSaving(false);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    onSavedCurve(res.data.id);
    void refreshCurves();
  };

  const r = result?.result;
  const counts = r ? forwardsCounts(r.expiries) : null;

  return (
    <StepCard
      step="2a"
      title="Fit: forwards"
      subtitle="Put-call parity per expiry: the forward and discount factor the quotes imply, the dividend yield that reproduces the forward."
      requestId={result?.request_id}
      testId="eq-forwards"
    >
      {marketFields}
      <RunButton label="Fit forwards" running={call.running} elapsedMs={call.elapsedMs} onRun={() => void run()} onCancel={call.cancel} disabled={!market} testId="eq-run-forwards" />
      <ErrorBox envelope={error} message={message} />
      {r && counts && (
        <div className="space-y-2">
          <div className="text-xs text-fg-secondary" data-testid="eq-forwards-summary">
            {counts.usable} of {counts.total} expiries fitted · spot {fmt(r.spot, 2)} · as of {result!.inputs.as_of_date}
          </div>
          <div className="overflow-x-auto border border-line rounded-lg">
            <table className="w-full text-xs tabular-nums" data-testid="eq-forwards-table">
              <thead className="bg-surface text-fg-secondary">
                <tr>
                  {['Expiry', 'T (y)', 'Forward', 'Implied div. yield', 'Implied funding (bp)', 'DF implied', 'DF curve', 'Residual RMSE', 'Max |residual|', 'Used', 'Dropped'].map((h) => (
                    <th key={h} className="px-2 py-1.5 text-left font-medium">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {r.expiries.map((e) => (
                  <Fragment key={e.expiry}>
                    <tr className={`border-t border-line-subtle ${e.usable ? '' : 'bg-warn-tint text-warn'}`}>
                      <td className="px-2 py-1">{e.expiry}</td>
                      <td className="px-2 py-1">{fmt(e.time, 4)}</td>
                      <td className="px-2 py-1">{e.usable ? fmt(e.forward, 4) : <span className="text-warn">{e.dropped_reason ?? 'not fitted'}</span>}</td>
                      <td className="px-2 py-1">{pct(e.implied_dividend_yield, 3)}</td>
                      <td className="px-2 py-1">{fmt(e.implied_funding_bp, 2)}</td>
                      <td className="px-2 py-1">{fmt(e.implied_discount_factor, 6)}</td>
                      <td className="px-2 py-1">{fmt(e.curve_discount_factor, 6)}</td>
                      <td className="px-2 py-1">{fmt(e.fit_residual_rmse, 4)}</td>
                      <td className="px-2 py-1">{fmt(e.max_abs_residual, 4)}</td>
                      <td className="px-2 py-1">{e.quotes_used ?? '—'}</td>
                      <td className="px-2 py-1">
                        {(e.quotes_dropped ?? 0) > 0 ? (
                          <button type="button" className="underline text-fg-secondary" onClick={() => setOpen(open === e.expiry ? null : e.expiry)}>
                            {e.quotes_dropped}
                          </button>
                        ) : (e.quotes_dropped ?? '—')}
                      </td>
                    </tr>
                    {open === e.expiry && (
                      <tr className="bg-surface">
                        <td colSpan={11} className="px-3 py-2">
                          <ul className="space-y-0.5">
                            {droppedByReason(e).map((d) => (
                              <li key={d.reason}><b>{d.count}</b> × {d.reason}</li>
                            ))}
                          </ul>
                          <details className="mt-1">
                            <summary className="cursor-pointer text-fg-muted">Every dropped line</summary>
                            <div className="max-h-40 overflow-y-auto">
                              {(e.dropped ?? []).map((d, i) => (
                                <div key={i}>{d.strike !== undefined ? `K ${d.strike}: ` : ''}{d.reason}</div>
                              ))}
                            </div>
                          </details>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          {result!.dividend_curve && (
            <div className="flex items-center gap-3 text-xs">
              <button type="button" className={formStyles.secondaryButton} onClick={() => void save()} disabled={saving || !!savedCurveId} data-testid="eq-save-dividend">
                {savedCurveId ? 'Dividend curve saved' : saving ? 'Saving…' : 'Save dividend curve'}
              </button>
              <input
                className="text-xs border border-line-strong rounded px-2 py-1 w-80"
                value={curveName}
                onChange={(e) => setCurveName(e.target.value)}
                disabled={!!savedCurveId}
                aria-label="Dividend curve name"
                data-testid="eq-dividend-name"
              />
              {savedCurveId && <span className="font-mono text-[10px] text-fg-disabled" data-testid="eq-dividend-curve-id">{savedCurveId}</span>}
            </div>
          )}
        </div>
      )}
    </StepCard>
  );
}
