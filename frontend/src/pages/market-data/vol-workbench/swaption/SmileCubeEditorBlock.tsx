import { useMemo, useState } from 'react';
import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import { formStyles } from '../../../../components/ui/formStyles';
import Matrix2DEditor, { type MatrixCell } from '../../../../components/ui/Matrix2DEditor';
import { cubeToNodesMatrix, nodesMatrixToCube, remapCubeStrikes } from '../helpers';
import { normalizeStrikeGrid, periodLabel } from '../format';
import StrikeGridEditor from '../inputs/StrikeGridEditor';
import SurfaceAxesEditor from './SurfaceAxesEditor';

/**
 * Smile-cube editor: the quoted swaption vol cube (expiry x tenor x strike)
 * sent as SwaptionVolSmileCubeSpec. Rows of the table are the (expiry,
 * tenor) nodes, columns the strikes; strikes are spreads from each node's ATM
 * forward (the engine computes the forwards from the curves) or absolute.
 */
export default function SmileCubeEditorBlock({
  surface,
  onChange,
  quoteIdOptions,
}: {
  surface: VolSurfaceSpec;
  onChange: (updater: (s: VolSurfaceSpec) => VolSurfaceSpec) => void;
  quoteIdOptions: string[];
}) {
  const expiries = surface.axes_expiries || [];
  const tenors = surface.axes_tenors || [];
  const strikes = surface.axes_strikes || [];
  const strikeKind: 'Absolute' | 'SpreadFromATM' = surface.strike_kind === 'Absolute' ? 'Absolute' : 'SpreadFromATM';
  const nE = expiries.length;
  const nT = tenors.length;
  const nS = strikes.length;
  const [newStrike, setNewStrike] = useState(0);
  const cube = (surface.smile_cube_vols || []) as MatrixCell[][][];
  const nodesMatrix = useMemo(() => cubeToNodesMatrix(cube, nE, nT, nS), [cube, nE, nT, nS]);
  const nodeRowLabels = useMemo(() => {
    const out: string[] = [];
    for (let i = 0; i < nE; i += 1) {
      for (let j = 0; j < nT; j += 1) out.push(`${periodLabel(expiries[i])} x ${periodLabel(tenors[j])}`);
    }
    return out;
  }, [expiries, tenors, nE, nT]);
  const strikeHeader = (k: number) => {
    if (strikeKind === 'Absolute') return `${(k * 100).toFixed(3)}%`;
    const bp = k * 10000;
    return Math.abs(bp) < 0.5 ? 'ATM' : `${bp >= 0 ? '+' : ''}${bp.toFixed(0)} bp`;
  };
  const writeStrikes = (next: number[]) => {
    const sorted = normalizeStrikeGrid(next);
    onChange((s) => ({
      ...s,
      axes_strikes: sorted,
      smile_cube_vols: remapCubeStrikes(s.smile_cube_vols, s.axes_strikes || [], sorted, nE, nT),
    }));
  };
  const isNormal = (surface.base?.volatility_type || 'Normal') === 'Normal';
  return (
    <div className="border border-line rounded-lg p-3 space-y-3 bg-surface">
      <SurfaceAxesEditor
        surface={surface}
        onChange={onChange}
        title="Surface axes — the (expiry, tenor) nodes of the smile cube"
        helperText="Each node carries one quoted smile across the strike axis below. These axes are what the wire payload sends, independent of the sampling axes."
      />
      <div className="border border-line-strong rounded-lg p-3 space-y-2 bg-surface-raised">
        <div className="grid grid-cols-2 gap-3 items-end">
          <div>
            <label className={formStyles.compactLabel}>Smile strikes are</label>
            <select
              className={formStyles.input}
              value={strikeKind}
              onChange={(e) => onChange((s) => ({ ...s, strike_kind: e.target.value as 'Absolute' | 'SpreadFromATM' }))}
            >
              <option value="SpreadFromATM">Spreads from the ATM forward</option>
              <option value="Absolute">Absolute strikes</option>
            </select>
          </div>
          <p className="text-[11px] text-fg-disabled">
            {strikeKind === 'SpreadFromATM'
              ? 'Entered in basis points; the engine adds each node\'s ATM forward (computed from the selected curves), so sampling needs a discounting and a forwarding curve.'
              : 'Entered as rate decimals (0.03 = 3%), the same strikes at every node.'}
          </p>
        </div>
        <StrikeGridEditor
          strikes={strikes}
          setStrikes={writeStrikes}
          newStrike={newStrike}
          setNewStrike={setNewStrike}
          displayUnit={strikeKind === 'SpreadFromATM' ? 'bp' : 'rate'}
        />
      </div>
      {nS > 0 && nE > 0 && nT > 0 && (
        <div>
          <div className="flex items-baseline justify-between mb-2">
            <h3 className="text-xs font-semibold text-fg">
              Smile vols ({isNormal ? 'normal, decimal: 0.0085 = 85 bp' : 'lognormal σ, decimal'})
            </h3>
            <span className="text-[11px] text-fg-muted">rows = expiry x tenor nodes, cols = strikes</span>
          </div>
          <Matrix2DEditor
            value={nodesMatrix}
            onChange={(next) => onChange((s) => ({ ...s, smile_cube_vols: nodesMatrixToCube(next, nE, nT, nS) }))}
            rowLabels={nodeRowLabels}
            colLabels={strikes.map(strikeHeader)}
            rowAxisLabel="Node"
            colAxisLabel="Strike"
            quoteIdOptions={quoteIdOptions}
            validateCell={(cell) => {
              if (cell && typeof cell === 'object' && 'quoteId' in cell) {
                return cell.quoteId.trim().length === 0 ? 'quote id required' : null;
              }
              if (typeof cell !== 'number' || !Number.isFinite(cell)) return null;
              return cell > 0 ? null : 'vol must be > 0';
            }}
            ariaLabel="Smile cube vol editor (rows are expiry x tenor nodes, cols are strikes)"
          />
          <p className="text-[11px] text-fg-disabled mt-2">
            Every cell needs a vol or a quote reference (resolved from market data at the pricing date). Paste a whole nodes-by-strikes table from a spreadsheet.
          </p>
        </div>
      )}
    </div>
  );
}
