// The one surface viewer of the Vol workbench, for equity and swaption
// surfaces alike: a strike × expiry × vol grid as a 3D surface (or a heatmap)
// with fitted vs extrapolated regions, and two 2D slices beside it: the smile
// at an expiry and the term structure at a fixed level (equity: moneyness
// K/F through the forward of each expiry; swaption: a spread from the ATM
// forward, or a tenor when the grid is expiry × tenor). Hovering the surface
// previews both slices (one update per animation frame, and only when the
// nearest expiry / level changes); a click locks them and sets both
// dropdowns; the dropdowns lock too; "follow hover" unlocks. The selection
// state lives here so a hover never re-renders the rest of the workbench.
import { useMemo, useReducer, useState, type ReactNode } from 'react';
import { EXTRAPOLATED_COLOR, ExtrapolationToggle, FollowHoverToggle, GridHeatmap, GridSurface3D, SmileChart, type HighlightLine, type LineSeries, type PointSeries, type VLine } from '../equity/charts';
import { volAxisMax } from '../equity/extrapolationPref';
import { expiryTicks, expiryTimes, longDate, shortDate } from '../equity/expiryAxis';
import { SELECTED_EXPIRY_COLOR, SELECTED_MONEYNESS_COLOR, smileHeading, stepIndex } from '../equity/smileSelection';
import { surfaceView, type RegionInfo } from '../equity/surfaceRegions';
import {
  ATM_MONEYNESS,
  MONEYNESS_LEVELS,
  expiryLine,
  fmtMoneyness,
  initialSlicesAt,
  marketTermPoints,
  moneynessMap,
  pointToSelection,
  sliceReducer,
  splitSlice,
  termStructure,
  type LevelMap,
  type SliceStatus,
} from '../equity/surfaceSlices';
import type { FitQuote } from '../equity/types';
import { useSurfacePointer } from '../equity/useSurfacePointer';
import { fmt } from '../equity/ui';

/**
 * What the axes of a surface mean. Default: an equity grid (strike, term
 * structure at moneyness K/F through the forwards).
 */
export interface ViewerAxes {
  /** Strike axis title ("Strike", "Spread from ATM (bp)", "Tenor (years)"). */
  strikeTitle: string;
  /** Short name of a strike in hovers ("K", "spread"). */
  strikeHover: string;
  /** Levels of the term-structure dropdown and the default one. */
  levels: readonly number[];
  atm: number;
  /** Label of the term-structure dropdown ("Moneyness K/F"). */
  levelLabel: string;
  /** Display of a level (dropdown value and titles). */
  fmtLevel: (level: number) => string;
  /** Level ↔ strike on an expiry (default: moneyness through the forwards). */
  map?: LevelMap;
  /** Title of the term structure at a level. */
  termTitle: (level: string, atm: boolean) => string;
}

export const EQUITY_AXES: ViewerAxes = {
  strikeTitle: 'Strike',
  strikeHover: 'K',
  levels: MONEYNESS_LEVELS,
  atm: ATM_MONEYNESS,
  levelLabel: 'Moneyness K/F',
  fmtLevel: fmtMoneyness,
  termTitle: (level, atm) => `Term structure at K/F ${level}${atm ? ' (at the money)' : ''} · K = K/F × forward of each expiry`,
};

const FITTED_COLOR = '#2563eb';
/** Height of each 2D slice plot; the 3D plot takes the two slices' total. */
const SLICE_HEIGHT = 260;
/** The three chart cards share the frame and a control row of one fixed height (so their tops line up). */
const CARD = 'border border-line rounded-lg p-1 bg-surface-raised min-w-0';
const CARD_HEADER = 'flex items-center gap-2 text-xs h-8 px-1 overflow-hidden whitespace-nowrap';

export default function SurfaceViewer({
  surface,
  times,
  regions,
  forwards,
  fitQuotes,
  hideExtrapolation,
  onHideExtrapolation,
  requestId,
  axes = EQUITY_AXES,
  testPrefix = 'eq',
  controls,
  noRegionNote = 'Fitted region unknown (no sheet lines for this calibration): the returned grid is drawn as is.',
}: {
  surface: { strikes: number[]; expiries: string[]; z: number[][] };
  times?: number[];
  regions: RegionInfo | null;
  /** Forward per expiry (calibrate response). */
  forwards: Map<string, number>;
  /** Market vols per quote from the last validate fit on this sheet (term-structure points). */
  fitQuotes?: FitQuote[] | null;
  hideExtrapolation: boolean;
  onHideExtrapolation: (hidden: boolean) => void;
  requestId?: string;
  /** What the axes mean (default: equity strikes and moneyness). */
  axes?: ViewerAxes;
  /** Prefix of the test ids ("eq" equity, "sw" swaption). */
  testPrefix?: string;
  /** Extra controls on the header row (e.g. the swaption tenor). */
  controls?: ReactNode;
  /** Shown under the charts when no fitted region is known. */
  noRegionNote?: string;
}) {
  const p = testPrefix;
  const map = useMemo(() => axes.map ?? moneynessMap(forwards, axes.levels), [axes, forwards]);
  const [mode, setMode] = useState<'3d' | 'heatmap'>('3d');
  const rowTimes = useMemo(() => times ?? expiryTimes(surface.expiries, []), [times, surface.expiries]);
  const view = useMemo(() => surfaceView(surface, rowTimes, regions), [surface, rowTimes, regions]);
  const hide = hideExtrapolation && view.hasRegions;
  // Default smile: the first fitted expiry.
  const [sel, dispatch] = useReducer(sliceReducer, null, () => initialSlicesAt(
    view.rows.find((r) => r.range)?.expiry ?? surface.expiries[0] ?? null,
    axes.atm,
  ));
  const expiryIdx = Math.max(0, sel.expiry ? surface.expiries.indexOf(sel.expiry) : 0);
  const expiry = surface.expiries[expiryIdx];
  const m = sel.moneyness;

  // Hover: mapped once per animation frame; the reducer ignores repeats and a locked selection.
  const { onHoverPoint, onClickPoint } = useSurfacePointer(
    (pt) => dispatch({ type: 'hover', ...pointToSelection(view.rows, forwards, pt, axes.levels, map) }),
    (pt) => dispatch({ type: 'click', ...pointToSelection(view.rows, forwards, pt, axes.levels, map) }),
  );
  const stepExpiry = (delta: number) => {
    const next = surface.expiries[stepIndex(expiryIdx, delta, surface.expiries.length)];
    if (next) dispatch({ type: 'setExpiry', expiry: next });
  };

  // --- smile at the selected expiry -----------------------------------------
  const smileVols = surface.z[expiryIdx] ?? [];
  const smileRange = regions?.known && expiry ? regions.ranges.get(expiry) : undefined;
  const smileLines = useMemo<LineSeries[]>(() => {
    if (smileRange === undefined) return [{ name: 'surface (grid)', x: surface.strikes, y: smileVols, color: FITTED_COLOR }];
    const status: SliceStatus[] = surface.strikes.map((k) => (smileRange !== null && k >= smileRange.lo && k <= smileRange.hi ? 'fitted' : 'extrapolated'));
    const { fitted, extrapolated } = splitSlice(status, smileVols);
    const u = (ys: Array<number | null>) => ys.map((v) => (v === null ? undefined : v));
    return [
      { name: 'surface (grid), fitted', x: surface.strikes, y: u(fitted), color: FITTED_COLOR },
      ...(hideExtrapolation ? [] : [{ name: 'extrapolated (no quotes)', x: surface.strikes, y: u(extrapolated), color: EXTRAPOLATED_COLOR, dash: 'dot' as const }]),
    ];
  }, [surface.strikes, smileVols, smileRange, hideExtrapolation]);
  const smileEdges = useMemo<VLine[]>(
    // Labels point outward, to the extrapolated sides (they never overlap on a narrow region).
    () => (smileRange ? [
      { x: smileRange.lo, label: 'extrapolated', color: '#262626', side: 'left' },
      { x: smileRange.hi, label: 'extrapolated', color: '#262626', side: 'right' },
    ] : []),
    [smileRange],
  );
  const smileXRange = useMemo<[number, number] | null>(() => {
    if (!hideExtrapolation || !smileRange) return null;
    const pad = Math.max((smileRange.hi - smileRange.lo) * 0.15, 1);
    return [smileRange.lo - pad, smileRange.hi + pad];
  }, [hideExtrapolation, smileRange]);
  // Shown extrapolation: full strikes; vols up to max(fitted max × 1.1, extrapolated max), capped at 3 × the fitted max.
  const smileVolCap = useMemo(() => {
    if (hideExtrapolation || !smileRange) return null;
    const fittedVols: number[] = [];
    const extrapVols: number[] = [];
    smileVols.forEach((v, i) => {
      if (!Number.isFinite(v)) return;
      const k = surface.strikes[i];
      (k >= smileRange.lo && k <= smileRange.hi ? fittedVols : extrapVols).push(v);
    });
    if (fittedVols.length === 0) return null;
    const cap = volAxisMax(Math.max(...fittedVols), extrapVols.length > 0 ? Math.max(...extrapVols) : null);
    const lo = Math.max(0, Math.min(...fittedVols, ...extrapVols) * 0.9);
    return { range: [lo, cap.max] as [number, number], capped: cap.capped };
  }, [hideExtrapolation, smileVols, smileRange, surface.strikes]);

  // --- term structure at the selected moneyness -----------------------------
  const term = useMemo(() => termStructure(view, forwards, m, map), [view, forwards, m, map]);
  const termTicks = useMemo(() => (term.length > 0 ? expiryTicks(term.map((p) => ({ expiry: p.expiry, time: p.time }))) : null), [term]);
  const termLines = useMemo<LineSeries[]>(() => {
    if (term.length === 0) return [];
    const x = term.map((pt) => pt.time);
    const text = term.map((pt) => `${longDate(pt.expiry)} · ${axes.strikeHover} ${fmt(pt.strike, 2)}`);
    const { fitted, extrapolated } = splitSlice(term.map((pt) => pt.status), term.map((pt) => pt.vol));
    const u = (ys: Array<number | null>) => ys.map((v) => (v === null ? undefined : v));
    const known = view.hasRegions;
    const name = `${axes.levelLabel} ${axes.fmtLevel(m)}`;
    return [
      { name: known ? `${name}, fitted` : name, x, y: u(fitted), color: FITTED_COLOR, text },
      ...(hideExtrapolation || !known ? [] : [{ name: 'extrapolated (no quotes)', x, y: u(extrapolated), color: EXTRAPOLATED_COLOR, dash: 'dot' as const, text }]),
    ];
  }, [term, m, hideExtrapolation, view.hasRegions, axes]);
  const timeByExpiry = useMemo(() => new Map(view.rows.map((r) => [r.expiry, r.time])), [view]);
  const termPoints = useMemo<PointSeries[]>(() => {
    const pts = marketTermPoints(fitQuotes, forwards, timeByExpiry, m);
    if (pts.length === 0) return [];
    return [{
      name: 'market (validate fit)',
      x: pts.map((p) => p.time),
      y: pts.map((p) => p.vol),
      text: pts.map((p) => `${shortDate(p.expiry)} · K ${fmt(p.strike, 2)}`),
      color: '#0a0a0a',
      size: 6,
    }];
  }, [fitQuotes, forwards, timeByExpiry, m]);

  // --- the two slices on the 3D surface --------------------------------------
  const highlights = useMemo<HighlightLine[]>(() => {
    const out: HighlightLine[] = [];
    const row = expiryLine(view, expiry, hide);
    if (row) out.push({ name: 'selected expiry', color: SELECTED_EXPIRY_COLOR, ...row });
    const drawn = term.filter((pt) => pt.vol !== null && (!hide || pt.status !== 'extrapolated'));
    if (drawn.length > 0) {
      out.push({
        name: axes === EQUITY_AXES ? 'selected moneyness' : `selected ${axes.levelLabel.toLowerCase()}`,
        color: SELECTED_MONEYNESS_COLOR,
        x: drawn.map((pt) => pt.strike),
        y: drawn.map((pt) => pt.time),
        z: drawn.map((pt) => pt.vol),
      });
    }
    return out;
  }, [expiry, view, hide, term, axes]);

  if (!expiry) return null;
  const fwd = forwards.get(expiry);
  const levelOk = axes.levels.some((l) => axes.fmtLevel(l) === axes.fmtLevel(m));
  const header3d = (
    <div className={CARD_HEADER}>
      <span className="text-fg-secondary">Surface</span>
      <span className="inline-flex rounded border border-line overflow-hidden" role="group" aria-label="Surface view">
        {(['3d', 'heatmap'] as const).map((v) => (
          <button
            key={v}
            type="button"
            className={`px-1.5 py-0.5 ${mode === v ? 'bg-accent text-accent-fg' : 'text-fg-secondary'}`}
            aria-pressed={mode === v}
            onClick={() => setMode(v)}
            data-testid={`${p}-surface-mode-${v}`}
          >
            {v === '3d' ? '3D' : 'Heatmap'}
          </button>
        ))}
      </span>
      <span className="text-[11px] text-fg-disabled truncate">{axes.strikeHover === 'K' ? 'strike' : axes.strikeTitle.toLowerCase()} × expiry × vol; the two slices drawn on it</span>
    </div>
  );
  return (
    // Header row across both columns, then a two-column grid (stacked under 1100 px): left = the two
    // slice cards, right = the 3D card stretched to the left column (same top, same bottom).
    <div className="space-y-2" data-testid={`${p}-slices`} data-locked={sel.locked ? 'yes' : 'no'} data-expiry={expiry} data-moneyness={axes.fmtLevel(m)}>
      <div className="flex items-center gap-3 text-xs flex-wrap">
        {controls}
        <FollowHoverToggle following={!sel.locked} onChange={(follow) => dispatch({ type: 'follow', follow })} title="Hovering the 3D surface moves both slices; a click or a dropdown locks them." testId={`${p}-slices-follow`} />
        <span className="text-[11px] text-fg-disabled" data-testid={`${p}-slices-state`}>
          {sel.locked ? 'locked (click on the surface or a dropdown; tick to follow the hover again)' : 'hover the surface to preview, click to lock'}
        </span>
        <ExtrapolationToggle hidden={hideExtrapolation} onChange={onHideExtrapolation} disabled={!regions?.known} testId={`${p}-hide-extrapolation`} />
      </div>
      <div className="grid grid-cols-1 min-[1100px]:grid-cols-2 gap-3 items-stretch" data-testid={`${p}-slices-grid`}>
        <div className="flex flex-col gap-3 min-w-0" data-testid={`${p}-slices-left`}>
          <div
            className={CARD}
            data-testid={`${p}-calibrate-smile`}
            onKeyDown={(e) => {
              // ← / → step through the expiries (not while typing in a field).
              if ((e.target as HTMLElement).tagName === 'INPUT') return;
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                stepExpiry(e.key === 'ArrowLeft' ? -1 : 1);
              }
            }}
          >
            <div className={CARD_HEADER}>
              <label className="text-fg-secondary" htmlFor={`${p}-calibrate-smile-expiry`}>Expiry</label>
              <button type="button" className="px-1.5 border rounded disabled:opacity-40" onClick={() => stepExpiry(-1)} disabled={expiryIdx === 0} aria-label="previous expiry" data-testid={`${p}-smile-prev`}>←</button>
              <select
                id={`${p}-calibrate-smile-expiry`}
                className="text-xs border rounded px-1 py-0.5"
                value={expiry}
                onChange={(e) => dispatch({ type: 'setExpiry', expiry: e.target.value })}
                data-testid={`${p}-calibrate-smile-expiry`}
              >
                {surface.expiries.map((x) => <option key={x} value={x}>{longDate(x)}</option>)}
              </select>
              <button type="button" className="px-1.5 border rounded disabled:opacity-40" onClick={() => stepExpiry(1)} disabled={expiryIdx >= surface.expiries.length - 1} aria-label="next expiry" data-testid={`${p}-smile-next`}>→</button>
            </div>
            <SmileChart
              title={`${smileHeading(longDate(expiry), expiryIdx, surface.expiries.length)}${fwd ? ` · F ${fmt(fwd, axes === EQUITY_AXES ? 2 : 4)}` : ''}${smileRange === null ? ' · no quote left on this expiry: all extrapolated' : ''}${smileVolCap?.capped ? ' · vol axis capped (3 × fitted max)' : ''}`}
              lines={smileLines}
              vlines={smileEdges}
              xRange={smileXRange}
              yRange={smileVolCap?.range ?? null}
              xTitle={axes.strikeTitle}
              xHover={axes.strikeHover}
              height={SLICE_HEIGHT}
              uirevision={`${requestId ?? ''}|${expiry}`}
              framed={false}
            />
          </div>
          <div className={CARD} data-testid={`${p}-term-structure`}>
            <div className={CARD_HEADER}>
              <label className="text-fg-secondary" htmlFor={`${p}-term-moneyness`}>{axes.levelLabel}</label>
              <select
                id={`${p}-term-moneyness`}
                className="text-xs border rounded px-1 py-0.5"
                value={axes.fmtLevel(m)}
                onChange={(e) => {
                  const level = axes.levels.find((l) => axes.fmtLevel(l) === e.target.value);
                  if (level !== undefined) dispatch({ type: 'setMoneyness', moneyness: level });
                }}
                data-testid={`${p}-term-moneyness`}
              >
                {!levelOk && <option value={axes.fmtLevel(m)}>{axes.fmtLevel(m)}</option>}
                {axes.levels.map((l) => <option key={l} value={axes.fmtLevel(l)}>{axes.fmtLevel(l)}{l === axes.atm ? ' (at the money)' : ''}</option>)}
              </select>
              {termPoints.length === 0 && axes === EQUITY_AXES && <span className="text-fg-disabled truncate">market vols: run Validate (fit) on this sheet</span>}
            </div>
            {term.length === 0
              ? <div className="text-[11px] text-fg-muted px-1" style={{ height: SLICE_HEIGHT }} data-testid={`${p}-term-empty`}>No forward per expiry in this calibration: the term structure at K/F needs one.</div>
              : (
                <SmileChart
                  title={axes.termTitle(axes.fmtLevel(m), m === axes.atm)}
                  lines={termLines}
                  points={termPoints}
                  xTitle="Expiry"
                  xHover="T"
                  xTicks={termTicks}
                  height={SLICE_HEIGHT}
                  uirevision={`${requestId ?? ''}|term`}
                  framed={false}
                />
              )}
          </div>
        </div>
        <div className="min-w-0" data-testid={`${p}-slices-right`}>
          {mode === '3d' ? (
            <GridSurface3D
              strikes={surface.strikes}
              expiryLabels={surface.expiries}
              z={surface.z}
              times={rowTimes}
              regions={regions}
              hideExtrapolation={hideExtrapolation}
              highlights={highlights}
              onHoverPoint={onHoverPoint}
              onClickPoint={onClickPoint}
              strikeTitle={axes.strikeTitle}
              strikeHover={axes.strikeHover}
              testId={`${p}-surface-3d`}
              fill
              header={header3d}
            />
          ) : (
            <GridHeatmap
              view={view}
              hideExtrapolation={hide}
              strikeTitle={axes.strikeTitle}
              strikeHover={axes.strikeHover}
              onClickPoint={onClickPoint}
              testId={`${p}-surface-heatmap`}
              header={header3d}
            />
          )}
        </div>
      </div>
      {!regions?.known && <div className="text-[11px] text-fg-muted" data-testid={`${p}-calibrate-no-region`}>{noRegionNote}</div>}
    </div>
  );
}
