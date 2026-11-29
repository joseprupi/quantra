// Read-only summary of a saved surface: conventions, then the parameters or
// the grid of its kind (matrix, SABR nodes, SVI slices, calibrated grid),
// then the calibration's provenance for engine fits. Generic where the
// engine's shape is open-ended: unknown keys are listed, never dropped.
import type { ReactNode } from 'react';
import { Card } from '../../../components/ui/Field';
import { baseOf, provenanceOf, surfaceType, type VolSurfaceRow } from './volSurfaceRows';

type Cell = number | { quoteId: string } | null | undefined;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function fmtNum(v: unknown, digits = 6): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return v === undefined || v === null || v === '' ? '—' : String(v);
  return Number(v.toPrecision(digits)).toString();
}

function fmtPeriod(v: unknown): string {
  if (typeof v === 'number') return `${fmtNum(v, 4)}Y`;
  const p = obj(v);
  if (typeof p.n === 'number' && typeof p.unit === 'string') return `${p.n}${p.unit[0]}`;
  return typeof v === 'string' ? v : '—';
}

function fmtCell(c: Cell): string {
  if (c && typeof c === 'object' && 'quoteId' in c) return `→ ${c.quoteId}`;
  return fmtNum(c);
}

function DefList({ items, testId }: { items: Array<[string, ReactNode]>; testId?: string }) {
  const shown = items.filter(([, v]) => v !== undefined && v !== null && v !== '');
  return (
    <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3" data-testid={testId}>
      {shown.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="text-xs text-fg-muted">{k}</dt>
          <dd className="truncate text-fg" title={typeof v === 'string' ? v : undefined}>
            {v}
          </dd>
        </div>
      ))}
    </dl>
  );
}

const TH = 'px-2 py-1.5 text-left font-medium text-fg-secondary';
const TD = 'px-2 py-1 tabular-nums';

/** A table of rows × columns (axes labelled), scrolling when large. */
function GridTable({ rowLabels, colLabels, cell, corner, testId }: { rowLabels: string[]; colLabels: string[]; cell: (i: number, j: number) => string; corner: string; testId?: string }) {
  return (
    <div className="max-h-96 overflow-auto rounded-lg border border-line">
      <table className="w-full text-xs" data-testid={testId}>
        <thead className="sticky top-0 bg-surface">
          <tr>
            <th className={TH}>{corner}</th>
            {colLabels.map((c, j) => (
              <th key={`${c}-${j}`} className={TH}>
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rowLabels.map((r, i) => (
            <tr key={`${r}-${i}`} className="border-t border-line-subtle">
              <td className={`${TD} font-medium text-fg-secondary`}>{r}</td>
              {colLabels.map((_, j) => (
                <td key={j} className={TD}>
                  {cell(i, j)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Rows of objects as a table: the columns are the keys with scalar values. */
function RecordTable({ rows, testId }: { rows: Record<string, unknown>[]; testId?: string }) {
  const keys: string[] = [];
  for (const r of rows) for (const [k, v] of Object.entries(r)) if (!keys.includes(k) && (typeof v !== 'object' || v === null)) keys.push(k);
  return (
    <div className="max-h-96 overflow-auto rounded-lg border border-line">
      <table className="w-full text-xs" data-testid={testId}>
        <thead className="sticky top-0 bg-surface">
          <tr>
            {keys.map(k => (
              <th key={k} className={TH}>
                {k}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-line-subtle">
              {keys.map(k => (
                <td key={k} className={TD}>
                  {fmtNum(r[k])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function axes(payload: Record<string, unknown>, which: 'expiries' | 'tenors'): string[] {
  const periods = arr(payload[`axes_${which}`]);
  if (periods.length) return periods.map(fmtPeriod);
  return arr(payload[which]).map(fmtPeriod);
}

function matrixCell(grid: unknown, i: number, j: number): Cell {
  return arr(arr(grid)[i])[j] as Cell;
}

function scalarEntries(o: Record<string, unknown>, skip: string[] = []): Array<[string, ReactNode]> {
  return Object.entries(o)
    .filter(([k, v]) => !skip.includes(k) && (typeof v !== 'object' || v === null))
    .map(([k, v]) => [k.replace(/_/g, ' '), typeof v === 'boolean' ? (v ? 'yes' : 'no') : fmtNum(v)]);
}

function KindBody({ row }: { row: VolSurfaceRow }) {
  const p = row.payload ?? {};
  const t = surfaceType(row);
  switch (t) {
    case 'SwaptionAtmMatrix': {
      const ex = axes(p, 'expiries');
      const te = axes(p, 'tenors');
      return (
        <Card title="ATM volatility matrix" description={`${ex.length} expiries × ${te.length} tenors. Cells linked to a market-data series show its id.`}>
          <GridTable testId="vs-grid" corner="Expiry \ tenor" rowLabels={ex} colLabels={te} cell={(i, j) => fmtCell(matrixCell(p.grid, i, j))} />
        </Card>
      );
    }
    case 'SwaptionSabrParams': {
      const ex = axes(p, 'expiries');
      const te = axes(p, 'tenors');
      const nodes: Record<string, unknown>[] = [];
      ex.forEach((e, i) =>
        te.forEach((tn, j) =>
          nodes.push({
            expiry: e,
            tenor: tn,
            alpha: fmtCell(matrixCell(p.sabr_alpha, i, j)),
            beta: fmtCell(matrixCell(p.sabr_beta, i, j)),
            rho: fmtCell(matrixCell(p.sabr_rho, i, j)),
            nu: fmtCell(matrixCell(p.sabr_nu, i, j)),
          }),
        ),
      );
      return (
        <Card title="SABR parameters" description={`${nodes.length} nodes (${ex.length} expiries × ${te.length} tenors).`}>
          <RecordTable testId="vs-sabr-nodes" rows={nodes} />
        </Card>
      );
    }
    case 'SwaptionSmileCube':
    case 'SwaptionSabrCalibrate': {
      const ex = axes(p, 'expiries');
      const te = axes(p, 'tenors');
      const strikes = arr(p.axes_strikes).map(s => fmtNum(s));
      const cube = t === 'SwaptionSmileCube' ? p.smile_cube_vols : p.sabr_market_vols;
      const rows: Record<string, unknown>[] = [];
      ex.forEach((e, i) =>
        te.forEach((tn, j) => {
          const r: Record<string, unknown> = { expiry: e, tenor: tn };
          strikes.forEach((s, k) => {
            r[s] = fmtCell(arr(arr(arr(cube)[i])[j])[k] as Cell);
          });
          rows.push(r);
        }),
      );
      const last = obj(p.sabr_last_calibration);
      return (
        <Card
          title={t === 'SwaptionSmileCube' ? 'Smile cube' : 'Market smiles for the SABR calibration'}
          description={`${ex.length} expiries × ${te.length} tenors × ${strikes.length} strikes (${p.strike_kind === 'Absolute' ? 'absolute strikes' : 'spreads from the ATM forward'}).`}
        >
          <RecordTable testId="vs-cube" rows={rows} />
          {t === 'SwaptionSabrCalibrate' && last.cached_at ? (
            <p className="mt-3 text-xs text-fg-muted" data-testid="vs-sabr-last">
              Last calibration {String(last.cached_at)}: overall RMSE {fmtNum(last.overall_rmse)}
              {last.converged === false ? ', did not converge' : ''}.
            </p>
          ) : null}
        </Card>
      );
    }
    case 'EquityFromPrices': {
      const prices = obj(p.surface_prices);
      return (
        <Card title="Option prices" description="The engine implies the vols from these prices.">
          <DefList
            items={[
              ['Expiries', String(arr(p.price_expiries).length)],
              ['Strikes', String(arr(p.price_strikes).length)],
              ['Prices', `${fmtNum(prices.n_rows)} × ${fmtNum(prices.n_cols)}`],
              ['Option type', (p.price_option_type as string) ?? '—'],
              ['Spot', p.spot_quote_id ? `→ ${String(p.spot_quote_id)}` : fmtNum(p.spot)],
            ]}
          />
        </Card>
      );
    }
    case 'EquityGrid': {
      const vols = obj(p.surface_vols);
      const ex = arr(p.expiries).map(fmtPeriod);
      const strikes = arr(p.strikes).map(s => fmtNum(s));
      const values = arr(vols.values);
      const nCols = typeof vols.n_cols === 'number' ? vols.n_cols : strikes.length;
      return (
        <Card title="Calibrated volatility grid" description={`${ex.length} expiries × ${strikes.length} strikes (Black vols).`}>
          <DefList items={scalarEntries(p, ['local_id', 'id', 'payload_type'])} />
          {ex.length && strikes.length ? (
            <div className="mt-4">
              <GridTable testId="vs-grid" corner="Expiry \ strike" rowLabels={ex} colLabels={strikes} cell={(i, j) => fmtNum(values[i * nCols + j], 4)} />
            </div>
          ) : null}
        </Card>
      );
    }
    case 'EquitySvi':
    case 'EquitySsvi': {
      const slices = arr(p.slices).map(obj);
      const params = { ...obj(p.ssvi), ...obj(p.parameters) };
      return (
        <Card title={t === 'EquitySvi' ? 'SVI slices' : 'eSSVI surface'} description={slices.length ? `${slices.length} expiries.` : undefined}>
          <DefList items={[...scalarEntries(p), ...scalarEntries(params)]} testId="vs-engine-params" />
          {slices.length ? (
            <div className="mt-4">
              <RecordTable testId="vs-slices" rows={slices} />
            </div>
          ) : null}
        </Card>
      );
    }
    default:
      return null;
  }
}

/** Conventions, kind-specific parameters and provenance. */
export default function SurfaceSummary({ row, conventions = true }: { row: VolSurfaceRow; conventions?: boolean }) {
  const base = baseOf(row);
  const prov = provenanceOf(row);
  return (
    <div className="space-y-6" data-testid="vs-summary">
      {conventions ? (
        <Card title="Conventions">
          <DefList
            testId="vs-conventions"
            items={[
              ['Reference date', (base.reference_date as string) ?? '—'],
              ['Shape', (base.shape as string) ?? 'Constant'],
              ['Volatility type', base.volatility_type as string | undefined],
              ['Displacement', base.displacement !== undefined ? fmtNum(base.displacement) : undefined],
              ['Constant vol', base.constant_vol !== undefined ? fmtNum(base.constant_vol) : undefined],
              ['Calendar', base.calendar as string | undefined],
              ['Day counter', base.day_counter as string | undefined],
              ['Business day convention', base.business_day_convention as string | undefined],
              ['Engine kind', row.kind],
            ]}
          />
        </Card>
      ) : null}
      <KindBody row={row} />
      {prov ? (
        <Card title="Calibration" description="Where this surface came from (stored with it when it was saved from the equity workbench).">
          <DefList
            testId="vs-provenance"
            items={[
              ['Method', prov.method as string | undefined],
              ['Weighting', prov.weighting as string | undefined],
              ['Underlying', prov.underlying_id as string | undefined],
              ['As of', prov.as_of_date as string | undefined],
              ['Spot', prov.spot !== undefined ? fmtNum(prov.spot) : undefined],
              ['Discounting curve', prov.discounting_curve as string | undefined],
              ['Forwards', prov.forwards_source as string | undefined],
              ['Arbitrage free (calibration check)', typeof prov.arbitrage_free === 'boolean' ? (prov.arbitrage_free ? 'yes' : 'no') : undefined],
              ['Quotes', prov.licensed ? 'licensed option-quote table' : 'pasted or saved sheet'],
              ['Engine', prov.engine_version as string | undefined],
              ['Calibrated at', prov.calibrated_at as string | undefined],
            ]}
          />
        </Card>
      ) : null}
    </div>
  );
}
