// The 20 explained lines with the largest P&L (their NPVs, legs and the leg
// that drives them), and the 10 largest residual or excluded lines with the
// reason they have no explained P&L.
import { Link } from 'react-router-dom';
import Button from '../../../components/ui/Button';
import { driverLabel, formatPnl, type PnlFactor, type PnlMover, type PnlReport } from '../../../lib/api/pnl';
import { productLabel, tradeHref } from '../../../lib/portfolio/products';
import { runResultHref } from './PnlLinesTab';
import { LineCategoryChip, LineStatusChip } from './pnlUi';
import { plainReason, type ErrorCause } from '../../../lib/portfolio/plainReasons';
import { useShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';

const TH = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-fg-muted';
const num = (v: number | null | undefined, signed = true) => <span className="font-mono text-xs">{signed ? formatPnl(v) : formatPnl(v).replace(/^\+/, '')}</span>;

function TradeCell({ m }: { m: PnlMover }) {
  const href = tradeHref(m.product_kind, m.trade_id);
  const name = m.trade_name || `Deleted trade ${m.trade_id.slice(0, 8)}`;
  return (
    <span className="flex flex-col">
      {href ? (
        <Link to={href} className="text-fg hover:text-accent hover:underline">
          {name}
        </Link>
      ) : (
        name
      )}
      <span className="text-[11px] text-fg-muted">
        {productLabel(m.product_kind)}
        {m.book_name ? ` · ${m.book_name}` : ''}
        {m.counterparty ? ` · ${m.counterparty}` : ''}
      </span>
    </span>
  );
}

export function TopMoversTable({ report }: { report: PnlReport }) {
  const movers = report.top_movers ?? [];
  const factors: PnlFactor[] = report.explain?.factors ?? [];
  const unit = report.reporting_currency ?? 'book currency';
  if (!movers.length) return <p className="text-sm text-fg-muted">No explained line.</p>;
  return (
    <div className="overflow-x-auto rounded-lg border border-line">
      <table className="w-full text-sm" data-testid="pnl-top-movers">
        <thead>
          <tr className="border-b border-line bg-surface-sunken">
            <th scope="col" className={`${TH} text-left`}>Trade</th>
            <th scope="col" className={`${TH} text-left`}>Category</th>
            <th scope="col" className={`${TH} text-left`}>Ccy</th>
            <th scope="col" className={`${TH} text-right`}>NPV A</th>
            <th scope="col" className={`${TH} text-right`}>NPV B</th>
            <th scope="col" className={`${TH} text-right`}>Carry</th>
            <th scope="col" className={`${TH} text-right`}>Market</th>
            <th scope="col" className={`${TH} text-right`} title="Cash settled between the dates, in the carry">
              Cash
            </th>
            <th scope="col" className={`${TH} text-right`}>P&L</th>
            <th scope="col" className={`${TH} text-right`}>P&L ({unit})</th>
            <th scope="col" className={`${TH} text-left`}>Driver</th>
          </tr>
        </thead>
        <tbody>
          {movers.map(m => (
            <tr key={m.seq} className="border-b border-line-subtle last:border-0" data-testid="pnl-mover-row">
              <td className="px-3 py-2">
                <TradeCell m={m} />
              </td>
              <td className="px-3 py-2">
                <LineCategoryChip category={m.category} />
              </td>
              <td className="px-3 py-2 text-fg-secondary">{m.currency ?? '—'}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right text-fg-secondary">{num(m.npv_a, false)}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right text-fg-secondary">{num(m.npv_b, false)}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right text-fg-secondary">{num(m.carry)}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right text-fg-secondary">{num(m.market)}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right text-fg-secondary">{num(m.cash)}</td>
              <td className={`whitespace-nowrap px-3 py-2 text-right font-semibold ${(m.pnl ?? 0) < 0 ? 'text-error' : 'text-ok'}`}>{num(m.pnl)}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right text-fg">{m.pnl_reporting == null ? <span className="text-xs text-warn">no FX rate</span> : num(m.pnl_reporting)}</td>
              <td className="whitespace-nowrap px-3 py-2 text-xs text-fg-secondary" data-testid="pnl-mover-driver">
                {driverLabel(m.driver, factors)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TopRefusedTable({ report, onShowAll }: { report: PnlReport; onShowAll: (status: 'residual' | 'excluded') => void }) {
  const [technical] = useShowTechnicalDetails();
  const rows = report.top_refused ?? [];
  const counts = report.counts;
  return (
    <div className="space-y-3" data-testid="pnl-refused">
      <p className="text-sm text-fg-secondary">
        <span className="font-medium text-warn">Residual</span>: trades in both valuations that could not be revalued for the carry (their P&L is unexplained, in the residual).{' '}
        <span className="font-medium text-error">Excluded</span>: trades without a value in valuation A or B (no P&L; their effect on the NPVs is shown as not valued).
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => onShowAll('residual')} disabled={!counts?.residual} data-testid="pnl-show-residual">
          Show all {(counts?.residual ?? 0).toLocaleString('en-US')} residual
        </Button>
        <Button size="sm" onClick={() => onShowAll('excluded')} disabled={!counts?.excluded} data-testid="pnl-show-excluded">
          Show all {(counts?.excluded ?? 0).toLocaleString('en-US')} excluded
        </Button>
      </div>
      {!rows.length ? (
        <p className="text-sm text-ok">Every line is explained.</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-sm" data-testid="pnl-top-refused">
            <thead>
              <tr className="border-b border-line bg-surface-sunken">
                <th scope="col" className={`${TH} text-left`}>Trade</th>
                <th scope="col" className={`${TH} text-left`}>Status</th>
                <th scope="col" className={`${TH} text-left`}>Ccy</th>
                <th scope="col" className={`${TH} text-right`}>NPV A</th>
                <th scope="col" className={`${TH} text-right`}>NPV B</th>
                <th scope="col" className={`${TH} text-left`}>Reason</th>
                <th scope="col" className={`${TH} text-left`}>Valuation</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(m => {
                const side = m.error?.side;
                const runId = side === 'A' ? report.run_a_id : side === 'B' ? report.run_b_id : side === 'roll' ? report.roll_run_id : null;
                const href = runResultHref(runId, m.trade_id);
                return (
                  <tr key={m.seq} className="border-b border-line-subtle last:border-0" data-testid="pnl-refused-row">
                    <td className="px-3 py-2">
                      <TradeCell m={m} />
                    </td>
                    <td className="px-3 py-2">
                      <LineStatusChip status={m.status} />
                    </td>
                    <td className="px-3 py-2 text-fg-secondary">{m.currency ?? '—'}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right text-fg-secondary">{num(m.npv_a, false)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right text-fg-secondary">{num(m.npv_b, false)}</td>
                    <td className="max-w-xl px-3 py-2 text-xs">
                      <span className="block text-fg" data-testid="pnl-refused-reason">
                        {m.error?.code ? plainReason(m.error.code, (m.error as { details?: Array<Record<string, unknown>> | null }).details, null, (m.error as { cause?: ErrorCause }).cause).text : '—'}
                      </span>
                      {technical && m.error?.code ? <span className="block font-mono text-fg-muted">{m.error.code}</span> : null}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-xs">
                      {href ? (
                        <Link to={href} className="text-accent hover:underline" data-testid="pnl-refused-run">
                          {side === 'roll' ? 'carry revaluation' : `valuation ${side}`}
                        </Link>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
