// How a run was executed: the figures a desk user does not need and an
// engineer does. Wall time split, engine requests and their wait, the engine
// requests the runner kept in flight, trades per second and runners, the path
// each product took (batched or one trade per call, with the per-product
// counts), the stored trade blocks (from store / built / written, read and
// assembly time), and for a sensitivity run how each bumped market was made
// (patched in place or rebuilt) with its time split. Only rendered when the
// "Show technical details" setting is on and the Diagnostics tab is open.
import type { ReactNode } from 'react';
import BlockTimingPanel from '../../../components/portfolio/BlockTimingPanel';
import { Card } from '../../../components/ui/Field';
import {
  concurrencySentence,
  formatDuration,
  productPaths,
  runKind,
  runnerCount,
  tradesPerSecond,
  wallMs,
  type RunResponse,
} from '../../../lib/api/runs';
import type { SensitivitySummary } from '../../../lib/api/sensitivities';
import { formatSeconds } from '../../../lib/api/tradeBlocks';
import { productLabel } from '../../../lib/portfolio/products';
import { formatTimestamp } from '../../../lib/time';

function Kpi({ label, value, sub, testId }: { label: string; value: ReactNode; sub?: ReactNode; testId?: string }) {
  return (
    <div className="rounded-lg bg-surface-sunken p-3">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="mt-0.5 break-all font-mono text-sm font-semibold text-fg" data-testid={testId}>
        {value}
      </dd>
      {sub ? <div className="mt-0.5 text-[11px] text-fg-muted">{sub}</div> : null}
    </div>
  );
}

function rate(v: number | null): string {
  return v === null ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: v < 10 ? 1 : 0 });
}

/**
 * How each product went through the run: grouped engine requests (batch) or
 * one pricing call per trade, with the per-product counts the runner keeps.
 */
function ProductPaths({ run }: { run: RunResponse }) {
  const { batch, perTrade } = productPaths(run);
  const by = run.timing?.by_product ?? {};
  const kinds = Object.keys(by).sort((a, b) => (by[b]?.trades ?? 0) - (by[a]?.trades ?? 0));
  if (!batch.length && !perTrade.length && !kinds.length) return null;
  const names = (ks: string[]) => ks.map(k => productLabel(k)).join(', ');
  return (
    <div className="mt-3 text-xs text-fg-muted" data-testid="run-product-paths">
      <p>
        {batch.length ? (
          <span data-testid="run-path-batch">
            <span className="font-medium text-fg-secondary">Batched:</span> {names(batch)}
          </span>
        ) : null}
        {batch.length && perTrade.length ? <span aria-hidden="true"> · </span> : null}
        {perTrade.length ? (
          <span data-testid="run-path-per-trade">
            <span className="font-medium text-fg-secondary">One trade per call:</span> {names(perTrade)}
          </span>
        ) : null}
      </p>
      {kinds.length ? (
        <div className="mt-2 overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-xs" data-testid="run-by-product">
            <thead>
              <tr className="border-b border-line bg-surface-sunken text-left">
                {['Product', 'Path', 'Trades', 'Tasks', 'Markets', 'Batches', 'Splits', 'Engine requests', 'Back-pressure', 'Task time'].map((h, i) => (
                  <th key={h} scope="col" className={`px-2 py-1.5 font-semibold uppercase tracking-wide ${i > 1 ? 'text-right' : ''}`}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {kinds.map(k => {
                const t = by[k] ?? {};
                const n = (v: number | undefined) => (v == null ? '—' : v.toLocaleString('en-US'));
                return (
                  <tr key={k} className="border-b border-line-subtle last:border-0 text-fg-secondary">
                    <td className="px-2 py-1.5 text-fg">{productLabel(k)}</td>
                    <td className="px-2 py-1.5">{t.path === 'batch' ? 'batched' : t.path === 'per_trade' ? 'per trade' : t.path ?? '—'}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{n(t.trades)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{n(t.tasks)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{n(t.markets)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{n(t.batches)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{n(t.splits)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{n(t.engine_requests)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{n(t.backpressure)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{formatDuration(t.task_wall_ms)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

export default function RunDiagnosticsTab({ run, sensitivity }: { run: RunResponse; sensitivity?: SensitivitySummary | null }) {
  const n = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString('en-US'));
  const concurrency = run.timing?.concurrency ?? null;
  const inFlight = concurrencySentence(concurrency);
  const runners = runnerCount(run.timing);
  const engineMs = run.timing?.engine_ms ?? null;
  const isSensitivity = runKind(run) === 'sensitivity';
  const sc = sensitivity?.scenarios ?? {};
  const t = sensitivity?.timing ?? run.timing?.sensitivity ?? {};
  const unused = (sensitivity?.scenario_list ?? []).filter(s => s.method === 'unused').length;
  return (
    <div className="space-y-4" data-testid="run-diagnostics">
      {runKind(run) === 'block_build' ? (
        <p className="rounded-lg border border-line bg-surface-raised px-4 py-3 text-sm text-fg-secondary" data-testid="run-block-build-note">
          This maintenance run stores the trade blocks of the book: prepared trade data that makes later runs faster. It prices nothing. The book's Diagnostics section shows
          the block status.
        </p>
      ) : null}
      <Card title="Execution" description="How the run used the pricing engine. Seconds are summed over the run's tasks where noted.">
        <dl className="grid grid-cols-2 gap-3 md:grid-cols-4" data-testid="run-diagnostics-kpis">
          <Kpi label="Wall time" testId="run-diag-wall" value={formatDuration(wallMs(run))} sub={run.timing?.started_at ? `started ${formatTimestamp(run.timing.started_at)}` : 'not started'} />
          <Kpi
            label="Engine requests"
            testId="run-kpi-requests"
            value={n(run.timing?.engine_requests)}
            sub={engineMs != null ? `${formatDuration(engineMs)} waiting on the engine` : undefined}
          />
          <Kpi
            label="In flight"
            testId="run-kpi-concurrency"
            value={inFlight ?? '—'}
            sub={
              concurrency && inFlight ? (
                <span title={(concurrency.adjustments ?? []).map(a => `${formatDuration(a.t_ms)}: ${a.limit} (${a.reason})`).join('\n') || undefined}>
                  engine requests the runner kept in flight
                  {concurrency.max != null && concurrency.min != null ? ` · range ${concurrency.min} to ${concurrency.max}` : ''}
                  {concurrency.adaptive ? ` · ${(concurrency.adjustments ?? []).length} ${(concurrency.adjustments ?? []).length === 1 ? 'adjustment' : 'adjustments'}` : ' · adaptive off'}
                </span>
              ) : undefined
            }
          />
          <Kpi
            label="Trades / s"
            testId="run-kpi-tps"
            value={rate(tradesPerSecond(run))}
            sub={runners ? `${runners} ${runners === 1 ? 'runner' : 'runners'}${run.timing?.runner_max_rss_mb ? ` · ${Math.round(run.timing.runner_max_rss_mb)} MB max` : ''}` : undefined}
          />
        </dl>
        {isSensitivity ? (
          <dl className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
            <Kpi
              label="Scenarios"
              testId="sensitivity-scenario-split"
              value={n(sc.total)}
              sub={
                <>
                  <span title="Market block patched in place">{n(sc.patched)} patched</span> ·{' '}
                  <span title="Market block rebuilt for the scenario (a linked or transformed quote)">{n(sc.rebuilt)} rebuilt</span> · {n(sc.refused)} refused
                  {unused ? <span title="No re-priced trade's market uses the curve"> · {n(unused)} unused</span> : null}
                </>
              }
            />
            <Kpi
              label="Time split"
              testId="sensitivity-time-split"
              value={formatDuration(wallMs(run))}
              sub={
                <>
                  ours {formatSeconds(t.ours_s)} · engine {formatSeconds(t.engine_s)} · decode {formatSeconds(t.decode_s)}
                  {t.prep_s != null ? ` · prep ${formatSeconds(t.prep_s)}` : ''}
                </>
              }
            />
          </dl>
        ) : null}
        <ProductPaths run={run} />
        <BlockTimingPanel blocks={run.timing?.blocks} />
      </Card>
    </div>
  );
}
