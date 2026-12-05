// What a sensitivity run left out, with the reason in plain words: quotes
// that could not be bumped (each one listed, never a silent skip), trades
// without a sensitivity to some quotes, trades no curve bump affects, and
// trades not valued in the base valuation. The codes and the backend's own
// messages show only with "Show technical details".
import { Card } from '../../../../components/ui/Field';
import type { ErrorBucket } from '../../../../lib/api/runs';
import type { ScenarioRefusal } from '../../../../lib/api/sensitivities';
import { productLabel } from '../../../../lib/portfolio/products';
import { BucketReason, sortErrorBuckets } from '../RunErrorsTab';
import { ResultStatusChip } from '../resultUi';
import { TH } from './sensitivityUi';
import { plainReason } from '../../../../lib/portfolio/plainReasons';
import { useShowTechnicalDetails } from '../../../../lib/portfolio/technicalDetails';

function Reason({ code, message, technical, status }: { code: string; message?: string | null; technical: boolean; status?: string }) {
  return (
    <td className="max-w-xl px-3 py-2 text-sm text-fg" data-testid="reason">
      {plainReason(status === 'timed_out' ? 'timed_out' : code).text}
      {technical ? (
        <span className="mt-0.5 block font-mono text-[11px] text-fg-muted" data-testid="reason-code">
          {code}
          {message ? ` · ${message}` : ''}
        </span>
      ) : null}
    </td>
  );
}

export default function SensitivityRefusalsTab({
  scenarioRefusals,
  scenarioFailures = [],
  unsupported = {},
  tradeErrors,
  loading,
}: {
  scenarioRefusals: ScenarioRefusal[];
  /** Scenarios that could not re-price some trades, by code. */
  scenarioFailures?: Array<ScenarioRefusal & { trades: number }>;
  /** Priced trades a curve bump cannot reach, per product. */
  unsupported?: Record<string, number>;
  tradeErrors: ErrorBucket[];
  loading: boolean;
}) {
  const [technical] = useShowTechnicalDetails();
  if (loading)
    return (
      <p className="text-sm text-fg-muted" role="status">
        Loading…
      </p>
    );
  const scenarios = [...scenarioRefusals].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  const trades = sortErrorBuckets(tradeErrors);
  return (
    <div className="space-y-4" data-testid="sensitivity-refusals">
      <Card title="Quotes not bumped" description="These quotes could not be bumped, so the book has no sensitivity to them.">
        {scenarios.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="scenario-refusals-none">
            Every quote was bumped.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="w-full text-sm" data-testid="scenario-refusals">
              <thead>
                <tr className="border-b border-line bg-surface-sunken">
                  <th scope="col" className={`${TH} text-left`}>Reason</th>
                  <th scope="col" className={`${TH} text-right`}>Quotes</th>
                  <th scope="col" className={`${TH} text-left`}>Which</th>
                </tr>
              </thead>
              <tbody>
                {scenarios.map((r, i) => (
                  <tr key={`${r.code}:${i}`} className="border-b border-line-subtle last:border-0" data-testid="scenario-refusal-row" data-code={r.code}>
                    <Reason code={r.code} message={r.sample_message} technical={technical} />
                    <td className="px-3 py-2 text-right tabular-nums text-fg">{r.count.toLocaleString('en-US')}</td>
                    <td className="px-3 py-2 text-xs text-fg-secondary">
                      {r.examples.length ? r.examples.join(', ') : '—'}
                      {r.count > r.examples.length && r.examples.length ? ', …' : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {scenarioFailures.length ? (
        <Card title="Trades without a sensitivity to some quotes" description="The quote was bumped, but these trades could not be valued with the bump: they have no sensitivity to it.">
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="w-full text-sm" data-testid="scenario-failures">
              <thead>
                <tr className="border-b border-line bg-surface-sunken">
                  <th scope="col" className={`${TH} text-left`}>Reason</th>
                  <th scope="col" className={`${TH} text-right`}>Quotes</th>
                  <th scope="col" className={`${TH} text-right`}>Trades</th>
                  <th scope="col" className={`${TH} text-left`}>Which quotes</th>
                </tr>
              </thead>
              <tbody>
                {scenarioFailures.map(r => (
                  <tr key={r.code} className="border-b border-line-subtle last:border-0" data-testid="scenario-failure-row" data-code={r.code}>
                    <Reason code={r.code} message={r.sample_message} technical={technical} />
                    <td className="px-3 py-2 text-right tabular-nums text-fg">{r.count.toLocaleString('en-US')}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-fg">{r.trades.toLocaleString('en-US')}</td>
                    <td className="px-3 py-2 text-xs text-fg-secondary">{r.examples.join(', ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}
      {Object.keys(unsupported).length ? (
        <Card title="Trades not affected by a curve bump" description="Valued, but their price depends on none of the bumped curves (for example commodity swaps): no sensitivity.">
          <ul className="space-y-1 text-sm" data-testid="sensitivity-unsupported">
            {Object.entries(unsupported).map(([kind, n]) => (
              <li key={kind} className="flex justify-between gap-4 border-b border-line-subtle py-1 last:border-0" data-testid="unsupported-row" data-kind={kind}>
                <span className="text-fg">{productLabel(kind) || kind}</span>
                <span className="tabular-nums text-fg-secondary">{n.toLocaleString('en-US')}</span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      <Card title="Trades not valued" description="These trades could not be valued at all, so they have no sensitivity.">
        {trades.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="trade-refusals-none">
            Every trade was valued.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="w-full text-sm" data-testid="trade-refusals">
              <thead>
                <tr className="border-b border-line bg-surface-sunken">
                  <th scope="col" className={`${TH} text-left`}>Status</th>
                  <th scope="col" className={`${TH} text-left`}>Reason</th>
                  <th scope="col" className={`${TH} text-right`}>Trades</th>
                </tr>
              </thead>
              <tbody>
                {trades.map(e => (
                  <tr key={`${e.status}:${e.code}`} className="border-b border-line-subtle last:border-0" data-testid="trade-refusal-row" data-code={e.code}>
                    <td className="px-3 py-2">
                      <ResultStatusChip status={e.status} />
                    </td>
                    <td className="max-w-xl px-3 py-2 text-sm text-fg" data-testid="reason">
                      <BucketReason bucket={e} technical={technical} />
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-fg">{e.count.toLocaleString('en-US')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
