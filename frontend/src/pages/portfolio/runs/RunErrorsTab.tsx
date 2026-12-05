// The trades a run could not value, grouped by reason: one plain sentence
// per reason (what is missing and what to do), how many trades, and a link to
// those trades in the results. The typed code and the backend's own message
// show only with "Show technical details". "Rerun not valued" queues a new run
// over just these positions.
import { Card } from '../../../components/ui/Field';
import Button from '../../../components/ui/Button';
import { unpricedCount, type ErrorBucket, type RunSummary } from '../../../lib/api/runs';
import { ResultStatusChip } from './resultUi';
import { plainReason, type ErrorCause } from '../../../lib/portfolio/plainReasons';
import { useShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';

const TH = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-fg-muted';

/** Failed first, then timed out, then refused; within a status, the largest count first. */
const STATUS_ORDER: Record<string, number> = { failed: 0, timed_out: 1, refused: 2 };

export function sortErrorBuckets(errors: ErrorBucket[]): ErrorBucket[] {
  const rank = (s: string) => STATUS_ORDER[s] ?? 3;
  return [...errors].sort((a, b) => (a.status === b.status ? b.count - a.count || a.code.localeCompare(b.code) : rank(a.status) - rank(b.status)));
}

type CauseCount = NonNullable<ErrorCause> & { count?: number };

/**
 * The reason of a group of trades not valued, in plain words: one sentence per
 * distinct cause the backend reports (which object, which date, the engine's
 * text) with how many trades each, most frequent first. The code and the
 * backend's message only with "Show technical details".
 */
export function BucketReason({ bucket, technical }: { bucket: ErrorBucket; technical: boolean }) {
  const b = bucket as ErrorBucket & { cause?: ErrorCause; causes?: CauseCount[] | null; causes_more?: number | null; sample_details?: Array<Record<string, unknown>> | null };
  const timedOut = b.status === 'timed_out';
  const causes = (b.causes ?? []).filter(c => c && c.type);
  const sentences = timedOut
    ? []
    : causes.map(c => ({ text: plainReason(b.code, null, null, c).text, count: c.count ?? 0 }));
  // Distinct sentences only (two causes can read the same).
  const merged: Array<{ text: string; count: number }> = [];
  for (const x of sentences) {
    const seen = merged.find(m => m.text === x.text);
    if (seen) seen.count += x.count;
    else merged.push({ ...x });
  }
  const main = timedOut ? plainReason('timed_out').text : plainReason(b.code, b.sample_details, null, b.cause).text;
  const more = b.causes_more ?? 0;
  return (
    <>
      {merged.length > 1 ? (
        <ul className="space-y-1" data-testid="error-causes">
          {merged.map(m => (
            <li key={m.text} data-testid="error-cause">
              {m.text}
              <span className="ml-1 whitespace-nowrap text-xs text-fg-muted">
                ({m.count.toLocaleString('en-US')} trade{m.count === 1 ? '' : 's'})
              </span>
            </li>
          ))}
          {more > 0 ? (
            <li className="text-xs text-fg-muted" data-testid="error-causes-more">
              {more.toLocaleString('en-US')} more trade{more === 1 ? '' : 's'} for other reasons of this kind: show the trades to see each one.
            </li>
          ) : null}
        </ul>
      ) : (
        <span>{merged[0]?.text ?? main}</span>
      )}
      {technical ? (
        <span className="mt-0.5 block font-mono text-[11px] text-fg-muted" data-testid="error-code">
          {b.code}
          {b.sample_message ? ` · ${b.sample_message}` : ''}
        </span>
      ) : null}
    </>
  );
}

export default function RunErrorsTab({
  summary,
  onShow,
  onRerun,
  rerunDisabled,
  rerunBusy,
}: {
  summary: RunSummary | null;
  /** Show the results with this status and error code. */
  onShow: (bucket: ErrorBucket) => void;
  onRerun?: () => void;
  rerunDisabled?: boolean;
  rerunBusy?: boolean;
}) {
  const [technical] = useShowTechnicalDetails();
  if (!summary) {
    return (
      <p className="text-sm text-fg-muted" role="status">
        Loading…
      </p>
    );
  }
  const errors = sortErrorBuckets(summary.errors ?? []);
  const unpriced = unpricedCount(summary.counts);
  return (
    <Card
      title="Trades not valued"
      description="Each reason says what is missing and what to do. Fix the input, then rerun the trades not valued; the trades that did value are kept."
      actions={
        onRerun ? (
          <Button variant="primary" size="sm" onClick={onRerun} disabled={rerunDisabled || rerunBusy || unpriced === 0} data-testid="errors-rerun">
            {rerunBusy ? 'Queuing…' : `Rerun ${unpriced.toLocaleString('en-US')} not valued`}
          </Button>
        ) : null
      }
    >
      {errors.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid="errors-none">
          {unpriced === 0 ? 'Every trade so far is valued.' : 'No reason recorded yet.'}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-sm" data-testid="run-errors">
            <thead>
              <tr className="border-b border-line bg-surface-sunken">
                <th scope="col" className={`${TH} text-left`}>Status</th>
                <th scope="col" className={`${TH} text-left`}>Reason</th>
                <th scope="col" className={`${TH} text-right`}>Trades</th>
                <th scope="col" className={`${TH} w-24`}>
                  <span className="sr-only">Show</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {errors.map(e => (
                <tr key={`${e.status}:${e.code}`} className="border-b border-line-subtle last:border-0" data-testid="error-row" data-code={e.code}>
                  <td className="px-3 py-2">
                    <ResultStatusChip status={e.status} />
                  </td>
                  <td className="max-w-xl px-3 py-2 text-sm text-fg" data-testid="error-reason">
                    <BucketReason bucket={e} technical={technical} />
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-fg">{e.count.toLocaleString('en-US')}</td>
                  <td className="px-3 py-2 text-right">
                    <button type="button" className="text-xs text-accent hover:underline" onClick={() => onShow(e)} data-testid="error-show">
                      Show trades
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
