/**
 * Small-multiples grid of per-node SABR fitted smiles for the SabrCalibrate
 * diagnostics block: one mini chart per (expiry, tenor) calibration node,
 * showing the fitted vol curve across a dense strike-spread range with the
 * user's input market vols overlaid as dots.
 *
 * Chart conventions follow CurveChart.tsx (plain SVG, white card, gold
 * #8a6a2f fitted line, dashed recessive gridlines, dark-on-light text). The
 * market dots use the app's blue #2563eb; identity is double-encoded (color
 * plus line-vs-dot mark shape) and named in the shared legend. X axis is the
 * strike spread from the node's ATM forward in basis points, Y axis is the
 * lognormal vol in percent.
 */
import type { FittedSmileNode } from '../../../../lib/sabr';

const FIT_COLOR = '#8a6a2f';
const MARKET_COLOR = '#2563eb';

export type FittedSmileSource = 'sample' | 'hagan';

function SmileMiniChart({ node }: { node: FittedSmileNode }) {
  const width = 250;
  const height = 180;
  const padding = { top: 8, right: 10, bottom: 30, left: 44 };
  const chartW = width - padding.left - padding.right;
  const chartH = height - padding.top - padding.bottom;

  const finiteFitted: Array<{ x: number; y: number }> = [];
  for (let k = 0; k < node.spreadsBp.length; k += 1) {
    const v = node.fittedVols[k];
    if (Number.isFinite(v)) finiteFitted.push({ x: node.spreadsBp[k], y: v * 100 });
  }
  const marketPts = node.marketSpreadsBp
    .map((x, k) => ({ x, y: node.marketVols[k] * 100 }))
    .filter((p) => Number.isFinite(p.y));

  const allX = [...finiteFitted.map((p) => p.x), ...marketPts.map((p) => p.x)];
  const allY = [...finiteFitted.map((p) => p.y), ...marketPts.map((p) => p.y)];
  if (allX.length === 0 || allY.length === 0) {
    return (
      <div className="border border-line rounded-lg p-3 text-xs text-fg-disabled">
        {node.expiryLabel} x {node.tenorLabel}: no finite smile points
      </div>
    );
  }
  const xMin = Math.min(...allX);
  const xMax = Math.max(...allX);
  const ySpanRaw = Math.max(...allY) - Math.min(...allY);
  const yPad = (ySpanRaw || Math.abs(allY[0]) * 0.05 || 1) * 0.1;
  const yMin = Math.min(...allY) - yPad;
  const yMax = Math.max(...allY) + yPad;

  const xScale = (x: number) => padding.left + ((x - xMin) / (xMax - xMin || 1)) * chartW;
  const yScale = (y: number) => padding.top + chartH - ((y - yMin) / (yMax - yMin || 1)) * chartH;

  const linePath = finiteFitted
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xScale(p.x).toFixed(2)} ${yScale(p.y).toFixed(2)}`)
    .join(' ');

  const yTicks = 4;
  const yTickValues = Array.from({ length: yTicks }, (_, i) => yMin + (i * (yMax - yMin)) / (yTicks - 1));
  const xTickValues = [xMin, 0, xMax].filter(
    (v, i, arr) => v >= xMin && v <= xMax && arr.indexOf(v) === i,
  );

  const fmtBp = (v: number) => `${v >= 0 ? '+' : ''}${Math.round(v)}`;

  return (
    <div className="border border-line rounded-lg p-2 bg-surface-raised">
      <div className="flex items-baseline justify-between px-1 mb-1">
        <span className="text-xs font-medium text-fg">
          {node.expiryLabel} x {node.tenorLabel}
        </span>
        <span className="text-[10px] text-fg-muted font-mono">
          F {(node.forward * 100).toFixed(3)}%
        </span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full"
        role="img"
        aria-label={`Fitted SABR smile for ${node.expiryLabel} expiry x ${node.tenorLabel} tenor`}
      >
        {/* Recessive gridlines */}
        <g className="text-fg-disabled">
          {yTickValues.map((tick, i) => (
            <line
              key={`gy-${i}`}
              x1={padding.left}
              y1={yScale(tick)}
              x2={width - padding.right}
              y2={yScale(tick)}
              stroke="currentColor"
              strokeDasharray="4 4"
            />
          ))}
        </g>
        {/* ATM (spread 0) marker line */}
        {xMin < 0 && xMax > 0 && (
          <line
            x1={xScale(0)}
            y1={padding.top}
            x2={xScale(0)}
            y2={height - padding.bottom}
            stroke="#d4d4d4"
            strokeDasharray="2 4"
          />
        )}
        {/* Fitted curve */}
        {linePath && (
          <path d={linePath} fill="none" stroke={FIT_COLOR} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <title>
              {`SABR fit: alpha=${node.params.alpha.toFixed(4)} beta=${node.params.beta.toFixed(4)} rho=${node.params.rho.toFixed(4)} nu=${node.params.nu.toFixed(4)}`}
            </title>
          </path>
        )}
        {/* Market input dots */}
        {marketPts.map((p, i) => (
          <circle
            key={`mkt-${i}`}
            cx={xScale(p.x)}
            cy={yScale(p.y)}
            r={3.5}
            fill={MARKET_COLOR}
            stroke="white"
            strokeWidth={1.5}
          >
            <title>{`Market: ${fmtBp(p.x)} bp -> ${p.y.toFixed(2)}%`}</title>
          </circle>
        ))}
        {/* Axes */}
        <line x1={padding.left} y1={height - padding.bottom} x2={width - padding.right} y2={height - padding.bottom} stroke="#d4d4d4" />
        <line x1={padding.left} y1={padding.top} x2={padding.left} y2={height - padding.bottom} stroke="#d4d4d4" />
        {/* X tick labels (bp) */}
        {xTickValues.map((v, i) => (
          <text key={`xt-${i}`} x={xScale(v)} y={height - padding.bottom + 14} textAnchor="middle" className="text-[9px] fill-fg-muted">
            {fmtBp(v)}
          </text>
        ))}
        <text x={padding.left + chartW / 2} y={height - 3} textAnchor="middle" className="text-[9px] fill-fg-muted">
          Spread (bp)
        </text>
        {/* Y tick labels (%) */}
        {yTickValues.map((tick, i) => (
          <text key={`yt-${i}`} x={padding.left - 5} y={yScale(tick) + 3} textAnchor="end" className="text-[9px] fill-fg-muted">
            {tick.toFixed(1)}%
          </text>
        ))}
      </svg>
    </div>
  );
}

export default function SabrFittedSmiles({
  nodes,
  source,
  loading,
  note,
  fallbackReason,
}: {
  nodes: FittedSmileNode[];
  source: FittedSmileSource;
  loading?: boolean;
  note?: string | null;
  /** Why the engine-sampled fit was not used (shown with the Hagan fallback). */
  fallbackReason?: string | null;
}) {
  const showFallbackReason = !loading && source === 'hagan' && !!fallbackReason;
  return (
    <div className="space-y-2" data-testid="sabr-fitted-smiles">
      <div className="flex items-baseline justify-between flex-wrap gap-2">
        <div className="text-[11px] font-medium text-fg-secondary">
          Fitted smiles per node (vol % vs strike spread from ATM forward)
        </div>
        <div className="flex items-center gap-3 text-[11px] text-fg-muted">
          <span className="flex items-center gap-1.5">
            <span className="w-6 h-0.5 inline-block" style={{ backgroundColor: FIT_COLOR }} />
            SABR fit
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full inline-block border border-white" style={{ backgroundColor: MARKET_COLOR }} />
            Market input
          </span>
          <span
            className="px-1.5 py-0.5 rounded bg-surface-sunken text-fg-muted"
            data-testid="fitted-smiles-source"
            title={showFallbackReason ? `Engine sample failed: ${fallbackReason}` : undefined}
          >
            {loading
              ? 'sampling engine fit...'
              : source === 'sample'
                ? 'engine-sampled fit'
                : 'client-side Hagan fit'}
          </span>
        </div>
      </div>
      {showFallbackReason && (
        <div className="p-2 text-[11px] bg-warn-tint border border-warn-line rounded text-warn" data-testid="fitted-smiles-fallback-reason">
          Engine-sampled fit unavailable, showing the client-side Hagan fit instead. Engine sample failed: {fallbackReason}
        </div>
      )}
      {note && <div className="p-2 text-[11px] bg-warn-tint border border-warn-line rounded text-warn">{note}</div>}
      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))' }}>
        {nodes.map((node) => (
          <SmileMiniChart key={`node-${node.nodeIndex}`} node={node} />
        ))}
      </div>
    </div>
  );
}
